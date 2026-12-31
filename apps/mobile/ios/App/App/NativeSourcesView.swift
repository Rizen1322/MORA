import SwiftUI
import UIKit

/// Account forms talk to the app-process JSC API, including while WebContent is suspended.
struct NativeSourcesView: View {
    @EnvironmentObject private var store: NativeShellStore
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var account: NativeSourceAccount?
    @State private var settings: NativeSettingsState?
    @State private var catalog: [String: Any]?
    @State private var values: [String: String] = [:]
    @State private var likes: NativeSourceLikes?
    @State private var likesFailure: String?
    @State private var failure: String?
    @State private var message: String?
    @State private var busy = false
    @State private var generation = 0
    @State private var readingLikes = false
    @State private var disconnecting = false
    @State private var cancellingImport = false

    private let request: NativeSourcesState.Request = { method, path, body in
        try await NativeServerApp.request(method, path, body: body)
    }
    private var importLikes: Bool { settings?.bool("yandex", "importLikes", fallback: true) != false }

    var body: some View {
        MoraPreferenceScroll {
            if let failure {
                MoraPreferenceGroup {
                    Text(failure).foregroundStyle(.red)
                    Button("Повторить") { Task { await load(force: true) } }.disabled(busy)
                }
            }
            if let message { MoraPreferenceGroup { Text(message).foregroundStyle(.secondary) } }
            if let account {
                connection(account)
                if account.linked {
                    if settings != nil { synchronization; restored }
                    if importLikes { likesImport }
                    MoraPreferenceGroup {
                        sourceNavRow("Поиск в Яндексе", symbol: "magnifyingglass", tint: .moraMint) { store.go("/search?src=yandex") }
                        sourceNavRow("Мои плейлисты Яндекса", symbol: "music.note.list", tint: .moraMint) { store.go("/yandex-playlists") }
                        sourceNavRow("Моя волна Яндекса", symbol: "waveform", tint: .moraGold) { store.waveSource = .yandex; store.go("/wave") }
                    }
                }
                if account.hasSecret || account.connected {
                    MoraPreferenceGroup {
                        Button("Отключить аккаунт", role: .destructive) { disconnecting = true }.disabled(busy)
                    }
                }
            } else if failure == nil { ProgressView("Проверяем подключение…") }
            MoraPreferenceGroup {
                Text("SoundCloud, YouTube и YouTube Music доступны через поиск без подключения аккаунта.").foregroundStyle(.secondary)
            }
        }

        .moraPreferences(.moraGold)
        .tint(Color.moraMint)
        .navigationTitle("Подключения")
        .accessibilityIdentifier("native-sources-screen")
        .toolbar {
            if busy { ToolbarItem(placement: .topBarTrailing) { ProgressView() } }
        }
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: account?.linked)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: settings != nil)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: importLikes)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: likes?.state)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: failure)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: message)
        .refreshable { await load(force: true) }
        .task { await load() }
        .task(id: "\(account?.linked == true)|\(importLikes)|\(busy)|\(scenePhase == .active)") {
            guard account?.linked == true && importLikes && scenePhase == .active && !busy else { return }
            while !Task.isCancelled {
                await loadLikes()
                if !readingLikes && likesFailure == nil && likes?.active != true && likes?.busy != true { break }
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in Task { await load(force: true) } }
        .onDisappear { values.removeAll() }
        .confirmationDialog("Отключить Яндекс Музыку?", isPresented: $disconnecting, titleVisibility: .visible) {
            Button("Отключить", role: .destructive) { disconnect() }
        } message: { Text("Токен будет удалён. Музыка, уже добавленная в медиатеку, сохранится.") }
        .confirmationDialog("Завершить импорт лайков?", isPresented: $cancellingImport, titleVisibility: .visible) {
            Button("Завершить импорт", role: .destructive) { changeLikes("cancel") }
        } message: { Text("Уже добавленные треки останутся в медиатеке.") }
    }

    private func sourceNavRow(_ title: String, symbol: String, tint: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                NativeIconBadge(symbol: symbol, size: 28, tint: tint)
                Text(title).foregroundStyle(Color.moraTextPrimary)
                Spacer(minLength: 8)
                Image(systemName: "chevron.forward")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.white.opacity(0.35))
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(MoraRowPressStyle())
    }

    private func connection(_ account: NativeSourceAccount) -> some View {
        MoraPreferenceGroup {
            VStack(alignment: .leading, spacing: 9) {
                Image(systemName: "waveform").font(.title2.weight(.semibold)).foregroundStyle(Color.moraGold)
                Text("Яндекс Музыка").font(.title2.weight(.semibold))
                if let name = account.name, !name.isEmpty {
                    Text(name).font(.subheadline)
                }
                Label(account.label, systemImage: account.connected ? "checkmark.circle" : "person.crop.circle")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(.white.opacity(0.82))
                if !account.detail.isEmpty {
                    Text(account.detail).font(.footnote).foregroundStyle(.white.opacity(0.75))
                }
            }
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(18)
            .background {
                RoundedRectangle(cornerRadius: 22)
                    .fill(LinearGradient(
                        colors: [Color(red: 0.41, green: 0.22, blue: 0.08), Color(red: 0.16, green: 0.12, blue: 0.16)],
                        startPoint: .topTrailing, endPoint: .bottomLeading
                    ))
            }

            .listRowSeparator(.hidden)
            if !account.connected {
                ForEach(account.fields) { field in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(field.title).font(.subheadline)
                        credential(field, account)
                        if field.secret, let url = URL(string: "https://ym-token.marshal.dev/") {
                            Link("Токен Яндекс Музыки", destination: url)
                                .font(.caption).accessibilityHint("Откроется сторонний сайт")
                        }
                        if !field.help.isEmpty { Text(field.help).font(.caption).foregroundStyle(.secondary) }
                    }
                }
                if !account.fields.isEmpty {
                    Button { connect(account) } label: {
                        Text(account.hasSecret ? "Проверить подключение" : "Подключить Яндекс")
                            .font(.headline)
                            .frame(maxWidth: .infinity, minHeight: 46)
                            .foregroundStyle(Color.moraBackground)
                            .background(Color.moraMint.opacity(busy ? 0.5 : 1), in: Capsule())
                    }
                    .buttonStyle(MoraPressStyle())
                    .disabled(busy).accessibilityIdentifier("sources.connect")
                }
                ForEach(account.docs.filter { $0.host != "ym-token.marshal.dev" }, id: \.absoluteString) { url in Link(url.host ?? "Помощь со входом", destination: url) }
            }
        } footer: { Text("Аккаунт нужен для вашей волны, лайков и плейлистов Яндекса.") }

    }

    private func credential(_ field: NativeSourceAccount.Field, _ account: NativeSourceAccount) -> some View {
        let binding = Binding(get: { values[field.key] ?? (field.secret ? "" : account.config[field.key] ?? "") }, set: { values[field.key] = $0 })
        let placeholder = field.placeholder.isEmpty && field.secret && account.hasSecret ? "Сохранён — оставьте пустым" : field.placeholder
        return Group {
            if field.secure { SecureField(placeholder, text: binding) }
            else { TextField(placeholder, text: binding) }
        }
        .textInputAutocapitalization(.never).autocorrectionDisabled()
        .disabled(busy).privacySensitive().accessibilityLabel(field.title)
    }

    private var synchronization: some View {
        MoraPreferenceGroup {
            sync("Лайки", "syncLikes", "Нравится в MORA ставит лайк в Яндексе")
            sync("Дизлайки", "syncDislikes", "Не нравится в MORA ставит дизлайк в Яндексе")
            sync("Новые лайки при запуске", "autoImportLikes", "Добавлять в «Любимое» новые лайки из Яндекса после включения. Автозагрузка — в настройках загрузок.")
            sync("Импорт лайков в медиатеку", "importLikes", "Коллекция Яндекса попадает в «Любимое»")
            sync("Обучение «Моей волны»", "waveFeedback", "Яндекс узнаёт, что прозвучало и что пропущено")
        } header: { Text("Синхронизация") }

    }

    /// Restored recordings are tried before the account stream; any failure falls back silently.
    private var restored: some View {
        MoraPreferenceGroup {
            Toggle(isOn: Binding(
                get: { settings?.bool("yandex", "uncensored", fallback: false) == true },
                set: { save("uncensored", $0) }
            )) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Без цензуры")
                    Text("Восстановленные версии из FckCensorData и FkCensorData").font(.caption).foregroundStyle(.secondary)
                }
            }.disabled(busy)
            if settings?.bool("yandex", "uncensored", fallback: false) == true {
                Text(catalogSummary).font(.caption).foregroundStyle(.secondary)
            }
        } header: { Text("Воспроизведение") } footer: {
            Text("Если замена недоступна или длительность отличается, играет оригинал того же трека.")
        }

    }

    private func sync(_ title: String, _ key: String, _ detail: String) -> some View {
        Toggle(isOn: Binding(get: { settings?.bool("yandex", key, fallback: key != "autoImportLikes") == true }, set: { save(key, $0) })) {
            VStack(alignment: .leading, spacing: 4) { Text(title); Text(detail).font(.caption).foregroundStyle(.secondary) }
        }.disabled(busy)
    }

    private var catalogSummary: String {
        guard let catalog else { return "Каталог ещё не загружен" }
        if let error = catalog["error"] as? String, !error.isEmpty { return "Каталог недоступен: \(error)" }
        let entries = (catalog["entries"] as? NSNumber)?.intValue ?? 0
        if catalog["ready"] as? Bool == true { return entries > 0 ? "В каталоге \(entries) записей" : "Каталог пуст" }
        return catalog["loading"] as? Bool == true ? "Загружаем каталог…" : "Каталог не загружен"
    }

    private var likesImport: some View {
        MoraPreferenceGroup {
            if let likesFailure {
                Text(likesFailure).foregroundStyle(.red)
                Button("Обновить состояние") { Task { await loadLikes() } }.disabled(busy)
            } else {
                if let likes {
                    ProgressView(value: likes.progress) { Text(likes.title) }
                    Text("В Любимом: \(likes.done) из \(likes.total) · ошибок: \(likes.failed) · пропущено: \(likes.skipped)")
                        .font(.caption.monospacedDigit())
                        .contentTransition(.numericText())
                        .foregroundStyle(.secondary)
                    if likes.duplicates + likes.unavailable > 0 {
                        Text("Из пропущенных: повторы — \(likes.duplicates), недоступны — \(likes.unavailable)")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    if !likes.message.isEmpty { Text(likes.message).font(.caption).foregroundStyle(.secondary) }
                    if likes.active { Button("Приостановить") { changeLikes("pause") }.disabled(busy) }
                    else if !likes.finished { Button("Продолжить") { changeLikes("resume") }.disabled(busy || likes.busy) }
                    if likes.finished { Button("Обновить коллекцию") { changeLikes("start") }.disabled(busy || likes.busy) }
                    if !likes.active && likes.state != "cancelled" && likes.failed > 0 {
                        Button("Повторить ошибки") { changeLikes("retry") }.disabled(busy || likes.busy)
                    }
                    if !likes.finished { Button("Завершить импорт", role: .destructive) { cancellingImport = true }.disabled(busy) }
                    if likes.done > 0 { Button("Открыть Любимое") { store.go("/liked") } }
                } else {
                    Button("Добавить все лайки в Любимое") { changeLikes("start") }.disabled(busy)
                }
            }
        } header: { Text("Любимое из Яндекса") } footer: { Text("Перенесите коллекцию лайков в MORA. Подготовка треков продолжится после закрытия этой страницы.") }

    }

    @MainActor private func load(force: Bool = false) async {
        guard !busy else { return }
        busy = true; generation &+= 1
        defer { busy = false }
        do {
            let version = store.catalog.yandexGeneration
            let account = try await NativeSourcesState.account(force: force, request: request)
            guard !Task.isCancelled, version == store.catalog.yandexGeneration else { return }
            self.account = account
            store.updateYandexConnection(account.linked)
            let loaded = try NativeSettingsState(await request("GET", "/api/settings", nil))
            settings = loaded
            if loaded.bool("yandex", "uncensored", fallback: false) {
                catalog = try? await request("GET", "/api/providers/yandex/uncensored", nil)
            } else { catalog = nil }
            failure = nil
        } catch is CancellationError {} catch { failure = error.localizedDescription }
    }
    @MainActor private func loadLikes() async {
        guard !busy, !readingLikes else { return }
        let current = generation
        readingLikes = true
        defer { readingLikes = false }
        do {
            let value = try await NativeSourcesState.likes(request: request)
            guard !Task.isCancelled, current == generation else { return }
            likes = value; likesFailure = nil
        } catch is CancellationError {} catch {
            if !Task.isCancelled && current == generation { likesFailure = error.localizedDescription }
        }
    }
    private func perform(_ operation: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true; generation &+= 1; failure = nil; message = nil
        Task { @MainActor in
            defer { busy = false }
            do { try await operation() } catch { failure = error.localizedDescription }
        }
    }
    private func connect(_ account: NativeSourceAccount) {
        perform {
            let connected = try await NativeSourcesState.connect(account, values: values, request: request)
            values.removeAll()
            self.account = connected
            likes = nil
            likesFailure = nil
            settings = nil
            catalog = nil
            store.updateYandexConnection(connected.linked, credentialsChanged: true)
            message = "Яндекс подключён"
            let loaded = try NativeSettingsState(await request("GET", "/api/settings", nil))
            settings = loaded
            if loaded.bool("yandex", "uncensored", fallback: false) {
                catalog = try? await request("GET", "/api/providers/yandex/uncensored", nil)
            } else { catalog = nil }
        }
    }
    private func disconnect() {
        perform {
            try await NativeSourcesState.disconnect(request: request)
            values.removeAll(); account = nil; likes = nil; likesFailure = nil
            settings = nil; catalog = nil
            store.updateYandexConnection(false, credentialsChanged: true); message = "Аккаунт отключён"
            account = try await NativeSourcesState.account(request: request)
        }
    }
    private func save(_ key: String, _ value: Bool) {
        guard !busy else { return }
        let previous = settings
        settings = try? settings?.replacing("yandex", key, with: value)
        perform {
            do {
                settings = try NativeSettingsState(await request("PUT", "/api/settings", NativeSettingsState.patch("yandex", key, value)))
                if key == "uncensored" {
                    NativeQueueController.shared.refreshUpcomingRecordings()
                    if value { catalog = try? await request("GET", "/api/providers/yandex/uncensored", nil) }
                    else { catalog = nil }
                    if value {
                        Task { @MainActor in
                            try? await Task.sleep(for: .seconds(1))
                            guard settings?.bool("yandex", "uncensored", fallback: false) == true else { return }
                            catalog = try? await request("GET", "/api/providers/yandex/uncensored", nil)
                        }
                    }
                }
            } catch {
                settings = previous
                throw error
            }
        }
    }
    private func changeLikes(_ action: String) {
        perform {
            try await NativeSourcesState.changeLikes(action, request: request)
            do {
                likes = try await NativeSourcesState.likes(request: request)
                likesFailure = nil
            }
            catch { likesFailure = "Команда выполнена. Не удалось обновить состояние: \(error.localizedDescription)" }
            store.refreshLibrary()
        }
    }
}
