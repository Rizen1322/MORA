import Foundation
import WidgetKit

/// Native player hooks that must work before the page is up (a Siri or widget cold start).
@MainActor enum NativePlaybackHooks {
    static func install(_ host: NativeMixHost) {
        // A Siri cold start has no page yet; keep reactions in the existing durable outbox.
        if host.onReaction == nil {
            host.onReaction = { id, desired in
                if let store = NativeShellStore.shared {
                    let value = store.reaction(id) == desired ? 0 : desired
                    store.react(id: id, value: value); return value
                }
                var outbox = NativeReactionOutbox()
                let value = outbox.pending[id] == desired ? 0 : desired
                outbox.set(id, value); return value
            }
            host.reactionState = { id in NativeShellStore.shared?.reaction(id) ?? NativeReactionOutbox().pending[id] ?? 0 }
        }
        host.onNowPlaying = { state, ended in
            if let store = NativeShellStore.shared { store.nativePlaybackChanged(state, ended: ended) }
            else { NativeQueueController.shared.syncFromHost(state) }
        }
        if host.onTransitionCompleted == nil {
            host.onTransitionCompleted = { [weak host] plan, entryId in
                guard NativeServerApp.booted else { return }
                Task { @MainActor in
                    guard let res = try? await NativeServerApp.request("POST", "/api/automix/log", body: [
                        "plan": plan,
                        "outcome": ["source": "native-ios", "entryId": entryId]
                    ]), let id = (res["id"] as? NSNumber)?.intValue, id > 0 else { return }
                    host?.setLastTransitionLog(entryId: entryId, logId: id)
                }
            }
        }
        host.onExternalControl = { action, position, entry in
            StationSelection.shared.routeExternal(action, time: position, hostEntry: entry)
        }
        NativePlaybackActions.handler = { [weak host] in
            if StationSelection.shared.routeExternal("toggle", hostEntry: host?.snapshot["entryId"] as? String) { return }
            if NativeShellStore.shared?.sharedLibrary == true || host?.active != true {
                try? await NativeQueueController.shared.command("toggle")
                return
            }
            guard let host, host.active else { return }
            _ = await withCheckedContinuation { done in host.command("toggle", source: "control") { done.resume(returning: $0) } }
        }
        NativePlaybackActions.nextHandler = { [weak host] in
            if StationSelection.shared.routeExternal("nexttrack", hostEntry: host?.snapshot["entryId"] as? String) { return }
            if NativeShellStore.shared?.sharedLibrary == true {
                try? await NativeQueueController.shared.command("nexttrack")
                return
            }
            guard let host, host.active else { return }
            _ = await withCheckedContinuation { done in host.command("nexttrack", source: "control") { done.resume(returning: $0) } }
        }
        NativePlaybackActions.mixNowHandler = { [weak host] in
            if StationSelection.shared.routeExternal("mixnow", hostEntry: host?.snapshot["entryId"] as? String) { return }
            if NativeShellStore.shared?.sharedLibrary == true {
                try? await NativeQueueController.shared.command("mixnow")
                return
            }
            guard let host, host.active else { return }
            _ = await withCheckedContinuation { done in host.command("mixnow", source: "control") { done.resume(returning: $0) } }
        }
        NativePlaybackActions.likeHandler = { [weak host] in
            if StationSelection.shared.routeExternal("like", hostEntry: host?.snapshot["entryId"] as? String) { return }
            let tid = NativeQueueController.shared.currentEntry?.trackId
                ?? (host?.snapshot["currentTrack"] as? [String: Any])?["trackId"] as? String
                ?? NativeShellStore.shared?.ui.now?.id
            guard let tid, !tid.isEmpty else { return }
            if let value = host?.onReaction?(tid, 1) {
                var data = NativeWidgetData.load() ?? NativeWidgetData()
                data.currentTrackLiked = value > 0
                data.updatedAt = Date()
                data.save()
                WidgetCenter.shared.reloadTimelines(ofKind: "mora.continue")
            }
        }
        NativePlaybackActions.startWaveHandler = { requestedSource in
            let store = NativeShellStore.shared
            let resolved = requestedSource ?? store?.waveSource?.rawValue ?? store?.ui.wave.preferred.rawValue ?? "own"
            try? await NativeQueueController.shared.startWave(source: resolved, offline: store?.offline ?? false)
        }
    }
}
