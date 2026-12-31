import SwiftUI
import UIKit
import UniformTypeIdentifiers

extension NativeLayoutAccent {
    func color(light: Bool) -> Color {
        let hex: Int
        switch self {
        case .theme: return .moraMint
        case .mint: hex = light ? 0x126946 : 0x64E7A8
        case .rose: hex = light ? 0x9E2E55 : 0xFF9AB7
        case .amber: hex = light ? 0x845005 : 0xFFCB69
        case .blue: hex = light ? 0x235998 : 0x8EC5FF
        case .violet: hex = light ? 0x694197 : 0xCDB0FF
        }
        return Color(red: Double(hex >> 16) / 255, green: Double((hex >> 8) & 255) / 255, blue: Double(hex & 255) / 255)
    }
}

extension NativeLayoutFont {
    var design: Font.Design {
        switch self {
        case .system: return .default
        case .rounded: return .rounded
        case .serif: return .serif
        case .monospaced: return .monospaced
        }
    }
}

/// Settings are fetched and saved in the app-process server; no page description or page command.
enum MoraPreference: String, CaseIterable {
    case quality = "Качество звука"
    case playback = "Воспроизведение"
    case downloads = "Загрузки"
    case appearance = "Внешний вид"
    case data = "Данные и копии"

    // Native-only destinations stay in the tab stack without creating web routes.
    var route: String { "preference:" + String(describing: self) }
    static func resolve(_ route: String) -> Self? {
        guard route.hasPrefix("preference:") else { return nil }
        return allCases.first { $0.route == route }
    }
}

// Keep system form semantics, Dynamic Type and accessibility while sharing the Arc palette.
struct MoraSettingsCanvas: View {
    let tint: Color
    var body: some View {
        ZStack(alignment: .top) {
            Color.moraBackground
            RadialGradient(colors: [tint.opacity(0.15), tint.opacity(0.07), .clear],
                           center: .topTrailing, startRadius: 0, endRadius: 410)
            RadialGradient(colors: [Color.indigo.opacity(0.085), .clear],
                           center: .topLeading, startRadius: 0, endRadius: 310)
        }.ignoresSafeArea().allowsHitTesting(false)
    }
}

struct MoraPreferenceScroll<Content: View>: View {
    @ViewBuilder let content: () -> Content
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 26) { content() }
                .padding(.horizontal, 20).padding(.top, 14).padding(.bottom, 36)
                .frame(maxWidth: 700, alignment: .leading)
        }
        .scrollDismissesKeyboard(.interactively)
        .buttonStyle(MoraRowPressStyle())
    }
}

struct MoraPreferenceGroup<Content: View, Heading: View, Note: View>: View {
    private let content: Content
    private let heading: Heading
    private let note: Note
    @Environment(\.accessibilityReduceMotion) private var reduced

    init(@ViewBuilder content: () -> Content,
         @ViewBuilder header: () -> Heading = { EmptyView() },
         @ViewBuilder footer: () -> Note = { EmptyView() }) {
        self.content = content()
        self.heading = header()
        self.note = footer()
    }

    init(_ title: String, @ViewBuilder content: () -> Content) where Heading == Text, Note == EmptyView {
        self.content = content()
        self.heading = Text(title)
        self.note = EmptyView()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            heading.font(.subheadline.weight(.medium)).foregroundStyle(.secondary)
                .accessibilityAddTraits(.isHeader).padding(.horizontal, 6)
            VStack(alignment: .leading, spacing: 22) { content }
                .font(.body).frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16).padding(.vertical, 19)
                .background(Color.primary.opacity(0.033), in: RoundedRectangle(cornerRadius: 25, style: .continuous))
            note.font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 6)
        }
        .scrollTransition(.interactive, axis: .vertical) { content, phase in
            content.opacity(reduced || phase.isIdentity ? 1 : 0.84)
                .scaleEffect(reduced || phase.isIdentity ? 1 : 0.984)
        }
    }
}

extension View {
    func moraPreferences(_ tint: Color) -> some View {
        self.background { MoraSettingsCanvas(tint: tint) }
    }
}

extension MoraPreference {
    var hue: Color {
        switch self {
        case .quality: return .cyan
        case .playback: return .purple
        case .downloads: return .blue
        case .appearance: return .pink
        case .data: return .moraGold
        }
    }
}

