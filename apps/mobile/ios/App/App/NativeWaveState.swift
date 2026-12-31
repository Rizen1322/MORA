import Foundation

/// Native Wave settings and /wave page backed directly by JSC API (GET/PUT /api/settings,
/// GET /api/providers/yandex/wave/settings). Playback launch/skip commands still route to
/// the queue controller (stage 4).
final class NativeWaveState {
    typealias Request = (_ method: String, _ path: String, _ body: [String: Any]?) async throws -> [String: Any]

    struct TuningKey: Equatable {
        let catalog: String
        let retry: Int
        let account: Int
        init(catalog: String, retry: Int, generation: Int) {
            self.catalog = catalog
            self.retry = retry
            account = catalog == "yandex" ? generation : 0
        }
    }

    struct Filters: Equatable {
        var seeds: [String] = []
        var mood = "normal"
        var diversity = "balanced"
        var mode = "normal"
        init(_ value: [String: Any] = [:]) {
            seeds = value["yandexSeeds"] as? [String] ?? []
            mood = value["mood"] as? String ?? "normal"
            diversity = value["diversity"] as? String ?? "balanced"
            mode = value["mode"] as? String ?? "normal"
        }
        func patch(yandex: Bool) -> [String: Any] {
            if yandex { return ["yandexSeeds": seeds] }
            return ["mood": mood, "diversity": diversity, "mode": mode]
        }
        func searchQuery(_ seed: String) -> String {
            var query = seed
            if mood == "calm" { query += " chill" }
            if mood == "energetic" { query += " energetic" }
            if mode == "mix" { query += " remix" }
            return query
        }
    }

    struct Group: Identifiable {
        let id: String
        let title: String
        let options: [[String]]
        init?(_ raw: [String: Any]) {
            guard let id = raw["id"] as? String, !id.isEmpty else { return nil }
            self.id = id
            title = raw["name"] as? String ?? id
            let values = raw["values"] as? [[String: Any]] ?? []
            var seen = Set<String>()
            let pairs: [[String]] = values.compactMap {
                guard let key = $0["seed"] as? String, !key.isEmpty, seen.insert(key).inserted,
                      let name = $0["name"] as? String else { return nil }
                return [key, name]
            }
            guard !pairs.isEmpty else { return nil }
            options = [["", "Авто"]] + pairs
        }
        func selected(_ filters: Filters) -> String {
            options.first { filters.seeds.contains($0[0]) }?[0] ?? ""
        }
        func choose(_ seed: String, in filters: inout Filters) {
            let keys = Set(options.map { $0[0] })
            guard keys.contains(seed) else { return }
            filters.seeds.removeAll { keys.contains($0) }
            if !seed.isEmpty { filters.seeds.append(seed) }
        }
    }

    func tuning(yandex: Bool, request: Request) async throws -> (Filters, [Group]) {
        let account = accountGeneration
        let result = try await request("GET", "/api/settings", nil)
        try Task.checkCancellation()
        guard let raw = result["wave"] as? [String: Any] else { throw URLError(.cannotParseResponse) }
        guard yandex else { return (Filters(raw), []) }
        guard account == accountGeneration else { throw CancellationError() }
        let response = try await request("GET", "/api/providers/yandex/wave/settings", nil)
        try Task.checkCancellation()
        let rows = response["groups"] as? [[String: Any]] ?? []
        let groups = rows.compactMap(Group.init)
        guard !groups.isEmpty else { throw URLError(.resourceUnavailable) }
        try remember(rows, account: account)
        return (Filters(raw), groups)
    }

    func save(_ draft: Filters, yandex: Bool, request: Request) async throws {
        let account = accountGeneration
        try Task.checkCancellation()
        _ = try await request("PUT", "/api/settings", ["wave": draft.patch(yandex: yandex)])
        try markChange(yandex: yandex, account: account)
    }

