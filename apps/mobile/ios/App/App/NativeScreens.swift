import SwiftUI
import UIKit
import CoreText

extension NativeShellStore {
    private static let publicArtistIdRegex = try! NSRegularExpression(pattern: #"^UC[\w-]{22}$"#)
    private static let publicAlbumIdRegex = try! NSRegularExpression(pattern: #"^MPRE[\w-]{6,80}$"#)
    private static let soundCloudArtistIdRegex = try! NSRegularExpression(pattern: #"^\d{1,20}$"#)

    private static func searchPathComponent(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")) ?? value
    }

    private static func matchesRegex(_ regex: NSRegularExpression, _ value: String?) -> Bool {
        guard let value, !value.isEmpty else { return false }
        return regex.firstMatch(in: value, range: NSRange(value.startIndex..., in: value)) != nil
    }

    /// true means handled, including no-op input; supported errors never retry through WebContent.
    @MainActor func executeLibraryAction(_ name: String, _ args: [String: Any] = [:]) async throws -> Bool {
        guard sharedLibrary else { return false }
        let action = name == "act" ? args["name"] as? String ?? "" : name
        let values = name == "act" ? args["args"] as? [String: Any] ?? [:] : args
        if action == "likeAll" {
            guard let ids = values["ids"] as? [String], !ids.isEmpty else { throw NativeLibraryActions.Failure(message: "Треки не найдены") }
            likeAll(ids)
            return true
        }
        if action == "downloadTracks" {
            var seen = Set<String>()
            let ids = (values["ids"] as? [String] ?? []).filter { !$0.isEmpty && seen.insert($0).inserted }
            guard !ids.isEmpty else { throw NativeLibraryActions.Failure(message: "Треки не найдены") }
            let todo = ids.filter { byId[$0].map { $0.sourceKind == "remote" && !$0.pinned } ?? true }
            guard !todo.isEmpty else {
                show("Эти треки уже на iPhone или не скачиваются")
                return true
            }
            var count = 0
            for id in todo {
                _ = try await NativeServerApp.request("POST", "/api/downloads", body: ["trackId": id])
                count += 1
            }
            show("Добавлено в загрузки: \(count)")
            return true
        }
        if action == "deleteTracks" {
            var seen = Set<String>()
            let ids = (values["ids"] as? [String] ?? []).filter { !$0.isEmpty && seen.insert($0).inserted }
            guard !ids.isEmpty else { throw NativeLibraryActions.Failure(message: "Треки не найдены") }
            var count = 0
            do {
                for id in ids {
                    let encodedId = Self.searchPathComponent(id)
                    _ = try await NativeServerApp.request("DELETE", "/api/tracks/\(encodedId)", body: nil)
                    count += 1
                }
            } catch {
                refreshLibrary()
                throw error
            }
            try await refreshLibraryAfterMutation()
            show("Удалено: \(count)")
            return true
        }
        guard NativeLibraryActions.supports(action) else { return false }
        let result: NativeLibraryActions.Result
        do {
            guard let handled = try await NativeLibraryActions.execute(action, values, request: { method, path, body in
                try await NativeServerApp.request(method, path, body: body)
            }) else { return false }
            result = handled
        } catch {
            refreshLibrary()
            throw error
        }
        if result.mutated {
            do { try await refreshLibraryAfterMutation() }
            catch {
                show("Изменения сохранены. Не удалось обновить медиатеку: \(error.localizedDescription)")
                return true
            }
        }
        if let export = result.export { try await shareLibraryExport(export) }
        if let go = result.go { self.go(go) }
        if let message = result.message { show(message) }
        return true
    }

    @MainActor private func ensureSearchTrack(_ track: [String: Any], provider: String, priority: Int = 0, awaitRefresh: Bool = true) async throws -> String {
        let externalId = (track["externalId"] as? String) ?? (track["id"] as? String) ?? ""
        if let known = track["libraryTrackId"] as? String, !known.isEmpty, byId[known]?.ok == true { return known }
        if !externalId.isEmpty, let local = localCatalogTrack(provider: provider, externalId: externalId), byId[local.trackId]?.ok == true {
            return local.trackId
        }
        guard !externalId.isEmpty else { throw NativeLibraryActions.Failure(message: "Трек не найден") }
        let trackId: String
        if provider == "yandex" {
            var payload = track
            if payload["externalId"] == nil { payload["externalId"] = externalId }
            let res = try await NativeServerApp.request("POST", "/api/providers/yandex/import", body: ["track": payload], timeout: 60)
            guard let id = res["trackId"] as? String, !id.isEmpty else { throw NativeLibraryActions.Failure(message: "Не удалось загрузить трек") }
            trackId = id
        } else {
            let resolvedProvider = provider == "soundcloud" ? "soundcloud" : "youtube"
            let res = try await NativeServerApp.request("POST", "/api/public/prepare", body: [
                "provider": resolvedProvider,
                "externalId": externalId,
                "priority": priority,
                "progressive": true,
            ], timeout: 120)
            guard let id = res["trackId"] as? String, !id.isEmpty else { throw NativeLibraryActions.Failure(message: "Не удалось подготовить трек") }
            trackId = id
        }
        try Task.checkCancellation()
        if awaitRefresh {
            try? await refreshLibraryAfterMutation()
        } else {
            registerOptimisticCatalogTrack(id: trackId, raw: track, provider: provider)
            refreshLibrary()
        }
        return trackId
    }

    @MainActor fileprivate func playSearchTracks(_ rawTracks: [[String: Any]], startIndex: Int, defaultProvider: String,
                                           context: NativeQueueController.Context, replacing: NativeQueueController.Entry? = nil) async throws {
        let playable = rawTracks.filter { $0["playable"] as? Bool != false }
        guard !playable.isEmpty else { return }

        let clamped = max(0, min(rawTracks.count - 1, startIndex))
        let tail = rawTracks[clamped...].filter { $0["playable"] as? Bool != false }
        let ordered = Array((tail.isEmpty ? playable : tail).prefix(25))

        try await NativeQueueController.shared.playCatalogQueue(ordered, defaultProvider: defaultProvider, context: context,
                                                                replacing: replacing) { row, provider, first in
            if first && provider == "yandex" { self.primeYandex([row], tapped: true) }
            return try await self.ensureSearchTrack(row, provider: provider, priority: first ? 0 : 2, awaitRefresh: false)
        }
    }

    private enum SearchRadioSelection {
        case online(String, [[String: Any]])
        case own(String, [String])
    }

    @MainActor func playSearchRadio(_ item: [String: Any], externalId: String, source: String, provider: String) async throws {
        let queue = NativeQueueController.shared
        let title = item["title"] as? String ?? ""
        if source == "yandex" || provider == "yandex" {
            try await queue.startYandexTrackWave(externalId, title: title)
            return
        }
        let selection: SearchRadioSelection? = try await queue.resolveCatalogSelection(yandex: false) {
            // A superseded tap must not start a second search, import the
            // original item, or submit its seed to another station.
            @MainActor func items(_ path: String) async throws -> [[String: Any]] {
                try Task.checkCancellation()
                do {
                    let response = try await NativeServerApp.request("GET", path)
                    try Task.checkCancellation()
                    return (response["items"] as? [[String: Any]] ?? []).filter { $0["playable"] as? Bool != false }
                } catch {
                    if NativeShellStore.isCancelled(error) { throw error }
                    if let status = (error as? NativeServer.RequestFailure)?.status, [401, 403, 429].contains(status) { throw error }
                    try Task.checkCancellation()
                    return []
                }
            }
            if ["ytmusic", "youtube"].contains(source) {
                let radio = try await items("/api/public/radio/\(Self.searchPathComponent(externalId))")
                if !radio.isEmpty { return .online(externalId, radio) }
            }
            let artist = item["artist"] as? String ?? ""
            let query = Self.searchPathComponent("\(artist) \(title)".trimmingCharacters(in: .whitespaces))
            if !query.isEmpty,
               let videoId = try await items("/api/search/ytmusic?q=\(query)").first?["externalId"] as? String,
               !videoId.isEmpty, videoId != externalId || !["ytmusic", "youtube"].contains(source) {
                let radio = try await items("/api/public/radio/\(Self.searchPathComponent(videoId))")
                if !radio.isEmpty { return .online(videoId, radio) }
            }
            try Task.checkCancellation()
            let seed = try await self.ensureSearchTrack(item, provider: provider, priority: 0)
            try Task.checkCancellation()
            let response = try await NativeServerApp.request("POST", "/api/wave/next", body: ["currentId": seed, "count": 4])
            var seen = Set([seed])
            let picks = (response["picks"] as? [[String: Any]] ?? []).compactMap { $0["id"] as? String }
            return .own(seed, [seed] + picks.filter { !$0.isEmpty && seen.insert($0).inserted })
        }
        switch selection {
        case let .online(videoId, rows):
            try await playSearchTracks(rows, startIndex: 0, defaultProvider: "youtube",
                                       context: .init(type: "online-radio", id: videoId, label: "Радио · \(title)"))
        case let .own(seed, ids):
            try await queue.play(trackIds: ids, at: 0, context: .init(type: "wave", id: seed, label: "Волна · \(title)"))
        case nil: return
        }
    }

    @MainActor func executeNativeSearchAction(kind: String, trackId externalId: String, sessionId: String,
                                              playlist: String? = nil) async throws -> (go: String?, versions: String?, updated: NativeSearchResults?) {
        guard let session = catalog.searchSession(sessionId),
              let index = session.items.firstIndex(where: { (($0["externalId"] as? String) ?? ($0["id"] as? String)) == externalId }) else {
            throw NativeLibraryActions.Failure(message: "Результаты устарели. Повторите поиск.")
        }
        let item = session.items[index]
        let isYandex = session.source == "yandex"
        let audioProvider = isYandex ? "yandex" : ((item["audioProvider"] as? String) ?? (session.source == "soundcloud" ? "soundcloud" : "youtube"))
        let ctxType = (session.context["type"] as? String) ?? "search"
        let ctxLabel = (session.context["label"] as? String) ?? "Поиск"
        let ctx = NativeQueueController.Context(type: ctxType, id: session.context["id"] as? String, label: ctxLabel)

        if kind == "artist" || kind == "album" {
            if isYandex {
                let artistId = (item["artists"] as? [[String: Any]])?.first?["id"] as? String ?? (item["artistId"] as? String)
                let albumId = item["albumId"] as? String
                if kind == "artist", let artistId, !artistId.isEmpty {
                    return ("/catalog/artist/\(Self.searchPathComponent(artistId))", nil, nil)
                }
                if kind == "album", let albumId, !albumId.isEmpty {
                    return ("/catalog/album/\(Self.searchPathComponent(albumId))", nil, nil)
                }
            } else if session.source == "ytmusic" {
                let artistId = item["artistId"] as? String
                let albumId = item["albumId"] as? String
                if kind == "artist", Self.matchesRegex(Self.publicArtistIdRegex, artistId), let artistId {
                    return ("/public/artist/\(Self.searchPathComponent(artistId))", nil, nil)
                }
                if kind == "album", Self.matchesRegex(Self.publicAlbumIdRegex, albumId), let albumId {
                    return ("/public/album/\(Self.searchPathComponent(albumId))", nil, nil)
                }
            } else if session.source == "soundcloud" {
                let artistId = item["artistId"] as? String
                if kind == "artist", Self.matchesRegex(Self.soundCloudArtistIdRegex, artistId), let artistId {
                    return ("/soundcloud/artist/\(Self.searchPathComponent(artistId))", nil, nil)
                }
            }
            let fallbackQuery = kind == "artist" ? (item["artist"] as? String ?? "") : (item["album"] as? String ?? "")
            return ("/search?q=\(Self.searchPathComponent(fallbackQuery))&src=\(Self.searchPathComponent(session.source))", nil, nil)
        }

        if kind == "play" {
            try await playSearchTracks(session.items, startIndex: index, defaultProvider: audioProvider, context: ctx)
            return (nil, nil, nil)
        }

        if kind == "radio" {
            try await playSearchRadio(item, externalId: externalId, source: session.source, provider: audioProvider)
            return (nil, nil, nil)
        }

        let local = localCatalogTrack(provider: audioProvider, externalId: externalId)
        if (kind == "like" || kind == "dislike"), isYandex, local == nil {
            let current = (item["reaction"] as? NSNumber)?.intValue ?? 0
            let wanted = kind == "like" ? 1 : -1
            let next = current == wanted ? 0 : wanted
            let res = try await NativeServerApp.request("POST", "/api/catalog/yandex/tracks/\(Self.searchPathComponent(externalId))/reaction", body: ["value": next])
            let finalValue = (res["value"] as? NSNumber)?.intValue ?? next
            if let sync = res["sync"] as? [String: Any], let st = sync["status"] as? String, st == "error" || st == "pending" {
                show(sync["error"] as? String ?? "Реакция сохранена. Отправка в Яндекс продолжится автоматически.")
            }
            let rawUpdated = catalog.updateSearchSessionTrack(sessionId: sessionId, externalId: externalId, reaction: finalValue,
                                                              lookup: { self.localCatalogTrack(provider: $0, externalId: $1) })
            return (nil, nil, rawUpdated.flatMap(NativeSearchResults.init))
        }

        if kind == "playlist" {
            guard let playlist, playlists.contains(where: { $0.id == playlist }) else {
                throw NativeLibraryActions.Failure(message: "Плейлист не найден")
            }
        }

        let id = try await ensureSearchTrack(item, provider: audioProvider, priority: kind == "download" ? 2 : 0)
        switch kind {
        case "next", "playNext", "queue":
            let isNext = kind == "next" || kind == "playNext"
            try await NativeQueueController.shared.enqueue(trackIds: [id], next: isNext)
            show(isNext ? "Сыграет следующим" : "Добавлено в очередь")
            return (nil, nil, nil)
        case "versions":
            return (nil, id, nil)
        case "save":
            _ = try await NativeServerApp.request("POST", "/api/tracks/\(Self.searchPathComponent(id))/save", body: ["saved": true])
            try? await refreshLibraryAfterMutation()
            catalog.invalidate()
            show("Трек сохранён в медиатеку")
            let rawUpdated = catalog.updateSearchSessionTrack(sessionId: sessionId, externalId: externalId, libraryTrackId: id, saved: true,
                                                              lookup: { self.localCatalogTrack(provider: $0, externalId: $1) })
            return (nil, nil, rawUpdated.flatMap(NativeSearchResults.init))
        case "download":
            _ = try await NativeServerApp.request("POST", "/api/downloads", body: ["trackId": id])
            show("Скачиваем — прогресс в «Загрузках»")
            return (nil, nil, nil)
        case "playlist":
            guard let playlist else {
                throw NativeLibraryActions.Failure(message: "Плейлист не найден")
            }
            _ = try await NativeServerApp.request("POST", "/api/playlists/\(Self.searchPathComponent(playlist))/tracks", body: ["trackIds": [id]])
            try? await refreshLibraryAfterMutation()
            show("Добавлено в плейлист")
            let rawUpdated = catalog.updateSearchSessionTrack(sessionId: sessionId, externalId: externalId, libraryTrackId: id,
                                                              lookup: { self.localCatalogTrack(provider: $0, externalId: $1) })
            return (nil, nil, rawUpdated.flatMap(NativeSearchResults.init))
        case "like", "dislike":
            let wanted = kind == "like" ? 1 : -1
            let current = local?.reaction ?? reaction(id)
            let next = current == wanted ? 0 : wanted
            react(id: id, value: next)
            catalog.invalidate()
            let rawUpdated = catalog.updateSearchSessionTrack(sessionId: sessionId, externalId: externalId, reaction: next, libraryTrackId: id,
                                                              saved: next == 1 ? true : nil,
                                                              lookup: { self.localCatalogTrack(provider: $0, externalId: $1) })
            return (nil, nil, rawUpdated.flatMap(NativeSearchResults.init))
        default:
            throw NativeLibraryActions.Failure(message: "Неизвестное действие")
        }
    }

    @MainActor func presentSearchVersions(id: String) {
        if sharedLibrary, let track = byId[id], var parent = presenter {
            while let presented = parent.presentedViewController { parent = presented }
            if parent.viewIfLoaded?.window != nil {
                let controller = UIHostingController(rootView: NativeVersionView(track: track, store: self))
                controller.modalPresentationStyle = .pageSheet
                controller.sheetPresentationController?.prefersGrabberVisible = true
                controller.overrideUserInterfaceStyle = .dark
                parent.present(controller, animated: true)
                return
            }
        }
        presentVersions(id: id)
    }

    @MainActor private func shareLibraryExport(_ export: NativeLibraryActions.Export) async throws {
        guard var parent = presenter else { throw NativeLibraryActions.Failure(message: "Не удалось открыть экспорт") }
        while let presented = parent.presentedViewController { parent = presented }
        guard parent.view.window != nil, !parent.isBeingDismissed, !parent.isBeingPresented else {
            throw NativeLibraryActions.Failure(message: "Не удалось открыть экспорт. Повторите после закрытия окна.")
        }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("MORA-playlist-\(UUID().uuidString)", isDirectory: true)
        let url = folder.appendingPathComponent(export.name)
        try await Task.detached(priority: .utility) {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            do { try export.text.write(to: url, atomically: true, encoding: .utf8) }
            catch { try? FileManager.default.removeItem(at: folder); throw error }
        }.value
        guard parent.view.window != nil, parent.presentedViewController == nil, !parent.isBeingDismissed, !parent.isBeingPresented else {
            try? FileManager.default.removeItem(at: folder)
            throw NativeLibraryActions.Failure(message: "Не удалось открыть экспорт. Повторите после закрытия окна.")
        }
        let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        sheet.completionWithItemsHandler = { _, _, _, _ in try? FileManager.default.removeItem(at: folder) }
        sheet.popoverPresentationController?.sourceView = parent.view
        sheet.popoverPresentationController?.sourceRect = CGRect(x: parent.view.bounds.midX, y: parent.view.bounds.midY, width: 1, height: 1)
        parent.present(sheet, animated: true)
    }
}

/// SwiftUI screens of the shell; navigation still uses the page's router.

/// Tactile spring press feedback for cards, pills and primary buttons.
struct MoraPressStyle: ButtonStyle {
    var scale: CGFloat = 0.96
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        Self.feedback(configuration, scale: scale, reduceMotion: reduceMotion)
    }

    static func feedback(_ configuration: Configuration, scale: CGFloat, reduceMotion: Bool) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? scale : 1)
            .opacity(configuration.isPressed ? 0.86 : 1)
            .animation(reduceMotion ? nil : .spring(response: 0.22, dampingFraction: 0.72), value: configuration.isPressed)
    }
}

/// Subtle highlight + micro-press feedback for track and catalog rows.
struct MoraRowPressStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(configuration.isPressed ? Color.white.opacity(0.06) : Color.clear)
                    .padding(.horizontal, -6)
            )
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.985 : 1)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: configuration.isPressed)
    }
}

/// Lightweight pulsing skeleton modifier that respects Reduce Motion.
struct MoraShimmer: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pulse = false

    func body(content: Content) -> some View {
        content
            .opacity(reduceMotion ? 0.55 : (pulse ? 0.78 : 0.36))
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 0.95).repeatForever(autoreverses: true)) {
                    pulse = true
                }
            }
    }
}

struct MoraSearchSkeleton: View {
    var rows: Int = 5

    var body: some View {
        VStack(spacing: 12) {
            ForEach(0..<rows, id: \.self) { index in
                HStack(spacing: 12) {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.white.opacity(0.11))
                        .frame(width: 48, height: 48)
                    VStack(alignment: .leading, spacing: 7) {
                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                            .fill(Color.white.opacity(0.12))
                            .frame(width: index % 2 == 0 ? 175 : 140, height: 13)
                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                            .fill(Color.white.opacity(0.08))
                            .frame(width: index % 2 == 0 ? 115 : 145, height: 11)
                    }
                    Spacer()
                    RoundedRectangle(cornerRadius: 4, style: .continuous)
                        .fill(Color.white.opacity(0.08))
                        .frame(width: 34, height: 11)
                }
                .frame(minHeight: 54)
            }
        }
        .modifier(MoraShimmer())
    }
}

struct MoraCatalogSkeleton: View {
    let preview: NativeCatalogPreview?
    var showsBackdrop = true

    var body: some View {
        let isArtist = preview?.isArtist == true
        VStack(spacing: 22) {
            ZStack(alignment: .bottom) {
                if showsBackdrop, let preview, let cover = preview.cover {
                    Color.clear.frame(height: 280).overlay {
                        GeometryReader { geo in
                            NativeBlurredCover(url: cover, monogram: preview.title)
                                .frame(width: geo.size.width, height: 280)
                                .clipped()
                                .opacity(0.42)
                        }
                    }
                    .clipped()
                    LinearGradient(
                        colors: [Color.moraBackground.opacity(0.1), Color.moraBackground.opacity(0.75), Color.moraBackground],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                    .frame(height: 280)
                }
                VStack(spacing: 12) {
                    if let preview {
                        NativeCover(url: preview.cover, size: isArtist ? 142 : 200, radius: isArtist ? 71 : 14, monogram: preview.title)
                            .overlay(Group {
                                if isArtist { Circle().stroke(Color.moraMint.opacity(0.4), lineWidth: 1.5) }
                                else { RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Color.white.opacity(0.12), lineWidth: 0.75) }
                            })
                            .shadow(color: .black.opacity(0.45), radius: 18, y: 8)
                        Text(preview.title)
                            .font(.title2.bold())
                            .foregroundStyle(.white)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 16)
                        if !preview.detail.isEmpty {
                            Text(preview.detail)
                                .font(.subheadline)
                                .foregroundStyle(.white.opacity(0.65))
                                .lineLimit(1)
                        }
                    } else {
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .fill(Color.white.opacity(0.1))
                            .frame(width: 190, height: 190)
                            .modifier(MoraShimmer())
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(Color.white.opacity(0.12))
                            .frame(width: 180, height: 22)
                            .modifier(MoraShimmer())
                    }
                    HStack(spacing: 12) {
                        Capsule().fill(Color.moraMint.opacity(0.22)).frame(width: 148, height: 46)
                        Capsule().fill(Color.moraSurfaceElevated).frame(width: 148, height: 46)
                    }
                    .modifier(MoraShimmer())
                    .padding(.top, 4)
                }
                .padding(.top, 14)
                .padding(.bottom, 8)
            }
            MoraSearchSkeleton(rows: 6)
                .padding(.horizontal, 16)
        }
        .frame(maxWidth: .infinity)
    }
}