struct MoraSettingsHome: View {
    @EnvironmentObject private var store: NativeShellStore

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 26) {
                MoraPageTitle(title: "Настройки", isSettings: true)
                group("Музыка") {
                    preference(.quality, "waveform", "Поток, Lossless и Hi-Res")
                    route("Звук", "slider.horizontal.3", "Эквалайзер и пресеты", "/sound")
                    preference(.playback, "play.circle", "Громкость, радио и сведение")
                    preference(.downloads, "arrow.down.to.line", "Офлайн и кэш")
                }
                group("Подключения") {
                    route("Импорт плейлистов", "square.and.arrow.down", "Spotify, SoundCloud, Яндекс и другие", "/import")
                    route("Яндекс Музыка", "record.circle", store.ui.wave.yandex ? "Синхронизация и UnCensored" : "Подключить аккаунт", "/sources")
                    route("Связь с ПК", "laptopcomputer", "Синхронизация по Wi-Fi", "/lan-sync")
                }
                group("Приложение") {
                    preference(.appearance, "paintpalette", "Тема, главная и плеер")
                    preference(.data, "externaldrive", "Медиатека и резервные копии")
                }
            }
            .padding(.horizontal, 22).padding(.bottom, 24)
        }
        .background { MoraSettingsCanvas(tint: .purple) }
        .toolbar(.hidden, for: .navigationBar)
        .accessibilityIdentifier("native-settings-screen")
    }

    private func group<Rows: View>(_ title: String, @ViewBuilder rows: () -> Rows) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.subheadline.weight(.medium)).foregroundStyle(.secondary).padding(.leading, 6).accessibilityAddTraits(.isHeader)
            VStack(spacing: 0) { rows() }
                .padding(.horizontal, 16).padding(.vertical, 4)
                .background(Color.primary.opacity(0.038), in: RoundedRectangle(cornerRadius: 24, style: .continuous))
        }
    }

    private func preference(_ value: MoraPreference, _ icon: String, _ detail: String) -> some View {
        NavigationLink(value: value.route) { row(value.rawValue, icon, detail, tint: value.hue) }
            .buttonStyle(MoraRowPressStyle())
    }

    private func route(_ title: String, _ icon: String, _ detail: String, _ path: String) -> some View {
        Button { store.go(path) } label: { row(title, icon, detail) }
            .buttonStyle(MoraRowPressStyle())
    }

    private func row(_ title: String, _ icon: String, _ detail: String, tint: Color = .moraGold) -> some View {
        HStack(spacing: 14) {
            Image(systemName: icon).font(.system(size: 19, weight: .medium))
                .foregroundStyle(tint).frame(width: 40, height: 40)
                .background(tint.opacity(0.12), in: Circle())
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.body.weight(.medium))
                Text(detail).font(.footnote).foregroundStyle(Color.moraTextSecondary)
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Color.moraTextSecondary)
        }
        .foregroundStyle(Color.moraTextPrimary)
        .padding(.vertical, 14).frame(minHeight: 68)
        .contentShape(Rectangle()).accessibilityElement(children: .combine)
    }
}

struct NativeSettingsView: View {
    @EnvironmentObject private var store: NativeShellStore
    @ObservedObject private var themeManager = MoraThemeManager.shared
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var settings: NativeSettingsState?
    @State private var confirmed: NativeSettingsState?
    @State private var busy = false
    @State private var loading = false
    @State private var editingSlider = false
    @State private var settingsEdit = 0
    @State private var mixEdits = NativeMixEdits()
    @State private var failure: String?
    @State private var message: String?
    @State private var advanced = false
    let section: MoraPreference

    init(section: MoraPreference) { self.section = section }
    @AppStorage("mora.yandex.quality") private var quality = "high"
    @State private var showDjStylesSheet = false
    @State private var genreEffect = "club-vinyl-brake"
    @State private var health: [String: Any]?
    @State private var healthFailure: String?
    @State private var importing = false
    @State private var backup: NativeSettingsBackup?
    @State private var clearCache = false
    @State private var share: NativeSettingsShareItem?
    @State private var shareCleanup: URL?

    private var off: Bool { settings?.bool("automix", "enabled", fallback: true) == false }
    private var stems: Bool { settings?.bool("automix", "stemMixing", fallback: true) != false }
    private var handoff: Bool { settings?.bool("automix", "eqHandoff", fallback: true) != false }