    // Public catalog search returns no reliable BPM. Prefer explicit mixes and
    // use listening history for familiarity without discarding unknown songs.
    static func ranked(_ items: [[String: Any]], filters: Filters, library: [String: NativeTrack]) -> [[String: Any]] {
        let scored = items.enumerated().compactMap { i, item -> (Int, Int, [String: Any])? in
            let track = library[item["libraryTrackId"] as? String ?? ""]
            guard (track?.reaction ?? 0) >= 0 else { return nil }
            let known = track?.liked == true || (track?.playCount ?? 0) > 0
            var score = known ? (filters.diversity == "discover" ? -2 : filters.diversity == "familiar" ? 2 : 0) : 0
            let name = (item["title"] as? String ?? "").lowercased()
            if filters.mode == "mix" && name.contains("mix") { score += 1 }
            return (score, i, item)
        }
        return scored.sorted { $0.0 == $1.0 ? $0.1 < $1.1 : $0.0 > $1.0 }.map { $0.2 }
    }

    func labels(_ filters: Filters, yandex: Bool) -> [String] {
        if yandex {
            let options = (cachedYandexGroups ?? []).flatMap { $0["values"] as? [[String: Any]] ?? [] }
            return filters.seeds.map { seed in
                options.first(where: { $0["seed"] as? String == seed })?["name"] as? String ?? "Фильтр"
            }
        }
        var labels: [String] = []
        if filters.mood == "calm" { labels.append("Спокойнее") }
        if filters.mood == "energetic" { labels.append("Бодрее") }
        if filters.diversity == "discover" { labels.append("Открытия") }
        if filters.diversity == "familiar" { labels.append("Любимое") }
        if filters.mode == "mix" { labels.append("Для микса") }
        return labels
    }

    private let stateLock = NSLock()
    private var generation = 0
    private var accountGeneration: Int { stateLock.withLock { generation } }
    private var lastGroups: (rows: [[String: Any]], uptime: TimeInterval)?
    private var cachedYandexGroups: [[String: Any]]? {
        stateLock.withLock {
            guard let lastGroups, ProcessInfo.processInfo.systemUptime - lastGroups.uptime < 300 else { return nil }
            return lastGroups.rows
        }
    }
    private var changes = Set<String>()
    var changedSources: Set<String> { stateLock.withLock { changes } }

    func accountChanged() {
        stateLock.withLock {
            generation &+= 1
            lastGroups = nil
            changes.remove("yandex")
        }
    }

    private func remember(_ rows: [[String: Any]], account: Int) throws {
        try stateLock.withLock {
            guard account == generation, !Task.isCancelled else { throw CancellationError() }
            if !rows.isEmpty { lastGroups = (rows, ProcessInfo.processInfo.systemUptime) }
        }
    }

    private func markChange(yandex: Bool, account: Int) throws {
        try stateLock.withLock {
            guard !yandex || account == generation else { throw CancellationError() }
            changes.formUnion(yandex ? ["yandex"] : ["own", "online"])
        }
    }

    func takeChanges() -> Set<String> {
        stateLock.withLock { defer { changes.removeAll() }; return changes }
    }

    static func handles(_ path: String) -> Bool {
        path == "/wave"
    }

    static func supports(_ name: String) -> Bool {
        name == "set" || name == "yandexSeed"
    }

    func settingsPage(_ source: String, request: Request) async throws -> [String: Any] {
        guard ["own", "online", "yandex"].contains(source) else {
            throw NSError(domain: "NativeWaveState", code: 1, userInfo: [NSLocalizedDescriptionKey: "Неизвестный источник волны"])
        }
        let account = accountGeneration
        let settings = try await request("GET", "/api/settings", nil)
        try Task.checkCancellation()
        let wave = settings["wave"] as? [String: Any] ?? [:]
        let section = try await tuningSection(source: source, wave: wave, account: account, request: request)
        return ["title": "Настроить волну", "sections": [section]]
    }

