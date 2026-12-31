import Foundation

typealias Station = NativeYandexStation
typealias JSON = Station.JSON
func speaker(_ platform: String, host: String = "192.168.1.30") -> JSON {
    ["id": "test", "name": "Кухня", "platform": platform,
     "networkInfo": ["ip_addresses": [host], "external_port": 1961] as JSON,
     "glagol": ["security": ["server_certificate": "-----BEGIN CERTIFICATE-----\nAQID\n-----END CERTIFICATE-----"]]]
}

for platform in Station.knownModels { precondition(Station(speaker(platform))?.name == "Кухня") }
precondition(Station(speaker("plum")) != nil)
let ids = Station.speakers(["households": [["all": [
    ["type": "devices.types.smart_speaker.yandex.station.future", "quasar_info": ["device_id": "test"]],
    ["type": "devices.types.camera", "quasar_info": ["device_id": "other"]]
] as [JSON]]]])
precondition(ids == ["test"] && Station(speaker("future"), speakerIDs: ids) != nil)
precondition(Station(speaker("camera")) == nil)
for invalid in ["127.0.0.1", "8.8.8.8", "192.168.1.4@evil.org", "172.32.0.1", "10.1.2.3/"] {
    precondition(Station(speaker("plum", host: invalid)) == nil)
}
var missing = speaker("plum")
missing["glagol"] = nil
precondition(Station(missing) == nil)
precondition(Station.track("123:45") == "123" && Station.track("abc") == nil && Station.track("123:45:67") == nil)
for action in ["play", "pause", "toggle", "nexttrack", "previoustrack", "seekto", "like", "dislike", "mixnow"] {
    precondition(Station.externalControl(action, selectedEntry: nil, hostEntry: "phone", changedTrack: false) == .local)
    precondition(Station.externalControl(action, selectedEntry: "old", hostEntry: "phone", changedTrack: true) == .local)
    for changed in [false, true] {
        let route = Station.externalControl(action, selectedEntry: "same", hostEntry: "same", changedTrack: changed)
        if action == "mixnow" || (changed && ["like", "dislike", "seekto"].contains(action)) { precondition(route == .ignore) }
        else if ["like", "dislike"].contains(action) { precondition(route == .local) }
        else { precondition(route == .speaker) }
    }
}
func frame(_ track: String, playing: Bool) -> JSON {
    ["state": ["playing": playing, "playerState": ["id": track, "progress": 18.5] as JSON] as JSON]
}
precondition(Station.progress(["status":"SUCCESS"], track: "123", playing: true) == nil)
Task {
    do {
        var commands: [String] = []
        let direct: JSON = ["requestId": "command", "status": "SUCCESS"]
        let probe: JSON = ["requestId": "probe", "status": "SUCCESS"]
        let accepted = try Station.accepts(direct, command: "playMusic", id: "command", probe: "probe", launching: true)
        let ignored = try Station.accepts(direct, command: "stop", id: "command", probe: "probe", launching: false)
        let fallback = try Station.accepts(probe, command: "playMusic", id: "command", probe: "probe", launching: true)
        let unrelated = try Station.accepts(direct, command: "playMusic", id: "other", probe: "probe", launching: true)
        precondition(accepted && !ignored && fallback && !unrelated)
        do {
            _ = try Station.accepts(["requestId": "command", "status": "ERROR"], command: "playMusic",
                                    id: "command", probe: "probe", launching: true)
            fatalError("Failed command was accepted")
        } catch Station.Failure.unconfirmed {}
        do {
            _ = try await Station.launch(track: "123") { payload in
                precondition(payload["command"] as? String == "ping")
                throw URLError(.cannotConnectToHost)
            }
            fatalError("Offline station must not take over")
        } catch Station.LaunchError.local {}
        precondition(Station.launchTimeout == 12_000_000_000)
        let slow = try await Station.launch(track: "123") { payload in
            commands.append(payload["command"] as! String)
            if commands.count == 1 {
                try await Task.sleep(nanoseconds: 5_200_000_000)
                return ["status": "SUCCESS"]
            }
            guard commands.count == 2 else { throw URLError(.timedOut) }
            return frame("123", playing: true)
        }
        precondition(slow.playing && commands == ["ping", "playMusic"])
        commands.removeAll()
        let position = try await Station.launch(track: "123") { command in
            let action = command["command"] as! String
            commands.append(action)
            if action == "playMusic" {
                precondition(command["type"] as? String == "track" && command["id"] as? String == "123")
                return frame("999", playing: true)
            }
            return frame("123:45", playing: true)
        }
        precondition(commands == ["ping", "playMusic", "ping"] && position.position == 18.5)
        precondition(Station.resumePosition(25, on: position) == 25 && Station.resumePosition(18, on: position) == nil)
        let resume = try await Station.takeBack(track: "123") { command in
            frame("123", playing: command["command"] as? String != "stop")
        }
        precondition(resume.0 == 18.5 && resume.1)
        do {
            _ = try await Station.takeBack(track: "123") { command in
                precondition(command["command"] as? String == "ping")
                return frame("999", playing: true)
            }
            fatalError("Do not stop someone else's song")
        } catch Station.Failure.changed {}
        do {
            _ = try await Station.launch(track: "123") { _ in ["status": "SUCCESS"] }
            fatalError("An acknowledgement is not proof of playback")
        } catch Station.LaunchError.playback {}
        print("Station offline, slow handshake, direct reply, delayed start and missing confirmation passed")
        let current = Station.Playback(frame("123:45", playing: true))!
        commands.removeAll()
        let paused = try await Station.control("pause", current: current) { payload in
            commands.append(payload["command"] as! String)
            return frame("123", playing: commands.count == 1)
        }
        precondition(commands == ["stop", "ping"] && !paused.playing)
        let resumed = try await Station.control("play", current: paused) { payload in
            if payload["command"] as? String == "play" { return ["status": "SUCCESS"] }
            precondition(payload["command"] as? String == "ping")
            return frame("123", playing: true)
        }
        precondition(resumed == current)
        let frozen = try await Station.takeBack(track: "123") { command in
            precondition(command["command"] as? String == "ping")
            return frame("123", playing: false)
        }
        precondition(frozen.0 == 18.5 && !frozen.1)
        for (action, expected) in [("nexttrack", "next"), ("previoustrack", "prev")] {
            commands.removeAll()
            let other = try await Station.control(action, current: current) { payload in
                commands.append(payload["command"] as! String)
                return frame(commands.count == 1 ? "123" : "456", playing: true)
            }
            precondition(commands == [expected, "ping"] && other.id == "456")
        }
        commands.removeAll()
        let sought = try await Station.control("seekto", current: paused, time: 18.5) { payload in
            commands.append(payload["command"] as! String)
            if commands.count == 2 { precondition(payload["position"] as? Double == 18.5) }
            return frame("123", playing: false)
        }
        precondition(sought == paused && commands == ["ping", "rewind"])
        for changedBefore in [false, true] {
            commands.removeAll()
            do {
                _ = try await Station.control("seekto", current: current, time: 18.5) { payload in
                    commands.append(payload["command"] as! String)
                    return frame(changedBefore || commands.count > 1 ? "456" : "123", playing: true)
                }
                preconditionFailure("Acknowledged a seek on another track")
            } catch Station.Failure.moved(let fresh) {
                precondition(fresh.id == "456")
                precondition(commands == (changedBefore ? ["ping"] : ["ping", "rewind"]))
            }
        }
        commands.removeAll()
        do {
            _ = try await Station.control("seekto", current: current, time: 2) { payload in
                commands.append(payload["command"] as! String)
                return direct
            }
            preconditionFailure("A status code cannot identify a recording")
        } catch Station.Failure.unconfirmed { precondition(commands == ["ping"]) }
        let cancelledSeek = Task {
            try await Station.control("seekto", current: paused, time: 2) { payload in
                precondition(payload["command"] as? String == "ping")
                withUnsafeCurrentTask { $0?.cancel() }
                return frame("123", playing: false)
            }
        }
        do { _ = try await cancelledSeek.value; preconditionFailure("Cancelled seek went through") }
        catch is CancellationError {}
        print("Station seek verification, stale reply and cancellation passed")
        print("Station pause, resume, seek, skip and paused return passed")
        print("Station discovery, exact track, handoff, return and unconfirmed playback passed")
        exit(0)
    } catch { fatalError(String(describing: error)) }
}
dispatchMain()