/// Tinted glass symbol badge matching MORA's obsidian & mint design system.
struct NativeIconBadge: View {
    let symbol: String
    var size: CGFloat = 30
    var tint: Color = .moraMint

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: size * 0.45, weight: .semibold))
            .foregroundStyle(tint.opacity(0.95))
            .frame(width: size, height: size)
            .background(tint.opacity(0.13), in: RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: size * 0.28, style: .continuous).stroke(tint.opacity(0.18), lineWidth: 0.5))
            .accessibilityHidden(true)
    }
}

struct NativeAmbientGlow: View {
    let color: Color
    let playing: Bool

    var body: some View {
        GeometryReader { geo in
            RadialGradient(
                colors: [
                    color.opacity(playing ? 0.38 : 0.16),
                    color.opacity(playing ? 0.14 : 0.05),
                    .clear,
                ],
                center: .top,
                startRadius: 12,
                endRadius: max(360, geo.size.width * 1.1)
            )
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

struct NativeBlurredCover: View {
    let url: String?
    var monogram: String? = nil
    @State private var blurred: (url: String, image: UIImage)?

    var body: some View {
        let hit = NativeCovers.cachedBlur(url) ?? (blurred?.url == url ? blurred?.image : nil)
        ZStack {
            if let hit {
                Image(uiImage: hit).resizable().scaledToFill()
            } else {
                LinearGradient(
                    colors: [Color.moraMint.opacity(0.18), Color.moraSurfaceElevated],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )
            }
        }
        .accessibilityHidden(true)
        .task(id: url ?? "") {
            guard let url, !url.isEmpty else { blurred = nil; return }
            let result = await NativeCovers.blurredImage(url)
            guard !Task.isCancelled else { return }
            blurred = result.map { (url, $0) }
        }
    }
}

// MARK: Home

struct MoraSwipePicker: View {
    let choices: [(String, String)]
    @Binding var selection: String
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var highlight

    private func select(_ key: String) {
        guard selection != key else { return }
        UISelectionFeedbackGenerator().selectionChanged()
        withAnimation(reduceMotion ? nil : .spring(response: 0.39, dampingFraction: 0.83)) { selection = key }
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            options.fixedSize(horizontal: true, vertical: false)
            ScrollViewReader { reader in
                ScrollView(.horizontal, showsIndicators: false) { options }
                    .onAppear { reader.scrollTo(selection, anchor: .center) }
                    .onChange(of: selection) { _, key in
                        withAnimation(reduceMotion ? nil : .spring(duration: 0.35)) { reader.scrollTo(key, anchor: .center) }
                    }
            }
        }
        .frame(maxWidth: .infinity)
        .contentShape(Rectangle())
        .simultaneousGesture(DragGesture(minimumDistance: 24).onEnded { drag in
            let dx = drag.translation.width
            guard abs(dx) > max(38, abs(drag.translation.height) * 1.6),
                  let i = choices.firstIndex(where: { $0.0 == selection }) else { return }
            let next = i + (dx < 0 ? 1 : -1)
            if choices.indices.contains(next) { select(choices[next].0) }
        })
    }

    private var options: some View {
        HStack(spacing: 3) {
            ForEach(choices, id: \.0) { key, name in
                Button { select(key) } label: {
                    Text(name).font(.subheadline.weight(.semibold)).fixedSize()
                        .padding(.horizontal, 12).frame(minWidth: 44, minHeight: 44)
                        .foregroundStyle(key == selection ? Color.moraBackground : Color.moraTextSecondary)
                        .background {
                            if key != selection { Capsule().fill(Color.primary.opacity(0.055)) }
                            if key == selection {
                                Capsule().fill(Color.moraTextPrimary).matchedGeometryEffect(id: "selected", in: highlight)
                            }
                        }
                }
                .buttonStyle(MoraPressStyle())
                .accessibilityAddTraits(key == selection ? .isSelected : [])
                .id(key)
            }
        }
    }
}

struct MoraOrigin: View {
    let source: String
    private var identity: (String, String, Color) {
        switch source {
        case "youtube": return ("YT", "play.rectangle.fill", .red)
        case "ytmusic": return ("YT Music", "play.circle.fill", .pink)
        case "soundcloud": return ("SC", "cloud.fill", .orange)
        case "yandex": return ("Яндекс", "waveform", .yellow)
        case "mixed": return ("Разные источники", "square.stack", .secondary)
        case "local": return ("На устройстве", "internaldrive", .secondary)
        default: return (source, "music.note", .secondary)
        }
    }
    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: identity.1).foregroundStyle(identity.2)
            Text(identity.0).lineLimit(1)
        }.font(.caption2.weight(.semibold)).foregroundStyle(Color.moraTextSecondary)
    }
}

/// Catalog selection never changes the playback queue until the listener presses play.
private struct MoraHomeGlowKey: PreferenceKey {
    struct Value {
        var preview: MoraFeedSwipe?
        var scroll: CGFloat = 0
    }

    static var defaultValue: Value { Value() }
    static func reduce(value: inout Value, nextValue: () -> Value) {
        let next = nextValue()
        value.preview = next.preview ?? value.preview
        value.scroll = max(value.scroll, next.scroll)
    }
}

/// The drag travels up as a render preference. It never writes to the library,
/// starts a search, or invalidates other tabs until the finger lifts.
private struct MoraFeedGlow: View {
    let feed: MoraFeed
    let preview: MoraFeedSwipe?
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let shift = CGFloat((preview?.direction ?? 0) * (preview?.progress ?? 0))
        let colors = feed.blend(preview)
        let strength = scheme == .dark ? 0.39 : 0.21
        ZStack {
            RadialGradient(colors: [colors[0].opacity(strength), .clear],
                center: UnitPoint(x: 0.88 + shift * 0.42, y: 0.12 + abs(shift) * 0.18), startRadius: 0, endRadius: 405)
            RadialGradient(colors: [colors[1].opacity(strength * 0.88), .clear],
                center: UnitPoint(x: 0.06 + shift * 0.32, y: 0.48 - abs(shift) * 0.19), startRadius: 0, endRadius: 360)
        }
        .frame(height: 620)
        .mask(LinearGradient(colors: [.white, .white, .clear], startPoint: .top, endPoint: .bottom))
        .frame(maxHeight: .infinity, alignment: .top)
        .ignoresSafeArea().allowsHitTesting(false)
        .animation(reduced || preview != nil ? nil : .spring(response: 0.61, dampingFraction: 0.89), value: preview == nil)
        .animation(reduced ? nil : .easeInOut(duration: 0.46), value: feed)
    }
}

private struct MoraDiscovery: View {
    var showWave = false
    @EnvironmentObject private var store: NativeShellStore
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Binding var saved: String

    init(showWave: Bool = false, saved: Binding<String>) {
        self.showWave = showWave
        _saved = saved
    }
    @State private var songs: [[String: Any]] = []
    @State private var displayed: MoraFeedRequest?
    private var request: MoraFeedRequest {
        MoraFeedRequest(feed: feed, account: store.catalog.yandexGeneration, seed: seed,
                        offline: store.offline, retry: retry)
    }
    private var loaded: MoraFeed? {
        let desired = request
        return desired == displayed || desired.canKeep(displayed) ? desired.feed : nil
    }
    private struct SongCard: Identifiable {
        let id: String
        let index: Int
        let item: [String: Any]
    }
    private var cards: [SongCard] {
        songs.enumerated().compactMap { index, item in
            guard let id = item["externalId"] as? String else { return nil }
            return SongCard(id: feed.rawValue + "/" + id, index: index, item: item)
        }
    }
    @State private var error: String?
    @State private var retry = 0
    @State private var starting: (token: UUID, feed: MoraFeed, index: Int)?
    @State private var allTracks = false
    @State private var slideDirection: CGFloat = 1
    @State private var cache: [MoraFeed: CachedFeed] = [:]
    @State private var retuneEntry: NativeQueueController.Entry?

    private struct CachedFeed {
        let query: String
        let date: Date
        let items: [[String: Any]]
    }
    private var feed: MoraFeed { MoraFeed.resolve(saved, linked: store.ui.wave.yandex) }
    private var seed: String {
        store.artistStations.first?.artist ?? store.favoriteArtists.first?.name ?? store.recentlyPlayedTracks.first?.artist ?? ""
    }
    private var title: String {
        let artist = loaded == feed ? (displayed?.seed ?? seed) : seed
        return feed == .yandex ? "Для вас в Яндекс Музыке" : artist.isEmpty ? "Новая музыка" : "Больше от \(artist)"
    }
    private var station: NativeWaveSource? {
        if store.offline { return .own }
        return feed == .yandex ? .yandex : nil
    }
    private var current: Bool {
        if let station { return store.ui.wave.active == station }
        let controller = NativeQueueController.shared
        return controller.currentEntry != nil && controller.context.id == "discovery-" + feed.rawValue
    }

    private func select(_ value: MoraFeed) {
        guard value != feed else { return }
        let list = MoraFeed.choices(linked: store.ui.wave.yandex)
        if let old = list.firstIndex(of: feed), let next = list.firstIndex(of: value) {
            slideDirection = old < next ? 1 : -1
        }
        UISelectionFeedbackGenerator().selectionChanged()
        withAnimation(reduced ? nil : .spring(duration: 0.4)) { saved = value.rawValue }
    }

    private func launch() {
        if let station { store.run("wave", ["source":station.rawValue]); return }
        if current { store.togglePlayback(); return }
        guard loaded == feed, !songs.isEmpty else { retry += 1; return }
        play(0)
    }

    private func play(_ index: Int) {
        guard songs.indices.contains(index), loaded == feed,
              starting?.feed != feed || starting?.index != index else { return }
        let batch = songs, key = feed, label = title, token = UUID()
        starting = (token, key, index)
        Task { @MainActor in
            defer { if starting?.token == token { starting = nil } }
            do {
                try await store.playSearchTracks(batch, startIndex: index, defaultProvider: key == .duo ? "youtube" : key.rawValue,
                    context: .init(type: "search", id: "discovery-" + key.rawValue, label: label))
            } catch {
                if starting?.token == token && !NativeShellStore.isCancelled(error) { store.show(error.localizedDescription) }
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if showWave {
                NativeWaveHero(feed: feed, playing: current && store.miniPlaying,
                    busy: starting?.feed == feed || store.ui.wave.loading || (station == nil && !current && loaded != feed),
                    play: launch, select: select)
                if let message = store.ui.wave.error, !message.isEmpty {
                    Text(message).font(.footnote).foregroundStyle(Color.moraTextSecondary)
                }
            } else {
                MoraSwipePicker(choices: MoraFeed.choices(linked: store.ui.wave.yandex).map { ($0.rawValue, $0.title) },
                    selection: Binding(get: { feed.rawValue }, set: { select(MoraFeed(rawValue: $0) ?? .duo) }))
            }
            HStack {
                Text(title).font(.title3.bold()).accessibilityAddTraits(.isHeader)
                Spacer()
                if loaded == feed && error == nil && songs.count > 6 {
                    Button("Показать ещё") { allTracks = true }.font(.footnote).frame(minHeight: 44)
                }
            }
            .frame(minHeight: 44)
            if loaded != feed {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 14) {
                        ForEach(0..<2, id: \.self) { _ in
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .fill(LinearGradient(colors: [feed.colors[0].opacity(0.18), feed.colors[1].opacity(0.08)],
                                                     startPoint: .topLeading, endPoint: .bottomTrailing))
                                .frame(width: 150, height: 150)
                        }
                    }
                    Color.clear.frame(height: 54)
                }
                .frame(maxWidth: .infinity, alignment: .leading).clipped()
                .transition(.opacity)
                .accessibilityElement(children: .ignore).accessibilityLabel("Загружаем подборку")
            } else if let error {
                Text(error).font(.subheadline).foregroundStyle(Color.moraTextSecondary)
                if !store.offline { Button("Повторить") { retry += 1 } }
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(alignment: .top, spacing: 14) {
                        ForEach(cards.prefix(6)) { card in song(card.item, at: card.index, compact: false) }
                    }.scrollTargetLayout()
                }
                .id(feed)
                .scrollTargetBehavior(.viewAligned(limitBehavior: .always))
                .scrollClipDisabled()
                .transition(reduced ? .identity : .asymmetric(
                    insertion: .opacity.combined(with: .offset(x: slideDirection * 24)),
                    removal: .opacity
                ))
            }
        }
        .navigationDestination(isPresented: $allTracks) {
            List {
                ForEach(loaded == feed ? cards : []) { card in
                    song(card.item, at: card.index, compact: true).listRowBackground(Color.clear)
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(Color.moraBackground)
            .navigationTitle("Все треки")
            .navigationBarTitleDisplayMode(.inline)
        }
        .onChange(of: store.homeFilters) { old, new in
            guard feed != .yandex, old.mood != new.mood || old.mode != new.mode || old.diversity != new.diversity else { return }
            // YouTube and SoundCloud use the visible discovery feed as their Wave queue.
            retuneEntry = showWave && station == nil && current && NativeMixHost.shared.active ? NativeQueueController.shared.currentEntry : nil
            cache.removeAll()
            retry += 1
        }
        .task(id: "\(feed.rawValue)-\(store.offline)-\(store.homeFilters.seeds)") {
            guard showWave, feed == .yandex, !store.offline else { return }
            do { try await Task.sleep(nanoseconds: 180_000_000) } catch { return }
            if let id = await NativeQueueController.shared.previewYandexStart(), !Task.isCancelled {
                store.primeYandex([["externalId": id]], tapped: true, probe: false)
            }
        }
        .task(id: request) { [request] in await reload(request) }
    }

    private func song(_ item: [String: Any], at i: Int, compact: Bool) -> some View {
        let title = item["title"] as? String ?? ""
        let artist = item["artist"] as? String ?? ""
        let catalog = item["catalogOrigin"] as? String ?? feed.rawValue
        let layout = compact ? AnyLayout(HStackLayout(spacing: 12)) : AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
        return layout {
            Button { play(i) } label: {
                NativeCover(url: item["coverUrl"] as? String ?? item["cover"] as? String,
                    size: compact ? 56 : 150, radius: compact ? 10 : 18, monogram: title)
            }.buttonStyle(MoraPressStyle()).accessibilityLabel("Слушать " + title)
            VStack(alignment: .leading, spacing: 4) {
                Button { play(i) } label: { Text(title).font(.subheadline.weight(.semibold)).lineLimit(1) }
                    .buttonStyle(.plain)
                if !artist.isEmpty {
                    Button {
                        if let path = MoraFeed.artistPath(item, catalog: catalog) {
                            store.openCatalog(path, title: artist, isArtist: true)
                        } else {
                            store.openArtist(artist, feed: feed)
                        }
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(artist).font(.caption).foregroundStyle(Color.moraTextSecondary).lineLimit(1)
                            MoraOrigin(source: catalog)
                        }.frame(minHeight: 44, alignment: .topLeading)
                    }.buttonStyle(.plain)
                } else { MoraOrigin(source: catalog) }
            }
        }.frame(width: compact ? nil : 150, alignment: .leading)
    }

    @MainActor private func reload(_ target: MoraFeedRequest) async {
        guard !Task.isCancelled, target == request else { return }
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("--native-touch-check") {
            MoraTouchWindow.mark("discoveryLoad")
            apply((1...6).map { ["title": "Fixture \($0)", "artist": "Studio", "externalId": "local-\($0)"] }, for: target)
            return
        }
        #endif
        let key = target.feed
        let filters = store.homeFilters
        var query = target.seed.isEmpty ? "new music" : target.seed
        if key != .yandex { query = filters.searchQuery(query) }
        let encoded = query.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
        error = nil
        if store.offline {
            cache.removeAll()
            songs = []
            error = "Подборки появятся, когда вернётся сеть."
            displayed = target
            return
        }
        if let entry = cache[key], entry.query == query, Date().timeIntervalSince(entry.date) < 120 {
            apply(entry.items, for: target)
            return
        }
        let keepVisible = target.canKeep(displayed) && !songs.isEmpty
        if !keepVisible { displayed = nil; songs = [] }
        var batches: [String: [[String: Any]]] = [:]
        var failure: String?
        do {
            try await Task.sleep(for: .milliseconds(220))
            for catalog in key.catalogs {
                try Task.checkCancellation()
                do {
                    if catalog == "yandex" {
                        guard store.ui.wave.yandex, let client = store.catalog.yandex else { throw URLError(.userAuthenticationRequired) }
                        batches[catalog] = try await client.homeTracks()
                    } else {
                        let result = try await NativeServerApp.request("GET", "/api/search/\(catalog)?q=\(encoded)", timeout: 15)
                        batches[catalog] = result["items"] as? [[String: Any]]
                    }
                } catch { failure = error.localizedDescription }
            }
        } catch { failure = error.localizedDescription }
        guard !Task.isCancelled, request == target else { return }
        let combined = key.combine(batches)
        if key == .yandex { store.primeYandex(combined) }
        let items = key == .yandex ? combined : NativeWaveState.ranked(combined, filters: filters, library: store.byId)
        if items.isEmpty {
            if keepVisible {
                retuneEntry = nil
                store.show(failure ?? "Подборку не удалось обновить")
                return
            }
            error = failure ?? "Сейчас нет доступных треков."
        } else if key != .yandex {
            cache[key] = CachedFeed(query: query, date: Date(), items: items)
        }
        apply(items, for: target)
        guard let entry = retuneEntry else { return }
        retuneEntry = nil
        let queue = NativeQueueController.shared
        guard current, queue.currentEntry == entry, key != .yandex else { return }
        let provider = key == .duo ? "youtube" : key.rawValue
        let picks = items.filter { item in
            let id = item["libraryTrackId"] as? String ??
                store.localCatalogTrack(provider: provider, externalId: item["externalId"] as? String ?? "")?.trackId
            return id != entry.trackId
        }
        do {
            try await store.playSearchTracks(picks, startIndex: 0, defaultProvider: provider, context: queue.context, replacing: entry)
        } catch {
            if !Task.isCancelled, queue.currentEntry == entry { store.show(error.localizedDescription) }
        }
    }

    private func apply(_ items: [[String: Any]], for target: MoraFeedRequest) {
        let keeping = target.canKeep(displayed)
        if keeping, NSArray(array: songs).isEqual(to: items) {
            if displayed != target { displayed = target }
            return
        }
        withAnimation(reduced || keeping ? nil : .spring(response: 0.4, dampingFraction: 0.83)) {
            songs = items
            displayed = target
        }
    }
}

struct MoraMasthead: View {
    @EnvironmentObject private var store: NativeShellStore
    var create: (() -> Void)? = nil
    var settings = false

    var body: some View {
            HStack {
                Button { store.go("/more") } label: {
                    Image(systemName: "person.fill")
                        .foregroundStyle(Color.black.opacity(0.82))
                        .frame(width: 36, height: 36)
                        .background(LinearGradient(colors: [Color.white, Color(red: 0.72, green: 0.81, blue: 1)], startPoint: .top, endPoint: .bottom), in: Circle())
                        .frame(width: 44, height: 44)
                }.accessibilityLabel("Профиль")
                Spacer()
                HStack(spacing: 8) {
                    Path { p in
                        p.move(to: CGPoint(x: 2, y: 17))
                        p.addLine(to: CGPoint(x: 2, y: 7))
                        p.addCurve(to: CGPoint(x: 12, y: 7), control1: CGPoint(x: 2, y: 0), control2: CGPoint(x: 12, y: 0))
                        p.addLine(to: CGPoint(x: 12, y: 14))
                        p.addCurve(to: CGPoint(x: 18, y: 14), control1: CGPoint(x: 12, y: 19), control2: CGPoint(x: 18, y: 19))
                        p.addCurve(to: CGPoint(x: 26, y: 11), control1: CGPoint(x: 18, y: 4), control2: CGPoint(x: 26, y: 4))
                        p.addLine(to: CGPoint(x: 26, y: 16))
                    }.stroke(style: StrokeStyle(lineWidth: 4.7, lineCap: .round)).frame(width: 28, height: 20)
                    Text("MORA").font(.subheadline.bold()).tracking(1.6)
                }.opacity(0.76)
                Spacer()
                Button { if let create { create() } else { store.select(settings ? .home : .settings) } } label: {
                    Image(systemName: settings ? "house" : create == nil ? "slider.horizontal.3" : "plus").frame(width: 44, height: 44).background(.thinMaterial, in: Circle())
                }.accessibilityLabel(settings ? "Главная" : create == nil ? "Настройки" : "Новый плейлист")
            }
            .buttonStyle(MoraPressStyle(scale: 0.92))
            .foregroundStyle(Color.moraTextPrimary)
    }
}

struct MoraPageTitle: View {
    let title: String
    var create: (() -> Void)? = nil
    var isSettings = false

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            MoraMasthead(create: create, settings: isSettings)
            Text(title).font(.largeTitle.weight(.semibold)).tracking(-1.25)
                .foregroundStyle(Color.moraTextPrimary).accessibilityAddTraits(.isHeader)
        }
        .padding(.top, 12)
        .listRowBackground(Color.clear).listRowSeparator(.hidden)
    }
}