    func page(source explicitSource: String?, ui: NativeUiState, byId: [String: NativeTrack], libraryCount: Int, request: Request) async throws -> [String: Any] {
        let account = accountGeneration
        let settings = try await request("GET", "/api/settings", nil)
        try Task.checkCancellation()
        let wave = settings["wave"] as? [String: Any] ?? [:]
        let yandex = ui.wave.yandex
        let active = ui.wave.active?.rawValue
        let waveOn = active != nil
        let resolvedSource: String = {
            if let explicitSource, ["own", "online", "yandex"].contains(explicitSource) {
                if explicitSource != "yandex" || yandex { return explicitSource }
            }
            if let active { return active }
            return yandex ? "yandex" : "own"
        }()
        let selected = waveOn && active == resolvedSource
        let playing = selected && ui.wave.playing
        let unavailable = resolvedSource == "own" ? libraryCount == 0 : (resolvedSource == "yandex" && !yandex)
        let loading = ui.wave.loading

        var sourceOptions: [[String]] = [["own", "Моя коллекция"], ["online", "Онлайн-радио"]]
        if yandex { sourceOptions.append(["yandex", "Яндекс Музыка"]) }

        var stageRows: [[String: Any]] = [
            ["kind": "choice", "title": "Источник", "value": resolvedSource, "act": ["name": "waveSource", "args": [:]], "options": sourceOptions],
            [
                "kind": "button",
                "title": selected ? (playing ? "Пауза" : "Продолжить") : (loading ? "Подбираю музыку…" : (resolvedSource == "online" ? "Включить радио" : "Поймать волну")),
                "symbol": playing ? "pause.fill" : "play.fill",
                "style": "primary",
                "disabled": !selected && (loading || unavailable),
                "act": ["name": "waveLaunch", "args": ["source": resolvedSource]],
            ],
        ]
        if selected {
            stageRows.append(["kind": "button", "title": "Другой трек", "symbol": "forward.fill", "act": ["name": "next", "args": [:]]])
        }
        if unavailable && !selected {
            stageRows.append(resolvedSource == "own"
                ? ["kind": "link", "title": "Добавьте музыку в медиатеку, чтобы начать", "path": "/library"]
                : ["kind": "link", "title": "Подключите Яндекс Музыку", "path": "/sources"])
        }
        if let err = ui.wave.error, !err.isEmpty {
            stageRows.append(["kind": "text", "title": err, "tone": "error"])
        }

        var tuning = try await tuningSection(source: resolvedSource, wave: wave, account: account, request: request)
        tuning["title"] = "Настроить звучание"

        var nowRows: [[String: Any]] = []
        if waveOn, let now = ui.now {
            let track = byId[now.id]
            let liked = (track?.reaction ?? 0) > 0
            let sourceName = active == "online" ? "Онлайн-радио" : active == "yandex" ? "Яндекс Музыка" : "Моя коллекция"
            var item: [String: Any] = [
                "kind": "item",
                "title": track?.title ?? now.title,
                "subtitle": "\(track?.artist ?? now.artist) · \(sourceName)",
                "actions": [
                    ["title": liked ? "Убрать из любимого" : "Нравится", "symbol": liked ? "heart.fill" : "heart",
                     "act": ["name": "react", "args": ["id": now.id, "value": liked ? 0 : 1]]],
                    ["title": "Не нравится, убрать из волны", "symbol": "hand.thumbsdown", "destructive": true,
                     "act": ["name": "react", "args": ["id": now.id, "value": -1]]],
                ],
            ]
            if let cover = track?.cover ?? now.cover { item["cover"] = cover }
            nowRows.append(item)
        } else {
            nowRows.append(["kind": "text", "title": "Всё начинается с вас", "detail": "Лайкайте то, что цепляет. Волна подстроится под ваш вкус."])
        }

        var nextRows: [[String: Any]] = []
        let currentIndex = ui.queue.firstIndex { $0.entryId == ui.now?.entryId } ?? (ui.queue.isEmpty ? -1 : 0)
        if waveOn, currentIndex >= 0 {
            let upcoming = ui.queue.dropFirst(currentIndex + 1).prefix(5)
            for (offset, entry) in upcoming.enumerated() {
                guard let track = byId[entry.trackId] else { continue }
                var row: [String: Any] = [
                    "kind": "item",
                    "title": track.title,
                    "subtitle": track.artist,
                    "act": ["name": "jump", "args": ["index": ui.stationIndex + currentIndex + 1 + offset]],
                ]
                if let cover = track.cover { row["cover"] = cover }
                nextRows.append(row)
            }
            let left = max(0, ui.stationCount - ui.stationIndex - 1)
            if left > upcoming.count {
                nextRows.append(["kind": "button", "title": "Вся очередь", "symbol": "list.bullet", "act": ["name": "queue", "args": [:]]])
            }
            var page: [String: Any] = [
                "title": "Моя волна",
                "sections": [
                    ["footer": "Музыка, которая чувствует ваш ритм.", "rows": stageRows],
                    tuning,
                    ["title": "Сейчас в эфире", "rows": nowRows, "footer": "Волна учитывает лайки, дослушивания и пропуски. «Не нравится» убирает трек из подборки."],
                    ["title": "На подходе", "footer": loading ? "Готовим продолжение…" : Self.tracksWord(left), "rows": nextRows],
                ],
            ]
            if loading { page["refresh"] = 2 }
            return page
        }

        var page: [String: Any] = [
            "title": "Моя волна",
            "sections": [
                ["footer": "Музыка, которая чувствует ваш ритм.", "rows": stageRows],
                tuning,
                ["title": "Ваша частота", "rows": nowRows, "footer": "Волна учитывает лайки, дослушивания и пропуски. «Не нравится» убирает трек из подборки."],
                ["title": "На подходе", "footer": loading ? "Готовим продолжение…" : "Запустите волну — здесь появятся следующие треки вашей подборки.", "rows": nextRows],
            ],
        ]
        if loading { page["refresh"] = 2 }
        return page
    }