    var body: some View {
        MoraPreferenceScroll {
            if let failure {
                MoraPreferenceGroup {
                    Text(failure).foregroundStyle(.red)
                    Button("Повторить") { Task { await load() } }.disabled(busy)
                }
            }
            if let message { MoraPreferenceGroup { Text(message).foregroundStyle(.secondary) } }
            if settings != nil {
                if section == .quality { qualitySection }
                if section == .playback {
                    mixSwitch
                    MoraPreferenceGroup("Кроссфейд") {
                        slider("Длительность", "fallbackSeconds", 6, 1...15, 1, "с",
                               "Когда AutoMix выключен в очереди, следующий трек плавно сменяет текущий. На коротких треках переход может быть короче.")
                    }
                    playback
                    MoraPreferenceGroup {
                        NavigationLink {
                            autoMixSettings
                        } label: {
                            HStack {
                                label("Настроить AutoMix", "DJ-профиль, стили и переходы в альбомах")
                                Spacer()
                                Image(systemName: "chevron.right").font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                if section == .appearance { appearance }
                if section == .downloads { downloads }
                if section == .data {
                    more
                    backups
                    MoraPreferenceGroup {
                        Toggle("Расширенные настройки", isOn: $advanced)
                    } footer: { Text("Служебные сведения и кэш звука.") }

                    if advanced { services }
                }
            } else if failure == nil { ProgressView("Загружаем настройки…") }
        }

        .moraPreferences(section.hue)
        .tint(Color.moraMint)
        .navigationTitle(section.rawValue)
        .navigationBarTitleDisplayMode(.large)
        .toolbar(.visible, for: .navigationBar)
        .accessibilityIdentifier("native-settings-screen")
        .toolbar {
            if busy { ToolbarItem(placement: .topBarTrailing) { ProgressView() } }
        }
        .animation(reduceMotion ? nil : .smooth(duration: 0.28), value: advanced)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: off)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: settings?.string("automix", "entryMode", fallback: "smart"))
        .animation(reduceMotion ? nil : .easeOut(duration: 0.22), value: backup?.name)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: failure)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: message)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: settings != nil)
        .refreshable { await load() }
        .task {
            await load()
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(10)) } catch { return }
                guard store.activeTab == .settings else { continue }
                await load(silent: true) // The player and backup restore can change settings while this screen remains open.
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            if store.activeTab == .settings { Task { await load(silent: true) } }
        }
        .task(id: advanced && store.activeTab == .settings) {
            guard advanced && store.activeTab == .settings else { return }
            while !Task.isCancelled {
                await loadHealth()
                do { try await Task.sleep(for: .seconds(10)) } catch { return }
            }
        }
        .confirmationDialog("Очистить кэш звука?", isPresented: $clearCache, titleVisibility: .visible) {
            Button("Очистить", role: .destructive) { clearAudioCache() }
        } message: { Text("Декодированный звук и сохранённые планы переходов будут созданы заново при воспроизведении. Медиатека, анализ и история сохранятся.") }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.json], allowsMultipleSelection: false, onCompletion: inspectBackup)
        .sheet(item: $share, onDismiss: discardShare) { NativeSettingsShareSheet(url: $0.url) }
    }

    private var qualitySection: some View {
        VStack(alignment: .leading, spacing: 24) {
            MoraPreferenceGroup {
                HStack(spacing: 10) {
                    Image("YandexMusic").resizable().frame(width: 26, height: 26).clipShape(RoundedRectangle(cornerRadius: 7))
                    Text("Яндекс Музыка").font(.headline)
                }
                qualityOption("economy", "Экономия", "Меньше мобильного трафика")
                qualityOption("high", "Высокое", "Сжатый поток")
                qualityOption("lossless", "Lossless", "FLAC при наличии, иначе MP3")
            } footer: {
                Text("Выбор действует со следующего запроса потока. Для других сервисов формат зависит от источника.")
            }
            if !store.player.entryId.isEmpty {
                MoraPreferenceGroup("Сейчас играет") {
                    HStack(spacing: 12) {
                        NativeCover(url: store.byId[store.player.trackId]?.cover, size: 52, radius: 11, image: store.artwork, monogram: store.player.title)
                        VStack(alignment: .leading, spacing: 5) {
                            Text(store.player.title).font(.headline).lineLimit(1)
                            StreamQualityLabel(entry: store.player.entryId).foregroundStyle(.secondary)
                        }
                    }
                }
            }
            DisclosureGroup("Что означает Hi-Res") {
                Text("Пометка относится к файлам FLAC и ALAC выше 48 кГц. Микшер работает на 48 кГц.")
                    .font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).padding(.top, 8)
            }.padding(.horizontal, 8)
        }
    }

    private func qualityOption(_ value: String, _ title: String, _ detail: String) -> some View {
        Button {
            quality = value
        } label: {
            HStack(spacing: 12) {
                label(title, detail)
                Spacer()
                Image(systemName: quality == value ? "checkmark.circle.fill" : "circle")
                    .font(.title3).foregroundStyle(quality == value ? Color.moraMint : Color.secondary)
                    .contentTransition(.symbolEffect(.replace))
            }.frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(MoraRowPressStyle()).accessibilityAddTraits(quality == value ? .isSelected : [])
    }

    private var autoMixSettings: some View {
        MoraPreferenceScroll {
            if let failure {
                MoraPreferenceGroup { Text(failure).foregroundStyle(.red) }
            }
            mixSwitch
            transitions
            advancedTransitions
        }

        .moraPreferences(.indigo)
        .tint(Color.moraMint)
        .navigationTitle("AutoMix")
        .task { await load(silent: true) }
        .onReceive(NotificationCenter.default.publisher(for: Notification.Name("MoraMixModeChanged"))) { note in
            if let enabled = note.object as? Bool { reflectMixMode(enabled) }
        }
        .navigationBarTitleDisplayMode(.large)
        .sheet(isPresented: $showDjStylesSheet) { djStylesSheet }
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: off)
        .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: settings?.string("automix", "entryMode", fallback: "smart"))
    }

    private func reflectMixMode(_ enabled: Bool) {
        mixEdits.note(enabled: enabled)
        if let updated = try? settings?.replacing("automix", "enabled", with: enabled) { settings = updated }
        if let updated = try? confirmed?.replacing("automix", "enabled", with: enabled) { confirmed = updated }
    }

    private var mixSwitch: some View {
        Toggle(isOn: Binding(get: { !off }, set: { enabled in
            guard !busy else { return }
            busy = true
            failure = nil
            let previous = !off
            reflectMixMode(enabled)
            Task { @MainActor in
                defer { busy = false }
                do { try await NativeQueueController.shared.saveMixMode(enabled: enabled) }
                catch {
                    reflectMixMode(previous)
                    failure = error.localizedDescription
                }
            }
        })) {
            HStack(spacing: 14) {
                Image(systemName: "waveform.path").font(.title2)
                    .symbolEffect(.bounce, value: off)
                VStack(alignment: .leading, spacing: 5) {
                    Text("AutoMix").font(.title3.weight(.semibold))
                    Text(off ? "Сейчас работает кроссфейд" : "Переход подбирается для каждой пары треков")
                        .font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .disabled(busy || settings == nil)
        .padding(18)
        .background(LinearGradient(colors: [Color.indigo.opacity(off ? 0.1 : 0.35), Color.pink.opacity(0.08)], startPoint: .topLeading, endPoint: .bottomTrailing), in: RoundedRectangle(cornerRadius: 24))
    }

    private var transitions: some View {
        let disabledSet = Set(settings?.stringArray("automix", "disabledDjStyles") ?? [])
        let enabledCount = max(0, NativeSettingsState.djStyles.count - disabledSet.count)
        let selectedProfile = settings?.string("automix", "djProfile", fallback: "balanced") ?? "balanced"
        let profileDetail = NativeSettingsState.djProfiles.first(where: { $0.id == selectedProfile })?.subtitle ?? ""
        return MoraPreferenceGroup {
            Toggle(isOn: Binding(get: { !store.albumTransitions.enabled }, set: { store.saveAlbumTransitions(!$0) })) {
                label("Альбомы без наложения", "Треки одного альбома идут подряд, как задумал автор")
            }
            .disabled(busy || settings == nil)
            VStack(alignment: .leading, spacing: 6) {
                Text("DJ-профиль").foregroundStyle(Color.moraTextPrimary).font(.headline)
                Picker("DJ-профиль", selection: Binding(
                    get: { selectedProfile },
                    set: { save("automix", "djProfile", $0) }
                )) {
                    ForEach(NativeSettingsState.djProfiles, id: \.id) { profile in
                        Text(profile.title).tag(profile.id)
                    }
                }
                .pickerStyle(.segmented)
                if !profileDetail.isEmpty {
                    Text(profileDetail).font(.caption).foregroundStyle(.secondary)
                }
            }
            .disabled(busy || off)
            .opacity(off ? 0.48 : 1)
            Button { showDjStylesSheet = true } label: {
                HStack(spacing: 12) {
                    NativeIconBadge(symbol: "slider.horizontal.2.square.on.square", size: 28, tint: .moraMint)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Стили DJ-переходов").foregroundStyle(Color.moraTextPrimary)
                        Text("Включено \(enabledCount) из \(NativeSettingsState.djStyles.count)").font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).foregroundStyle(Color.moraTextSecondary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(MoraRowPressStyle())
            .disabled(busy || off)
            .opacity(off ? 0.48 : 1)
            toggle("Сводить по «Следующий»", "automix", "mixOnNext", true, "Первое нажатие — короткий переход, второе — сразу", disabled: off)
        } header: { Text("Переходы") }

    }
    private var playback: some View {
        MoraPreferenceGroup("Радио и громкость") {
            toggle("Радио после очереди", "wave", "continueRadio", true, "Когда альбом или плейлист закончился, играет похожая музыка")
            picker("Громкость", "automix", "loudnessTarget", "-16", [("off", "Выключено"), ("-14", "Громче (−14 LUFS)"), ("-16", "Обычно (−16 LUFS)"), ("-18", "Тише, больше запаса (−18 LUFS)")], "Выравнивает громкость разных треков", numeric: true)
        }
    }
    private var downloads: some View {
        MoraPreferenceGroup {
            toggle("Скачивать лайкнутые", "downloads", "autoLiked", false, "Любимое из YouTube, SoundCloud и Яндекса сохраняется на iPhone")
            toggle("Только Wi-Fi", "downloads", "wifiOnly", false, "Фоновые загрузки ждут Wi-Fi")
            picker("Держать волну скачанной", "downloads", "keepWave", "0", [("0", "Выключено"), ("5", "5 треков"), ("10", "10 треков"), ("20", "20 треков"), ("50", "50 треков")], "Следующие треки волны сохраняются с учётом лимита кэша", numeric: true)
            picker("Держать любимое в кэше", "downloads", "keepLikes", "0", [("0", "Выключено"), ("10", "10 треков"), ("25", "25 треков"), ("50", "50 треков"), ("100", "100 треков"), ("200", "200 треков")], "Последние лайкнутые треки защищены от автоочистки", numeric: true)
            picker("Лимит кэша для дороги", "downloads", "maxCacheGb", "4", [("0.5", "0,5 ГБ"), ("1", "1 ГБ"), ("2", "2 ГБ"), ("4", "4 ГБ"), ("8", "8 ГБ"), ("16", "16 ГБ")], "Старые незакреплённые загрузки удаляются автоматически", numeric: true)
            link("Загрузки", "/downloads", "arrow.down.circle.fill")
        } header: { Text("Для дороги и офлайн") } footer: {
            Text(settings?.bool("downloads", "wifiOnly", fallback: false) == true ? "Фоновые загрузки ждут подключения к Wi-Fi." : "Загрузка идёт через любое подключение, в том числе мобильное.")
        }
    }
    @ViewBuilder private var appearance: some View {
        MoraPreferenceGroup {
            choiceMenu("Тема", value: themeManager.theme.rawValue, options: MoraTheme.allCases.map { ($0.rawValue, $0.title) }) { value in
                save("ui", "theme", value)
            }
            picker("Анимации", "ui", "motion", "system", [("system", "Как в системе"), ("full", "Полные"), ("reduced", "Минимум движения")], "")
        }
        MoraPreferenceGroup("Настройка экранов") {
            ForEach(NativeLayoutScreen.allCases, id: \.rawValue) { screen in
                NavigationLink {
                    layoutSettings(screen)
                } label: {
                    HStack {
                        label(screen.title, "Цвет, шрифт и расположение блоков")
                        Spacer()
                        Image(systemName: "chevron.right").font(.footnote).foregroundStyle(.secondary)
                    }
                }
            }
        }
        MoraPreferenceGroup("Списки треков") {
            toggle("Компактные строки", "ui", "compactTrackRows", false, "Больше треков на экране")
            toggle("Обложки в списках", "ui", "showTrackArtwork", true, "В медиатеке, плейлистах и поиске")
            toggle("Длительность треков", "ui", "showTrackDuration", true, "В строках списков")
        }
    }
    private func layoutSettings(_ screen: NativeLayoutScreen) -> some View {
        NativeLayoutEditor(
            screen: screen,
            appearance: Binding(
                get: { settings?.nativeAppearance ?? NativeAppearance() },
                set: { save("ui", "nativeAppearance", $0.wire) }
            ),
            busy: $busy,
            failure: $failure
        )
    }
    private var more: some View {
        MoraPreferenceGroup("Медиатека") {
            Button { verifyLibrary() } label: {
                HStack(spacing: 12) {
                    NativeIconBadge(symbol: "checkmark.circle.fill", size: 28, tint: .moraMint)
                    Text("Проверить файлы медиатеки").foregroundStyle(Color.moraTextPrimary)
                    Spacer()
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(MoraRowPressStyle())
            .disabled(busy)
        }
    }
    private var backups: some View {
        MoraPreferenceGroup {
            Button { exportBackup(library: true) } label: {
                HStack(spacing: 12) {
                    NativeIconBadge(symbol: "square.and.arrow.up", size: 28, tint: .moraMint)
                    Text("Экспорт медиатеки").foregroundStyle(Color.moraTextPrimary)
                    Spacer()
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(MoraRowPressStyle())
            .disabled(busy)
            link("Автоматические копии", "/backups", "clock.arrow.circlepath", tint: .moraGold)
            Button { exportBackup(library: false) } label: {
                HStack(spacing: 12) {
                    NativeIconBadge(symbol: "square.and.arrow.up.on.square", size: 28, tint: .moraMint)
                    Text("Сохранить копию плейлистов").foregroundStyle(Color.moraTextPrimary)
                    Spacer()
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(MoraRowPressStyle())
            .disabled(busy)
            Button { importing = true } label: {
                HStack(spacing: 12) {
                    NativeIconBadge(symbol: "square.and.arrow.down", size: 28, tint: .moraGold)
                    Text("Восстановить из файла").foregroundStyle(Color.moraTextPrimary)
                    Spacer()
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(MoraRowPressStyle())
            .disabled(busy)
            if let backup {
                VStack(alignment: .leading, spacing: 4) {
                    Text(backup.name)
                    Text("Плейлистов: \(backup.count). Содержимое копии будет восстановлено.").font(.caption).foregroundStyle(.secondary)
                }
                Button("Восстановить") { restoreBackup() }.disabled(busy)
                Button("Отмена", role: .cancel) { self.backup = nil }.disabled(busy)
            }
        } header: { Text("Резервная копия") } footer: { Text("Медиатека: настройки, плейлисты, лайки и история. Копия плейлистов: названия и порядок песен. Аудиофайлы и аккаунты в копию не входят.") }

    }
    @ViewBuilder private var advancedTransitions: some View {
        MoraPreferenceGroup("Переходы подробно") {
            picker("Начало следующего трека", "automix", "entryMode", "smart", [("smart", "Умный вход"), ("preserve", "Сохранять начало")], "Умный вход может пропустить часть вступления", disabled: off)
        }
        MoraPreferenceGroup {
            toggle("Обмен басом", "automix", "eqHandoff", true, "Бас двух треков не звучит одновременно", disabled: off)
            toggle("DJ-подводки", "automix", "djPhrasing", true, "Фильтр и короткое эхо, не режущие вокал", disabled: off || !handoff || !stems)
            toggle("Стабильный темп вокала", "automix", "masterTempo", true, "Подстраивается следующий трек, а не текущий голос", disabled: off || !stems)
            toggle("Инструментальные петли", "automix", "loopBridges", true, "Затухающий финал держится повтором такта", disabled: off || !handoff || !stems)
        } header: { Text("DJ-приёмы") } footer: { if off { Text("Включите AutoMix, чтобы использовать DJ-приёмы.") } }

        MoraPreferenceGroup {
            if settings?.string("automix", "entryMode", fallback: "smart") != "preserve" {
                slider("Пропуск вступления", "maxEntrySkipSeconds", 45, 0...75, 1, "с", "Насколько глубоко входить в следующий трек")
            }
            slider("Изменение темпа", "maxStretchPercent", 12, 0...16, 0.5, "%", "Предел для трека, высота тона сохраняется")
            slider("Длина перехода", "maxBlendSeconds", 32, 8...48, 1, "с", "Сколько максимум звучат два трека вместе")
        } header: { Text("Пределы переходов") } footer: { Text("Точные точки и длину AutoMix выбирает по анализу музыки.") }

    }
    @ViewBuilder private var services: some View {
        MoraPreferenceGroup("Служебные сведения") {
            if let health {
                LabeledContent("Декодер", value: health["decoder"] as? String ?? health["ffmpeg"] as? String ?? "Недоступен")
                if let analysis = health["analysis"] as? [String: Any] {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Анализ звука")
                        Text("Анализатор \(health["analyzer"] as? String ?? "—"), планировщик \(health["planner"] as? String ?? "—"), потоков \(integer(analysis["workers"])). В работе \(integer(analysis["running"])) · в очереди \(integer(analysis["queued"]))").font(.caption).foregroundStyle(.secondary)
                    }
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text("Кэш звука")
                    Text("\(megabytes(health["pcmCacheBytes"])) из \(megabytes(health["pcmCacheLimit"])), сейчас используется \(megabytes(health["pcmCacheProtectedBytes"])). Старое удаляется само; текущий и следующий трек сохраняются.").font(.caption).foregroundStyle(.secondary)
                }
            } else if healthFailure == nil { ProgressView("Загружаем сведения…") }
            if let healthFailure { Text("Не удалось обновить сведения: \(healthFailure)").foregroundStyle(.secondary) }
            Button { exportDiagnostics() } label: {
                HStack(spacing: 12) {
                    NativeIconBadge(symbol: "square.and.arrow.up", size: 28, tint: .moraMint)
                    Text("Экспорт диагностики (ZIP)").foregroundStyle(Color.moraTextPrimary)
                    Spacer()
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(MoraRowPressStyle())
            .disabled(busy || !MoraPlaybackJournal.enabled)
            Button("Очистить кэш звука", role: .destructive) { clearCache = true }.disabled(busy)
        }
        MoraPreferenceGroup { link("Как сводятся треки", "/diagnostics", "waveform.path.ecg", detail: "Диагностика AutoMix", tint: .moraGold) }

    }

    private func label(_ title: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 4) { Text(title); Text(detail).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
    }
    private func toggle(_ title: String, _ group: String, _ key: String, _ fallback: Bool, _ detail: String, disabled: Bool = false) -> some View {
        Toggle(isOn: Binding(get: { settings?.bool(group, key, fallback: fallback) ?? fallback }, set: { save(group, key, $0) })) { label(title, detail) }
            .disabled(busy || disabled)
            .opacity(disabled ? 0.48 : 1)
    }
    private func choiceMenu(_ title: String, value: String, options: [(String, String)], choose: @escaping (String) -> Void) -> some View {
        let selection = options.first(where: { $0.0 == value })?.1 ?? value
        return Menu {
            ForEach(options.indices, id: \.self) { i in
                Button { choose(options[i].0) } label: {
                    if options[i].0 == value { Label(options[i].1, systemImage: "checkmark") }
                    else { Text(options[i].1) }
                }
            }
        } label: {
            HStack(spacing: 8) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 16) {
                        Text(title).fixedSize()
                        Spacer(minLength: 0)
                        Text(selection).foregroundStyle(.secondary).fixedSize()
                    }
                    VStack(alignment: .leading, spacing: 5) {
                        Text(title)
                        Text(selection).font(.subheadline).foregroundStyle(.secondary)
                    }.fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
                }
                Image(systemName: "chevron.down").font(.caption.weight(.medium)).foregroundStyle(.secondary)
            }
            .foregroundStyle(Color.moraTextPrimary).multilineTextAlignment(.leading)
            .frame(minHeight: 44).contentShape(Rectangle())
        }
        .disabled(busy)
    }

    private func picker(_ title: String, _ group: String, _ key: String, _ fallback: String, _ options: [(String, String)], _ detail: String, disabled: Bool = false, numeric: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            choiceMenu(title, value: settings?.picker(group, key, fallback: fallback) ?? fallback, options: options) { value in
                do { save(group, key, try NativeSettingsState.pickerValue(value, numeric: numeric)) }
                catch { failure = error.localizedDescription }
            }
            if !detail.isEmpty { Text(detail).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
        }.disabled(disabled).opacity(disabled ? 0.56 : 1)
    }
    private func slider(_ title: String, _ key: String, _ fallback: Double, _ range: ClosedRange<Double>, _ step: Double, _ unit: String, _ detail: String) -> some View {
        let disabled = off && key != "fallbackSeconds"
        return VStack(alignment: .leading, spacing: 8) {
            HStack { Text(title); Spacer(); Text("\((settings?.number("automix", key, fallback: fallback) ?? fallback).formatted(.number.precision(.fractionLength(0...1)))) \(unit)").monospacedDigit().foregroundStyle(.secondary) }
            Slider(value: Binding(get: { settings?.number("automix", key, fallback: fallback) ?? fallback }, set: { settings = try? settings?.replacing("automix", key, with: $0) }), in: range, step: step, onEditingChanged: { editing in
                editingSlider = editing
                if !editing { save("automix", key, settings?.number("automix", key, fallback: fallback) ?? fallback) }
            }).accessibilityLabel(title)
            Text(detail).font(.caption).foregroundStyle(.secondary)
        }
        .disabled(busy || disabled)
        .opacity(disabled ? 0.48 : 1)
    }
    private func link(_ title: String, _ path: String, _ symbol: String, detail: String? = nil, tint: Color = .moraMint) -> some View {
        Button { store.go(path) } label: {
            HStack(spacing: 12) {
                NativeIconBadge(symbol: symbol, size: 28, tint: tint)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).foregroundStyle(Color.moraTextPrimary)
                    if let detail { Text(detail).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
                }
                Spacer()
                Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).foregroundStyle(Color.moraTextSecondary)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(MoraRowPressStyle())
    }
    private func integer(_ value: Any?) -> Int { (value as? NSNumber)?.intValue ?? 0 }
    private func megabytes(_ value: Any?) -> String { String(format: "%.0f МБ", ((value as? NSNumber)?.doubleValue ?? 0) / (1024 * 1024)) }

    @MainActor private func load(silent: Bool = false) async {
        guard !busy, !loading, !editingSlider else { return }
        let edit = settingsEdit
        let mixRead = mixEdits
        let albumRead = store.beginAlbumRead()
        // A silent GET can outlive a successful PUT. The spinner can already
        // be gone by then, so "not busy" alone cannot establish ownership.
        func current() -> Bool {
            !Task.isCancelled && settingsEdit == edit && (!silent || (!busy && !editingSlider))
        }
        if silent { loading = true } else { busy = true }
        defer { if silent { loading = false } else { busy = false } }
        do {
            let raw = try await NativeServerApp.request("GET", "/api/settings")
            guard current() else { return }
            let value = try NativeSettingsState(mixEdits.applying(to: raw, since: mixRead))
            settings = value; confirmed = value; failure = nil
            store.applyAlbumRead(raw, ticket: albumRead)
            MoraThemeManager.shared.applyServerAppearance(value.raw["ui"] as? [String: Any])
            NativeDownloadManager.shared.applySettings(value.raw["downloads"] as? [String: Any] ?? [:])
        } catch {
            if current() && !NativeShellStore.isCancelled(error) { failure = error.localizedDescription }
        }
    }
    private func save(_ group: String, _ key: String, _ value: Any) {
        guard !busy, settings != nil else { return }
        settingsEdit &+= 1
        busy = true; failure = nil; message = nil
        settings = try? settings?.replacing(group, key, with: value)
        Task { @MainActor in
            defer { busy = false }
            do {
                let patch: [String: Any]
                if group == "automix", key == "fallbackSeconds" {
                    patch = ["automix": [key: value, "crossfadeEnabled": true]]
                } else {
                    patch = NativeSettingsState.patch(group, key, value)
                }
                let mixRead = mixEdits
                let raw = try await NativeServerApp.request("PUT", "/api/settings", body: patch)
                let saved = try NativeSettingsState(mixEdits.applying(to: raw, since: mixRead))
                settings = saved; confirmed = saved
                if group == "automix" { NativeQueueController.shared.refreshUpcomingTransitions() }
                MoraThemeManager.shared.applyServerAppearance(saved.raw["ui"] as? [String: Any])
                NativeDownloadManager.shared.applySettings(saved.raw["downloads"] as? [String: Any] ?? [:])
            } catch { settings = confirmed; failure = "Настройки не сохранены: \(error.localizedDescription)" }
        }
    }
    @MainActor private func loadHealth() async {
        do { health = try await NativeServerApp.request("GET", "/api/health"); healthFailure = nil }
        catch { healthFailure = error.localizedDescription }
    }
    private func perform(_ operation: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true; failure = nil; message = nil
        Task { @MainActor in
            defer { busy = false }
            do { try await operation() } catch { failure = error.localizedDescription }
        }
    }
    private func verifyLibrary() {
        perform {
            let result = try await NativeServerApp.request("POST", "/api/library/verify")
            let missing = integer(result["missing"])
            message = missing > 0 ? "Не найдено файлов: \(missing)" : "Все файлы на месте"
            store.refreshLibrary()
        }
    }
    private func clearAudioCache() {
        perform { _ = try await NativeServerApp.request("POST", "/api/system/clear-cache"); message = "Кэш звука очищен"; await loadHealth() }
    }
    private func exportBackup(library: Bool) {
        perform {
            let raw = try await NativeServerApp.request("GET", "/api/backup/playlists" + (library ? "?library=1" : ""))
            let file = try await Task.detached(priority: .utility) { try NativeBackupFiles.prepareShare(raw, library: library) }.value
            shareCleanup = file.folder; share = NativeSettingsShareItem(url: file.url)
        }
    }
    private func inspectBackup(_ result: Result<[URL], Error>) {
        switch result {
        case .failure(let error):
            if (error as NSError).code != NSUserCancelledError { failure = error.localizedDescription }
        case .success(let urls):
            guard let url = urls.first else { return }
            backup = nil
            perform {
                let data = try await Task.detached(priority: .userInitiated) { try NativeBackupFiles.read(url) }.value
                backup = try NativeSettingsBackup(data: data, name: url.lastPathComponent)
            }
        }
    }
    private func restoreBackup() {
        guard let backup else { return }
        settingsEdit &+= 1
        perform {
            let result = try await NativeServerApp.request("POST", "/api/backup/playlists/restore", body: backup.raw)
            self.backup = nil
            message = NativeBackupFiles.restoreMessage(result)
            store.refreshLibrary()
            do {
                let albumRead = store.beginAlbumRead()
                let mixRead = mixEdits
                let raw = try await NativeServerApp.request("GET", "/api/settings")
                let saved = try NativeSettingsState(mixEdits.applying(to: raw, since: mixRead))
                store.applyAlbumRead(raw, ticket: albumRead)
                settings = saved; confirmed = saved
                MoraThemeManager.shared.applyServerAppearance(saved.raw["ui"] as? [String: Any])
                NativeDownloadManager.shared.applySettings(saved.raw["downloads"] as? [String: Any] ?? [:])
            } catch { failure = "Копия восстановлена, но настройки не удалось обновить: \(error.localizedDescription)" }
        }
    }
    private func exportDiagnostics() {
        perform { let url = try await store.exportDiagnostics(); shareCleanup = url; share = NativeSettingsShareItem(url: url) }
    }
    private func discardShare() {
        if let shareCleanup { try? FileManager.default.removeItem(at: shareCleanup) }
        shareCleanup = nil
    }

    private var djStylesSheet: some View {
        let disabledSet = Set(settings?.stringArray("automix", "disabledDjStyles") ?? [])
        return NavigationStack {
            MoraPreferenceScroll {
                MoraPreferenceGroup {
                    Button("Включить все стили") {
                        save("automix", "disabledDjStyles", [String]())
                    }
                    .disabled(busy || disabledSet.isEmpty)
                }


                djGenreSection(disabledSet)

                MoraPreferenceGroup {
                    ForEach(NativeSettingsState.djStyles, id: \.id) { style in
                        let isEnabled = !disabledSet.contains(style.id)
                        Toggle(isOn: Binding(
                            get: { !disabledSet.contains(style.id) },
                            set: { enabled in
                                var next = disabledSet
                                if enabled { next.remove(style.id) } else { next.insert(style.id) }
                                save("automix", "disabledDjStyles", Array(next).sorted())
                            }
                        )) {
                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 6) {
                                    Text(style.name).foregroundStyle(Color.moraTextPrimary)
                                    Text(style.category)
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(Color.moraMint)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(Color.moraMint.opacity(0.14), in: Capsule())
                                }
                                Text(style.description).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .disabled(busy)
                        .opacity(isEnabled ? 1 : 0.65)
                    }
                } header: {
                    Text("Стили DJ-режиссёра")
                } footer: {
                    Text("Отключённые стили не выбираются автоматически, но остаются доступны вручную.")
                }

            }

            .moraPreferences(.purple)
            .tint(Color.moraMint)
            .navigationTitle("Стили DJ-переходов")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Готово") { showDjStylesSheet = false }
                }
            }
        }
        .preferredColorScheme(themeManager.theme == .light ? .light : .dark)
    }

    private func djGenreSection(_ disabledStyles: Set<String>) -> some View {
        let groups = [("breaks", "Хип-хоп, рэп и трэп"), ("club", "Клубная и электронная"),
                      ("quiet", "Спокойная и акустическая"), ("other", "Другие жанры"), ("unknown", "Жанр неизвестен")]
        let rules = settings?.value("automix", "djGenreRules") as? [String: [String]] ?? [:]
        let genres = rules[genreEffect]
        let locked = busy || disabledStyles.contains(genreEffect)
        return MoraPreferenceGroup {
            Picker("Эффект", selection: $genreEffect) {
                ForEach(NativeSettingsState.djStyles, id: \.id) { Text($0.name).tag($0.id) }
            }
            Picker("Режим", selection: Binding(get: { genres != nil }, set: { custom in
                var next = rules
                next[genreEffect] = custom ? (genreEffect == "club-vinyl-brake" ? ["breaks"] : groups.map { $0.0 }) : nil
                save("automix", "djGenreRules", next)
            })) {
                Text("Авто").tag(false)
                Text("Выбрать жанры").tag(true)
            }
            .disabled(locked)
            if let genres {
                ForEach(groups.indices, id: \.self) { index in
                    let group = groups[index]
                    Toggle(group.1, isOn: Binding(get: { genres.contains(group.0) }, set: { enabled in
                        var next = rules
                        next[genreEffect] = enabled ? genres + [group.0] : genres.filter { $0 != group.0 }
                        save("automix", "djGenreRules", next)
                    }))
                    .disabled(locked)
                }
            }
        } header: {
            Text("Эффекты по жанрам")
        } footer: {
            Text(disabledStyles.contains(genreEffect) ? "Эффект выключен в списке DJ-стилей." : "Правила действуют при автоматическом подборе по жанру следующего трека.")
        }

    }
}

private struct NativeSettingsShareItem: Identifiable {
    let id = UUID()
    let url: URL
}
private struct NativeSettingsShareSheet: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController { UIActivityViewController(activityItems: [url], applicationActivities: nil) }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

private struct NativeLayoutEditor: View {
    let screen: NativeLayoutScreen
    @Binding var appearance: NativeAppearance
    @Binding var busy: Bool
    @Binding var failure: String?
    @ObservedObject private var themeManager = MoraThemeManager.shared

    var body: some View {
        let profile = appearance[screen]
        return MoraPreferenceScroll {
            MoraPreferenceGroup("Стиль") {
                Text("Цвет акцента").font(.footnote).foregroundStyle(.secondary)
                Picker("Цвет акцента", selection: Binding(
                    get: { profile.accent },
                    set: { accent in editLayout { $0.accent = accent } }
                )) {
                    ForEach(NativeLayoutAccent.allCases, id: \.rawValue) { accent in
                        Label {
                            Text(accent.title)
                        } icon: {
                            Circle().fill(accent.color(light: themeManager.theme == .light)).frame(width: 14, height: 14)
                        }
                        .tag(accent)
                    }
                }
                Text("Шрифт заголовков").font(.footnote).foregroundStyle(.secondary)
                Picker("Шрифт заголовков", selection: Binding(
                    get: { profile.font },
                    set: { font in editLayout { $0.font = font } }
                )) {
                    ForEach(NativeLayoutFont.allCases, id: \.rawValue) { font in
                        Text(font.title).font(.system(.body, design: font.design)).tag(font)
                    }
                }
                Text(screen == .home ? "Моя волна" : "Сейчас играет")
                    .font(.system(.title2, design: profile.font.design).bold())
                    .foregroundStyle(profile.accent.color(light: themeManager.theme == .light))
            }
            MoraPreferenceGroup {
                ForEach(profile.order, id: \.rawValue) { block in
                    let index = profile.order.firstIndex(of: block) ?? 0
                    HStack(spacing: 4) {
                        Text(block.title).frame(maxWidth: .infinity, alignment: .leading)
                        if block.canHide {
                            Button {
                                editLayout { $0.setVisible(block, profile.hidden.contains(block)) }
                            } label: {
                                Image(systemName: profile.hidden.contains(block) ? "eye.slash" : "eye")
                                    .frame(width: 44, height: 44).contentShape(Rectangle())
                            }
                            .accessibilityLabel(profile.hidden.contains(block) ? "Показать: \(block.title)" : "Скрыть: \(block.title)")
                        }
                        Button {
                            editLayout { $0.move(block, by: -1) }
                        } label: {
                            Image(systemName: "chevron.up").frame(width: 44, height: 44).contentShape(Rectangle())
                        }
                        .accessibilityLabel("Поднять: \(block.title)")
                        .disabled(index == 0)
                        Button {
                            editLayout { $0.move(block, by: 1) }
                        } label: {
                            Image(systemName: "chevron.down").frame(width: 44, height: 44).contentShape(Rectangle())
                        }
                        .accessibilityLabel("Опустить: \(block.title)")
                        .disabled(index == profile.order.count - 1)
                    }
                    .buttonStyle(.borderless)
                }
            } header: {
                Text("Порядок и видимость")
            } footer: {
                Text(screen == .player
                     ? "Порядок применяется на экране обложки в портретной ориентации. Управление воспроизведением, перемотка и сведения о треке всегда доступны."
                     : "Некоторые блоки появляются, когда для них есть музыка или история.")
            }

            if let failure {
                MoraPreferenceGroup { Text(failure).foregroundStyle(.red) }
            }
            MoraPreferenceGroup {
                Button("Сбросить оформление") {
                    editLayout { $0 = NativeScreenAppearance(screen) }
                }
                .disabled(profile == NativeScreenAppearance(screen))
            }
        }
        .disabled(busy)

        .moraPreferences(.pink)
        .tint(Color.moraMint)
        .navigationTitle(screen.title)
    }

    private func editLayout(_ edit: (inout NativeScreenAppearance) -> Void) {
        var next = appearance
        edit(&next[screen])
        appearance = next
    }
}