private struct MoraWaveContext: View {
    @EnvironmentObject private var store: NativeShellStore
    @Environment(\.accessibilityReduceMotion) private var reduced
    let feed: MoraFeed

    var body: some View {
        let basis = store.homeBasis
        let source = basis?.source ?? (feed == .yandex ? "yandex" : store.offline ? "own" : "online")
        let labels = store.wave.labels(store.homeFilters, yandex: source == "yandex")
        HStack(spacing: 8) {
            if let basis {
                chip(basis.title, caption: basis.track ? "Волна по треку" : "Волна по артисту",
                     symbol: basis.track ? "music.note" : "waveform", source: source, seed: true)
            }
            if !labels.isEmpty {
                let showNames = basis == nil && !labels.contains("Фильтр")
                chip(showNames ? labels.joined(separator: " · ") : "Фильтры  \(labels.count)",
                     caption: nil, symbol: nil, source: source, seed: false)
            }
        }
        .disabled(store.waveResetBusy || store.ui.wave.loading)
        .animation(reduced ? nil : .spring(duration: 0.4), value: basis)
        .animation(reduced ? nil : .spring(duration: 0.4), value: labels)
    }

    private func chip(_ title: String, caption: String?, symbol: String?, source: String, seed: Bool) -> some View {
        HStack(spacing: 0) {
            Button {
                store.waveSource = NativeWaveSource(rawValue: source)
                store.go("/wave")
            } label: {
                HStack(spacing: 8) {
                    if let symbol { Image(systemName: symbol).foregroundStyle(feed.colors[0]) }
                    VStack(alignment: .leading, spacing: 1) {
                        if let caption { Text(caption).font(.caption2).foregroundStyle(.secondary) }
                        Text(title).font(.subheadline.weight(.semibold))
                    }.lineLimit(1).minimumScaleFactor(0.82)
                }.padding(.leading, 14).frame(minHeight: 44).contentShape(Rectangle())
            }
            Button { store.resetWave(source, basis: seed, filters: !seed) } label: {
                Image(systemName: "xmark").font(.caption.weight(.medium)).frame(width: 44, height: 44).contentShape(Rectangle())
            }.accessibilityLabel(seed ? "Снять привязку волны" : "Сбросить фильтры")
        }
        .buttonStyle(MoraPressStyle()).foregroundStyle(Color.moraTextPrimary)
        .background(Color.primary.opacity(0.12), in: Capsule())
        .transition(.scale(scale: 0.94).combined(with: .opacity))
    }
}

private struct MoraCatalogRail: View {
    let feed: MoraFeed
    let block: NativeLayoutBlock
    let font: Font
    @EnvironmentObject private var store: NativeShellStore
    @State private var items: [[String: Any]]?
    @State private var attempt = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(block.title).font(font).accessibilityAddTraits(.isHeader)
                Spacer()
                MoraOrigin(source: feed.catalogs[0])
            }
            if let items {
                if items.isEmpty {
                    Button("Не удалось загрузить. Повторить") { attempt += 1 }
                        .font(.subheadline).frame(minHeight: 44)
                } else {
                    ScrollView(.horizontal, showsIndicators: false) {
                        LazyHStack(alignment: .top, spacing: 14) {
                            ForEach(items.indices, id: \.self) { i in card(items, i) }
                        }.scrollTargetLayout()
                    }
                    .scrollTargetBehavior(.viewAligned(limitBehavior: .always))
                    .scrollClipDisabled()
                }
            } else {
                ProgressView().frame(maxWidth: .infinity, minHeight: 196)
            }
        }
        .task(id: attempt, priority: .background) {
            if items?.isEmpty == true { items = nil }
            let releases = block == .releases
            do {
                try await Task.sleep(for: .milliseconds(500))
                let rows: [[String: Any]]?
                switch feed {
                case .yandex: rows = try await store.catalog.yandex?.discovery(releases: releases)
                case .duo: rows = try await store.catalog.publicCatalog?.discovery(releases: releases)
                case .soundcloud: rows = try await store.catalog.soundcloud?.discovery(releases: releases)
                }
                if !Task.isCancelled, items == nil || rows?.isEmpty == false { items = rows ?? [] }
            } catch {
                if !Task.isCancelled && items == nil { items = [] }
            }
        }
    }

    private func card(_ rows: [[String: Any]], _ i: Int) -> some View {
        let item = rows[i]
        let title = item["title"] as? String ?? ""
        let artists = item["artists"] as? [[String: Any]] ?? []
        let artist = item["artist"] as? String ?? artists.compactMap { $0["name"] as? String }.joined(separator: ", ")
        let cover = item["coverUrl"] as? String ?? item["imageUrl"] as? String ?? item["thumbnail"] as? String
        let album = block == .releases && feed != .soundcloud
        return Button {
            if album, let id = item["id"] as? String {
                let prefix = feed == .yandex ? "/catalog/album/" : "/public/album/"
                store.openCatalog(prefix + id, title: title, detail: artist, cover: cover)
            } else {
                Task { @MainActor in
                    do {
                        try await store.playSearchTracks(rows, startIndex: i, defaultProvider: feed == .duo ? "youtube" : feed.rawValue,
                            context: .init(type: "search", id: block.rawValue + "-" + feed.rawValue, label: block.title + " · " + feed.title))
                    } catch { store.show(error.localizedDescription) }
                }
            }
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                NativeCover(url: cover, size: 150, radius: 18, monogram: title)
                Text(block == .charts ? "\(i + 1). \(title)" : title).font(.subheadline.weight(.semibold)).lineLimit(1)
                Text(artist).font(.caption).foregroundStyle(Color.moraTextSecondary).lineLimit(1)
            }.frame(width: 150, alignment: .leading)
        }
        .buttonStyle(MoraPressStyle())
        .accessibilityHint(album ? "Открыть альбом" : "Слушать")
    }
}

private enum MoraHomeSpace: Hashable { case viewport }

struct NativeHomeView: View {
    private enum ScrollTarget: Hashable { case top }
    @State private var dockScroll = MoraDockScroll()
    @State private var topFade: CGFloat = 0
    @AppStorage("mora.discovery.source") private var savedCatalog = "duo"
    private var feed: MoraFeed { MoraFeed.resolve(savedCatalog, linked: store.ui.wave.yandex) }
    @EnvironmentObject private var store: NativeShellStore
    @ObservedObject private var themeManager = MoraThemeManager.shared
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var greetingText = NativeText.greeting(hour: Calendar.current.component(.hour, from: .now))
    private var appearance: NativeScreenAppearance { themeManager.appearance[.home] }
    private var accent: Color { appearance.accent.color(light: themeManager.theme == .light) }

    private func titleFont(_ style: Font.TextStyle) -> Font {
        .system(style, design: appearance.font.design).bold()
    }

    private static func encoded(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")) ?? value
    }

    private func refreshHeaderClock() {
        let now = Date()
        greetingText = NativeText.greeting(hour: Calendar.current.component(.hour, from: now))
    }

    var body: some View {
        ScrollViewReader { reader in
            homeContent(reader)
        }
    }

    private func homeContent(_ reader: ScrollViewProxy) -> some View {
        VStack(spacing: 0) {
            MoraMasthead()
                .padding(.horizontal, 22)
                .padding(.top, 16)
                .padding(.bottom, 8)
            ScrollView {
                VStack(alignment: .leading, spacing: 26) {
                    let blocks = appearance.visible.filter(isAvailable)
                    if !blocks.contains(.greeting) { MoraWaveContext(feed: feed) }
                    if !blocks.contains(.wave) { MoraDiscovery(saved: $savedCatalog) }
                    if blocks.isEmpty {
                        if store.ui.loaded {
                            Button("Настроить главную") { store.go("/settings") }
                                .frame(minHeight: 44)
                                .foregroundStyle(accent)
                        }
                    } else {
                        ForEach(blocks, id: \.rawValue) { block in
                            homeBlock(block)
                        }
                    }
                }
                .animation(reduceMotion ? nil : .easeOut(duration: 0.25), value: store.library.isEmpty)
                .animation(reduceMotion ? nil : .easeOut(duration: 0.25), value: store.ui.loaded)
                .padding(.horizontal, 22)
                .padding(.top, 12)
                .padding(.bottom, 16)
                .background {
                    GeometryReader { proxy in
                        let y = proxy.frame(in: .scrollView(axis: .vertical)).minY
                        Color.clear.preference(key: MoraHomeGlowKey.self, value: .init(scroll: min(420, max(0, -y))))
                    }
                }
                .onGeometryChange(for: CGFloat.self) { proxy in
                    let frame = proxy.frame(in: .scrollView(axis: .vertical))
                    let height = proxy.bounds(of: .scrollView(axis: .vertical))?.height ?? 0
                    return max(0, min(-frame.minY, frame.height - height))
                } action: { offset in
                    #if DEBUG && targetEnvironment(simulator)
                    if topFade > 0.5 && offset <= 0.5 { MoraTouchWindow.mark("homeTop") }
                    if topFade == 0 && offset > 0.5 { MoraTouchWindow.mark("homeMoved") }
                    #endif
                    topFade = min(offset, 32)
                    let wasCompact = dockScroll.compact
                    dockScroll.update(offset)
                    if wasCompact != dockScroll.compact {
                        #if DEBUG && targetEnvironment(simulator)
                        MoraTouchWindow.mark(dockScroll.compact ? "homeCompact" : "homeRegular")
                        #endif
                        store.homeScrolled = dockScroll.compact
                    }
                }
                // Align the padded feed below the fixed masthead, independent of
                // the first enabled block, horizontal rails and device safe areas.
                .id(ScrollTarget.top)
            }
            .coordinateSpace(name: MoraHomeSpace.viewport)
            .onReceive(store.homeScrollToTop) { _ in
                withAnimation(reduceMotion ? nil : .smooth(duration: 0.34)) {
                    reader.scrollTo(ScrollTarget.top, anchor: .top)
                }
            }
            .scrollClipDisabled()
            .mask {
                // At rest only the gap below the masthead fades. Extend the fade as the feed scrolls.
                VStack(spacing: 0) {
                    LinearGradient(colors: [.clear, .white.opacity(0.12), .white.opacity(0.5),
                                            .white.opacity(0.88), .white], startPoint: .top, endPoint: .bottom)
                        .frame(height: 20 + topFade)
                    Color.white
                }
                .padding(.top, -8)
                .padding(.bottom, -240)
            }
        }
        .onDisappear {
            store.homeRootPresented = false
            store.homeScrolled = false
            dockScroll = MoraDockScroll()
        }
        // Keep the entire glow in the viewport. Pulling past the top leaves its origin fixed.
        .backgroundPreferenceValue(MoraHomeGlowKey.self) { state in
            let t = min(1.0, Double(state.scroll) / 420.0)
            ZStack(alignment: .top) {
                NativeAmbientGlow(color: store.ambientColor, playing: store.nowPlaying.playing).opacity(0.22)
                MoraFeedGlow(feed: feed, preview: state.preview).opacity(0.08)
            }
            .drawingGroup()
            .frame(height: 660)
            .offset(y: -min(state.scroll, 420))
            .opacity(1 - t * t * (3 - 2 * t))
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .ignoresSafeArea(edges: .top)
            .allowsHitTesting(false)
        }
        .background(Color.moraBackground.ignoresSafeArea())
        .onChange(of: feed, initial: true) { _, _ in store.prefetchArtistPhotosIfNeeded() }
        .onChange(of: store.offline) { _, _ in store.prefetchArtistPhotosIfNeeded() }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.7), value: store.ambientColor)
        .task(id: store.ui.loaded) { if store.ui.loaded { await store.refreshWaveFilters() } }
        .overlay(alignment: .bottom) {
            if store.canUndoWave {
                Button { store.undoWaveReset() } label: {
                    HStack { Text("Волна обновлена"); Spacer(); Text("Отменить").bold() }
                        .padding(.horizontal, 18).frame(height: 50).background(.regularMaterial, in: Capsule())
                }.buttonStyle(MoraPressStyle()).padding(.horizontal, 18).padding(.bottom, 8)
            }
        }
        .onAppear {
            store.homeRootPresented = true
            refreshHeaderClock()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in refreshHeaderClock() }
        .toolbar(.hidden, for: .navigationBar)
    }

    private func isAvailable(_ block: NativeLayoutBlock) -> Bool {
        switch block {
        case .stations: return !store.artistStations.isEmpty
        case .history: return !store.recentlyPlayedTracks.isEmpty
        case .importHint: return store.ui.loaded && store.library.isEmpty
        case .recent: return !store.library.isEmpty
        case .artists: return !store.favoriteArtists.isEmpty
        case .liked: return !store.liked.isEmpty
        case .playlists: return !store.playlists.isEmpty
        case .releases, .charts: return store.ui.loaded && !store.offline
        default: return true
        }
    }

    @ViewBuilder private func homeBlock(_ block: NativeLayoutBlock) -> some View {
        switch block {
        case .greeting: header
        case .wave:
            MoraDiscovery(showWave: true, saved: $savedCatalog)
        case .yearReview: yearReview
        case .stations: stations
        case .quickLinks: tiles
        case .history: recentlyPlayed
        case .importHint: importHint
        case .recent: rail("Недавно добавленные", Array(store.library.prefix(16)), type: "library", all: "/library/tracks")
        case .artists: artistRail
        case .liked: rail("Любимое", Array(store.liked.prefix(16)), type: "liked", all: "/liked")
        case .playlists: playlists
        case .releases, .charts:
            MoraCatalogRail(feed: feed, block: block, font: titleFont(.title3))
                .id("\(block.rawValue)-\(feed.rawValue)-\(feed == .yandex ? store.catalog.yandexGeneration : 0)")
        default: EmptyView()
        }
    }

    private var yearReview: some View {
        Button { store.go("/year-in-review") } label: {
            HStack(spacing: 14) {
                Image(systemName: "record.circle").font(.title2).foregroundStyle(accent)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Итоги года").font(.system(.headline, design: appearance.font.design))
                    Text("Ваше время, любимые треки и артисты")
                        .font(.subheadline).foregroundStyle(Color.moraTextSecondary)
                }
                Spacer()
                Image(systemName: "arrow.up.right").font(.subheadline).foregroundStyle(accent)
            }
            .padding(16)
            .foregroundStyle(Color.moraTextPrimary)
            .background(accent.opacity(0.09), in: RoundedRectangle(cornerRadius: 18))
        }
        .buttonStyle(.plain)
    }

    private var importHint: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Добавьте свою музыку").font(titleFont(.title3))
            Text("Импортируйте файлы или плейлист, либо найдите музыку в поиске.").foregroundStyle(Color.moraTextSecondary)
            Button("Импорт") { store.go("/import") }
                .buttonStyle(.borderedProminent)
                .tint(accent)
                .foregroundStyle(appearance.accent == .theme ? Color.moraOnMint : themeManager.theme == .light ? .white : .black)
                .frame(minHeight: 44)
        }
        .padding(18).frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.moraSurface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).stroke(Color.moraBorder, lineWidth: 1))
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(greetingText).font(.system(.title3, design: appearance.font.design, weight: .medium))
            MoraWaveContext(feed: feed)
        }.foregroundStyle(Color.moraTextPrimary)
    }

    @ViewBuilder private var stations: some View {
        let items = store.artistStations
        let selectedSource = store.offline ? "own" : feed == .yandex ? "yandex" : "online"
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
                Text("Станции для вас").font(titleFont(.title2)).accessibilityAddTraits(.isHeader)
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(alignment: .top, spacing: 14) {
                        ForEach(items) { station in
                            let portrait = store.portrait(station.artist, feed: feed)
                            Button {
                                if feed == .soundcloud && !store.offline {
                                    store.openArtist(station.artist, feed: feed)
                                } else {
                                    store.run("artistRadio", ["artist": station.artist, "source": selectedSource])
                                }
                            } label: {
                                VStack(alignment: .leading, spacing: 8) {
                                    ZStack {
                                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                                            .fill(LinearGradient(colors: [Color.moraSurfaceElevated, Color.moraBackground], startPoint: .topLeading, endPoint: .bottomTrailing))
                                        NativeBlurredCover(url: portrait, monogram: station.artist)
                                            .frame(width: 172, height: 172)
                                            .clipped()
                                            .opacity(0.45)
                                        LinearGradient(colors: [.clear, .black.opacity(0.55)], startPoint: .top, endPoint: .bottom)
                                        NativeCover(url: portrait, size: 106, radius: 53, monogram: station.artist)
                                            .overlay(Circle().stroke(Color.moraMint.opacity(0.45), lineWidth: 1.5))
                                            .shadow(color: .black.opacity(0.45), radius: 10, y: 5)
                                            .offset(y: -6)
                                        VStack {
                                            Spacer()
                                            HStack(spacing: 4) {
                                                Image(systemName: "waveform").font(.caption2.bold()).foregroundStyle(Color.moraMint)
                                                Text("РАДИО").font(.caption2.weight(.bold)).tracking(0.6)
                                            }
                                            .foregroundStyle(.white)
                                            .padding(.horizontal, 9)
                                            .padding(.vertical, 4)
                                            .background(.ultraThinMaterial, in: Capsule())
                                            .overlay(Capsule().stroke(Color.white.opacity(0.16), lineWidth: 0.75))
                                        }
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .padding(10)
                                    }
                                    .frame(width: 172, height: 172)
                                    .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                                    .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(Color.white.opacity(0.1), lineWidth: 1))
                                    Text(feed == .soundcloud ? station.artist : station.artist + " и похожие").font(.subheadline.weight(.semibold)).lineLimit(2)
                                    MoraOrigin(source: feed == .duo ? "ytmusic" : feed.rawValue)
                                }
                                .frame(width: 172, alignment: .leading)
                            }
                            .buttonStyle(MoraPressStyle())
                            .disabled(store.offline || store.ui.wave.loading)
                            .accessibilityElement(children: .combine)
                            .accessibilityHint(store.offline ? "Для станции нужен интернет" : feed == .soundcloud ? "Открыть профиль SoundCloud" : "Слушать артиста и похожую музыку")
                        }
                    }.scrollTargetLayout()
                }
                .scrollTargetBehavior(.viewAligned(limitBehavior: .always))
                .scrollClipDisabled()
            }
        }
    }

    private var tiles: some View {
        let offlineCount = store.offlineTrackCount
        let items: [(String, String, String, Bool, String?)] = [
            ("/liked", "Любимое", "heart.fill", false, store.liked.isEmpty ? nil : NativeText.tracks(store.liked.count)),
            ("/downloads", "Загрузки", "arrow.down.circle.fill", false, offlineCount > 0 ? NativeText.tracks(offlineCount) : nil),
            ("/history", "История", "clock.arrow.circlepath", true, nil),
            ("/import", "Импорт", "square.and.arrow.down.fill", true, nil)]
        return LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
            ForEach(items, id: \.0) { item in
                let tint = item.3 ? Color.moraGold : accent
                Button { store.go(item.0) } label: {
                    HStack(spacing: 12) {
                        Image(systemName: item.2).font(.title3).foregroundStyle(tint).frame(width: 26)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(item.1).font(.subheadline.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.8)
                            if let detail = item.4 { Text(detail).font(.caption).foregroundStyle(Color.moraTextSecondary).lineLimit(1) }
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 12)
                    .frame(maxWidth: .infinity, minHeight: 62, alignment: .leading)
                    .background(LinearGradient(colors: [tint.opacity(0.13), Color.primary.opacity(0.035)], startPoint: .topLeading, endPoint: .bottomTrailing), in: RoundedRectangle(cornerRadius: 19, style: .continuous))
                    .contentShape(Rectangle())
                }
                .buttonStyle(MoraPressStyle())
                .accessibilityElement(children: .combine)
            }
        }
    }

    @ViewBuilder private var recentlyPlayed: some View {
        let tracks = store.recentlyPlayedTracks
        if !tracks.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("Недавно слушали").font(titleFont(.title3)).accessibilityAddTraits(.isHeader)
                    Spacer()
                    if tracks.count > 6 {
                        Button { store.go("/history") } label: {
                            HStack(spacing: 4) { Text("Показать ещё"); Image(systemName: "chevron.forward").font(.caption.weight(.bold)) }
                                .font(.subheadline.weight(.medium)).foregroundStyle(Color.moraMint).frame(minHeight: 44)
                        }
                        .buttonStyle(MoraPressStyle())
                        .accessibilityLabel("Вся история")
                    }
                }
                LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
                    ForEach(Array(tracks.prefix(6).enumerated()), id: \.element.id) { index, track in
                        let active = store.isCurrentTrack(track.id)
                        Button { store.play(tracks, at: index, type: "history", label: "Недавно слушали") } label: {
                            HStack(spacing: 10) {
                                NativeCover(url: track.cover, size: 44, radius: 8, monogram: track.title)
                                    .overlay {
                                        if active {
                                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                                .fill(Color.black.opacity(0.45))
                                                .overlay { NativePlayingIndicator(playing: store.miniPlaying) }
                                        }
                                    }
                                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 0.75))
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(track.title)
                                        .font(.footnote.weight(.semibold))
                                        .foregroundStyle(active ? Color.moraMint : .white)
                                        .lineLimit(1)
                                    MoraOrigin(source: track.provider)
                                    Text(track.artist)
                                        .font(.caption2)
                                        .foregroundStyle(.white.opacity(0.55))
                                        .lineLimit(1)
                                }
                                Spacer(minLength: 0)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 7)
                            .frame(maxWidth: .infinity, minHeight: 58, alignment: .leading)
                            .background(Color.moraSurface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 0.75))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(MoraPressStyle())
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel("\(track.title), \(track.artist)\(active ? (store.miniPlaying ? ", сейчас играет" : ", на паузе") : "")")
                        .accessibilityHint("Играть")
                        .contextMenu { NativeTrackActions(track: track, play: { store.play(tracks, at: index, type: "history", label: "Недавно слушали") }) }
                    }
                }
            }
        }
    }

    @ViewBuilder private var artistRail: some View {
        let artists = store.favoriteArtists
        if !artists.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("Ваши исполнители").font(titleFont(.title3)).accessibilityAddTraits(.isHeader)
                    Spacer()
                    if artists.count > 6 {
                        Button { store.go("/library/artists") } label: {
                            HStack(spacing: 4) { Text("Показать ещё"); Image(systemName: "chevron.forward").font(.caption.weight(.bold)) }
                                .font(.subheadline.weight(.medium)).foregroundStyle(Color.moraMint).frame(minHeight: 44)
                        }
                        .buttonStyle(MoraPressStyle())
                        .accessibilityLabel("Все исполнители")
                    }
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(alignment: .top, spacing: 16) {
                        ForEach(artists.prefix(6), id: \.name) { item in
                            Button { store.openArtist(item.name, feed: feed) } label: {
                                VStack(spacing: 8) {
                                    NativeCover(url: store.portrait(item.name), size: 92, radius: 46, monogram: item.name)
                                        .overlay(Circle().stroke(Color.white.opacity(0.14), lineWidth: 1))
                                        .shadow(color: .black.opacity(0.3), radius: 8, y: 4)
                                    Text(item.name)
                                        .font(.footnote.weight(.semibold))
                                        .lineLimit(1)
                                        .frame(width: 92)
                                }
                            }
                            .buttonStyle(MoraPressStyle())
                        }
                    }.scrollTargetLayout()
                }
                .scrollTargetBehavior(.viewAligned(limitBehavior: .always))
                .scrollClipDisabled()
            }
        }
    }

    @ViewBuilder private func rail(_ title: String, _ tracks: [NativeTrack], type: String, all: String) -> some View {
        if !tracks.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(title).font(titleFont(.title3)).accessibilityAddTraits(.isHeader)
                    Spacer()
                    if tracks.count > 6 {
                        Button { store.go(all) } label: {
                            HStack(spacing: 4) { Text("Показать ещё"); Image(systemName: "chevron.forward").font(.caption.weight(.bold)) }
                                .font(.subheadline.weight(.medium)).foregroundStyle(Color.moraMint).frame(minHeight: 44)
                        }
                        .buttonStyle(MoraPressStyle())
                        .accessibilityLabel("Показать все: " + title)
                    }
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(alignment: .top, spacing: 14) {
                        ForEach(Array(tracks.prefix(6).enumerated()), id: \.element.id) { i, t in
                            Button { store.play(tracks, at: i, type: type, label: title) } label: {
                                VStack(alignment: .leading, spacing: 6) {
                                    NativeCover(url: t.cover, size: 152, radius: 12, monogram: t.title)
                                        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Color.white.opacity(0.09), lineWidth: 0.75))
                                        .shadow(color: .black.opacity(0.32), radius: 8, y: 4)
                                    Text(t.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                                    Text(t.artist).font(.caption).foregroundStyle(Color.moraTextSecondary).lineLimit(1)
                                    MoraOrigin(source: t.provider)
                                }
                                .frame(width: 152, alignment: .leading)
                            }
                            .buttonStyle(MoraPressStyle())
                            .accessibilityElement(children: .combine)
                            .accessibilityHint("Играть")
                            .contextMenu { NativeTrackActions(track: t, play: { store.play(tracks, at: i, type: type, label: title) }) }
                        }
                    }.scrollTargetLayout()
                }
                .scrollTargetBehavior(.viewAligned(limitBehavior: .always))
                .scrollClipDisabled()
            }
        }
    }

    private var playlists: some View { MoraPlaylistRail(headingFont: titleFont(.title3)) }
}