    func consumeChange() -> Bool { !takeChanges().isEmpty }

    func execute(_ name: String, _ args: [String: Any], request: Request) async throws -> String? {
        let account = accountGeneration
        try Task.checkCancellation()
        if name == "set" {
            guard let group = args["group"] as? String, group == "wave",
                  let key = args["key"] as? String, !key.isEmpty else {
                throw NSError(domain: "NativeWaveState", code: 2, userInfo: [NSLocalizedDescriptionKey: "Некорректный параметр волны"])
            }
            var value: Any = args["value"] ?? NSNull()
            if let map = args["map"] as? [String: Any], let mapped = map[String(describing: value)] {
                value = mapped
            }
            _ = try await request("PUT", "/api/settings", ["wave": [key: value]])
            try markChange(yandex: key == "yandexSeeds", account: account)
            return nil
        }
        if name == "yandexSeed" {
            let group = Set(args["group"] as? [String] ?? [])
            let picked = (args["value"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let current = try await request("GET", "/api/settings", nil)
            guard account == accountGeneration, !Task.isCancelled else { throw CancellationError() }
            let wave = current["wave"] as? [String: Any] ?? [:]
            var seeds = (wave["yandexSeeds"] as? [String] ?? []).filter { !group.contains($0) }
            if !picked.isEmpty { seeds.append(picked) }
            _ = try await request("PUT", "/api/settings", ["wave": ["yandexSeeds": seeds]])
            try markChange(yandex: true, account: account)
            return nil
        }
        throw NSError(domain: "NativeWaveState", code: 3, userInfo: [NSLocalizedDescriptionKey: "Неизвестное действие волны"])
    }

    private func tuningSection(source: String, wave: [String: Any], account: Int, request: Request) async throws -> [String: Any] {
        var rows: [[String: Any]] = []
        if source == "yandex" {
            guard account == accountGeneration else { throw CancellationError() }
            let groups: [[String: Any]]?
            if let cachedYandexGroups {
                groups = cachedYandexGroups
            } else if let response = try? await request("GET", "/api/providers/yandex/wave/settings", nil),
                      let loaded = response["groups"] as? [[String: Any]] {
                try remember(loaded, account: account)
                groups = loaded
            } else {
                groups = nil
            }
            guard !Task.isCancelled, account == accountGeneration else { throw CancellationError() }
            let seeds = Set(wave["yandexSeeds"] as? [String] ?? [])
            if let groups {
                if groups.isEmpty {
                    rows.append(["kind": "text", "title": "Яндекс пока не вернул доступные настройки. Попробуйте позже."])
                } else {
                    for g in groups {
                        let name = g["name"] as? String ?? ""
                        let values = g["values"] as? [[String: Any]] ?? []
                        let groupSeeds = values.compactMap { $0["seed"] as? String }
                        let selected = groupSeeds.first(where: { seeds.contains($0) }) ?? ""
                        var options: [[String]] = [["", "По умолчанию"]]
                        for v in values {
                            if let seed = v["seed"] as? String, let title = v["name"] as? String {
                                options.append([seed, title])
                            }
                        }
                        rows.append([
                            "kind": "choice",
                            "title": name,
                            "value": selected,
                            "options": options,
                            "act": ["name": "yandexSeed", "args": ["group": groupSeeds]],
                            "disabled": wave.isEmpty,
                        ])
                    }
                }
            } else {
                rows.append(["kind": "text", "title": "Не удалось получить настройки Яндекса.", "tone": "warn"])
            }
            return ["title": "Подбор Яндекса", "footer": "Активная волна сразу подберёт другой трек по новым настройкам Яндекса.", "rows": rows]
        }

        let online = source == "online"
        let mood = wave["mood"] as? String ?? "normal"
        let diversity = wave["diversity"] as? String ?? "balanced"
        let mode = wave["mode"] as? String ?? "normal"

        let moodDetail: String = online
            ? "Энергия учитывается у уже проанализированных записей."
            : (mood == "calm" ? "Выдохнуть и замедлиться" : mood == "energetic" ? "Добавить движения" : "Знакомый ритм вашего дня")
        let diversityDetail: String? = online ? nil
            : (diversity == "discover" ? "Больше музыки, которую вы ещё не слышали" : diversity == "familiar" ? "Ближе к тому, что уже нравится" : "Знакомые треки и новые находки")
        let mixDetail: String = online
            ? "Близкие BPM и тональности получают приоритет, когда есть анализ."
            : (mode == "mix" ? "Больше совместимых по ритму треков" : "Подбор прежде всего по вашему вкусу")

        var diversityRow: [String: Any] = [
            "kind": "choice",
            "title": online ? "Знакомое и новое" : "Характер",
            "value": diversity,
            "options": [["familiar", online ? "Ближе к любимому" : "Любимое"], ["balanced", "Вперемешку"], ["discover", "Открытия"]],
            "act": ["name": "set", "args": ["group": "wave", "key": "diversity"]],
            "disabled": wave.isEmpty,
        ]
        if let diversityDetail { diversityRow["detail"] = diversityDetail }

        rows = [
            ["kind": "choice", "title": "Энергия", "detail": moodDetail, "value": mood,
             "options": [["calm", "Спокойнее"], ["normal", "В моём ритме"], ["energetic", "Бодрее"]],
             "act": ["name": "set", "args": ["group": "wave", "key": "mood"]], "disabled": wave.isEmpty],
            diversityRow,
            ["kind": "toggle", "title": "Для микса", "detail": mixDetail, "on": mode == "mix",
             "act": ["name": "set", "args": ["group": "wave", "key": "mode", "map": ["true": "mix", "false": "normal"]]], "disabled": wave.isEmpty],
        ]
        return [
            "title": online ? "Радио по вашему вкусу" : "Характер подборки",
            "footer": "Активная волна сразу подберёт другой трек по новым настройкам.",
            "rows": rows,
        ]
    }

    private static func tracksWord(_ n: Int) -> String {
        let m10 = n % 10, m100 = n % 100
        let word = (m10 == 1 && m100 != 11) ? "трек" : ([2, 3, 4].contains(m10) && ![12, 13, 14].contains(m100) ? "трека" : "треков")
        return "\(n) \(word)"
    }
}
