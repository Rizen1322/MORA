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
func frame(_ track: String, playing: Bool) -> JSON {
    ["state": ["playing": playing, "playerState": ["id": track, "progress": 18.5] as JSON] as JSON]
}
precondition(Station.progress(["status":"SUCCESS"], track: "123", playing: true) == nil)
Task {
    do {
        var commands: [String] = []
        let position = try await Station.transfer(track: "123", position: 25, returning: false) { command in
            let action = command["command"] as! String
            commands.append(action)
            if action == "playMusic" {
                precondition(command["type"] as? String == "track" && command["id"] as? String == "123")
                return frame("999", playing: true)
            }
            if action == "rewind" { precondition(command["position"] as? Double == 25) }
            return frame("123:45", playing: true)
        }
        precondition(commands == ["ping", "playMusic", "ping", "rewind"] && position == 18.5)
        let resume = try await Station.transfer(track: "123", position: 0, returning: true) { command in
            frame("123", playing: command["command"] as? String != "stop")
        }
        precondition(resume == 18.5)
        do {
            _ = try await Station.transfer(track: "123", position: 0, returning: true) { command in
                precondition(command["command"] as? String == "ping")
                return frame("999", playing: true)
            }
            fatalError("Do not stop someone else's song")
        } catch Station.Failure.changed {}
        do {
            _ = try await Station.transfer(track: "123", position: 0, returning: false) { _ in ["status": "SUCCESS"] }
            fatalError("An acknowledgement is not proof of playback")
        } catch Station.Failure.unconfirmed {}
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
        let frozen = try await Station.transfer(track: "123", position: 0, returning: true) { command in
            precondition(command["command"] as? String == "ping")
            return frame("123", playing: false)
        }
        precondition(frozen == 18.5)
        for (action, expected) in [("nexttrack", "next"), ("previoustrack", "prev")] {
            commands.removeAll()
            let other = try await Station.control(action, current: current) { payload in
                commands.append(payload["command"] as! String)
                return frame(commands.count == 1 ? "123" : "456", playing: true)
            }
            precondition(commands == [expected, "ping"] && other.id == "456")
        }
        let sought = try await Station.control("seekto", current: paused, time: 18.5) { payload in
            precondition(payload["command"] as? String == "rewind" && payload["position"] as? Double == 18.5)
            return frame("123", playing: false)
        }
        precondition(sought == paused)
        print("Station pause, resume, seek, skip and paused return passed")
        print("Station discovery, exact track, handoff, return and unconfirmed playback passed")
        exit(0)
    } catch { fatalError(String(describing: error)) }
}
dispatchMain()