private struct MoraPlaylistRail: View {
    var headingFont: Font = .title3.weight(.semibold)
    @EnvironmentObject private var store: NativeShellStore
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Плейлисты").font(headingFont).accessibilityAddTraits(.isHeader)
                Spacer()
                if store.playlists.count > 6 {
                    Button { store.go("/library/playlists") } label: {
                        HStack(spacing: 4) { Text("Показать ещё"); Image(systemName: "chevron.forward").font(.caption.weight(.bold)) }
                            .font(.subheadline.weight(.medium)).foregroundStyle(Color.moraTextSecondary).frame(minHeight: 44)
                    }
                    .buttonStyle(MoraPressStyle())
                    .accessibilityLabel("Все плейлисты")
                }
            }
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(alignment: .top, spacing: 14) {
                    ForEach(store.playlists.prefix(6)) { p in
                        Button { store.go("/playlist/\(p.id)") } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                NativeCollageCover(urls: store.playlistCovers(for: p.id), size: 152, radius: 12, monogram: p.name)
                                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Color.white.opacity(0.09), lineWidth: 0.75))
                                    .shadow(color: .black.opacity(0.32), radius: 8, y: 4)
                                Text(p.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                                Text(NativeText.tracks(p.count)).font(.caption).foregroundStyle(Color.moraTextSecondary)
                                let origins = Set((store.librarySnapshot?.entries[p.id] ?? []).compactMap { store.byId[$0.trackId]?.provider })
                                MoraOrigin(source: origins.count > 1 ? "mixed" : origins.first ?? "Медиатека")
                            }
                            .frame(width: 152, alignment: .leading)
                        }
                        .buttonStyle(MoraPressStyle())
                        .accessibilityElement(children: .combine)
                    }
                }.scrollTargetLayout()
            }
            .scrollTargetBehavior(.viewAligned(limitBehavior: .always))
            .scrollClipDisabled()
        }
    }
}

extension MoraFeed {
    var title: String {
        switch self {
        case .duo: return "YouTube + YouTube Music"
        case .soundcloud: return "SoundCloud"
        case .yandex: return "Яндекс Музыка"
        }
    }
    private var palette: [(Double, Double, Double)] {
        switch self {
        case .duo: return [(0.99, 0.53, 0.64), (0.41, 0.68, 1)]
        case .soundcloud: return [(1, 0.43, 0.12), (0.98, 0.23, 0.48)]
        case .yandex: return [(1, 0.83, 0.16), (0.98, 0.38, 0.17)]
        }
    }

    var colors: [Color] { blend(nil) }
    func blend(_ swipe: MoraFeedSwipe?) -> [Color] {
        let amount = swipe?.progress ?? 0
        let destination = swipe?.target ?? self
        return zip(palette, destination.palette).map { a, b in
            Color(red: a.0 + (b.0 - a.0) * amount,
                  green: a.1 + (b.1 - a.1) * amount,
                  blue: a.2 + (b.2 - a.2) * amount)
        }
    }
    var symbol: String {
        switch self {
        case .duo: return "play.rectangle.fill"
        case .soundcloud: return "cloud.fill"
        case .yandex: return "waveform"
        }
    }
}

/// A fixed character grid keeps the scene independent of device scale.
private struct MoraTide: View {
    let feed: MoraFeed
    let playing: Bool
    @Environment(\.accessibilityReduceMotion) private var reduced
    let active: Bool
    @State private var visible = true
    @State private var mounted = false
    @State private var foreground = false
    @Environment(\.scenePhase) private var scenePhase
    @State private var phase = MoraTidePhase()
    static let skyRows = 12
    static let sceneRows = 46

    private static let font = CTFontCreateWithName("Menlo-Bold" as CFString, 18, nil)
    private static let glyphs: [CGGlyph] = {
        let codes = Array(" .:~+*x=%#@".utf16)
        var result = [CGGlyph](repeating: 0, count: codes.count)
        CTFontGetGlyphsForCharacters(font, codes, &result, codes.count)
        return result
    }()

    private var palette: [Int] {
        switch feed {
        case .duo: return [0x342241, 0x69325b, 0xae4667, 0xf96a70, 0xff9985, 0xffd2b8, 0xfff5dc]
        case .soundcloud: return [0x1e254a, 0x463c88, 0x765edf, 0xad87fe, 0xd59aff, 0xf8caff, 0xfffaff]
        case .yandex: return [0x262143, 0x603052, 0xb43c47, 0xff5a2c, 0xff902d, 0xffd060, 0xfff5bf]
        }
    }

    private static func noise(_ seed: Int) -> Double {
        let n = sin(Double(seed) * 12.9898) * 44231
        return n - floor(n)
    }

    private static let cellNoise: [Double] = (0..<99).flatMap { column in
        (-skyRows..<sceneRows).map { row in noise(column + row * 109) }
    }

    // Fixed silhouettes and distances are identical for every frame. The
    // three scenes share the same radial lookup, mirrored about their sun.
    private static let terrain: [(Double, Double, Double)] = (0..<99).map { column in
        let i = Double(column)
        let edge = abs(i - 49) / 49
        let ridge = 30 - 12 * edge * edge + 2 * sin(i * 0.14) + 1.2 * cos(i * 0.28) + Self.noise(column) * 1.6
        let cliff = 34 - 11 * edge * edge * edge + 2 * sin(i * 0.19 + 2) + Self.noise(column)
        let city = 31 - floor(Self.noise(column / 4) * 12) * (edge + 0.54)
        return (ridge, cliff, city)
    }
    private static let distances: [Double] = (0..<99).flatMap { dx in
        (-skyRows..<31).map { row in hypot(Double(dx), (Double(row) - 18) * 1.5) }
    }

    #if DEBUG && targetEnvironment(simulator)
    private final class FramePair {
        var first: [[CGGlyph]]?
        var moved = false
        @MainActor func record(_ glyphs: [[CGGlyph]]) {
            guard MoraTouchWindow.sampling, !moved else { return }
            if let first {
                guard first != glyphs else { return }
                moved = true
                self.first = nil
                MoraTouchWindow.mark("tideMoved")
            } else {
                first = glyphs
                MoraTouchWindow.mark("tideStart")
            }
        }
    }
    @State private var pair = FramePair()
    #endif

    fileprivate func render(_ context: CGContext, size: CGSize, time: Double, individual: Bool = false, live: Bool = false) {
        let colors = palette
        let rowShine = (31..<Self.sceneRows).map { 0.47 * sin(Double($0) * 4 + time * 1.8) }
        var letters = [[CGGlyph]](repeating: [], count: colors.count)
        var points = [[CGPoint]](repeating: [], count: colors.count)
        let center = feed == .yandex ? 50 : feed == .duo ? 59 : 39
        let radius: Double = feed == .yandex ? 18 : 14
        for column in 0..<99 {
            let i = Double(column), x = Double(column - center)
            let (ridge, cliff, city) = Self.terrain[column]
            let columnOffset = abs(column - center) * (Self.skyRows + 31)
            for row in -Self.skyRows..<Self.sceneRows {
                let j = Double(row), n = Self.cellNoise[column * (Self.skyRows + Self.sceneRows) + row + Self.skyRows]
                var glyph = 0, color = 0
                var drift = CGPoint.zero
                if row < 31 {
                    let y = j - 18, distance = Self.distances[columnOffset + row + Self.skyRows]
                    // Let the sky rise beside the greeting, with a different falloff in each column.
                    let height = n > 0.956 ? j + 7 - 3 * cos(i * 0.05) + 1.6 * sin(i * 0.13) : 0
                    if height > 0 && distance > radius + 4 {
                        let phase = n * 8241
                        let pulse = sin(time * 2.4 + phase)
                        glyph = n > 0.992 && pulse > 0.2 ? 4 : 1
                        color = min(6, Int(min(1, height / 7) * (4.1 + 2.1 * pulse)))
                        drift = CGPoint(x: 12 * sin(time * 0.55 + phase), y: 9 * cos(time * 0.7 + phase))
                    }
                    if distance < radius + 9 && n > (distance - radius) / 9 {
                        glyph = 1
                        color = 2
                    }
                    if distance < radius {
                        color = min(6, max(3, 5 - Int(floor(y / 5))))
                        glyph = 8 + Int(n * 3)
                        if sin(i * 0.29 + j * 0.42 - time * 1.8) > 0.84 { glyph = 7 }
                        if feed == .yandex && y > 0 && (row % 3 == 0 || sin(i * 0.3 + j + time * 0.4) > 1.78 - y * 0.08) { glyph = 2 }
                        if feed == .soundcloud && hypot(x - 5, (y + 2) * 1.5) < radius - 1 { glyph = 0 }
                    } else if j > 11 {
                        let cloud = sin(i * 0.1 + j * 1.9 + time * 0.17) + cos(i * 0.22 - j * 0.8 + time * 0.22)
                        if cloud > 1.24 {
                            glyph = cloud > 1.62 ? 7 : 2
                            color = j > 19 ? 3 : 2
                        }
                    }
                    if j >= ridge {
                        glyph = j >= cliff ? 1 : 2 + Int(n * 5)
                        color = j >= cliff ? 0 : j - ridge < 1.6 ? 2 : 1
                    }
                    if feed == .duo && j >= city {
                        glyph = n > 0.52 && column % 4 != 0 ? 8 : 6
                        color = glyph == 8 ? (n > 0.78 ? 5 : 3) : 0
                    }
                    if row == 30 && n > 0.7 { glyph = 7; color = n > 0.85 ? 5 : 3 }
                } else {
                    let z = j - 31
                    let wave = sin(i * 0.23 + j * 7 + time * 0.85) + sin(i * 0.067 - j * 2 + time * 1.1)
                    let light = abs(x + 5 * wave) / (17 - z * 0.54)
                    let shine = 1 - light + 0.32 * wave + rowShine[row - 31] + n * 0.36 - z * 0.028
                    color = min(6, max(0, Int(1.7 + shine * 3.65)))
                    glyph = shine > 0.9 ? 9 : shine > 0.4 ? 7 : shine > 0 ? 5 : wave + n > 1 ? 3 : n > 0.52 ? 1 : 0
                    if feed == .soundcloud && x > 4 { color = max(0, color - 2) }
                }
                guard glyph != 0 else { continue }
                letters[color].append(Self.glyphs[glyph])
                let baseline = (Self.sceneRows - row) * 18 - 15
                points[color].append(CGPoint(x: CGFloat(column * 12) + drift.x, y: CGFloat(baseline) + drift.y))
            }
        }
        // Draw the whole grid in at most seven Core Text calls.
        context.translateBy(x: 0, y: size.height)
        context.scaleBy(x: size.width / 1188, y: -size.height / CGFloat((Self.sceneRows + Self.skyRows) * 18))
        context.textMatrix = .identity
        for (index, rgb) in colors.enumerated() where !letters[index].isEmpty {
            context.setFillColor(red: CGFloat(rgb >> 16) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
                                 blue: CGFloat(rgb & 255) / 255, alpha: 1)
            #if DEBUG && targetEnvironment(simulator)
            if individual {
                for i in letters[index].indices {
                    var glyph = letters[index][i], point = points[index][i]
                    CTFontDrawGlyphs(Self.font, &glyph, &point, 1, context)
                }
                continue
            }
            #endif
            CTFontDrawGlyphs(Self.font, letters[index], points[index], letters[index].count, context)
        }
        #if DEBUG && targetEnvironment(simulator)
        // Only the live Canvas can emit these, after Core Text has drawn the
        // actual nonempty glyph batches. A timer callback alone cannot pass.
        if live, size.width > 0, size.height > 0, letters.contains(where: { !$0.isEmpty }) {
            DispatchQueue.main.async { [pair, letters] in pair.record(letters) }
        }
        #endif
    }

    private func canvas(time: Double, moving: Bool) -> some View {
        #if DEBUG && targetEnvironment(simulator)
        let live = moving && MoraTouchWindow.sampling && !pair.moved
        #else
        let live = false
        #endif
        return Canvas { graphics, size in
            graphics.withCGContext { render($0, size: size, time: time, live: live) }
        }
    }

    var body: some View {
        let rate = MoraTidePhase.rate(playing: playing, active: active && mounted, visible: visible,
                                      foreground: foreground, reduced: reduced)
        // Keep the measured container alive. Re-entering the viewport creates a
        // fresh schedule even if SwiftUI stopped delivering ticks to the old one.
        ZStack {
            if rate > 0 {
                TimelineView(.animation(minimumInterval: playing ? 1.0 / 60.0 : 1.0 / 30.0)) { _ in
                    canvas(time: phase.value(at: ProcessInfo.processInfo.systemUptime), moving: true)
                }
            } else {
                canvas(time: reduced ? 0 : phase.value(at: ProcessInfo.processInfo.systemUptime), moving: false)
            }
        }
        .onChange(of: rate, initial: true) { _, value in
            phase.setSpeed(value, at: ProcessInfo.processInfo.systemUptime)
            #if DEBUG && targetEnvironment(simulator)
            if value == 0 { pair = FramePair() }
            #endif
        }
        .onGeometryChange(for: Bool.self) { proxy in
            MoraTidePhase.intersects(height: proxy.size.height, viewport: proxy.bounds(of: .named(MoraHomeSpace.viewport)))
        } action: { visible = $0 }
        .onAppear {
            mounted = true
            // This app embeds SwiftUI in UIKit. The scene environment may still
            // report inactive on the first layout or when returning from a modal.
            let ready = UIApplication.shared.applicationState == .active
            foreground = ready
            // A rapid disappear/appear can be coalesced into one unchanged rate.
            // Restart the monotonic phase even if onChange receives no edge.
            phase.setSpeed(MoraTidePhase.rate(playing: playing, active: active, visible: visible,
                                               foreground: ready, reduced: reduced),
                           at: ProcessInfo.processInfo.systemUptime)
        }
        .onDisappear {
            mounted = false
            phase.setSpeed(0, at: ProcessInfo.processInfo.systemUptime)
            #if DEBUG && targetEnvironment(simulator)
            pair = FramePair()
            #endif
        }
        .onChange(of: scenePhase) { _, next in
            if next == .active { foreground = true }
            if next == .background { foreground = false }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in foreground = true }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in foreground = false }
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    }
}

#if DEBUG && targetEnvironment(simulator)
@MainActor enum MoraTideRenderCheck {
    // Compare the production draw with one glyph per call on identical,
    // UIKit-oriented RGBA surfaces. Both versions must paint and move.
    private static func pixels(_ tide: MoraTide, time: Double, individual: Bool) -> [UInt8]? {
        let width = 396, height = 348
        guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                      bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue),
              let data = context.data else { return nil }
        let size = CGSize(width: width, height: height)
        context.clear(CGRect(origin: .zero, size: size))
        context.translateBy(x: 0, y: size.height)
        context.scaleBy(x: 1, y: -1)
        tide.render(context, size: size, time: time, individual: individual)
        context.flush()
        let rgba = data.assumingMemoryBound(to: UInt8.self)
        return withExtendedLifetime(context) { (0..<(width * height)).map { rgba[$0 * 4 + 3] } }
    }

    static func run() {
        for feed in MoraFeed.allCases {
            let tide = MoraTide(feed: feed, playing: false, active: true)
            var previous: ([UInt8], [UInt8])?
            for time in [0.0, 1.0] {
                guard let batch = pixels(tide, time: time, individual: false),
                      let single = pixels(tide, time: time, individual: true) else {
                    MoraTouchWindow.mark("tidePixelsError")
                    return
                }
                var painted = 0, common = 0, changed = 0, singleChanged = 0
                for i in batch.indices {
                    if batch[i] > 8 || single[i] > 8 { painted += 1 }
                    if batch[i] > 8 && single[i] > 8 { common += 1 }
                    if let previous {
                        if abs(Int(batch[i]) - Int(previous.0[i])) > 8 { changed += 1 }
                        if abs(Int(single[i]) - Int(previous.1[i])) > 8 { singleChanged += 1 }
                    }
                }
                print("MORA tide \(feed.rawValue) phase=\(time) occupied=\(painted) shared=\(common) changed=\(changed)/\(singleChanged)")
                guard painted > batch.count / 100, common * 10 >= painted * 9,
                      previous == nil || (changed > 100 && singleChanged > 100) else {
                    MoraTouchWindow.mark("tidePixelsError")
                    return
                }
                previous = (batch, single)
            }
        }
        MoraTouchWindow.mark("tidePixelsOK")
    }
}
#endif

// Filtering SwiftUI DragGesture.Value after recognition is too late when the
// hero and its parent scroll view both want the first vertical movement.
@available(iOS 18.0, *)
private struct MoraSourcePan: UIGestureRecognizerRepresentable {
    let update: (CGSize, CGFloat, UIGestureRecognizer.State) -> Void

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return false }
            let delta = pan.translation(in: pan.view)
            let vector = delta == .zero ? pan.velocity(in: pan.view) : delta
            let horizontal = MoraFeedSwipe.horizontal(dx: Double(vector.x), dy: Double(vector.y))
            #if DEBUG && targetEnvironment(simulator)
            MoraTouchWindow.mark(horizontal ? "heroHorizontal" : "heroVertical")
            #endif
            return horizontal
        }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.maximumNumberOfTouches = 1
        pan.delegate = context.coordinator
        return pan
    }

    func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
        let delta = pan.translation(in: pan.view)
        let rate = UIScrollView.DecelerationRate.normal.rawValue
        let projected = delta.x + pan.velocity(in: pan.view).x / 1000 * rate / (1 - rate)
        update(CGSize(width: delta.x, height: delta.y), projected, pan.state)
    }
}

private struct NativeWaveHero: View {
    let feed: MoraFeed
    let playing: Bool
    let busy: Bool
    let play: () -> Void
    let select: (MoraFeed) -> Void
    @EnvironmentObject private var store: NativeShellStore
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.colorScheme) private var skyScheme
    @GestureState private var legacyPreview: MoraFeedSwipe?
    @State private var panPreview: MoraFeedSwipe?
    private var preview: MoraFeedSwipe? { panPreview ?? legacyPreview }
    @State private var heroWidth: CGFloat = 340
    private var displacement: CGFloat {
        CGFloat((preview?.progress ?? 0) * (preview?.direction ?? 0))
    }

    private func swipe(_ drag: DragGesture.Value) -> MoraFeedSwipe? {
        MoraFeedSwipe(from: feed, linked: store.ui.wave.yandex,
            dx: Double(drag.translation.width), dy: Double(drag.translation.height),
            projected: Double(drag.predictedEndTranslation.width), width: Double(heroWidth))
    }

    @ScaledMetric(relativeTo: .largeTitle) private var headingSize: CGFloat = 48
    private var choices: [MoraFeed] { MoraFeed.choices(linked: store.ui.wave.yandex) }
    private func accent(_ option: MoraFeed) -> Color {
        switch option {
        case .duo: return Color(red: 1, green: 0.52, blue: 0.52)
        case .soundcloud: return Color(red: 0.76, green: 0.64, blue: 1)
        case .yandex: return Color(red: 1, green: 0.75, blue: 0.33)
        }
    }
    private var controls: some View {
        HStack(spacing: 14) {
            Button {
                store.waveSource = feed == .yandex ? .yandex : store.offline ? .own : .online
                store.go("/wave")
            } label: {
                Image(systemName: "slider.horizontal.3").font(.body.weight(.medium))
                    .frame(width: 44, height: 44).background(Color.primary.opacity(0.10), in: Circle())
            }
            .accessibilityLabel("Настроить волну").accessibilityIdentifier("wave.settings")
            Button(action: play) {
                Image(systemName: playing ? "pause.fill" : "play.fill")
                    .font(.system(size: 26, weight: .bold)).foregroundStyle(.black)
                    .frame(width: 68, height: 68).background(accent(feed), in: Circle())
                    .contentTransition(.symbolEffect(.replace))
            }
            .buttonStyle(MoraPressStyle(scale: 0.92)).disabled(busy)
            .scaleEffect(busy && !reduced ? 0.93 : 1)
            .opacity(busy ? 0.76 : 1)
            .animation(reduced ? nil : (busy ? .easeInOut(duration: 0.74).repeatForever(autoreverses: true) : .spring(duration: 0.32)), value: busy)
            .accessibilityLabel(busy ? "Подготовка воспроизведения" : playing ? "Пауза" : "Слушать")
        }
    }
    private var sourceMenu: some View {
        Menu {
            ForEach(choices, id: \.rawValue) { option in
                Button { select(option) } label: {
                    Label(option.title, systemImage: option == feed ? "checkmark" : option.symbol)
                }
            }
        } label: {
            HStack(spacing: 6) {
                if feed == .yandex {
                    Image("YandexMusic").resizable().scaledToFit().frame(width: 20, height: 20)
                        .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous)).accessibilityHidden(true)
                } else {
                    Image(systemName: feed.symbol).foregroundStyle(accent(feed))
                        .contentTransition(.symbolEffect(.replace))
                }
                Text(feed == .duo ? "YouTube + Music" : feed.title).lineLimit(1).minimumScaleFactor(0.75).id(feed).transition(reduced ? .identity : .opacity.combined(with: .offset(y: 6)))
                Image(systemName: "chevron.down").font(.caption2)
            }.font(.footnote.weight(.medium)).frame(minHeight: 44)
        }.accessibilityLabel("Источник подборок").accessibilityValue(feed.title)
        .accessibilityIdentifier("mora.home.source." + feed.rawValue)
    }

    private var hero: some View {
        VStack(spacing: 4) {
            GeometryReader { geo in
                let travel = geo.size.width * displacement
                let sky = geo.size.height * CGFloat(MoraTide.skyRows) / CGFloat(MoraTide.sceneRows)
                ZStack {
                    ForEach(choices, id: \.rawValue) { option in
                        if option == feed || option == preview?.target {
                            let direction = option == feed ? 0 : CGFloat(preview?.direction ?? 0)
                            MoraTide(feed: option, playing: option == feed && playing,
                                     active: store.activeTab == .home && store.screen == .home && !store.sheetOpen)
                                .offset(x: travel - direction * geo.size.width)
                                .transition(.opacity)
                        }
                    }
                }
                .frame(width: geo.size.width, height: geo.size.height + sky)
                .clipped()
                .background(skyScheme == .light ? Color.black : Color.clear)
                .mask(LinearGradient(stops: [.init(color: .clear, location: 0), .init(color: .white, location: 0.20),
                                             .init(color: .white, location: 0.86), .init(color: .clear, location: 1)],
                                     startPoint: .top, endPoint: .bottom))
                // Add sky above the existing grid, keeping the horizon and controls in place.
                .padding(.top, -sky)
            }
            .aspectRatio(99.0 / 69.0, contentMode: .fit)
            .frame(maxHeight: 340)
            .padding(.horizontal, -22)
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 0) {
                    Text("Моя волна")
                        .font(.system(size: min(headingSize, heroWidth * 0.102), weight: .heavy))
                        .tracking(-1.4).lineLimit(1).minimumScaleFactor(0.7)
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier("mora.home.hero")
                    sourceMenu
                }
                Spacer(minLength: 0)
                controls
            }
            HStack(spacing: 6) {
                ForEach(choices, id: \.rawValue) { choice in
                    let weight = preview?.weight(of: choice) ?? (choice == feed ? 1.0 : 0.0)
                    Capsule()
                        .fill(accent(choice))
                        .frame(width: 6 + 16 * CGFloat(weight), height: 5)
                        .opacity(0.35 + weight * 0.65)
                        .accessibilityHidden(true)
                }
            }

        }
        .contentShape(Rectangle())
        .background {
            GeometryReader { geo in
                Color.clear.onAppear { heroWidth = geo.size.width }
                    .onChange(of: geo.size.width) { _, value in heroWidth = value }
            }
        }
        .preference(key: MoraHomeGlowKey.self, value: .init(preview: preview))
    }

    var body: some View {
        Group {
            if #available(iOS 18.0, *) {
                hero.gesture(MoraSourcePan { delta, projected, phase in
                    let change = MoraFeedSwipe(from: feed, linked: store.ui.wave.yandex,
                        dx: Double(delta.width), dy: Double(delta.height),
                        projected: Double(projected), width: Double(heroWidth))
                    switch phase {
                    case .began, .changed:
                        panPreview = reduced ? nil : change
                    case .ended:
                        panPreview = nil
                        if let change, change.commits { select(change.target) }
                    default:
                        panPreview = nil
                    }
                })
                .onDisappear { panPreview = nil }
            } else {
                hero.simultaneousGesture(DragGesture(minimumDistance: 14)
                    .updating($legacyPreview) { drag, state, transaction in
                        transaction.animation = nil
                        state = reduced ? nil : swipe(drag)
                    }
                    .onEnded { drag in
                        guard let change = swipe(drag), change.commits else { return }
                        select(change.target)
                    })
            }
        }
        .animation(reduced || preview != nil ? nil : .spring(response: 0.42, dampingFraction: 0.83), value: preview == nil)
        .animation(reduced ? nil : .spring(response: 0.44, dampingFraction: 0.84), value: playing)
    }
}

// MARK: Library and liked tracks

struct NativeTrackListView: View {
    let title: String
    let type: String
    let tracks: [NativeTrack]
    @EnvironmentObject private var store: NativeShellStore
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var query = ""
    /// Non-nil while choosing tracks: rows toggle instead of playing and a bar of bulk actions shows.
    @State private var selection: Set<String>?
    @State private var confirmDelete = false

    @State private var likedSort = "newest"

    private var visibleTracks: [NativeTrack] {
        let result = NativeSearchText.filter(tracks, query)
        guard type == "liked" else { return result }
        switch likedSort {
        case "oldest": return Array(result.reversed())
        case "duration": return result.sorted { $0.duration < $1.duration }
        case "artist": return result.sorted { $0.artist.localizedStandardCompare($1.artist) == .orderedAscending }
        case "title": return result.sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
        default: return result
        }
    }

    var body: some View {
        let shown = visibleTracks
        List {
            if !store.ui.loaded {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            } else if shown.isEmpty {
                let liked = type == "liked"
                let title: String = !query.isEmpty ? "Ничего не найдено" : liked ? "Пока ничего любимого" : "Медиатека пуста"
                let hint: String = !query.isEmpty ? "Попробуйте другой запрос." : liked ? "Отмечайте треки сердцем — они соберутся здесь." : "Добавьте музыку через импорт или поиск."
                ContentUnavailableView(title, systemImage: liked ? "heart" : "music.note.list", description: Text(hint))
                    .listRowBackground(Color.clear)
            } else {
                if query.isEmpty && selection == nil {
                    HStack(spacing: 10) {
                        playButton("Слушать", "play.fill", prominent: true) { store.play(shown, at: 0, type: type, label: title) }
                        playButton("Вперемешку", "shuffle", prominent: false) { store.play(shown.shuffled(), at: 0, type: type, label: title) }
                    }
                    .listRowBackground(Color.clear).listRowSeparator(.hidden)
                }
                Section {
                    ForEach(Array(shown.enumerated()), id: \.element.id) { i, t in
                        if let selection {
                            NativeTrackRow(track: t, play: { self.selection = selection.symmetricDifference([t.id]) }, selected: selection.contains(t.id))
                        } else {
                            NativeTrackRow(track: t) { store.play(shown, at: i, type: type, label: title) }
                        }
                    }
                } header: {
                    Text(NativeText.tracks(shown.count)).font(.footnote).foregroundStyle(.white.opacity(0.55))
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(Color.moraBackground)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: selection != nil)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: shown.count)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: query.isEmpty)
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Название, исполнитель, альбом")
        .navigationTitle(selection.map { $0.isEmpty ? "Выберите треки" : NativeText.tracks($0.count) } ?? title)
        .navigationBarTitleDisplayMode(selection == nil ? .automatic : .inline)
        .safeAreaInset(edge: .bottom) {
            if let selection {
                bulkBar(shown.filter { selection.contains($0.id) })
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .confirmationDialog("Удалить из медиатеки?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Удалить: " + NativeText.tracks(selection?.count ?? 0), role: .destructive) {
                bulk("deleteTracks", shown.filter { selection?.contains($0.id) == true })
            }
        } message: { Text("Скачанные копии и файлы в папке приложения тоже удалятся. Исходные файлы на устройстве не затрагиваются.") }
        .toolbar {
            if let selection {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(selection.count == shown.count ? "Снять все" : "Все") {
                        self.selection = selection.count == shown.count ? [] : Set(shown.map(\.id))
                    }.frame(minHeight: 44)
                }
            } else if type == "liked" && !tracks.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Picker("Порядок", selection: $likedSort) {
                            Text("Сначала недавно добавленные").tag("newest")
                            Text("Сначала давно добавленные").tag("oldest")
                            Text("По названию").tag("title")
                            Text("По исполнителю").tag("artist")
                            Text("По длительности").tag("duration")
                        }
                    } label: { Label("Порядок", systemImage: "arrow.up.arrow.down") }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { store.run("act", ["name": "downloadTracks", "args": ["ids": tracks.map(\.id)]]) } label: {
                        Image(systemName: "arrow.down.circle").frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("Скачать всё любимое на iPhone")
                }
            }
            if type == "library" && selection == nil {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("Альбомы") { store.go("/library/albums") }
                        Button("Исполнители") { store.go("/library/artists") }
                        Button("Плейлисты") { store.go("/library/playlists") }
                    } label: {
                        Image(systemName: "square.stack").frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("Разделы медиатеки")
                }
            }
            if !shown.isEmpty || selection != nil {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(selection == nil ? "Выбрать" : "Готово") {
                        if reduceMotion {
                            selection = selection == nil ? [] : nil
                        } else {
                            withAnimation(.smooth(duration: 0.25)) {
                                selection = selection == nil ? [] : nil
                            }
                        }
                    }
                    .frame(minHeight: 44)
                }
            }
        }
    }

    private func playButton(_ title: String, _ symbol: String, prominent: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: symbol).font(.headline)
                .frame(maxWidth: .infinity, minHeight: 48)
                .foregroundStyle(prominent ? Color.moraBackground : Color.moraMint)
                .background(prominent ? Color.moraMint : Color.moraSurfaceElevated, in: Capsule())
                .overlay(Capsule().stroke(prominent ? Color.clear : Color.white.opacity(0.09), lineWidth: 0.75))
        }
        .buttonStyle(MoraPressStyle())
    }

    private func bulkBar(_ chosen: [NativeTrack]) -> some View {
        let playable = chosen.filter(\.ok)
        return HStack(spacing: 4) {
            bulkButton("Следующим", "text.line.first.and.arrowtriangle.forward", disabled: playable.isEmpty) {
                store.run("queue", ["ids": playable.map(\.id), "next": true]); selection = nil
            }
            bulkButton("В очередь", "text.append", disabled: playable.isEmpty) {
                store.run("queue", ["ids": playable.map(\.id), "next": false]); selection = nil
            }
            bulkButton("В плейлист", "text.badge.plus", disabled: chosen.isEmpty) { store.playlistTarget = chosen; selection = nil }
            bulkButton("Скачать", "arrow.down.circle", disabled: chosen.isEmpty) { bulk("downloadTracks", chosen) }
            bulkButton("Удалить", "trash", disabled: chosen.isEmpty) { confirmDelete = true }
        }
        .padding(.horizontal, 8).padding(.vertical, 6)
        .moraGlass(Capsule())
        .padding(.horizontal, 12).padding(.bottom, 8)
    }

    private func bulkButton(_ title: String, _ symbol: String, disabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 3) {
                Image(systemName: symbol).font(.body.weight(.semibold))
                Text(title).font(.caption2).lineLimit(1).minimumScaleFactor(0.7)
            }
            .frame(maxWidth: .infinity, minHeight: 48)
            .contentShape(Rectangle())
        }
        .buttonStyle(MoraPressStyle())
        .disabled(disabled)
        .opacity(disabled ? 0.4 : 1)
    }

    private func bulk(_ action: String, _ chosen: [NativeTrack]) {
        guard !chosen.isEmpty else { return }
        store.run("act", ["name": action, "args": ["ids": chosen.map(\.id)]])
        selection = nil
    }
}

// Shell tab stacks stay mounted behind other tabs and the full player.
private struct MoraTrackIndicatorActive: EnvironmentKey {
    static let defaultValue = true
}

extension EnvironmentValues {
    var moraTrackIndicatorActive: Bool {
        get { self[MoraTrackIndicatorActive.self] }
        set { self[MoraTrackIndicatorActive.self] = newValue }
    }
}

struct NativePlayingIndicator: View {
    let playing: Bool
    @Environment(\.moraTrackIndicatorActive) private var active
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if playing && !reduceMotion {
            TimelineView(.animation(minimumInterval: 1.0 / 60.0, paused: !active || scenePhase != .active)) { context in
                bars(at: context.date.timeIntervalSinceReferenceDate)
            }
        } else {
            bars(at: nil)
        }
    }

    private func bars(at time: TimeInterval?) -> some View {
        Canvas { ctx, size in
            let heights: [CGFloat]
            if let t = time {
                heights = [
                    4 + 9 * (0.5 + 0.5 * sin(t * 5.2)),
                    4 + 9 * (0.5 + 0.5 * sin(t * 6.4 + 1.8)),
                    4 + 9 * (0.5 + 0.5 * sin(t * 4.7 + 3.4)),
                ]
            } else {
                heights = [7, 11, 5.5]
            }
            let w: CGFloat = 2.5
            let spacing: CGFloat = 2.0
            for idx in 0..<3 {
                let h = heights[idx]
                let x = CGFloat(idx) * (w + spacing)
                let rect = CGRect(x: x, y: size.height - h, width: w, height: h)
                ctx.fill(Path(roundedRect: rect, cornerRadius: 1.25), with: .color(.moraMint))
            }
        }
        .frame(width: 14, height: 14)
        .accessibilityHidden(true)
    }
}

private struct NativeTrackCoverBadge: View {
    let trackId: String
    @ObservedObject var nowPlaying: NativeNowPlayingBadgeState

    var body: some View {
        if nowPlaying.trackId == trackId {
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(Color.black.opacity(0.45))
                .overlay { NativePlayingIndicator(playing: nowPlaying.playing) }
        }
    }
}

private struct NativeTrackTitleLabel: View {
    let title: String
    let trackId: String
    @ObservedObject var nowPlaying: NativeNowPlayingBadgeState
    var showsIndicator = false

    var body: some View {
        HStack(spacing: 4) {
            if showsIndicator && nowPlaying.trackId == trackId {
                NativePlayingIndicator(playing: nowPlaying.playing)
            }
            Text(title)
                .font(.body.weight(.medium))
                .foregroundStyle(nowPlaying.trackId == trackId ? Color.moraMint : .white)
                .lineLimit(1)
        }
    }
}

struct NativeTrackRow: View {
    let track: NativeTrack
    let play: () -> Void
    /// A page's own action for the row (remove from a playlist, delete a download).
    var remove: (title: String, symbol: String, run: () -> Void)? = nil
    /// Set while the list is choosing tracks: a tap toggles this row.
    var selected: Bool? = nil
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ObservedObject private var appearance = MoraThemeManager.shared
    private let badge = NativeShellStore.shared?.nowPlaying

    var body: some View {
        Button(action: play) {
            let list = appearance.trackList
            HStack(spacing: 12) {
                if let selected {
                    Image(systemName: selected ? "checkmark.circle.fill" : "circle").font(.title3)
                        .foregroundStyle(selected ? Color.moraMint : .white.opacity(0.4))
                        .transition(.scale.combined(with: .opacity))
                        .accessibilityHidden(true)
                }
                if list.artwork {
                    NativeCover(url: track.cover, size: list.compact ? 40 : 48, monogram: track.title)
                        .overlay {
                            if let badge {
                                NativeTrackCoverBadge(trackId: track.id, nowPlaying: badge)
                            }
                        }
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 0.75))
                }
                VStack(alignment: .leading, spacing: 2) {
                    if let badge {
                        NativeTrackTitleLabel(title: track.title, trackId: track.id, nowPlaying: badge, showsIndicator: !list.artwork)
                    } else {
                        Text(track.title).font(.body.weight(.medium)).foregroundStyle(.white).lineLimit(1)
                    }
                    HStack(spacing: 4) {
                        if track.offline && (track.sourceKind == "remote" || track.pinned) {
                            Image(systemName: "arrow.down.circle.fill")
                                .font(.caption2)
                                .foregroundStyle(Color.moraMint)
                                .accessibilityHidden(true)
                        }
                        Text(track.artist).font(.subheadline).foregroundStyle(Color.moraTextSecondary).lineLimit(1)
                        if list.compact { MoraOrigin(source: track.provider).fixedSize() }
                    }
                    if !list.compact { MoraOrigin(source: track.provider) }
                }
                Spacer(minLength: 4)
                if track.liked {
                    Image(systemName: "heart.fill").font(.caption).foregroundStyle(Color.moraMint).accessibilityHidden(true)
                }
                if list.duration {
                    Text(NativePlayerTime.text(track.duration)).font(.footnote.monospacedDigit()).foregroundStyle(.white.opacity(0.5))
                        .accessibilityHidden(true)
                }
            }
            .animation(reduceMotion ? nil : .spring(response: 0.22, dampingFraction: 0.8), value: selected)
            .frame(minHeight: list.compact ? 48 : 56)
            .contentShape(Rectangle())
            .opacity(track.ok || selected != nil ? 1 : 0.45)
        }
        .buttonStyle(MoraRowPressStyle())
        .disabled(!track.ok && selected == nil)
        .listRowBackground(Color.clear)
        .accessibilityLabel("\(track.title), \(track.artist)\(track.liked ? ", в любимом" : "")")
        .accessibilityValue(NativePlayerTime.text(track.duration))
        .accessibilityHint(selected != nil ? "Выбрать" : track.ok ? "Играть" : "Файл недоступен")
        .accessibilityAddTraits(selected == true ? .isSelected : [])
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button { NativeShellStore.shared?.queue(track, next: true) } label: { Label("Следующим", systemImage: "text.line.first.and.arrowtriangle.forward") }
                .tint(.moraMint)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            Button { NativeShellStore.shared?.queue(track, next: false) } label: { Label("В очередь", systemImage: "text.append") }
                .tint(.indigo)
            Button { NativeShellStore.shared?.react(track, track.liked ? 0 : 1) } label: {
                Label(track.liked ? "Убрать" : "Нравится", systemImage: track.liked ? "heart.slash" : "heart")
            }
            .tint(.moraGold)
        }
        .contextMenu {
            NativeTrackActions(track: track, play: play)
            if let remove {
                Divider()
                Button(role: .destructive, action: remove.run) { Label(remove.title, systemImage: remove.symbol) }
            }
        }
        .accessibilityAction(named: "Играть следующим") { NativeShellStore.shared?.queue(track, next: true) }
        .accessibilityAction(named: "Добавить в очередь") { NativeShellStore.shared?.queue(track, next: false) }
        .accessibilityAction(named: track.liked ? "Убрать из любимого" : "Нравится") { NativeShellStore.shared?.react(track, track.liked ? 0 : 1) }
    }
}

struct NativeTrackActions: View {
    let track: NativeTrack
    let play: () -> Void

    var body: some View {
        Button(action: play) { Label("Играть", systemImage: "play") }.disabled(!track.ok)
        Button { NativeShellStore.shared?.queue(track, next: true) } label: { Label("Играть следующим", systemImage: "text.line.first.and.arrowtriangle.forward") }.disabled(!track.ok)
        Button { NativeShellStore.shared?.queue(track, next: false) } label: { Label("Добавить в очередь", systemImage: "text.append") }.disabled(!track.ok)
        Button { NativeShellStore.shared?.playlistTarget = [track] } label: { Label("Добавить в плейлист", systemImage: "text.badge.plus") }
        Divider()
        Button { NativeShellStore.shared?.react(track, track.liked ? 0 : 1) } label: {
            Label(track.liked ? "Убрать из любимого" : "Нравится", systemImage: track.liked ? "heart.slash" : "heart")
        }
        Button { NativeShellStore.shared?.react(track, track.reaction < 0 ? 0 : -1) } label: {
            Label(track.reaction < 0 ? "Убрать «Не нравится»" : "Не нравится", systemImage: "hand.thumbsdown")
        }
        Divider()
        if let url = URL(string: "mora://track/" + track.id) { ShareLink(item: url) { Label("Поделиться треком", systemImage: "square.and.arrow.up") } }
        Button { NativeShellStore.shared?.go("/track-edit/\(track.id)") } label: { Label("Сведения о треке", systemImage: "pencil") }
        Button { NativeShellStore.shared?.presentVersions(id: track.id) } label: { Label("Версии трека", systemImage: "arrow.triangle.swap") }
        if !track.album.isEmpty {
            Button { NativeShellStore.shared?.run("open", ["id": track.id, "to": "album"]) } label: { Label("Перейти к альбому", systemImage: "square.stack") }
        }
        Button { NativeShellStore.shared?.run("open", ["id": track.id, "to": "artist"]) } label: { Label("Перейти к исполнителю", systemImage: "music.mic") }
    }
}

/// «Добавить в плейлист» from the track menu: an existing playlist or a new one, without leaving the screen.
struct NativePlaylistPicker: View {
    let tracks: [NativeTrack]
    @EnvironmentObject private var store: NativeShellStore
    @Environment(\.dismiss) private var dismiss
    @State private var creating = false
    @State private var name = ""

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Button { name = ""; creating = true } label: { Label("Новый плейлист", systemImage: "plus") }
                        .accessibilityIdentifier("playlist.new")
                } footer: {
                    Text(subject)
                }
                .listRowBackground(Color.moraSurface)
                Section("Мои плейлисты") {
                    if store.playlists.isEmpty {
                        Text("Плейлистов пока нет — создайте первый.").foregroundStyle(.white.opacity(0.6))
                    }
                    ForEach(store.playlists) { playlist in
                        Button { add(to: playlist.id) } label: {
                            HStack(spacing: 12) {
                                NativeCover(url: playlist.cover, size: 36, radius: 6, monogram: playlist.name)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(playlist.name).lineLimit(1)
                                    Text(NativeText.tracks(playlist.count)).font(.caption).foregroundStyle(.white.opacity(0.55))
                                }
                                Spacer(minLength: 0)
                                Image(systemName: "plus.circle.fill").foregroundStyle(Color.moraMint)
                            }
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(MoraRowPressStyle())
                        .accessibilityLabel("Добавить в «\(playlist.name)»")
                    }
                }
                .listRowBackground(Color.moraSurface)
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(Color.moraBackground)
            .navigationTitle("В плейлист")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Отмена") { dismiss() } } }
            .alert("Новый плейлист", isPresented: $creating) {
                TextField("Название", text: $name)
                Button("Создать") { create() }
                Button("Отмена", role: .cancel) { name = "" }
            } message: { Text(subject + " — в новый плейлист.") }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Color.moraBackground)
        .tint(.moraMint)
        .preferredColorScheme(.dark)
    }

    private var subject: String { tracks.count == 1 ? "«\(tracks[0].title)» — \(tracks[0].artist)" : NativeText.tracks(tracks.count) }

    private func add(to playlistId: String) {
        store.run("addToPlaylist", ["ids": tracks.map(\.id), "playlistId": playlistId])
        dismiss()
    }

    private func create() {
        let value = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return }
        store.run("addToPlaylist", ["ids": tracks.map(\.id), "name": value])
        dismiss()
    }
}

// MARK: Search

/// Retain UIKit search semantics, hardware-keyboard submit, and the system clear button
/// while placing the field inside the scrollable Arc header.
private struct MoraSearchInput: UIViewRepresentable {
    @Binding var text: String
    let submit: () -> Void

    @MainActor final class Coordinator: NSObject, UITextFieldDelegate {
        var input: MoraSearchInput
        init(_ input: MoraSearchInput) { self.input = input }

        @objc func changed(_ field: UISearchTextField) {
            guard field.markedTextRange == nil else { return }
            input.text = field.text ?? ""
        }

        func textFieldShouldReturn(_ textField: UITextField) -> Bool {
            input.submit()
            textField.resignFirstResponder()
            return true
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UISearchTextField {
        let field = UISearchTextField(frame: .zero)
        field.delegate = context.coordinator
        field.addTarget(context.coordinator, action: #selector(Coordinator.changed(_:)), for: .editingChanged)
        field.accessibilityIdentifier = "search.query"
        field.accessibilityLabel = "Поиск музыки"
        field.placeholder = "Трек, исполнитель или ссылка"
        field.borderStyle = .none
        field.backgroundColor = .clear
        field.clearButtonMode = .whileEditing
        field.autocorrectionType = .no
        field.autocapitalizationType = .none
        field.returnKeyType = .search
        field.font = .preferredFont(forTextStyle: .body)
        field.adjustsFontForContentSizeCategory = true
        field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return field
    }

    func updateUIView(_ field: UISearchTextField, context: Context) {
        context.coordinator.input = self
        if field.markedTextRange == nil && field.text != text { field.text = text }
    }
}


/// Catalog search: the collection, YouTube Music, SoundCloud and Yandex Music.
struct NativeSearchView: View {
    private static let publicSources = ["ytmusic", "youtube", "soundcloud"]
    private static let previewCount = 6

    private enum ResultKind {
        case local, tracks, artists, albums, playlists

        var title: String {
            switch self {
            case .local, .tracks: return "Все треки"
            case .artists: return "Все артисты"
            case .albums: return "Все альбомы"
            case .playlists: return "Все плейлисты"
            }
        }

        var symbol: String {
            switch self {
            case .artists: return "music.mic"
            case .albums: return "square.stack"
            case .playlists: return "music.note.list"
            case .local, .tracks: return "music.note"
            }
        }

        func links(in result: NativeSearchResults) -> [NativeCatalogLink] {
            switch self {
            case .artists: return result.artists
            case .albums: return result.albums
            case .playlists: return result.playlists
            case .local, .tracks: return []
            }
        }
    }

    private struct ResultPage {
        let kind: ResultKind
        let origin: String
        let key: NativeSearchKey
    }

    @EnvironmentObject private var store: NativeShellStore
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var results: [String: NativeSearchResults] = [:]
    @State private var errors: [String: String] = [:]
    @State private var searching: Set<String> = []
    @State private var batch: NativeSearchBatch?
    @State private var retries: [String: Task<Void, Never>] = [:]
    @State private var recent = UserDefaults.standard.stringArray(forKey: "mora.nativeSearchRecent") ?? []
    @State private var busy = false
    @State private var loadingTrackId: String?
    @State private var lastSearchedQuery = ""
    @State private var playGeneration = 0
    @State private var failure: String?
    @State private var localMatches: [NativeTrack] = []
    @State private var resultPage: ResultPage?
    private var query: String { store.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var source: String { store.searchSource }
    private var scope: String { store.searchScope }
    private var key: NativeSearchKey {
        NativeSearchKey(query: query, source: source, scope: scope, offline: store.offline,
                        linked: store.ui.wave.yandex, generation: store.catalog.yandexGeneration)
    }
    private var availableSourceChips: [String] {
        ["all", "local", "duo", "soundcloud"] + (store.ui.wave.yandex ? ["yandex"] : [])
    }
    private var sources: [String] {
        switch source {
        case "all": return Self.publicSources + (store.ui.wave.yandex ? ["yandex"] : [])
        case "local": return []
        case "duo": return MoraFeed.duo.catalogs
        default: return [source]
        }
    }

    private func refreshLocalMatches() {
        let q = query
        localMatches = q.isEmpty ? [] : NativeSearchText.filter(store.library, q)
    }

    var body: some View {
        List {
            MoraPageTitle(title: "Поиск")
            MoraSearchInput(text: $store.searchQuery) { remember() }
            .padding(.horizontal, 14)
            .frame(minHeight: 52)
            .background(Color.primary.opacity(0.075), in: Capsule())
            .listRowSeparator(.hidden).listRowBackground(Color.clear)
            filters
            if let title = store.ui.preparing {
                HStack(spacing: 10) {
                    ProgressView().tint(.moraMint)
                    Text("Подготавливаем «\(title)»…").font(.subheadline)
                    Spacer()
                    Button("Отмена") { store.run("searchCancel") }
                }
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }
            if query.isEmpty { history }
            if store.offline && source != "local" {
                if !query.isEmpty && source == "all" { localSection }
                ContentUnavailableView(
                    "Вы не в сети",
                    systemImage: "wifi.slash",
                    description: Text("Поиск в интернете недоступен. Можно искать в вашей медиатеке и среди скачанных треков.")
                )
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    if reduceMotion { store.pickSearchSource("local") }
                    else { withAnimation(.spring(response: 0.25, dampingFraction: 0.8)) { store.pickSearchSource("local") } }
                } label: {
                    Text("Искать в медиатеке")
                        .font(.headline)
                        .frame(maxWidth: .infinity, minHeight: 46)
                        .foregroundStyle(Color.moraBackground)
                        .background(Color.moraMint, in: Capsule())
                }
                .buttonStyle(MoraPressStyle())
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            } else if source == "yandex" && !store.ui.wave.yandex {
                ContentUnavailableView("Подключите Яндекс Музыку", systemImage: "music.note", description: Text("Войдите в аккаунт для поиска по каталогу."))
                    .listRowBackground(Color.clear)
                Button("Подключить") { store.go("/sources") }
                    .buttonStyle(.borderedProminent)
                    .tint(.moraMint)
                    .foregroundStyle(Color.moraBackground)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            } else {
                if !query.isEmpty && (source == "all" || source == "local") { localSection }
                ForEach(sources, id: \.self) { value in
                    if !query.isEmpty || source == "yandex" { remoteSection(value) }
                }
                if query.isEmpty && source != "yandex" { searchSuggestions }
            }
        }
        .listStyle(.plain).scrollContentBackground(.hidden).background(Color.moraBackground)
        .scrollDismissesKeyboard(.interactively)
        .autocorrectionDisabled().textInputAutocapitalization(.never)
        .toolbar(.hidden, for: .navigationBar)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: loadingTrackId)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: searching.count)
        .task(id: key) { [key] in
            // Single debounce: only delay when typing a non-empty query; source/scope switches search immediately.
            if !query.isEmpty && query != lastSearchedQuery {
                try? await Task.sleep(for: .milliseconds(220))
            }
            guard !Task.isCancelled, key == self.key else { return }
            lastSearchedQuery = query
            await search()
        }
        .refreshable { await search() }
        .onChange(of: key) { _, requested in
            if let resultPage, resultPage.key != requested { self.resultPage = nil }
            loadingTrackId = nil
            cancelRetries()
        }
        .onDisappear { if resultPage == nil { cancelRetries() } }
        .navigationDestination(isPresented: Binding(
            get: { resultPage != nil },
            set: { if !$0 { resultPage = nil; cancelRetries() } }
        )) {
            if let resultPage { fullResults(resultPage) }
        }
        .onChange(of: store.searchSource) { _, value in
            loadingTrackId = nil
            if value != "yandex" { store.searchScope = "all" }
        }
        .onAppear { refreshLocalMatches() }
        .onChange(of: store.library) { _, _ in refreshLocalMatches() }
        .onChange(of: store.searchQuery) { _, value in
            loadingTrackId = nil
            if value.count > 200 { store.searchQuery = String(value.prefix(200)) }
            refreshLocalMatches()
        }
        .alert("Не удалось выполнить", isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } })) { Button("Понятно", role: .cancel) {} } message: { Text(failure ?? "") }
    }
    private static func title(_ value: String) -> String {
        switch value {
        case "all": return "Все источники"
        case "duo": return MoraFeed.duo.title
        case "local": return "Моя музыка"
        case "ytmusic": return "YouTube Music"
        case "youtube": return "YouTube"
        case "soundcloud": return "SoundCloud"
        default: return "Яндекс Музыка"
        }
    }
    private static func shortTitle(_ value: String) -> String {
        switch value {
        case "all": return "Все"
        case "duo": return "YT + YT Music"
        case "local": return "Медиатека"
        case "ytmusic": return "YouTube Music"
        case "youtube": return "YouTube"
        case "soundcloud": return "SoundCloud"
        default: return "Яндекс"
        }
    }
    private var filters: some View {
        Section {
            VStack(alignment: .leading, spacing: 4) {
                MoraSwipePicker(choices: availableSourceChips.map { ($0, Self.shortTitle($0)) },
                    selection: Binding(get: { MoraFeed.duo.catalogs.contains(source) ? "duo" : source }, set: { store.pickSearchSource($0) }))
                    .accessibilityIdentifier("search.source")
                if source == "yandex" {
                    searchFilters([("all", "Всё"), ("track", "Треки"), ("artist", "Артисты"), ("album", "Альбомы"), ("playlist", "Плейлисты")],
                                  selection: scope, identifier: "search.scope", label: "Тип результатов", secondary: true) { value in
                        store.searchScope = value
                    }
                }
            }
        }
        .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 8, trailing: 0))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    private func searchFilters(_ choices: [(String, String)], selection: String, identifier: String,
                               label: LocalizedStringKey, secondary: Bool = false,
                               select: @escaping (String) -> Void) -> some View {
        ScrollViewReader { reader in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(choices, id: \.0) { value, title in
                        let selected = selection == value
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            select(value)
                        } label: {
                            Text(title)
                                .font((secondary ? Font.footnote : Font.subheadline).weight(selected ? .semibold : .medium))
                                .fixedSize(horizontal: true, vertical: false)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .foregroundStyle(selected && !secondary ? Color.moraBackground : selected ? .moraMint : .primary)
                                .background(selected ? Color.moraMint.opacity(secondary ? 0.18 : 1) : Color.white.opacity(0.07), in: Capsule())
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(MoraPressStyle())
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .id(value)
                    }
                }
                .padding(.horizontal, 16)
                .accessibilityElement(children: .contain)
                .accessibilityLabel(Text(label))
            }
            .accessibilityIdentifier(identifier)
            .onAppear { reader.scrollTo(selection) }
            .onChange(of: selection) { _, value in
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.22)) { reader.scrollTo(value) }
            }
        }
    }

    @ViewBuilder private var history: some View {
        if !recent.isEmpty {
            Section {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(recent, id: \.self) { text in
                            HStack(spacing: 6) {
                                Button {
                                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                    store.searchQuery = text
                                } label: {
                                    HStack(spacing: 6) {
                                        Image(systemName: "clock")
                                            .font(.caption2)
                                            .foregroundStyle(.white.opacity(0.55))
                                        Text(text)
                                            .font(.subheadline)
                                            .foregroundStyle(.white)
                                            .lineLimit(1)
                                    }
                                    .padding(.leading, 12)
                                    .padding(.vertical, 8)
                                }
                                .buttonStyle(MoraPressStyle())
                                Button {
                                    if reduceMotion {
                                        recent.removeAll { $0 == text }
                                        saveRecent()
                                    } else {
                                        withAnimation(.easeOut(duration: 0.18)) {
                                            recent.removeAll { $0 == text }
                                            saveRecent()
                                        }
                                    }
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(.white.opacity(0.45))
                                        .padding(.trailing, 10)
                                        .padding(.vertical, 8)
                                }
                                .buttonStyle(MoraPressStyle())
                                .accessibilityLabel("Удалить \(text)")
                            }
                            .background(Color.moraSurfaceElevated, in: Capsule())
                            .overlay(Capsule().stroke(Color.white.opacity(0.08), lineWidth: 0.75))
                        }
                    }
                    .padding(.vertical, 2)
                }
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            } header: {
                HStack {
                    Text("Недавно искали")
                    Spacer()
                    Button("Очистить") {
                        if reduceMotion { recent = []; saveRecent() }
                        else { withAnimation(.easeOut(duration: 0.2)) { recent = []; saveRecent() } }
                    }
                    .font(.caption.weight(.medium))
                }
            }
        }
    }
    @ViewBuilder private var searchSuggestions: some View {
        let artists = store.favoriteArtists
        let tracks = store.recentlyPlayedTracks
        if !artists.isEmpty {
            Section {
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(alignment: .top, spacing: 16) {
                        ForEach(artists.prefix(6), id: \.name) { item in
                            Button {
                                if source == "local" {
                                    let key = item.name.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
                                    store.go("/artist/" + key)
                                } else {
                                    store.openArtist(item.name, feed: MoraFeed(rawValue: source))
                                }
                            } label: {
                                VStack(spacing: 8) {
                                    NativeCover(url: store.portrait(item.name), size: 78, radius: 39, monogram: item.name)
                                    Text(item.name).font(.caption.weight(.medium)).lineLimit(1)
                                }.frame(width: 84)
                            }.buttonStyle(MoraPressStyle())
                        }
                    }
                }.scrollClipDisabled()
            } header: {
                HStack {
                    Text("Артисты").font(.title3.weight(.semibold))
                    Spacer()
                    if artists.count > 6 {
                        Button("Показать ещё") { store.go("/library/artists") }.font(.footnote).frame(minHeight: 44)
                    }
                }.textCase(nil).foregroundStyle(Color.moraTextPrimary)
            }
            .listRowBackground(Color.clear).listRowSeparator(.hidden)
        }
        if !tracks.isEmpty {
            Section {
                ForEach(Array(tracks.prefix(6).enumerated()), id: \.element.id) { index, track in
                    NativeTrackRow(track: track) { store.play(tracks, at: index, type: "library", label: "Недавно слушали") }
                }
            } header: {
                HStack {
                    Text("Недавно слушали").font(.title3.weight(.semibold))
                    Spacer()
                    if tracks.count > 6 {
                        Button("Показать ещё") { store.go("/history") }.font(.footnote).frame(minHeight: 44)
                    }
                }.textCase(nil).foregroundStyle(Color.moraTextPrimary)
            }.listRowBackground(Color.clear).listRowSeparator(.hidden)
        } else if artists.isEmpty && recent.isEmpty {
            VStack(spacing: 12) {
                Image(systemName: "waveform").font(.largeTitle).accessibilityHidden(true)
                Text("Что послушаем?").font(.title2.weight(.semibold))
                Text("Введите название или вставьте ссылку").font(.subheadline)
                    .foregroundStyle(Color.moraTextSecondary).multilineTextAlignment(.center)
            }
            .padding(.vertical, 60).frame(maxWidth: .infinity)
            .listRowBackground(Color.clear).listRowSeparator(.hidden)
        }
    }

    private var localSection: some View {
        let matches = localMatches
        return Section("Моя музыка") {
            if matches.isEmpty {
                Text("Ничего не найдено")
                    .foregroundStyle(.secondary)
                    .listRowBackground(Color.clear)
            }
            ForEach(Array(matches.prefix(Self.previewCount).enumerated()), id: \.element.id) { index, track in
                NativeTrackRow(track: track) { remember(); store.play(matches, at: index, type: "search", label: query) }
            }
            if matches.count > Self.previewCount { seeMore(.local, origin: "local") }
        }
    }

    private func seeMore(_ kind: ResultKind, origin: String) -> some View {
        Button {
            remember()
            resultPage = ResultPage(kind: kind, origin: origin, key: key)
        } label: {
            HStack(spacing: 6) {
                Text("Показать ещё")
                Image(systemName: "chevron.forward").font(.caption.weight(.semibold))
            }
            .font(.subheadline.weight(.medium))
            .foregroundStyle(Color.moraMint)
            .frame(minHeight: 44)
        }
        .buttonStyle(MoraPressStyle())
        .accessibilityLabel("Показать ещё · \(kind.title.lowercased())")
        .listRowBackground(Color.clear)
    }

    private func fullResults(_ page: ResultPage) -> some View {
        List {
            if page.key == key {
                if page.kind == .local {
                    let tracks = localMatches
                    ForEach(Array(tracks.enumerated()), id: \.element.id) { index, track in
                        NativeTrackRow(track: track) { remember(); store.play(tracks, at: index, type: "search", label: query) }
                    }
                } else if batch?.key == key, let result = results[page.origin] {
                    if page.kind == .tracks {
                        ForEach(result.tracks) { item in hitRow(item, source: page.origin, session: result.session) }
                    } else {
                        ForEach(page.kind.links(in: result)) { item in
                            linkRow(item, symbol: page.kind.symbol, origin: page.origin)
                        }
                    }
                    if result.more && page.origin == "yandex" {
                        let loading = searching.contains(page.origin)
                        Button(loading ? "Загружаем…" : "Загрузить ещё") { retry(page.origin, more: true) }
                            .disabled(loading).foregroundStyle(Color.moraMint).listRowBackground(Color.clear)
                    }
                    if let error = errors[page.origin] {
                        Text(error).font(.footnote).foregroundStyle(.secondary)
                            .listRowBackground(Color.clear)
                    }
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(Color.moraBackground)
        .navigationTitle(page.kind.title)
        .navigationBarTitleDisplayMode(.inline)
    }

    private func remoteSection(_ value: String) -> some View {
        let visible = batch?.key == key
        let isBusy = visible && searching.contains(value)
        let found = visible ? results[value] : nil
        return Section {
            if visible, let error = errors[value] {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .listRowBackground(Color.clear)
                Button("Повторить") { retry(value) }
                    .foregroundStyle(Color.moraMint)
                    .listRowBackground(Color.clear)
            }
            if isBusy && found == nil {
                MoraSearchSkeleton(rows: 5)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
            if let found {
                if found.isEmpty && !isBusy {
                    Text("Ничего не найдено")
                        .foregroundStyle(.secondary)
                        .listRowBackground(Color.clear)
                }
                let more = value == "yandex" && found.more
                if !found.tracks.isEmpty {
                    if !found.artists.isEmpty || !found.albums.isEmpty || !found.playlists.isEmpty {
                        Text(query.isEmpty ? "Ваши треки" : "Треки")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Color.moraTextSecondary)
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }
                    ForEach(found.tracks.prefix(Self.previewCount)) { item in
                        hitRow(item, source: value, session: found.session)
                    }
                    if found.tracks.count > Self.previewCount || (more && (scope == "all" || scope == "track")) {
                        seeMore(.tracks, origin: value)
                    }
                }
                if !found.artists.isEmpty {
                    artistsShelf(Array(found.artists.prefix(Self.previewCount)), origin: value)
                    if found.artists.count > Self.previewCount || (more && scope == "artist") { seeMore(.artists, origin: value) }
                }
                if !found.albums.isEmpty {
                    albumsShelf(Array(found.albums.prefix(Self.previewCount)), origin: value)
                    if found.albums.count > Self.previewCount || (more && scope == "album") { seeMore(.albums, origin: value) }
                }
                if !found.playlists.isEmpty {
                    playlistsShelf(Array(found.playlists.prefix(Self.previewCount)), origin: value)
                    if found.playlists.count > Self.previewCount || (more && scope == "playlist") { seeMore(.playlists, origin: value) }
                }
            }
        } header: {
            HStack(spacing: 8) {
                Text(value == "yandex" && query.isEmpty ? "Недавно понравилось в Яндексе" : Self.title(value))
                Spacer()
                if isBusy && found != nil {
                    ProgressView().controlSize(.small).tint(.moraMint)
                }
            }
        }
    }
    private func artistsShelf(_ items: [NativeCatalogLink], origin: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Исполнители")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.white.opacity(0.65))
                .padding(.horizontal, 16)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(alignment: .top, spacing: 14) {
                    ForEach(items) { item in
                        Button {
                            remember()
                            store.openCatalog(item.path, title: item.title, detail: item.detail, cover: item.cover, isArtist: true)
                        } label: {
                            VStack(spacing: 7) {
                                NativeCover(url: item.cover, size: 78, radius: 39, monogram: item.title)
                                    .overlay(Circle().stroke(Color.white.opacity(0.16), lineWidth: 1))
                                    .shadow(color: .black.opacity(0.35), radius: 8, y: 4)
                                Text(item.title)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.white)
                                    .lineLimit(1)
                                    .frame(width: 84)
                                MoraOrigin(source: origin)
                            }
                        }
                        .buttonStyle(MoraPressStyle())
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 2)
            }
        }
        .listRowInsets(EdgeInsets(top: 10, leading: 0, bottom: 8, trailing: 0))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }
    private func albumsShelf(_ items: [NativeCatalogLink], origin: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Альбомы")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.white.opacity(0.65))
                .padding(.horizontal, 16)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(alignment: .top, spacing: 14) {
                    ForEach(items) { item in
                        Button {
                            remember()
                            store.openCatalog(item.path, title: item.title, detail: item.detail, cover: item.cover, isArtist: false)
                        } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                NativeCover(url: item.cover, size: 126, radius: 12, monogram: item.title)
                                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Color.white.opacity(0.09), lineWidth: 0.75))
                                    .shadow(color: .black.opacity(0.32), radius: 8, y: 4)
                                Text(item.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.white)
                                    .lineLimit(1)
                                Text(item.detail.isEmpty ? "Альбом" : item.detail)
                                    .font(.caption)
                                    .foregroundStyle(Color.moraTextSecondary)
                                    .lineLimit(1)
                                MoraOrigin(source: origin)
                            }
                            .frame(width: 126, alignment: .leading)
                        }
                        .buttonStyle(MoraPressStyle())
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 2)
            }
        }
        .listRowInsets(EdgeInsets(top: 10, leading: 0, bottom: 10, trailing: 0))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }
    private func playlistsShelf(_ items: [NativeCatalogLink], origin: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Плейлисты")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.white.opacity(0.65))
                .padding(.horizontal, 16)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(alignment: .top, spacing: 14) {
                    ForEach(items) { item in
                        Button {
                            remember()
                            store.openCatalog(item.path, title: item.title, detail: item.detail, cover: item.cover, isArtist: false)
                        } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                NativeCover(url: item.cover, size: 126, radius: 12, monogram: item.title)
                                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Color.white.opacity(0.09), lineWidth: 0.75))
                                    .shadow(color: .black.opacity(0.32), radius: 8, y: 4)
                                Text(item.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.white)
                                    .lineLimit(1)
                                Text(item.detail.isEmpty ? "Плейлист" : item.detail)
                                    .font(.caption)
                                    .foregroundStyle(Color.moraTextSecondary)
                                    .lineLimit(1)
                                MoraOrigin(source: origin)
                            }
                            .frame(width: 126, alignment: .leading)
                        }
                        .buttonStyle(MoraPressStyle())
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 2)
            }
        }
        .listRowInsets(EdgeInsets(top: 10, leading: 0, bottom: 10, trailing: 0))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }
    private func linkRow(_ item: NativeCatalogLink, symbol: String, origin: String) -> some View {
        let isArtist = symbol == "music.mic"
        return Button {
            remember()
            store.openCatalog(item.path, title: item.title, detail: item.detail, cover: item.cover, isArtist: isArtist)
        } label: {
            VStack(spacing: 0) {
                HStack(spacing: 13) {
                    NativeCover(url: item.cover, size: 52, radius: isArtist ? 26 : 10, monogram: item.title)
                        .overlay(Group {
                            if isArtist { Circle().stroke(Color.white.opacity(0.14), lineWidth: 0.75) }
                            else { RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 0.5) }
                        })
                        .shadow(color: .black.opacity(0.28), radius: 6, y: 3)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(item.title)
                            .font(.body.weight(.semibold))
                            .foregroundStyle(.white)
                            .lineLimit(1)
                        Text(item.detail.isEmpty && isArtist ? "Исполнитель" : item.detail)
                            .font(.footnote.monospacedDigit())
                            .foregroundStyle(.white.opacity(0.55))
                            .lineLimit(1)
                        MoraOrigin(source: origin)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white.opacity(0.32))
                }
                .padding(.vertical, 8)
                .contentShape(Rectangle())
                Rectangle()
                    .fill(Color.white.opacity(0.06))
                    .frame(height: 0.5)
                    .padding(.leading, 65)
            }
        }
        .buttonStyle(MoraRowPressStyle())
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
    }
    @ViewBuilder private func hitContextButtons(_ track: NativeTrack, _ hit: NativeSearchHit, _ source: String, _ session: String) -> some View {
        actionButton("Играть следующим", "text.line.first.and.arrowtriangle.forward", "next", track, source, session)
        actionButton("В очередь", "text.append", "queue", track, source, session)
        actionButton(track.liked ? "Убрать лайк" : "Нравится", "heart", "like", track, source, session)
        actionButton(track.reaction < 0 ? "Убрать дизлайк" : "Не нравится", "hand.thumbsdown", "dislike", track, source, session)
        if !hit.saved { actionButton("Сохранить в медиатеку", "plus", "save", track, source, session) }
        if !store.playlists.isEmpty {
            Menu("В плейлист", systemImage: "music.note.list") {
                ForEach(store.playlists) { playlist in Button(playlist.name) { act("playlist", track: track, source: source, session: session, playlist: playlist.id) } }
            }
        }
        actionButton("Скачать", "arrow.down.circle", "download", track, source, session)
        actionButton("Версии трека", "arrow.triangle.swap", "versions", track, source, session)
        actionButton("Исполнитель", "music.mic", "artist", track, source, session)
        if !track.album.isEmpty { actionButton("Перейти к альбому", "square.stack", "album", track, source, session) }
        actionButton("Радио по треку", "dot.radiowaves.left.and.right", "radio", track, source, session)
    }
    private func hitRow(_ hit: NativeSearchHit, source: String, session: String) -> some View {
        let track = hit.track
        let provider = track.provider.isEmpty ? (source == "yandex" ? "yandex" : source == "soundcloud" ? "soundcloud" : "youtube") : track.provider
        let localTrackId = store.localCatalogTrack(provider: provider, externalId: track.id)?.trackId
        let isActive = store.isCurrentTrack(localTrackId ?? track.id)
        let isLoading = loadingTrackId == session + "/" + track.id
        return HStack(spacing: 8) {
            Button { act("play", track: track, source: source, session: session) } label: {
                HStack(spacing: 12) {
                    NativeCover(url: track.cover, size: 48, radius: 8, monogram: track.title)
                        .overlay {
                            if isLoading {
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .fill(Color.black.opacity(0.55))
                                    .overlay { ProgressView().controlSize(.small).tint(.moraMint) }
                            } else if isActive {
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .fill(Color.black.opacity(0.45))
                                    .overlay { NativePlayingIndicator(playing: store.miniPlaying) }
                            }
                        }
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 0.75))
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 5) {
                            Text(track.title)
                                .font(.body.weight(.medium))
                                .foregroundStyle(isActive || isLoading ? Color.moraMint : .white)
                                .lineLimit(1)
                            if hit.explicit {
                                Text("E").font(.system(size: 10, weight: .bold))
                                    .foregroundStyle(.white.opacity(0.75))
                                    .padding(.horizontal, 4)
                                    .padding(.vertical, 1)
                                    .background(Color.white.opacity(0.14), in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                            }
                        }
                        Text(track.artist).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                        MoraOrigin(source: source)
                        if !hit.tags.isEmpty { Text(hit.tags).font(.caption2).foregroundStyle(.secondary).lineLimit(1) }
                    }
                    Spacer(minLength: 0)
                    if track.liked { Image(systemName: "heart.fill").font(.caption).foregroundStyle(Color.moraMint) }
                    if hit.saved { Image(systemName: "checkmark").font(.caption).foregroundStyle(.secondary) }
                    Text(NativePlayerTime.text(track.duration)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }.frame(minHeight: 56).contentShape(Rectangle()).opacity(track.ok ? 1 : 0.45)
            }
            .buttonStyle(MoraRowPressStyle()).disabled(!track.ok)
            Menu {
                hitContextButtons(track, hit, source, session)
            } label: {
                Image(systemName: "ellipsis")
                    .foregroundStyle(.white.opacity(0.55))
                    .frame(width: 32, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(MoraPressStyle())
            .accessibilityLabel("Действия с треком")
        }
        .listRowBackground(Color.clear)
        .contextMenu {
            hitContextButtons(track, hit, source, session)
        }
        .swipeActions(edge: .leading) { actionButton("Следующим", "text.line.first.and.arrowtriangle.forward", "next", track, source, session).tint(.moraMint) }
        .swipeActions(edge: .trailing) { actionButton(track.liked ? "Убрать лайк" : "Нравится", "heart", "like", track, source, session).tint(.moraGold) }
        .accessibilityLabel(track.title + ", " + track.artist)
    }
    private func actionButton(_ title: String, _ symbol: String, _ kind: String, _ track: NativeTrack, _ source: String, _ session: String) -> some View {
        Button { act(kind, track: track, source: source, session: session) } label: { Label(title, systemImage: symbol) }
    }
    private func act(_ kind: String, track: NativeTrack, source: String, session: String, playlist: String? = nil) {
        guard let owner = batch, owner.key == key, results[source]?.session == session else { return }
        let isPlay = kind == "play"
        let row = session + "/" + track.id
        if isPlay ? loadingTrackId == row : busy { return }
        remember()
        if isPlay {
            playGeneration &+= 1
            loadingTrackId = row
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        } else { busy = true }
        let generation = playGeneration
        let requested = key, origin = store.path
        Task { @MainActor in
            defer {
                if !isPlay { busy = false }
                else if loadingTrackId == row && generation == playGeneration { loadingTrackId = nil }
            }
            guard key == requested, origin == store.path, results[source]?.session == session,
                  !isPlay || generation == playGeneration else { return }
            do {
                if store.sharedLibrary, store.catalog.searchSession(session) != nil {
                    let res = try await store.executeNativeSearchAction(kind: kind, trackId: track.id, sessionId: session, playlist: playlist)
                    if isPlay, generation != playGeneration { return }
                    guard key == requested, store.path == origin else { return }
                    if let path = res.go { store.go(path) }
                    if let id = res.versions { store.presentSearchVersions(id: id) }
                    if batch == owner, results[source]?.session == session, let updated = res.updated {
                        results[source] = updated
                    }
                    return
                }
                var args: [String: Any] = ["kind": kind, "id": track.id, "session": session]
                if let playlist { args["playlist"] = playlist }
                let value = try await store.call("searchAction", args, timeout: 180) as? [String: Any]
                if isPlay, generation != playGeneration { return }
                guard key == requested, store.path == origin else { return }
                if let path = value?["go"] as? String { store.go(path) }
                if let id = value?["versions"] as? String { store.presentVersions(id: id) }
                if ["like", "dislike", "save", "playlist"].contains(kind), results[source]?.session == session {
                    await load(source, batch: owner)
                }
            } catch {
                guard key == requested, store.path == origin, batch == owner, results[source]?.session == session else { return }
                if isPlay, (generation != playGeneration || NativeShellStore.isCancelled(error)) { return }
                failure = Self.message(error)
            }
        }
    }
    private func remember() {
        guard !query.isEmpty else { return }
        recent = [query] + Array(recent.filter { $0 != query }.prefix(11)); saveRecent()
    }
    private func saveRecent() { UserDefaults.standard.set(recent, forKey: "mora.nativeSearchRecent") }
    private func retry(_ source: String, more: Bool = false) {
        guard let batch, batch.key == key, !searching.contains(source), retries[source] == nil else { return }
        retries[source] = Task { @MainActor in
            defer { if self.batch == batch { retries[source] = nil } }
            await load(source, batch: batch, more: more)
        }
    }
    private func cancelRetries() {
        for task in retries.values { task.cancel() }
        retries.removeAll()
    }
    @MainActor private func search() async {
        guard !Task.isCancelled else { return }
        cancelRetries()
        let requested = NativeSearchBatch(key: key)
        if batch?.key != requested.key { results.removeAll() }
        batch = requested
        errors = [:]
        searching = []
        if store.offline || source == "local" || (query.isEmpty && source != "yandex") || (source == "yandex" && !store.ui.wave.yandex) {
            results = [:]
            return
        }
        await withTaskGroup(of: Void.self) { group in
            for source in sources { group.addTask { @MainActor in await load(source, batch: requested) } }
        }
    }
    @MainActor private func load(_ source: String, batch requested: NativeSearchBatch, more: Bool = false) async {
        guard !Task.isCancelled, batch == requested, key == requested.key, sources.contains(source),
              !store.offline, !searching.contains(source) else { return }
        searching.insert(source); errors[source] = nil
        defer { if batch == requested { searching.remove(source) } }
        do {
            let value: Any?
            if store.sharedLibrary && source == "yandex" {
                value = try await store.catalog.searchYandex(
                    query: query,
                    scope: scope,
                    more: more,
                    previousSession: more ? results[source]?.session : nil,
                    request: { try await NativeServerApp.request($0, $1, body: $2, timeout: 60) },
                    localLookup: { store.localCatalogTrack(provider: $0, externalId: $1) }
                )
            } else if store.sharedLibrary && Self.publicSources.contains(source) {
                value = try await store.catalog.searchPublic(
                    source: source,
                    query: query,
                    request: { try await NativeServerApp.request($0, $1, body: $2, timeout: 60) },
                    localLookup: { store.localCatalogTrack(provider: $0, externalId: $1) }
                )
            } else {
                var args: [String: Any] = ["source": source, "q": query, "scope": source == "yandex" ? scope : "all", "more": more]
                if more { args["session"] = results[source]?.session }
                value = try await store.call("search", args, timeout: 60)
            }
            guard batch == requested, key == requested.key, !Task.isCancelled else { return }
            guard let found = NativeSearchResults(value) else { throw NativeShellError.page }
            if source == "yandex", !more, let session = store.catalog.searchSession(found.session) {
                store.primeYandex(session.items)
            }
            if reduceMotion { results[source] = found }
            else { withAnimation(.easeOut(duration: 0.18)) { results[source] = found } }
        } catch {
            if batch == requested, key == requested.key, !Task.isCancelled, !(error is CancellationError) {
                errors[source] = Self.message(error)
            }
        }
    }
    private static func message(_ error: Error) -> String { (error as NSError).userInfo["WKJavaScriptExceptionMessage"] as? String ?? error.localizedDescription }
}

// MARK: «Ещё»

/// Grouped list of the app's other sections (native pages, NativePages.swift).
struct NativeMoreView: View {
    @EnvironmentObject private var store: NativeShellStore

    var body: some View {
        List {
            Section("Музыка") {
                link("/wave", "Моя волна", "Бесконечный поток под ваше настроение", "waveform", tint: .moraMint)
                link("/history", "История", "Что звучало и как сменялись треки", "clock.arrow.circlepath", tint: .moraGold)
                link("/statistics", "Статистика", "Музыка за последние 30 дней", "chart.bar.fill", tint: .moraGold)
                link("/year-in-review?from=more", "Итоги года", "Ваш музыкальный год в историях", "record.circle", tint: .moraMint)
                link("/duplicates", "Дубликаты", "Объединить одинаковые файлы", "square.on.square", tint: .moraMint)
                link("/smart-playlists", "Умные плейлисты", "Подборки по вашим правилам", "sparkles", tint: .moraGold)
                link("/downloads", "Загрузки", "Музыка на этом iPhone", "arrow.down.circle.fill", tint: .moraMint)
                link("/import", "Импорт", "Spotify, SoundCloud, Яндекс и другие", "square.and.arrow.down.fill", tint: .moraGold)
            }
            if !store.playlists.isEmpty {
                Section("Плейлисты") {
                    ForEach(store.playlists.prefix(6)) { p in
                        link("/playlist/\(p.id)", p.name, NativeText.tracks(p.count), "music.note.list", tint: .moraMint)
                    }
                    if store.playlists.count > 6 {
                        link("/library/playlists", "Показать ещё", "Все плейлисты", "chevron.forward", tint: .moraMint)
                    }
                }
            }
            Section("Приложение") {
                link("/lan-sync", "Синхронизация с ПК по Wi-Fi", "Handoff, пульт и обмен по сети", "wifi", tint: .moraMint)
                link("/sources", "Яндекс Музыка", "Аккаунт и синхронизация лайков", "person.crop.circle.fill", tint: .moraGold)
                link("/settings", "Настройки", "Переходы, громкость и офлайн", "gearshape.fill", tint: .moraMint)
                link("/sound", "Звук", "Эквалайзер и пресеты", "slider.vertical.3", tint: .moraMint)
                link("/diagnostics", "Диагностика AutoMix", "Всё ли в порядке со звуком и переходами", "waveform.path.ecg", tint: .moraGold)
            }
            Section {
                Button { store.setShown(false) } label: {
                    HStack(spacing: 14) {
                        NativeIconBadge(symbol: "globe", size: 32, tint: .moraMint)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Перейти на веб-интерфейс").foregroundStyle(Color.moraTextPrimary)
                            Text("Откроет полную веб-версию плеера").font(.footnote).foregroundStyle(Color.moraTextSecondary)
                        }
                        Spacer()
                        Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).foregroundStyle(Color.moraTextSecondary.opacity(0.6))
                    }
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(MoraRowPressStyle())
                .listRowBackground(Color.moraSurface)
            } footer: {
                Text("Вернуть нативный интерфейс можно в «Ещё» веб-версии.\nMORA \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")")
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Color.moraBackground)
        .navigationTitle("Ещё")
    }

    private func link(_ path: String, _ title: String, _ hint: String, _ symbol: String, tint: Color = .moraMint) -> some View {
        Button { store.go(path) } label: {
            HStack(spacing: 14) {
                NativeIconBadge(symbol: symbol, size: 32, tint: tint)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.body.weight(.medium)).foregroundStyle(Color.moraTextPrimary)
                    Text(hint).font(.footnote).foregroundStyle(Color.moraTextSecondary).lineLimit(1)
                }
                Spacer()
                Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).foregroundStyle(Color.moraTextSecondary.opacity(0.6))
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(MoraRowPressStyle())
        .accessibilityElement(children: .combine)
        .accessibilityHint(hint)
        .listRowBackground(Color.moraSurface)
    }
}


struct NativeLibraryView: View {
    @State private var filter = "all"
    @State private var creating = false
    @State private var playlistName = ""
    @Environment(\.accessibilityReduceMotion) private var reduced
    @EnvironmentObject private var store: NativeShellStore

    private static func encoded(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")) ?? value
    }

    private static func primaryArtist(_ raw: String) -> String {
        let separated = raw.replacingOccurrences(of: #"\s*[,;]\s*|\s+(?:feat\.?|ft\.?)\s+"#, with: "\u{1}", options: [.regularExpression, .caseInsensitive])
        let first = separated.split(separator: "\u{1}").first.map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) } ?? ""
        return first.isEmpty ? raw.trimmingCharacters(in: .whitespacesAndNewlines) : first
    }

    private var likedArtists: [(name: String, cover: String?)] {
        let likedSet = Set(store.likedArtists)
        var seen = Set<String>()
        var out: [(name: String, cover: String?)] = []
        for item in store.favoriteArtists where likedSet.contains(item.name.lowercased()) {
            let key = item.name.lowercased()
            if seen.insert(key).inserted { out.append(item) }
        }
        return out.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    var body: some View {
        let recentTracks = store.recentLibraryTracks.prefix(6)
        let all = filter == "all"
        List {
            MoraPageTitle(title: "Медиатека", create: { playlistName = ""; creating = true })
            MoraSwipePicker(choices: [("all", "Всё"), ("lists", "Плейлисты"), ("artists", "Артисты"), ("tracks", "Треки"), ("albums", "Альбомы")], selection: $filter)
                .listRowSeparator(.hidden).listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 8, trailing: 0))
            if all {
                HStack(spacing: 12) {
                    collectionShortcut("Любимое", count: store.liked.count, path: "/liked",
                                       symbol: "heart.fill", color: Color(red: 0.60, green: 0.22, blue: 0.34))
                    collectionShortcut("Загрузки", count: store.offlineTrackCount, path: "/downloads",
                                       symbol: "arrow.down.to.line", color: Color(red: 0.20, green: 0.37, blue: 0.58))
                }
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            }
            if all || filter == "lists" {
                if !store.playlists.isEmpty {
                    MoraPlaylistRail().listRowBackground(Color.clear).listRowSeparator(.hidden)
                }
                destination("Управление плейлистами", "music.note.list", "/library/playlists", count: store.playlists.count)
            }
            if all {
                destination("Яндекс Музыка", "waveform", "/sources", count: 0)
            }
            if all || filter == "albums" {
                destination("Альбомы", "square.stack", "/library/albums", count: store.albumCount)
            }
            if all || filter == "artists" {
                destination("Все артисты", "music.mic", "/library/artists", count: store.artistCount)
            }
            if (all || filter == "artists") && !likedArtists.isEmpty {
                Section {
                    ScrollView(.horizontal, showsIndicators: false) {
                        LazyHStack(alignment: .top, spacing: 14) {
                            ForEach(likedArtists.prefix(6), id: \.name) { item in
                                Button { store.openArtist(Self.primaryArtist(item.name)) } label: {
                                    VStack(spacing: 8) {
                                        NativeCover(url: store.portrait(item.name), size: 78, radius: 39, monogram: item.name)
                                            .overlay(Circle().stroke(Color.white.opacity(0.14), lineWidth: 1))
                                            .shadow(color: .black.opacity(0.32), radius: 8, y: 4)
                                        Text(item.name)
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(Color.moraTextPrimary)
                                            .lineLimit(1)
                                            .frame(width: 80)
                                    }
                                }
                                .buttonStyle(MoraPressStyle())
                                .accessibilityLabel(item.name)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                    .scrollClipDisabled()
                    .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 10, trailing: 16))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                } header: {
                    HStack {
                        Text("Любимые артисты").font(.title3.bold()).foregroundStyle(Color.moraTextPrimary).textCase(nil)
                        Spacer()
                        if likedArtists.count > 6 {
                            Button { store.go("/library/artists") } label: {
                                HStack(spacing: 4) { Text("Показать ещё"); Image(systemName: "chevron.forward").font(.caption.weight(.bold)) }
                                    .font(.subheadline.weight(.medium)).foregroundStyle(Color.moraMint).frame(minHeight: 44)
                            }
                            .buttonStyle(MoraPressStyle())
                        }
                    }
                }
            }

            if all || filter == "tracks" {
                destination("Все треки", "music.note", "/library/tracks", count: store.library.count)
            }
            if (all || filter == "tracks") && !recentTracks.isEmpty {
                Section {
                    LazyVGrid(columns: [GridItem(.flexible(), spacing: 14), GridItem(.flexible(), spacing: 14)], spacing: 18) {
                        ForEach(recentTracks) { track in
                            Button { store.playRecentLibraryTrack(track.id) } label: {
                                VStack(alignment: .leading, spacing: 6) {
                                    NativeCover(url: track.cover, radius: 12, monogram: track.title, aspectSquare: true)
                                        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Color.moraBorder, lineWidth: 0.75))
                                        .shadow(color: .black.opacity(0.24), radius: 8, y: 4)
                                    Text(track.title)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(Color.moraTextPrimary)
                                        .lineLimit(1)
                                    Text(track.artist)
                                        .font(.caption)
                                        .foregroundStyle(Color.moraTextSecondary)
                                        .lineLimit(1)
                                    MoraOrigin(source: track.provider)
                                }
                            }
                            .buttonStyle(MoraPressStyle())
                            .accessibilityElement(children: .combine)
                            .accessibilityHint("Играть")
                            .contextMenu { NativeTrackActions(track: track, play: { store.playRecentLibraryTrack(track.id) }) }
                        }
                    }
                    .padding(.top, 4)
                    .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 16, trailing: 16))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                } header: {
                    HStack {
                        Text("Недавно добавлено").font(.title3.bold()).foregroundStyle(Color.moraTextPrimary).textCase(nil)
                        Spacer()
                        if store.recentLibraryTracks.count > 6 {
                            Button { store.go("/library/tracks") } label: {
                                HStack(spacing: 4) { Text("Показать ещё"); Image(systemName: "chevron.forward").font(.caption.weight(.bold)) }
                                    .font(.subheadline.weight(.medium)).foregroundStyle(Color.moraMint).frame(minHeight: 44)
                            }
                            .buttonStyle(MoraPressStyle())
                        }
                    }
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background {
            ZStack {
                Color.moraBackground
                NativeAmbientGlow(color: store.ambientColor, playing: store.nowPlaying.playing)
            }
            .ignoresSafeArea()
        }
        .toolbar(.hidden, for: .navigationBar)
        .animation(reduced ? nil : .spring(response: 0.36, dampingFraction: 0.86), value: filter)
        .alert("Новый плейлист", isPresented: $creating) {
            TextField("Название", text: $playlistName)
            Button("Отмена", role: .cancel) {}
            Button("Создать") {
                let name = playlistName.trimmingCharacters(in: .whitespacesAndNewlines)
                store.run("act", ["name": "createPlaylist", "args": ["value": name]])
            }.disabled(playlistName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    private func collectionShortcut(_ title: String, count: Int, path: String, symbol: String, color: Color) -> some View {
        Button { store.go(path) } label: {
            VStack(alignment: .leading, spacing: 5) {
                Image(systemName: symbol).font(.title3.weight(.semibold)).padding(.bottom, 15)
                Text(title).font(.headline).lineLimit(1).minimumScaleFactor(0.75)
                Text(NativeText.tracks(count)).font(.caption).foregroundStyle(.white.opacity(0.77))
            }
            .padding(14)
            .frame(maxWidth: .infinity, minHeight: 106, alignment: .leading)
            .foregroundStyle(.white)
            .background(LinearGradient(colors: [color, color.opacity(0.45)], startPoint: .topTrailing, endPoint: .bottomLeading),
                        in: RoundedRectangle(cornerRadius: 18))
        }
        .buttonStyle(MoraPressStyle())
        .accessibilityElement(children: .combine)
    }

    private func destination(_ title: String, _ symbol: String, _ path: String, count: Int) -> some View {
        Button { store.go(path) } label: {
            HStack(spacing: 14) {
                Image(systemName: symbol).frame(width: 26).foregroundStyle(Color.moraTextPrimary)
                Text(title).font(.body.weight(.medium)).foregroundStyle(Color.moraTextPrimary)
                Spacer()
                if count > 0 {
                    Text("\(count)")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(Color.moraTextSecondary)
                }
                Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).foregroundStyle(Color.moraTextSecondary.opacity(0.6))
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(MoraRowPressStyle())
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }
}


// Only the light field ticks. The sheet, controls and catalog stay outside the timeline.
private struct MoraAurora: View {
    let colors: [Color]
    let strength: Double
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        TimelineView(.animation(paused: reduced || phase != .active)) { frame in
            Canvas { context, size in
                let t = frame.date.timeIntervalSinceReferenceDate * 1.35
                let w = size.width, h = size.height
                let palette = colors + [.indigo, .cyan, .pink]
                context.blendMode = .plusLighter
                for i in palette.indices {
                    let a = t + Double(i) * 1.26
                    let y = h * 0.5
                    let crest = w * (0.50 + 0.16 * sin(a))
                    let height = h * (0.23 + 0.12 * cos(a * 1.5))
                    let left = CGPoint(x: 0, y: y)
                    let right = CGPoint(x: w, y: y)
                    var ribbon = Path()
                    ribbon.move(to: left)
                    for pass in [CGFloat(1), CGFloat(-1)] {
                        let x = pass > 0 ? 0.0 : w
                        let peak = y + pass * height + 0.14 * h * sin(a)
                        ribbon.addCurve(to: CGPoint(x: crest, y: peak),
                            control1: CGPoint(x: x + pass * w * 0.28, y: y),
                            control2: CGPoint(x: crest - pass * w * 0.12, y: peak))
                        ribbon.addCurve(to: pass > 0 ? right : left,
                            control1: CGPoint(x: crest + pass * w * 0.12, y: peak),
                            control2: CGPoint(x: w - x - pass * w * 0.28, y: y))
                    }
                    let gradient = Gradient(colors: [.clear, palette[i].opacity(i < 2 ? 0.72 : 0.38), .clear])
                    context.fill(ribbon, with: .linearGradient(gradient, startPoint: left, endPoint: right))
                }
            }
            .blur(radius: 12)
            .drawingGroup()
        }
        .scaleEffect(x: 1, y: strength)
        .animation(reduced ? nil : .spring(duration: 0.55), value: strength)
        .accessibilityHidden(true)
    }
}

private struct MoraWaveSegments: View {
    let options: [[String]]
    let value: String
    let choose: (String) -> Void
    @Namespace private var motion
    @Environment(\.accessibilityReduceMotion) private var reduced

    private func strip(expand: Bool) -> some View {
        HStack(spacing: 0) {
            ForEach(options, id: \.self) { option in
                let active = option[0] == value
                Button {
                    if !active { UISelectionFeedbackGenerator().selectionChanged(); choose(option[0]) }
                } label: {
                    Text(option[1]).font(.subheadline.weight(active ? .semibold : .regular))
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(.horizontal, 12).frame(maxWidth: expand ? .infinity : nil, minHeight: 46)
                        .foregroundStyle(.white.opacity(active ? 1 : 0.68))
                        .background {
                            if active { Capsule().fill(.white.opacity(0.13)).matchedGeometryEffect(id: "highlight", in: motion) }
                        }.contentShape(Capsule())
                }.buttonStyle(.plain).accessibilityAddTraits(active ? .isSelected : []).id(option[0])
            }
        }.padding(3).background(.white.opacity(0.065), in: Capsule())
        .animation(reduced ? nil : .spring(duration: 0.36), value: value)
    }
    var body: some View {
        ViewThatFits(in: .horizontal) {
            strip(expand: true)
            ScrollViewReader { reader in
                ScrollView(.horizontal, showsIndicators: false) {
                    strip(expand: false)
                }.onAppear { reader.scrollTo(value, anchor: .center) }
            }
        }
    }
}

struct MoraGlowWaveSheet: View {
    @EnvironmentObject private var store: NativeShellStore
    @Environment(\.dismiss) private var dismiss
    @AppStorage("mora.discovery.source") private var saved = "duo"
    @State private var catalog = ""
    @State private var groups: [NativeWaveState.Group] = []
    @State private var original = NativeWaveState.Filters()
    @State private var draft = NativeWaveState.Filters()
    @State private var drafts: [Bool: NativeWaveState.Filters] = [:]
    @State private var draftAccount: Int?
    @State private var loadedKey: NativeWaveState.TuningKey?
    private var ready: Bool { loadedKey == tuningKey }
    @State private var saving = false
    @State private var error: String?
    @State private var retry = 0
    @State private var detent = PresentationDetent.fraction(0.84)

    private var tuningKey: NativeWaveState.TuningKey {
        .init(catalog: catalog, retry: retry, generation: store.catalog.yandexGeneration)
    }
    private var own: Bool { catalog == "own" }
    private var ya: Bool { catalog == "yandex" }
    private var source: NativeWaveSource { own ? .own : ya ? .yandex : .online }
    private var feeds: [[String]] {
        if store.offline { return [["own", "Моя коллекция"]] }
        return MoraFeed.choices(linked: store.ui.wave.yandex).map {
            [$0.rawValue, $0 == .duo ? "YouTube" : $0 == .yandex ? "Яндекс" : $0.title]
        } + [["own", "Коллекция"]]
    }
    private var headline: String {
        if ya {
            for group in groups {
                let key = group.selected(draft)
                if !key.isEmpty, let choice = group.options.first(where: { $0[0] == key }) { return choice[1] }
            }
            return "Моя волна"
        }
        return draft.diversity == "discover" ? "Открытия" : draft.diversity == "familiar" ? "Знакомое" : "Баланс"
    }
    private var caption: String {
        if ya { return store.homeBasis?.source == "yandex" ? "По мотивам · " + (store.homeBasis?.title ?? "") : "Яндекс Музыка" }
        return draft.diversity == "discover" ? "Больше новых треков" : draft.diversity == "familiar" ? "Ближе к любимому" : "Любимое и новые находки"
    }
    private var spectrum: some View {
        let colors = MoraFeed(rawValue: catalog)?.colors ?? [.mint, .blue]
        let intensity = ya ? min(1.2, 0.8 + Double(draft.seeds.count) * 0.12) :
            (draft.diversity == "familiar" ? 0.65 : draft.diversity == "discover" ? 1.18 : 0.92)
        return ZStack {
            MoraAurora(colors: colors, strength: intensity)
            VStack(spacing: 6) {
                Text(headline).font(.system(size: 36, weight: .semibold, design: .rounded))
                    .minimumScaleFactor(0.58).lineLimit(2)
                Text(caption).font(.subheadline).foregroundStyle(.white.opacity(0.9))
            }.multilineTextAlignment(.center).shadow(color: .black.opacity(0.85), radius: 8)
                .padding(.horizontal, 16).contentTransition(.opacity).animation(.easeInOut(duration: 0.24), value: headline)
        }.frame(minHeight: 176)
    }

    private func title(_ text: String) -> some View {
        Text(text).font(.subheadline).foregroundStyle(.secondary).frame(maxWidth: .infinity)
    }

    @ViewBuilder private var controls: some View {
        if ya {
            ForEach(groups) { group in
                VStack(spacing: 8) {
                    title(group.title)
                    MoraWaveSegments(options: group.options, value: group.selected(draft)) { key in
                        group.choose(key, in: &draft)
                    }
                }
            }
        } else {
            MoraWaveSegments(options: [["familiar","Знакомое"],["balanced","Баланс"],["discover","Открытия"]],
                             value: draft.diversity) { draft.diversity = $0 }
            VStack(spacing: 8) {
                title("Энергия")
                MoraWaveSegments(options: [["calm","Спокойнее"],["normal","В моём ритме"],["energetic","Бодрее"]],
                                 value: draft.mood) { draft.mood = $0 }
            }
            Toggle(isOn: Binding(get: { draft.mode == "mix" }, set: { draft.mode = $0 ? "mix" : "normal" })) {
                Text("Для микса").font(.body.weight(.medium))
                Text(own ? "Ближе по темпу и тональности" : "Больше ремиксов в подборке").font(.footnote).foregroundStyle(.secondary)
            }.padding(.horizontal, 8).tint(.moraMint)
        }
    }

    var body: some View {
        VStack(spacing: 12) {
            HStack {
                Text("Настроить волну").font(.title2.weight(.semibold))
                Spacer()
                Button("Сбросить") {
                    if ya { draft.seeds = [] }
                    else { draft.mood = "normal"; draft.mode = "normal"; draft.diversity = "balanced" }
                }.font(.subheadline).foregroundStyle(.secondary).disabled(!ready).frame(minHeight: 44)
            }.padding(.top, 22)
            ScrollView {
                VStack(spacing: 20) {
                    VStack(spacing: 8) {
                        title(MoraFeed(rawValue: catalog)?.title ?? "Моя коллекция")
                        MoraWaveSegments(options: feeds, value: catalog) { choice in
                            if ready { drafts[ya] = draft }
                            loadedKey = nil
                            catalog = choice
                        }
                    }
                    if ready {
                        spectrum
                        controls
                    } else if error == nil { ProgressView().frame(height: 180) }
                    if let error {
                        Text(error).font(.subheadline).foregroundStyle(.secondary)
                        if !ready { Button("Повторить") { retry += 1 } }
                    }
                }.padding(.bottom, 14)
            }.scrollIndicators(.hidden)
            Button { Task { await save() } } label: {
                ZStack {
                    Text("Применить").font(.headline).opacity(saving ? 0 : 1)
                    if saving { ProgressView().tint(.black) }
                }.foregroundStyle(.black).frame(maxWidth: .infinity, minHeight: 54)
                    .background(.white.opacity(ready ? 1 : 0.4), in: Capsule())
            }.disabled(!ready || store.ui.wave.loading).padding(.bottom, 10)
        }.disabled(saving).interactiveDismissDisabled(saving)
        .padding(.horizontal, 18).tint(.white)
        .presentationDetents([.fraction(0.84), .large], selection: $detent)
        .onAppear {
            let initial = store.waveSource ?? store.ui.wave.preferred
            catalog = store.offline || initial == .own ? "own" : initial == .yandex && store.ui.wave.yandex ? "yandex" : saved == "soundcloud" ? saved : "duo"
        }
        .onChange(of: store.ui.wave.yandex) { _, linked in if !linked && ya { catalog = "duo" } }
        .onChange(of: store.offline) { _, offline in if offline { catalog = "own" } }
        .task(id: tuningKey) { [tuningKey] in
            guard !catalog.isEmpty, tuningKey == self.tuningKey else { return }
            error = nil
            loadedKey = nil
            do {
                let result = try await store.wave.tuning(yandex: ya) { try await NativeServerApp.request($0, $1, body: $2) }
                guard !Task.isCancelled, tuningKey == self.tuningKey else { return }
                if ya, draftAccount != tuningKey.account {
                    drafts[true] = nil
                    draftAccount = tuningKey.account
                }
                original = result.0
                draft = drafts[ya] ?? original
                groups = result.1
                loadedKey = tuningKey
            } catch {
                guard !Task.isCancelled, tuningKey == self.tuningKey else { return }
                self.error = filterError(error, fallback: "Не удалось загрузить настройки волны.")
            }
        }
    }

    @MainActor private func save() async {
        guard ready, !saving, !ya || store.ui.wave.yandex, own || !store.offline else { return }
        saving = true
        error = nil
        defer { saving = false }
        let queue = NativeQueueController.shared
        let request = queue.waveRequestId
        let selected = tuningKey
        let target = source
        let changed = draft != original
        do {
            if changed {
                try await store.wave.save(draft, yandex: ya) { try await NativeServerApp.request($0, $1, body: $2) }
            }
            // A path update can select the local tab while the write is in flight.
            // Only an explicit Apply on that tab may switch the playing queue.
            let current = selected == tuningKey && (own || !store.offline) && (!ya || store.ui.wave.yandex)
            let ownsQueue = request == queue.waveRequestId
            if changed {
                store.waveSettingsDismissed(request: request,
                    retune: current && ownsQueue && queue.waveSource == target.rawValue)
            }
            guard current else { return }
            guard ownsQueue else { dismiss(); return }
            if !own { saved = selected.catalog }
            store.waveSource = target
            if own, request == queue.waveRequestId, let active = queue.waveSource, active != "own",
               NativeMixHost.shared.snapshot["playing"] as? Bool == true { store.run("wave", ["source": "own"]) }
            dismiss()
        } catch {
            guard selected == tuningKey, request == queue.waveRequestId, !Task.isCancelled else { return }
            self.error = filterError(error, fallback: "Не удалось сохранить настройки. Попробуйте ещё раз.")
        }
    }

    private func filterError(_ error: Error, fallback: String) -> String {
        guard let failure = error as? NativeServer.RequestFailure else { return fallback }
        switch failure.providerCode {
        case "auth": return "Войдите в Яндекс Музыку заново, чтобы изменить фильтры."
        case "denied": return "Настройки Волны недоступны для этого аккаунта."
        case "rate_limit", "service":
            if let delay = failure.retryAfterSeconds, delay > 0 {
                return "Яндекс Музыка временно недоступна. Повторите через " + String(delay) + " с."
            }
            return fallback
        case "offline": return "Нет сети. Фильтры можно будет изменить после подключения."
        case "timeout", "connection", "dns": return "Яндекс Музыка не отвечает. Повторите попытку позже."
        default: return fallback
        }
    }
}


extension NativeShellStore {
    @MainActor func primeYandex(_ items: [[String: Any]], tapped: Bool = false, probe: Bool = true) {
        guard !offline, ui.wave.yandex else { return }
        let ids = items.prefix(2).compactMap { item -> String? in
            guard item["playable"] as? Bool != false,
                  let id = (item["externalId"] ?? item["id"]) as? String,
                  id.range(of: "^[0-9]{1,24}(:[0-9]{1,24})?$", options: .regularExpression) != nil else { return nil }
            return id
        }
        guard !ids.isEmpty else { return }
        let generation = catalog.yandexGeneration
        if !tapped { pendingYandexWarm?.cancel() }
        let job = Task { @MainActor [weak self] in
            if !tapped {
                do { try await Task.sleep(nanoseconds: 350_000_000) } catch { return }
            }
            guard let self, !self.offline, self.ui.wave.yandex, self.catalog.yandexGeneration == generation,
                  UIApplication.shared.applicationState == .active else { return }
            await withTaskGroup(of: Void.self) { group in
                if probe {
                    group.addTask {
                        _ = try? await NativeServerApp.request("POST", "/api/providers/yandex/warm", body: ["ids": ids], timeout: 3)
                    }
                }
                for id in ids {
                    group.addTask {
                        guard !Task.isCancelled else { return }
                        await NativeMediaLoader(http: .sharedHTTPS).warmYandex(id, ticket: NativePreparationTicket())
                    }
                }
            }
        }
        if !tapped { pendingYandexWarm = job }
    }
}
