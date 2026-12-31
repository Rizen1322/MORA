import AVFoundation
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// A private copy is available before the delegate fires, including files supplied by iCloud.
@MainActor final class NativeDocumentPicker: NSObject, UIDocumentPickerDelegate {
    let controller: UIDocumentPickerViewController
    private let complete: (Result<[URL], Error>) -> Void
    init(types: [UTType], multiple: Bool, complete: @escaping (Result<[URL], Error>) -> Void) {
        controller = UIDocumentPickerViewController(forOpeningContentTypes: types.isEmpty ? [.data] : types, asCopy: true)
        controller.allowsMultipleSelection = multiple
        self.complete = complete
        super.init()
        controller.delegate = self
        controller.modalPresentationStyle = .fullScreen
    }
    func present(from parent: UIViewController) {
        parent.view.endEditing(true)
        parent.present(controller, animated: true)
    }
    private func finish(_ result: Result<[URL], Error>) {
        if controller.presentingViewController != nil {
            controller.dismiss(animated: true) { self.complete(result) }
        } else { complete(result) }
    }
    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) { finish(.success(urls)) }
    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { finish(.failure(CocoaError(.userCancelled))) }
}

enum NativePickedFile {
    static func discardTemporaryCopy(_ url: URL) {
        let root = FileManager.default.temporaryDirectory.resolvingSymlinksInPath().path
        // Only app-owned temporary copies may be removed; provider originals stay untouched.
        guard url.isFileURL, url.resolvingSymlinksInPath().path.hasPrefix(root.hasSuffix("/") ? root : root + "/"),
              let attributes = try? FileManager.default.attributesOfItem(atPath: url.path),
              attributes[.type] as? FileAttributeType == .typeRegular else { return }
        try? FileManager.default.removeItem(at: url)
    }
    static func base64(_ url: URL, artwork: Bool) async throws -> String {
        guard url.isFileURL else { throw CocoaError(.fileReadUnsupportedScheme) }
        return try await Task.detached(priority: .userInitiated) {
            if artwork { return try NativeImportFiles.artwork(url).base64EncodedString() }
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            let data = try Data(contentsOf: url, options: .mappedIfSafe)
            guard !data.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
            return data.base64EncodedString()
        }.value
    }
}

/// Draws row descriptions from the Swift library snapshots or the remaining web pages.
struct NativePageView: View {
    var routePath: String? = nil
    var waveSource: Binding<NativeWaveSource>? = nil
    @EnvironmentObject private var store: NativeShellStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var page: NativePage?
    @State private var loadedScope: NativePageScope?
    @State private var pageRequest: UUID?
    @State private var expandedRequest: UUID?
    @State private var failure: String?
    @State private var form: [String: String] = [:]
    @State private var pendingToggles: [String: Bool] = [:]
    @State private var pendingChoices: [String: String] = [:]
    @State private var query = ""
    @State private var running = false
    @State private var loadingRowTitle: String?
    @State private var catalogSelection: (token: UUID, row: NativePageAct.CatalogRowID?)?
    @State private var reload = 0
    @State private var confirm: (row: NativePageRow.Confirm, act: NativePageAct)?
    @State private var prompt: (row: NativePageRow.Prompt, act: NativePageAct)?
    @State private var promptText = ""
    @State private var documentPicker: NativeDocumentPicker?
    @State private var importingFile: String?
    @State private var importPick: NativeImportPick?
    @State private var expandedSection: Int?
    @State private var expandedLoading = false
    @State private var expandedError: String?
    @State private var expandedRetry = 0
    @State private var heroVisible = true

    private var activePath: String { routePath ?? store.path }
    private var pageScope: NativePageScope {
        NativePageScope(path: activePath, source: waveSource?.wrappedValue ?? (activePath == "/wave" ? store.waveSource : nil),
                        generation: store.catalog.yandexGeneration)
    }

    var body: some View {
        let current = resolvePage()
        dialogs(pageList(current), refresh: current?.refresh)
            .sheet(item: $importPick, onDismiss: { reload &+= 1 }) { target in
                NativeImportPicker(target: target) { choice in
                    if let act = NativePageAct(["name": "resolveImport", "args": ["job": target.job, "position": target.position, "choice": choice]]) { run(act) }
                }
                .environmentObject(store)
                .presentationBackground(Color.moraBackground)
                .tint(.moraMint)
                .preferredColorScheme(.dark)
            }
    }

    // Split out of body: as one expression it exceeds the Swift type checker's time limit.
    private func resolvePage() -> NativePage? {
        if let page, loadedScope == pageScope { return page }
        guard failure == nil, waveSource == nil else { return nil }
        return (try? store.libraryPage(for: activePath)).flatMap(NativePage.init)
    }
    private func isCatalog(_ current: NativePage?) -> Bool { current?.style == "catalog" }
    private func hasHero(_ current: NativePage?) -> Bool {
        if case .hero = current?.sections.first?.rows.first { return true }
        return false
    }
    private var isArtistProfile: Bool {
        waveSource == nil && activePath.contains("/artist/")
    }

    private var isProfile: Bool {
        let parts = activePath.split(separator: "/")
        guard waveSource == nil, let first = parts.first else { return false }
        if first == "artist" || first == "album" || first == "playlist" { return true }
        return ["catalog", "public", "soundcloud"].contains(first) && parts.count > 1
            && (parts[1] == "artist" || parts[1] == "album" || parts[1] == "playlist")
    }

    @ViewBuilder private func profileBackdrop(_ current: NativePage?) -> some View {
        if isProfile && !isArtistProfile && heroVisible {
            let preview = store.catalogPreview?.path == activePath ? store.catalogPreview : nil
            let art: (String, String?) = {
                if case .hero(_, let title, _, _, let cover, _, _) = current?.sections.first?.rows.first {
                    return (title, cover ?? currentPlaylistId.flatMap { store.playlistCovers(for: $0).first })
                }
                return (preview?.title ?? "", preview?.cover)
            }()
            ZStack(alignment: .top) {
                Color.moraBackground
                GeometryReader { geo in
                    NativeBlurredCover(url: art.1, monogram: art.0)
                        .frame(width: geo.size.width, height: 420)
                        .clipped()
                        .opacity(0.52)
                        .overlay {
                            LinearGradient(stops: [
                                .init(color: Color.moraBackground.opacity(0.26), location: 0),
                                .init(color: Color.moraBackground.opacity(0.35), location: 0.26),
                                .init(color: Color.moraBackground.opacity(0.78), location: 0.69),
                                .init(color: Color.moraBackground, location: 1)
                            ], startPoint: .top, endPoint: .bottom)
                        }
                }
            }
            .ignoresSafeArea(edges: .top)
            .accessibilityHidden(true)
        } else if nativeImport {
            MoraSettingsCanvas(tint: .indigo)
        } else {
            Color.moraBackground
        }
    }
    private var currentPlaylistId: String? {
        guard activePath.hasPrefix("/playlist/") else { return nil }
        let raw = String(activePath.dropFirst("/playlist/".count))
        guard !raw.isEmpty, !raw.contains("/") else { return nil }
        let decoded = raw.removingPercentEncoding ?? raw
        return decoded.isEmpty ? nil : decoded
    }
    private func setHeroVisible(_ visible: Bool) {
        guard heroVisible != visible else { return }
        if reduceMotion { heroVisible = visible }
        else { withAnimation(.easeInOut(duration: 0.18)) { heroVisible = visible } }
    }
    private var nativeImport: Bool { waveSource == nil && store.sharedLibrary && NativeImportState.handles(activePath) }
    /// Smart playlists, duplicates and statistics are native data screens: a shell snapshot must not reload them.
    private var nativeSmart: Bool { waveSource == nil && store.sharedLibrary && NativeSmartState.handles(activePath) }
    /// AutoMix diagnostics reads the JSC API directly: a shell snapshot must not reload and reset its selection.
    private var nativeDiagnostics: Bool { waveSource == nil && store.sharedLibrary && NativeDiagnosticsState.handles(activePath) }

    private func pageList(_ current: NativePage?) -> some View {
        let catalog = isCatalog(current)
        let hero = hasHero(current)
        return styled(List {
            if let name = importingFile { ProgressView("Добавляем «" + name + "»…").frame(maxWidth: .infinity).listRowBackground(Color.clear) }
            if let waveSource { waveHeader(waveSource) }
            if let current {
                if let failure {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(failure).foregroundStyle(.red)
                        Button("Повторить") { reload &+= 1 }.buttonStyle(.borderless)
                    }
                }
                if !hero, let prompt = current.search, !prompt.isEmpty { pageSearchField(prompt) }
                ForEach(Array(current.sections.enumerated()), id: \.offset) { index, section in
                    if hero, index == current.sections.count - 1, let prompt = current.search, !prompt.isEmpty,
                       (section.rows.count >= 6 || !query.isEmpty) {
                        pageSearchField(prompt)
                    }
                    sectionView(section, catalog: catalog, pageTitle: current.title, transparent: isProfile && hero && index == 0,
                                preview: isProfile && hero && query.isEmpty && section.reorder == nil ? index : nil)
                }
                if case .hero("artist", let name, _, _, _, _, _) = current.sections.first?.rows.first {
                    serviceCards(name)
                }
            } else if let failure {
                ContentUnavailableView("Не удалось открыть", systemImage: "exclamationmark.triangle", description: Text(failure))
                    .listRowBackground(Color.clear)
                Button("Повторить") { reload &+= 1 }
                    .listRowBackground(Color.moraSurface)
            } else if waveSource == nil && NativeCatalogState.handles(activePath) {
                MoraCatalogSkeleton(preview: store.catalogPreview?.path == activePath ? store.catalogPreview : nil, showsBackdrop: !isProfile)
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            } else {
                ProgressView(waveSource == nil ? "Загрузка…" : "Загружаем настройки…").frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
        }, catalog: catalog)
        .contentMargins(.top, isProfile ? 0 : nil, for: .scrollContent)
        .ignoresSafeArea(.container, edges: isArtistProfile ? .top : [])
        .scrollContentBackground(.hidden)
        .background { profileBackdrop(current) }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: page != nil)
        // Only full-bleed hero pages carry their title inside the scroll header; library lists keep navigation titles.
        .navigationTitle(hero ? "" : current?.title ?? "")
        .navigationBarTitleDisplayMode(waveSource == nil && !hero && !isProfile ? .automatic : .inline)
        .toolbarBackground(isProfile && heroVisible ? .hidden : .automatic, for: .navigationBar)
        .toolbar { toolbar(current) }
        .navigationDestination(isPresented: Binding(get: { expandedSection != nil }, set: { if !$0 { expandedSection = nil } })) {
            if let current, let index = expandedSection, current.sections.indices.contains(index) {
                let section = current.sections[index]
                List {
                    sectionView(section, catalog: catalog, pageTitle: current.title, transparent: false, expanded: true)
                    if expandedLoading { ProgressView("Загружаем продолжение…").listRowBackground(Color.clear) }
                    if let expandedError {
                        Button { expandedRetry += 1 } label: { Label(expandedError + " Повторить", systemImage: "arrow.clockwise") }
                    }
                }
                .listStyle(.plain).scrollContentBackground(.hidden).background(Color.moraBackground)
                .navigationTitle(section.title == "Популярные треки" ? "Все треки" : section.title ?? "Все треки")
                .task(id: expandedRetry) { await completeSection(section, index: index) }
            }
        }
    }

    private func serviceCards(_ name: String) -> some View {
        return VStack(alignment: .leading, spacing: 14) {
            Text("Сервисы").font(.title3.bold())
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 12) {
                    ForEach(MoraFeed.choices(linked: store.ui.wave.yandex), id: \.rawValue) { feed in
                        Button {
                            store.openArtist(name, feed: feed)
                        } label: {
                            VStack(alignment: .leading) {
                                HStack { Image(systemName: feed.symbol); Spacer(); Image(systemName: "arrow.up.right") }
                                Spacer()
                                Text(feed.title).font(.headline).multilineTextAlignment(.leading).lineLimit(2).minimumScaleFactor(0.82)
                            }
                            .padding(14).frame(width: 158, height: 116).foregroundStyle(.white)
                            .background(LinearGradient(colors: feed.colors.map { $0.opacity(0.62) } + [.black.opacity(0.8)],
                                startPoint: .topTrailing, endPoint: .bottomLeading), in: RoundedRectangle(cornerRadius: 22))
                        }.buttonStyle(MoraPressStyle())
                    }
                }
            }
        }.padding(.vertical, 16).listRowBackground(Color.clear).listRowSeparator(.hidden)
    }

    private func waveHeader(_ source: Binding<NativeWaveSource>) -> some View {
        let wave = store.ui.wave
        let selected = wave.sources.contains(source.wrappedValue) ? source.wrappedValue : wave.preferred
        let action = wave.button(selected)
        return Section {
            VStack(alignment: .leading, spacing: 12) {
                Label("Ваш ритм", systemImage: "waveform").font(.title2.bold()).foregroundStyle(Color.moraMint)
                Text("Выберите настроение и характер музыки.").font(.subheadline).foregroundStyle(.secondary)
                Picker("Источник волны", selection: source) {
                    ForEach(store.ui.wave.sources, id: \.self) { value in
                        Text(value == .own ? "Коллекция" : value == .online ? "Радио" : "Яндекс").tag(value)
                    }
                }.pickerStyle(.segmented).disabled(running)
                // The sheet stands in for the wave page, so it keeps the way to start or pause the wave.
                Button { store.run("wave", ["source": selected.rawValue]) } label: {
                    Label(action.title, systemImage: action.symbol).font(.headline)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .foregroundStyle(Color.moraBackground)
                        .background(Color.moraMint.opacity(action.enabled ? 1 : 0.4), in: Capsule())
                }
                .buttonStyle(MoraPressStyle())
                .disabled(!action.enabled || running)
                .accessibilityIdentifier("wave.play")
                Button("Сбросить всё") {
                    store.resetWave(selected.rawValue, basis: true, filters: true)
                }
                .buttonStyle(MoraPressStyle()).frame(maxWidth: .infinity, minHeight: 44)
                .disabled(running || store.waveResetBusy || wave.loading)
            }.padding(.vertical, 6)
        } footer: { Text("Изменения сохраняются автоматически.") }
            .listRowBackground(Color.moraSurface)
    }

    @ToolbarContentBuilder private func toolbar(_ current: NativePage?) -> some ToolbarContent {
        if waveSource != nil {
            ToolbarItem(placement: .topBarLeading) {
                Button { reload &+= 1 } label: { Label("Обновить", systemImage: "arrow.clockwise") }.disabled(running)
            }
        }
        if hasHero(current), !heroVisible, let current {
            ToolbarItem(placement: .principal) {
                HStack(spacing: 8) {
                    Text(current.title)
                        .font(.headline)
                        .lineLimit(1)
                        .foregroundStyle(.white)
                    if case .hero(_, _, _, _, _, let play, _) = current.sections.first?.rows.first, let play {
                        Button { run(play) } label: {
                            Image(systemName: "play.fill")
                                .font(.caption.bold())
                                .foregroundStyle(Color.moraBackground)
                                .frame(width: 28, height: 28)
                                .background(Color.moraMint, in: Circle())
                        }
                        .buttonStyle(MoraPressStyle())
                        .accessibilityLabel("Слушать")
                        .disabled(running)
                    }
                }
                .transition(.opacity)
            }
        }
        if running { ToolbarItem(placement: .topBarTrailing) { ProgressView() } }
        if waveSource != nil { ToolbarItem(placement: .confirmationAction) { Button("Готово") { dismiss() } } }
        if current?.sections.contains(where: { $0.reorder != nil }) == true && query.isEmpty {
            ToolbarItem(placement: .topBarTrailing) { EditButton() }
        }
        if let menuItems = current?.menu, !menuItems.isEmpty {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    ForEach(menuItems.indices, id: \.self) { index in
                        menuControl(menuItems[index])
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .foregroundStyle(.white.opacity(0.9))
                }
                .accessibilityLabel("Действия")
            }
        }
    }

    @ViewBuilder private func menuControl(_ row: NativePageRow) -> some View {
        switch row {
        case .button(let title, let symbol, let act, let style, let disabled, let confirmRow, let promptRow):
            Button(role: style == "destructive" ? .destructive : nil) {
                if let confirmRow { confirm = (confirmRow, act) }
                else if let promptRow { promptText = promptRow.initial; prompt = (promptRow, act) }
                else { run(act, ["form": form]) }
            } label: {
                if let symbol { Label(title, systemImage: symbol) } else { Text(title) }
            }
            .disabled(disabled || running)

        case .choice(let title, _, let value, let options, let act, let disabled):
            let choiceKey = "\(act.name)|\(act.args["key"] as? String ?? title)"
            let current = pendingChoices[choiceKey] ?? value
            Menu {
                ForEach(options.indices, id: \.self) { index in
                    Button {
                        pendingChoices[choiceKey] = options[index].value
                        run(act, ["value": options[index].value])
                    } label: {
                        if options[index].value == current {
                            Label(options[index].label, systemImage: "checkmark")
                        } else {
                            Text(options[index].label)
                        }
                    }
                }
            } label: {
                Label(title, systemImage: "arrow.up.arrow.down")
            }
            .disabled(disabled || running)

        case .link(let title, _, let symbol, let path):
            Button { store.go(path) } label: {
                if let symbol { Label(title, systemImage: symbol) } else { Text(title) }
            }

        default:
            EmptyView()
        }
    }

    @MainActor private func completeSection(_ section: NativePageSection, index: Int) async {
        guard !Task.isCancelled else { return }
        let ticket = UUID()
        let scope = pageScope
        expandedRequest = ticket
        expandedError = nil
        expandedLoading = false
        guard store.sharedLibrary, isArtistProfile else { return }
        func current() -> Bool {
            !Task.isCancelled && expandedRequest == ticket && expandedSection == index && pageScope == scope
        }
        for row in section.rows {
            guard case .button(_, _, let act, _, _, _, _) = row, NativeCatalogState.supports(act.name) else { continue }
            expandedLoading = true
            defer { if expandedRequest == ticket { expandedLoading = false } }
            do {
                try await store.catalog.completeArtistSection(act.name, args: act.args, request: {
                    try await NativeServerApp.request($0, $1, body: $2)
                })
                guard current() else { return }
                await load()
            } catch {
                guard current() else { return }
                expandedError = error.localizedDescription
            }
        }
    }

    @ViewBuilder private func refreshablePage(_ list: some View) -> some View {
        if isArtistProfile { list.scrollIndicators(.hidden) } else { list
            .refreshable {
                if ["/catalog/", "/public/", "/soundcloud/"].contains(where: { activePath.hasPrefix($0) }) {
                    if store.sharedLibrary { store.catalog.invalidate() }
                    else { _ = try? await store.call("catalogRefresh") }
                }
                await load()
            }
        }
    }

    private struct PageTask: Equatable {
        let scope: NativePageScope
        let revision: Int
        let reload: Int
    }

    private func dialogs(_ list: some View, refresh: Double?) -> some View {
        let revision = nativeImport || nativeSmart || nativeDiagnostics ? 0 : store.revision
        return refreshablePage(list)
            .task(id: PageTask(scope: pageScope, revision: revision, reload: reload)) { await load() }
            .task(id: refresh) {
                guard let seconds = refresh else { return }
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(seconds))
                    if !Task.isCancelled { reload &+= 1 }
                }
            }
            .alert(confirm?.row.title ?? "", isPresented: Binding(get: { confirm != nil }, set: { if !$0 { confirm = nil } }), presenting: confirm) { c in
                Button(c.row.button, role: .destructive) { run(c.act) }
                Button("Отмена", role: .cancel) {}
            } message: { c in Text(c.row.text) }
            .alert(prompt?.row.title ?? "", isPresented: Binding(get: { prompt != nil }, set: { if !$0 { prompt = nil } }), presenting: prompt) { p in
                TextField(p.row.placeholder, text: $promptText)
                Button("Готово") { run(p.act, ["value": promptText]) }
                Button("Отмена", role: .cancel) {}
            }
            .onAppear {
                heroVisible = true
                if page == nil, waveSource == nil, let local = try? store.libraryPage(for: activePath), let built = NativePage(local) {
                    page = built
                    loadedScope = pageScope
                }
            }
            .onChange(of: activePath) {
                heroVisible = true
                if waveSource == nil, let local = try? store.libraryPage(for: activePath), let built = NativePage(local) {
                    page = built
                    loadedScope = pageScope
                } else {
                    page = nil
                }
                failure = nil; loadingRowTitle = nil; form = [:]; pendingToggles = [:]; pendingChoices = [:]; query = ""
            }
            .onChange(of: pageScope.account) {
                expandedSection = nil
                expandedError = nil
                confirm = nil
                prompt = nil
                if loadedScope != pageScope {
                    page = nil
                    failure = nil
                    pendingToggles = [:]
                    pendingChoices = [:]
                }
            }
            .onChange(of: waveSource?.wrappedValue) { failure = nil; pendingToggles = [:]; pendingChoices = [:] }
            .safeAreaInset(edge: .bottom) {
                if waveSource != nil, let text = store.banner {
                    Text(text).font(.subheadline.weight(.medium)).multilineTextAlignment(.center)
                        .padding(.horizontal, 16).padding(.vertical, 10)
                        .moraGlass(Capsule())
                        .padding(.horizontal, 20).padding(.bottom, 10)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                        .accessibilityIdentifier("wave.message")
                }
            }
            .animation(reduceMotion ? nil : .easeOut(duration: 0.25), value: store.banner)
    }

    @ViewBuilder private func styled(_ list: some View, catalog: Bool) -> some View {
        if catalog || isArtistProfile { list.listStyle(.plain) } else { list.listStyle(.insetGrouped) }
    }

    private func pageSearchField(_ prompt: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.white.opacity(0.5))
            TextField(prompt, text: $query)
                .foregroundStyle(.white)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .submitLabel(.search)
            if !query.isEmpty {
                Button { query = "" } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.subheadline)
                        .foregroundStyle(.white.opacity(0.45))
                }
                .buttonStyle(MoraPressStyle())
                .transition(.opacity)
                .accessibilityLabel("Очистить поиск")
            }
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: query.isEmpty)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(Color.moraSurfaceElevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 0.75))
        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 8, trailing: 16))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    // MARK: rows

    @ViewBuilder private func sectionView(_ section: NativePageSection, catalog: Bool, pageTitle: String, transparent: Bool, preview: Int? = nil, expanded: Bool = false) -> some View {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let rows: [(offset: Int, element: NativePageRow)] = {
            if trimmed.isEmpty { return Array(section.rows.enumerated()) }
            let words = NativeSearchText.normalize(trimmed).split(whereSeparator: \.isWhitespace)
            if words.isEmpty { return Array(section.rows.enumerated()) }
            return section.rows.enumerated().filter { _, row in
                if case .track(let id, _) = row { return store.byId[id].map { t in words.allSatisfy { t.key.contains($0) } } ?? false }
                return row.searchText.map { text in words.allSatisfy { text.contains($0) } } ?? true
            }
        }()
        let tracks = rows.compactMap { pair -> NativeTrack? in
            if case .track(let id, _) = pair.element { return store.byId[id] }
            return nil
        }
        let keyedRows: [(id: String, row: NativePageRow)] = rows.map { pair in
            (Self.rowIdentity(pair.element, offset: pair.offset), pair.element)
        }
        let contentCount = keyedRows.reduce(0) { count, entry in
            switch entry.row {
            case .track, .item: return count + 1
            case .shelf(let items): return count + items.count
            default: return count
            }
        }
        let previewRows = keyedRows.filter { entry in
            if case .button(_, _, let action, _, _, _, _) = entry.row {
                return !NativeCatalogState.supports(action.name)
            }
            return true
        }
        let limited = preview != nil && (contentCount > 6 || previewRows.count != keyedRows.count)
        let visible = limited ? Array(previewRows.prefix(6)) : (expanded && store.sharedLibrary && isArtistProfile ? previewRows : keyedRows)
        if !rows.isEmpty || section.footer != nil {
            Section {
                ForEach(visible, id: \.id) { entry in
                    if case .shelf(let items) = entry.row, expanded {
                        ForEach(items) { item in
                            Button {
                                store.openCatalog(item.path, title: item.title, detail: item.subtitle ?? "", cover: item.cover, isArtist: item.round)
                            } label: {
                                HStack(spacing: 12) {
                                    NativeCover(url: item.cover, size: 54, radius: item.round ? 27 : 11, monogram: item.title)
                                    VStack(alignment: .leading) {
                                        Text(item.title).font(.headline)
                                        if let subtitle = item.subtitle { Text(subtitle).font(.caption).foregroundStyle(.secondary) }
                                    }
                                }
                            }.buttonStyle(MoraPressStyle())
                        }
                    } else if case .shelf(let items) = entry.row, limited {
                        rowView(.shelf(items: Array(items.prefix(6))), section: section, tracks: tracks, catalog: catalog, pageTitle: pageTitle)
                    } else {
                        rowView(entry.row, section: section, tracks: tracks, catalog: catalog, pageTitle: pageTitle)
                    }
                }
                    .onMove(perform: section.reorder.flatMap { act -> ((IndexSet, Int) -> Void)? in
                        guard query.isEmpty else { return nil }
                        return { from, to in if let first = from.first { run(act, ["from": first, "to": to]) } }
                    })
                    .listRowBackground(transparent ? Color.clear : catalog ? Color.moraBackground : Color.moraSurface)
                    .listRowSeparatorTint(Color.white.opacity(0.08))
                if limited, let preview {
                    Button { expandedSection = preview } label: {
                        HStack { Text("Показать ещё"); Spacer(); Image(systemName: "chevron.right") }
                            .font(.subheadline.weight(.medium)).frame(minHeight: 44)
                    }.listRowBackground(Color.clear)
                }
            } header: {
                if let title = section.title {
                    if catalog { Text(title).textCase(nil).font(.title3.bold()).foregroundStyle(.white) }
                    else { Text(title).textCase(nil).font(.footnote.weight(.semibold)) }
                }
            } footer: {
                if let footer = section.footer { Text(footer) }
            }
        }
    }

    private var artistOrigin: String {
        if activePath.hasPrefix("/catalog/") { return "yandex" }
        if activePath.hasPrefix("/public/") { return "ytmusic" }
        if activePath.hasPrefix("/soundcloud/") { return "soundcloud" }
        return "local"
    }

    private func artistHero(_ name: String, subtitle: String?, cover: String?, play: NativePageAct?, shuffle: NativePageAct?) -> some View {
        let preview = store.catalogPreview.flatMap { $0.path == activePath ? $0.cover : nil }
        let portrait = artistOrigin == "local" ? store.portrait(name) : cover ?? preview
        let feed = MoraFeed.resolve(artistOrigin, linked: store.ui.wave.yandex)
        return VStack(spacing: 0) {
            Color.clear.aspectRatio(1, contentMode: .fit)
                .overlay {
                    GeometryReader { geo in
                        ZStack {
                            if let portrait {
                                NativeCover(url: portrait, size: geo.size.width, radius: 0, monogram: name, topAligned: true)
                                    .id(portrait).transition(.opacity)
                            } else {
                                RadialGradient(colors: [feed.colors[0].opacity(0.45), feed.colors[1].opacity(0.20), .clear],
                                               center: .center, startRadius: 8, endRadius: 270)
                                Text(String(name.prefix(1)).uppercased())
                                    .font(.system(size: 132, weight: .bold, design: .rounded))
                                    .foregroundStyle(LinearGradient(colors: feed.colors, startPoint: .topLeading, endPoint: .bottomTrailing))
                                    .accessibilityHidden(true)
                            }
                        }
                        .overlay {
                            LinearGradient(stops: [
                                .init(color: .black.opacity(0.27), location: 0),
                                .init(color: .clear, location: 0.22),
                                .init(color: .clear, location: 0.60),
                                .init(color: Color.moraBackground, location: 1)
                            ], startPoint: .top, endPoint: .bottom).allowsHitTesting(false)
                        }
                        .visualEffect { view, proxy in
                            let pull = max(0, proxy.frame(in: .scrollView).minY)
                            return view.scaleEffect(reduceMotion ? 1 : 1 + pull / max(proxy.size.width, 1), anchor: .bottom)
                        }
                    }
                }
                .animation(reduceMotion ? nil : .easeInOut(duration: 0.32), value: portrait)
            VStack(spacing: 12) {
                Text(name).font(.system(size: 32, weight: .semibold)).tracking(-1.1)
                    .multilineTextAlignment(.center).lineLimit(2).minimumScaleFactor(0.68)
                    .accessibilityAddTraits(.isHeader)
                    .onAppear { setHeroVisible(true) }.onDisappear { setHeroVisible(false) }
                HStack(spacing: 8) {
                    MoraOrigin(source: artistOrigin)
                    if let subtitle, !subtitle.isEmpty {
                        Text("·").foregroundStyle(.secondary)
                        Text(subtitle).font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                    }
                }
                artistControls(name, feed: feed, play: play, shuffle: shuffle).padding(.top, 8)
            }.padding(.horizontal, 20).padding(.top, -58)
        }
        .task(id: activePath + "|" + (cover ?? "")) {
            if let cover, artistOrigin != "local" {
                store.rememberPortrait(cover, name: name, feed: feed, path: activePath)
            }
        }
        .padding(.bottom, 24).listRowInsets(EdgeInsets()).listRowSeparator(.hidden).listRowBackground(Color.clear)
    }

    private func artistControls(_ name: String, feed: MoraFeed, play: NativePageAct?, shuffle: NativePageAct?) -> some View {
        let radio = artistOrigin == "ytmusic" || artistOrigin == "yandex"
        return HStack(spacing: 22) {
            if let shuffle {
                Button { run(shuffle) } label: {
                    Image(systemName: "shuffle").frame(width: 50, height: 50)
                        .background(Color.primary.opacity(0.09), in: Circle())
                }.accessibilityLabel("Перемешать")
            }
            if let play {
                Button { run(play) } label: {
                    Image(systemName: "play.fill").font(.title2).offset(x: 2)
                        .frame(width: 68, height: 68)
                        .foregroundStyle(Color.moraBackground).background(Color.moraTextPrimary, in: Circle())
                }.accessibilityLabel("Слушать")
            }
            if radio {
                Button {
                    store.run("artistRadio", ["artist": name, "source": artistOrigin == "yandex" ? "yandex" : "online"])
                } label: {
                    Image(systemName: "waveform").font(.title3.weight(.medium))
                        .foregroundStyle(LinearGradient(colors: feed.colors, startPoint: .leading, endPoint: .trailing))
                        .frame(width: 50, height: 50).background(Color.primary.opacity(0.09), in: Circle())
                }.accessibilityLabel("Волна по артисту")
            }
        }
        .buttonStyle(MoraPressStyle(scale: 0.92)).disabled(running)
    }

    private func heroButtons(play: NativePageAct?, shuffle: NativePageAct?, capsule: Bool) -> some View {
        HStack(spacing: 12) {
            if let play {
                Button { run(play) } label: {
                    if capsule {
                        Label("Слушать", systemImage: "play.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Color.moraBackground)
                            .frame(maxWidth: .infinity, minHeight: 48)
                            .background(Color.moraMint, in: Capsule())
                    } else {
                        Label("Слушать", systemImage: "play.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Color.moraBackground)
                            .padding(.horizontal, 28)
                            .frame(height: 46)
                            .background(Color.moraMint, in: Capsule())
                    }
                }
                .accessibilityLabel("Слушать")
            }
            if let shuffle {
                Button { run(shuffle) } label: {
                    if capsule {
                        Label("Вперемешку", systemImage: "shuffle")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Color.moraMint)
                            .frame(maxWidth: .infinity, minHeight: 48)
                            .background(Color.moraSurfaceElevated, in: Capsule())
                            .overlay(Capsule().stroke(Color.white.opacity(0.1), lineWidth: 0.75))
                    } else {
                        Image(systemName: "shuffle")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(Color.moraMint)
                            .frame(width: 46, height: 46)
                            .background(Color.moraSurfaceElevated, in: Circle())
                            .overlay(Circle().stroke(Color.white.opacity(0.12), lineWidth: 0.75))
                    }
                }
                .accessibilityLabel("Вперемешку")
            }
        }
        .buttonStyle(MoraPressStyle())
        .disabled(running)
    }

    @ViewBuilder private func rowView(_ row: NativePageRow, section: NativePageSection, tracks: [NativeTrack], catalog: Bool, pageTitle: String) -> some View {
        switch row {
        case .text(let title, let detail, let value, let tone):
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).foregroundStyle(color(tone) ?? .white)
                    if let detail { Text(detail).font(.footnote).foregroundStyle(.white.opacity(0.6)) }
                }
                Spacer(minLength: 0)
                if let value { Text(value).font(.subheadline.monospacedDigit()).foregroundStyle(color(tone) ?? .white.opacity(0.7)).multilineTextAlignment(.trailing) }
            }
            .accessibilityElement(children: .combine)

        case .toggle(let title, let detail, let on, let act, let disabled):
            let key = "\(act.name)|\(act.args["key"] as? String ?? title)"
            let albumSwitch = act.name == "albumTransitions"
            Toggle(isOn: Binding(get: { albumSwitch ? store.albumTransitions.enabled : pendingToggles[key] ?? on }, set: { newValue in
                if albumSwitch {
                    store.saveAlbumTransitions(newValue)
                } else {
                    pendingToggles[key] = newValue
                    run(act, ["value": newValue])
                }
            })) { labelled(title, detail) }
                .disabled(disabled || running)

        case .choice(let title, let detail, let value, let options, let act, let disabled):
            let choiceKey = "\(act.name)|\(act.args["key"] as? String ?? title)"
            let current = pendingChoices[choiceKey] ?? value
            if waveSource != nil {
                VStack(alignment: .leading, spacing: 12) {
                    labelled(title, detail)
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 100))], spacing: 8) {
                        ForEach(options.indices, id: \.self) { index in
                            let selected = options[index].value == current
                            Button {
                                pendingChoices[choiceKey] = options[index].value
                                run(act, ["value": options[index].value])
                            } label: {
                                Text(options[index].label).font(.subheadline.weight(.medium)).multilineTextAlignment(.center)
                                    .frame(maxWidth: .infinity, minHeight: 44).padding(.horizontal, 6).padding(.vertical, 4)
                                    .foregroundStyle(selected ? Color.moraMint : Color.white.opacity(0.8))
                                    .background(selected ? Color.moraMint.opacity(0.15) : Color.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                    .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(selected ? Color.moraMint.opacity(0.5) : Color.white.opacity(0.08)))
                            }.buttonStyle(MoraPressStyle()).accessibilityAddTraits(selected ? .isSelected : [])
                        }
                    }.disabled(disabled || running)
                }.padding(.vertical, 6)
                    .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: current)
            } else {
                Picker(selection: Binding(get: { current }, set: { newValue in
                    pendingChoices[choiceKey] = newValue
                    run(act, ["value": newValue])
                })) {
                    ForEach(options.indices, id: \.self) { i in Text(options[i].label).tag(options[i].value) }
                } label: { labelled(title, detail) }
                    .pickerStyle(.menu)
                    .tint(Color.moraMint)
                    .disabled(disabled || running)
            }

        case .slider(let title, let detail, let value, let range, let step, let unit, let act, let disabled):
            NativePageSlider(title: title, detail: detail, value: value, range: range, step: step, unit: unit) { run(act, ["value": $0]) }
                .disabled(disabled || running)

        case .button(let title, let symbol, let act, let style, let disabled, let confirmRow, let promptRow):
            let primary = style == "primary", destructive = style == "destructive"
            let catalogMore = catalog && !primary && !destructive && NativeCatalogState.supports(act.name)
            let btn = Button(role: destructive ? .destructive : nil) {
                if let confirmRow { confirm = (confirmRow, act) }
                else if let promptRow { promptText = promptRow.initial; prompt = (promptRow, act) }
                else { run(act, ["form": form]) }
            } label: {
                if primary {
                    Group { if let symbol { Label(title, systemImage: symbol) } else { Text(title) } }
                        .font(.headline)
                        .foregroundStyle(Color.moraBackground)
                        .frame(maxWidth: .infinity, minHeight: 50)
                        .background(Color.moraMint.opacity(disabled ? 0.4 : 1), in: Capsule())
                } else if destructive {
                    Group { if let symbol { Label(title, systemImage: symbol) } else { Text(title) } }
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .foregroundStyle(Color.red)
                } else if catalogMore {
                    HStack(spacing: 8) {
                        if let symbol { Image(systemName: symbol).font(.caption.weight(.semibold)) }
                        Text(title).font(.subheadline.weight(.semibold))
                        Image(systemName: "chevron.forward").font(.caption2.weight(.bold)).opacity(0.65)
                    }
                    .foregroundStyle(Color.moraMint)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 9)
                    .background(Color.moraMint.opacity(0.12), in: Capsule())
                    .overlay(Capsule().stroke(Color.moraMint.opacity(0.25), lineWidth: 0.5))
                } else if let symbol {
                    HStack(spacing: 12) {
                        NativeIconBadge(symbol: symbol)
                        Text(title).foregroundStyle(.white)
                            .alignmentGuide(.listRowSeparatorLeading) { d in d[.leading] }
                        Spacer(minLength: 0)
                    }
                    .frame(minHeight: 46)
                    .contentShape(Rectangle())
                } else {
                    Text(title).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).foregroundStyle(Color.moraMint)
                        .contentShape(Rectangle())
                }
            }
            Group {
                if primary || catalogMore {
                    btn.buttonStyle(MoraPressStyle())
                } else {
                    btn.buttonStyle(MoraRowPressStyle())
                }
            }
            .disabled(act.name == "importUrl" && (form["url"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .listRowBackground(primary || catalogMore ? Color.clear : (catalog ? Color.moraBackground : Color.moraSurface))
            .listRowSeparator(catalogMore || primary ? .hidden : .automatic)
            .listRowInsets(primary ? EdgeInsets(top: 6, leading: 0, bottom: 6, trailing: 0) : (catalogMore ? EdgeInsets(top: 2, leading: 16, bottom: 10, trailing: 16) : EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16)))
            .disabled(disabled || running)

        case .link(let title, let detail, let symbol, let path):
            Button { store.go(path) } label: {
                HStack(spacing: 12) {
                    if let symbol { NativeIconBadge(symbol: symbol) }
                    labelled(title, detail)
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).foregroundStyle(.white.opacity(0.35))
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(MoraRowPressStyle())

        case .url(let title, let url):
            Link(destination: url) {
                HStack(spacing: 12) {
                    NativeIconBadge(symbol: "safari")
                    Text(title).foregroundStyle(.white)
                    Spacer(minLength: 0)
                    Image(systemName: "arrow.up.right").font(.footnote.weight(.semibold)).foregroundStyle(.white.opacity(0.35))
                }
                .frame(minHeight: 44)
            }

        case .field(let key, let title, let value, let placeholder, let secure, let help):
            if nativeImport && key == "url" {
                MoraImportLink(text: Binding(get: { form[key] ?? value }, set: { form[key] = $0 }))
            } else {
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.footnote).foregroundStyle(.white.opacity(0.6))
                let text = Binding(get: { form[key] ?? value }, set: { form[key] = $0 })
                Group {
                    if secure { SecureField(placeholder, text: text) } else { TextField(placeholder, text: text) }
                }
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .frame(minHeight: 44)
                if let help { Text(help).font(.caption).foregroundStyle(.white.opacity(0.5)) }
            }
            }

        case .file(let title, let symbol, let types, let multiple, let act):
            Button { chooseFiles(types: types.compactMap { UTType(filenameExtension: $0) }, multiple: multiple, act: act) } label: {
                HStack(spacing: 12) {
                    NativeIconBadge(symbol: symbol ?? "doc")
                    Text(title).foregroundStyle(.white).multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                    Image(systemName: "plus").font(.footnote.weight(.semibold)).foregroundStyle(Color.moraMint)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(MoraRowPressStyle())
            .disabled(running)

        case .progress(let title, let value, let detail):
            VStack(alignment: .leading, spacing: 6) {
                Text(title).font(.subheadline)
                if let value { ProgressView(value: min(1, max(0, value))) } else { ProgressView().frame(maxWidth: .infinity, alignment: .leading) }
                if let detail { Text(detail).font(.footnote).foregroundStyle(.white.opacity(0.6)) }
            }
            .padding(.vertical, 4)
            .tint(.moraMint)

        case .hero(let style, let title, let subtitle, let detail, let cover, let play, let shuffle):
            if style == "artist" {
                artistHero(title, subtitle: subtitle, cover: cover, play: play, shuffle: shuffle)
            } else {
                let playlistId = currentPlaylistId
                let collage = playlistId.map { store.playlistCovers(for: $0) } ?? []
                let showCollage = playlistId != nil && collage.count >= 4
                ZStack(alignment: .top) {
                    if !isProfile {
                        ZStack(alignment: .bottom) {
                            Color.clear.frame(height: 336).overlay {
                                GeometryReader { geo in
                                    NativeBlurredCover(url: cover ?? collage.first, monogram: title)
                                        .frame(width: geo.size.width, height: 336)
                                        .clipped()
                                        .opacity(0.34)
                                }
                            }
                            .clipped()
                            LinearGradient(
                                stops: [
                                    .init(color: Color.moraBackground.opacity(0.05), location: 0.0),
                                    .init(color: Color.moraBackground.opacity(0.52), location: 0.55),
                                    .init(color: Color.moraBackground, location: 1.0),
                                ],
                                startPoint: .top,
                                endPoint: .bottom
                            )
                            .frame(height: 336)
                        }
                    }
                    VStack(spacing: 8) {
                        Group {
                            if showCollage {
                                NativeCollageCover(urls: collage, size: 216, radius: 16, monogram: title)
                            } else {
                                NativeCover(url: cover, size: isProfile ? 196 : 216, radius: 16, monogram: title)
                            }
                        }
                        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 0.5))
                        .shadow(color: .black.opacity(0.55), radius: 24, y: 12)
                        .padding(.bottom, 8)
                        Text(title)
                            .font(.title2.weight(.bold))
                            .tracking(-0.3)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 16)
                            .onAppear { setHeroVisible(true) }
                            .onDisappear { setHeroVisible(false) }
                        if let subtitle, !subtitle.isEmpty {
                            Text(subtitle)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(Color.moraMint)
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 16)
                        }
                        if let detail, !detail.isEmpty {
                            Text(detail)
                                .font(.footnote.monospacedDigit().weight(.medium))
                                .foregroundStyle(.white.opacity(0.58))
                                .padding(.horizontal, 16)
                        }
                        heroButtons(play: play, shuffle: shuffle, capsule: true)
                            .padding(.horizontal, 16)
                            .padding(.top, 8)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.top, isProfile ? 4 : 10)
                    .padding(.bottom, 16)
                }
                .listRowInsets(EdgeInsets())
                .listRowSeparator(.hidden)
                .listRowBackground(isProfile ? Color.clear : Color.moraBackground)
            }

        case .shelf(let items):
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(alignment: .top, spacing: 14) {
                    ForEach(items) { item in
                        Button {
                            store.openCatalog(item.path, title: item.title, detail: item.subtitle ?? "", cover: item.cover, isArtist: item.round)
                        } label: {
                            VStack(alignment: item.round ? .center : .leading, spacing: 6) {
                                NativeCover(url: item.cover, size: 150, radius: item.round ? 75 : 12, monogram: item.title)
                                    .overlay(Group {
                                        if item.round {
                                            Circle().stroke(Color.white.opacity(0.16), lineWidth: 1)
                                        } else {
                                            RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Color.white.opacity(0.08), lineWidth: 1)
                                        }
                                    })
                                    .shadow(color: .black.opacity(0.45), radius: item.round ? 10 : 6, y: 5)
                                Text(item.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                                if let detail = item.subtitle, !detail.isEmpty {
                                    Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                } else if item.round {
                                    Text("Исполнитель").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                }
                            }.frame(width: 150, alignment: item.round ? .center : .leading)
                        }.buttonStyle(MoraPressStyle())
                    }
                }.padding(.horizontal, 16)
            }
            .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 12, trailing: 0)).listRowSeparator(.hidden)

        case .item(let title, let subtitle, let cover, let tag, let tone, let path, let act, let actions, let number):
            let isArtist = path?.hasPrefix("/artist/") == true || path?.hasPrefix("/catalog/artist/") == true || path?.hasPrefix("/public/artist/") == true || path?.hasPrefix("/soundcloud/artist/") == true
            let isAlbum = path?.hasPrefix("/album/") == true || path?.hasPrefix("/catalog/album/") == true || path?.hasPrefix("/public/album/") == true
            let isCurrent = store.isCurrentCatalogRow(act)
            let isRowLoading = (running && act != nil && loadingRowTitle == title) ||
                (catalogSelection?.row != nil && catalogSelection?.row == act?.catalogRowID)
            let itemContent = HStack(spacing: 12) {
                Button {
                    if let path {
                        if path.hasPrefix("/artist/"), !store.offline {
                            store.openArtist(title)
                        } else if isArtist || isAlbum {
                            store.openCatalog(path, title: title, detail: subtitle ?? "", cover: cover ?? nil, isArtist: isArtist)
                        } else {
                            store.go(path)
                        }
                    } else if let act {
                        if !running && !(store.sharedLibrary && act.name == "catalogPlay") { loadingRowTitle = title }
                        run(act)
                    }
                } label: {
                    HStack(spacing: 12) {
                        if let number {
                            if isRowLoading {
                                ProgressView().controlSize(.small).tint(.moraMint).frame(width: 26)
                            } else {
                                Text("\(number)").font(.body.monospacedDigit()).foregroundStyle(.secondary).frame(width: 26)
                            }
                        } else if cover != nil || isArtist {
                            NativeCover(url: cover ?? nil, size: isArtist ? 52 : 48, radius: isArtist ? 26 : 8, monogram: title)
                                .overlay {
                                    if isRowLoading {
                                        RoundedRectangle(cornerRadius: isArtist ? 26 : 8, style: .continuous)
                                            .fill(Color.black.opacity(0.55))
                                            .overlay { ProgressView().controlSize(.small).tint(.moraMint) }
                                    } else if isCurrent {
                                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                                            .fill(Color.black.opacity(0.55))
                                            .overlay {
                                                Image(systemName: store.player.playing ? "waveform" : "pause.fill")
                                                    .foregroundStyle(Color.moraMint)
                                            }
                                    }
                                }
                                .overlay(Group { if isArtist { Circle().stroke(Color.white.opacity(0.16), lineWidth: 1) } })
                                .shadow(color: .black.opacity(isArtist ? 0.3 : 0), radius: 5, y: 2)
                        }
                        VStack(alignment: .leading, spacing: 2) {
                            Text(title)
                                .font(.body.weight(.medium))
                                .foregroundStyle(isRowLoading || isCurrent ? Color.moraMint : .white)
                                .lineLimit(2)
                            if let subtitle { Text(subtitle).font(.subheadline).foregroundStyle(color(tone) ?? .white.opacity(0.58)).lineLimit(3) }
                        }
                        .alignmentGuide(.listRowSeparatorLeading) { d in d[.leading] }
                        Spacer(minLength: 0)
                        if let tag {
                            let isDuration = tag.range(of: "^\\d+:\\d{2}(:\\d{2})?$", options: .regularExpression) != nil
                            if isDuration {
                                Text(tag)
                                    .font(.footnote.monospacedDigit())
                                    .foregroundStyle(.white.opacity(0.46))
                            } else {
                                Text(tag).font(.caption.weight(.semibold)).padding(.horizontal, 8).padding(.vertical, 3)
                                    .foregroundStyle(color(tone) ?? .white.opacity(0.75))
                                    .background((color(tone) ?? .white).opacity(0.14), in: Capsule())
                            }
                        }
                        if path != nil { Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).foregroundStyle(.white.opacity(0.35)) }
                    }
                    .frame(minHeight: 52)
                    .contentShape(Rectangle())
                }
                .buttonStyle(MoraRowPressStyle())
                .disabled(path == nil && (act == nil || running))
                // A catalog track has eight actions: inline they squeeze the title out of the row, so past two they go in a menu.
                if actions.count > 2 {
                    Menu {
                        ForEach(Array(actions.enumerated()), id: \.offset) { _, a in
                            Button(role: a.destructive ? .destructive : nil) { run(a.act) } label: { Label(a.title, systemImage: a.symbol) }
                        }
                    } label: { Image(systemName: "ellipsis").frame(width: 36, height: 44) }
                    .tint(Color.moraMint)
                    .accessibilityLabel("Действия")
                    .disabled(running)
                } else {
                    ForEach(Array(actions.enumerated()), id: \.offset) { _, a in
                        Button(role: a.destructive ? .destructive : nil) { run(a.act) } label: {
                            Image(systemName: a.symbol).frame(width: 36, height: 44)
                        }
                        .buttonStyle(.borderless)
                        .tint(a.destructive ? Color.red : Color.moraMint)
                        .accessibilityLabel(a.title)
                        .disabled(running)
                    }
                }
            }
            .accessibilityElement(children: .contain)
            if actions.isEmpty {
                itemContent
            } else {
                itemContent.contextMenu {
                    ForEach(Array(actions.enumerated()), id: \.offset) { _, a in
                        Button(role: a.destructive ? .destructive : nil) { run(a.act) } label: { Label(a.title, systemImage: a.symbol) }
                    }
                }
            }

        case .track(let id, let remove):
            if let track = store.byId[id] {
                NativeTrackRow(track: track, play: {
                    guard let i = tracks.firstIndex(where: { $0.id == id }) else { return }
                    let ctx = section.play ?? [:]
                    store.play(tracks, at: i, type: ctx["type"] as? String ?? "library", label: ctx["label"] as? String ?? pageTitle, id: ctx["id"] as? String)
                }, remove: remove.map { r in (r.title, r.symbol, { run(r.act) }) })
            }
        }
    }

    private static func rowIdentity(_ row: NativePageRow, offset: Int) -> String {
        switch row {
        case .track(let id, _): return "t:\(id):\(offset)"
        case .item(let title, _, _, _, _, let path, _, _, _): return "i:\(path ?? title):\(offset)"
        case .link(_, _, _, let path): return "l:\(path):\(offset)"
        case .hero(_, let title, _, _, _, _, _): return "h:\(title):\(offset)"
        default: return "r:\(offset)"
        }
    }

    private func labelled(_ title: String, _ detail: String?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
            if let detail { Text(detail).font(.footnote).foregroundStyle(.white.opacity(0.6)) }
        }
    }

    private func color(_ tone: NativeTone?) -> Color? {
        switch tone {
        case .ok, .accent: return .moraMint
        case .warn: return .moraGold
        case .error: return Color(red: 1, green: 0.55, blue: 0.5)
        case nil: return nil
        }
    }

    // MARK: page calls

    @MainActor private func load() async {
        // .refreshable, the route task and expanding an artist section can all
        // request the same page. SwiftUI cancels only some of these overlaps.
        guard !Task.isCancelled else { return }
        let ticket = UUID()
        let scope = pageScope
        pageRequest = ticket
        func current() -> Bool {
            !Task.isCancelled && pageRequest == ticket && scope == pageScope
        }
        do {
            let value: Any?
            if waveSource == nil, store.sharedLibrary, NativeImportState.handles(activePath) {
                value = try await store.imports.page(activePath, request: { try await NativeServerApp.request($0, $1, body: $2) })
            }
            else if waveSource == nil, store.sharedLibrary, NativeSmartState.handles(activePath) {
                value = try await store.smart.page(activePath, request: { try await NativeServerApp.request($0, $1, body: $2) })
            }
            else if waveSource == nil, store.sharedLibrary, NativeDiagnosticsState.handles(activePath) {
                value = try await store.diagnostics.page(activePath, name: { store.byId[$0]?.title }, automix: store.ui.playback.automix,
                                                         request: { try await NativeServerApp.request($0, $1, body: $2) })
            }
            else if let waveSource, store.sharedLibrary {
                value = try await store.wave.settingsPage(waveSource.wrappedValue.rawValue, request: { try await NativeServerApp.request($0, $1, body: $2) })
            }
            else if waveSource == nil, store.sharedLibrary, NativeWaveState.handles(activePath) {
                value = try await store.wave.page(source: store.waveSource?.rawValue, ui: store.ui, byId: store.byId, libraryCount: store.library.count,
                                                  request: { try await NativeServerApp.request($0, $1, body: $2) })
            }
            else if waveSource == nil, store.sharedLibrary, NativeCatalogState.handles(activePath) {
                value = try await store.catalog.page(activePath,
                                                     request: { try await NativeServerApp.request($0, $1, body: $2) },
                                                     localLookup: { store.localCatalogTrack(provider: $0, externalId: $1) })
            }
            else if waveSource == nil, NativeRoute.screen(activePath) != .page || (store.sharedLibrary && NativeShellStore.ownScreens.contains(activePath)) {
                return // the shell already replaced this view with its own screen for that route
            }
            else if waveSource == nil, let local = try store.libraryPage(for: activePath) { value = local }
            else { value = try await store.call(waveSource == nil ? "page" : "waveSettings", waveSource.map { ["source": $0.wrappedValue.rawValue] } ?? [:]) }
            guard current() else { return }
            guard let loaded = NativePage(value) else {
                failure = "Сервер вернул неполную страницу."
                return
            }
            loadedScope = scope
            page = loaded
            if activePath.hasPrefix("/catalog/") {
                outer: for section in loaded.sections {
                    for row in section.rows {
                        if case .item(_, _, _, _, _, _, let act, _, _) = row,
                           act?.name == "catalogPlay", let tracks = act?.args["tracks"] as? [[String: Any]] {
                            store.primeYandex(tracks)
                            break outer
                        }
                    }
                }
            }
            pendingToggles.removeAll()
            pendingChoices.removeAll()
            failure = nil
            await loadAlbumTransitions(loaded)
        } catch {
            guard current() else { return }
            failure = Self.message(error)
        }
    }

    /// Album pages expose one switch for their joins. The actual setting is global:
    /// `respectAlbums` is what makes consecutive tracks of the same album play through.
    @MainActor private func loadAlbumTransitions(_ page: NativePage?) async {
        let hasSwitch = page?.sections.contains { section in
            section.rows.contains { row in
                if case .toggle(_, _, _, let act, _) = row { return act.name == "albumTransitions" }
                return false
            }
        } ?? false
        guard hasSwitch, let ticket = store.beginAlbumRead(),
              let raw = try? await NativeServerApp.request("GET", "/api/settings") else { return }
        store.applyAlbumRead(raw, ticket: ticket)
    }

    /// Local library actions use the native server; remaining actions use the page.
    private func run(_ act: NativePageAct, _ extra: [String: Any] = [:]) {
        guard !running else { return }
        if let row = act.catalogRowID, row == catalogSelection?.row { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        let args = act.args.merging(extra) { _, new in new }
        if store.sharedLibrary && act.name == "catalogPlay" {
            // Playback is replaceable. Never block a different row behind a
            // slow lookup or reload this entire page just to clear its spinner.
            let token = UUID()
            catalogSelection = (token, act.catalogRowID)
            Task { @MainActor in
                defer { if catalogSelection?.token == token { catalogSelection = nil } }
                do { _ = try await store.executeCatalogPageAction(act.name, args) }
                catch {
                    if catalogSelection?.token == token && !NativeShellStore.isCancelled(error) { store.show(Self.message(error)) }
                }
            }
            return
        }
        if store.sharedLibrary, NativeImportState.handles(activePath), act.name == "pickImport" {
            do { importPick = try store.imports.pick(args["position"] as? Int ?? -1) }
            catch { store.show(error.localizedDescription) }
            return
        }
        if act.name == "playlistSort", let id = args["id"] as? String, let value = args["value"] as? String,
           (try? store.libraryPage(for: activePath)) != nil {
            store.playlistSort[id] = value
            reload &+= 1
            return
        }
        running = true
        Task { @MainActor in
            defer { running = false; loadingRowTitle = nil; reload &+= 1 }
            do {
                if store.sharedLibrary, NativeImportState.handles(activePath), NativeImportState.supports(act.name) {
                    let result = try await store.imports.execute(act.name, args, request: { try await NativeServerApp.request($0, $1, body: $2, timeout: 120) })
                    if result.mutated {
                        do { try await store.refreshLibraryAfterMutation() }
                        catch { store.show("Импорт сохранён. Не удалось обновить медиатеку: \(error.localizedDescription)"); return }
                    }
                    if let message = result.message { store.show(message) }
                    if let path = result.path { store.go(path) }
                    return
                }
                if store.sharedLibrary, NativeSmartState.handles(activePath), NativeSmartState.supports(act.name) {
                    let result = try await store.smart.execute(act.name, args, request: { try await NativeServerApp.request($0, $1, body: $2, timeout: 120) })
                    if result.mutated {
                        do { try await store.refreshLibraryAfterMutation() }
                        catch { store.show("Сохранено. Не удалось обновить медиатеку: \(error.localizedDescription)"); return }
                    }
                    if let message = result.message { store.show(message) }
                    if let path = result.path { store.go(path) }
                    return
                }
                if store.sharedLibrary, NativeDiagnosticsState.handles(activePath), NativeDiagnosticsState.supports(act.name) {
                    _ = try await store.diagnostics.execute(act.name, args, request: { try await NativeServerApp.request($0, $1, body: $2) })
                    return
                }
                if store.sharedLibrary, (waveSource != nil || NativeWaveState.handles(activePath)) {
                    if NativeWaveState.supports(act.name) {
                        let request = NativeQueueController.shared.waveRequestId
                        if let message = try await store.wave.execute(act.name, args, request: { try await NativeServerApp.request($0, $1, body: $2) }) {
                            store.show(message)
                        }
                        store.waveSettingsDismissed(request: request)
                        return
                    }
                    if act.name == "waveSource", let value = args["value"] as? String, let src = NativeWaveSource(rawValue: value) {
                        store.waveSource = src
                        return
                    }
                    if act.name == "waveLaunch" {
                        let src = args["source"] as? String ?? store.waveSource?.rawValue ?? "own"
                        try await NativeQueueController.shared.startWave(source: src, offline: store.offline)
                        return
                    }
                    if act.name == "queue" {
                        store.openPlayer()
                        return
                    }
                    if act.name == "jump", let idx = (args["index"] as? NSNumber)?.intValue {
                        let entries = NativeQueueController.shared.entries
                        if entries.indices.contains(idx) {
                            try await NativeQueueController.shared.editQueue(action: "jump", entryId: entries[idx].entryId)
                            return
                        }
                    }
                }
                if store.sharedLibrary, NativeCatalogState.handles(activePath), NativeCatalogState.supports(act.name) {
                    try await store.catalog.execute(act.name, args, request: { try await NativeServerApp.request($0, $1, body: $2) })
                    return
                }
                if store.sharedLibrary, try await store.executeCatalogPageAction(act.name, args) { return }
                if store.sharedLibrary, try await store.executeNativePlaybackCommand(act.name, args) { return }
                if try await store.executeLibraryAction(act.name, args) { return }
                let result = try await store.call("act", ["name": act.name, "args": args], timeout: 120) as? [String: Any]
                if let share = result?["share"] as? [String: Any], let name = share["name"] as? String, let text = share["text"] as? String { self.share(name, text) }
                if let path = result?["go"] as? String { store.go(path) }
                if let id = result?["versions"] as? String { store.presentVersions(id: id) }
            } catch {
                if !NativeShellStore.isCancelled(error) { store.show(Self.message(error)) }
            }
        }
    }

    /// Shared-library imports use private file copies; OPFS and remaining file actions keep the old bridge.
    private func chooseFiles(types: [UTType], multiple: Bool, act: NativePageAct) {
        guard documentPicker == nil, let root = store.presenter else { return }
        var parent = root
        while let presented = parent.presentedViewController { parent = presented }
        let picker = NativeDocumentPicker(types: types, multiple: multiple) { result in
            documentPicker = nil
            switch result {
            case .success(let urls):
                if urls.isEmpty { store.show("Файлы не выбраны") } else { send(urls, act) }
            case .failure(let error):
                if (error as NSError).code != CocoaError.Code.userCancelled.rawValue { store.show(Self.message(error)) }
            }
        }
        documentPicker = picker
        picker.present(from: parent)
    }

    private func send(_ urls: [URL], _ act: NativePageAct) {
        running = true
        Task { @MainActor in
            defer { running = false; importingFile = nil; reload &+= 1 }
            var added = 0, duplicates = 0
            var errors: [String] = []
            for url in urls {
                defer { NativePickedFile.discardTemporaryCopy(url) }
                importingFile = url.lastPathComponent
                do {
                    if store.sharedLibrary && act.name == "importAudio" {
                        let staged = try await Task.detached(priority: .userInitiated) { try NativeImportFiles.stage(url, root: NativeServerApp.root) }.value
                        let result = try await NativeServerApp.request("POST", "/api/mobile/import-file", body: ["file": staged.file, "name": staged.name], timeout: 300)
                        if result["duplicate"] as? Bool == true { duplicates += 1 } else { added += 1 }
                        store.refreshLibrary()
                        continue
                    }
                    if store.sharedLibrary && act.name == "setTrackArtwork" {
                        guard let id = act.args["id"] as? String, id.range(of: "^[A-Za-z0-9._-]{1,100}$", options: .regularExpression) != nil else {
                            throw NativeLibraryActions.Failure(message: "Трек не найден")
                        }
                        let base64 = try await NativePickedFile.base64(url, artwork: true)
                        _ = try await NativeServerApp.request("POST", "/api/tracks/\(id)/artwork", body: ["base64": base64], timeout: 90)
                        store.refreshLibrary()
                        continue
                    }
                    if store.sharedLibrary && act.name == "importFile" {
                        let body = try await Task.detached(priority: .userInitiated) { try NativeImportFiles.playlist(url) }.value
                        try await store.imports.start(body, request: { try await NativeServerApp.request($0, $1, body: $2) })
                        continue
                    }
                    let base64 = try await NativePickedFile.base64(url, artwork: act.name == "setTrackArtwork")
                    let args = act.args.merging(["name": url.lastPathComponent, "base64": base64]) { _, new in new }
                    _ = try await store.call("act", ["name": act.name, "args": args], timeout: 300)
                } catch {
                    errors.append(url.lastPathComponent + ": " + Self.message(error))
                    store.show("\(url.lastPathComponent): \(Self.message(error))")
                }
            }
            if store.sharedLibrary && act.name == "importAudio" {
                store.show("Добавлено: \(added) · уже были: \(duplicates) · ошибок: \(errors.count)" + (errors.first.map { "\n" + $0 } ?? ""))
            }
        }
    }

    private func share(_ name: String, _ text: String) {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(name)
        guard (try? text.write(to: url, atomically: true, encoding: .utf8)) != nil, let presenter = store.presenter else { return }
        let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = presenter.view
        (presenter.presentedViewController ?? presenter).present(sheet, animated: true)
    }

    private static func message(_ error: Error) -> String {
        (error as NSError).userInfo["WKJavaScriptExceptionMessage"] as? String ?? error.localizedDescription
    }
}

/// Keeps the value while dragging and sends it once, as the web range input does on release.
private struct NativePageSlider: View {
    let title: String, detail: String?
    let value: Double, range: ClosedRange<Double>, step: Double, unit: String
    let commit: (Double) -> Void
    @State private var shown: Double?

    var body: some View {
        let v = shown ?? value
        let text = "\(step < 1 ? String(format: "%.1f", v) : String(Int(v))) \(unit)"
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(title)
                Spacer()
                Text(text).font(.subheadline.monospacedDigit()).foregroundStyle(.white.opacity(0.7))
            }
            Slider(value: Binding(get: { v }, set: { shown = $0 }), in: range, step: step, onEditingChanged: { editing in
                if !editing, let shown { commit(shown); self.shown = nil }
            })
            .tint(.moraMint)
            .accessibilityLabel(title)
            .accessibilityValue(text)
            if let detail { Text(detail).font(.footnote).foregroundStyle(.white.opacity(0.6)) }
        }
        .padding(.vertical, 4)
    }
}

struct NativeStatisticsView: View {
    @EnvironmentObject private var store: NativeShellStore
    @ObservedObject private var themeManager = MoraThemeManager.shared
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var loaded = false
    @State private var failure: String?
    @State private var plays = 0
    @State private var playedMs = 0.0
    @State private var longestStreak = 0
    @State private var topTracks: [TrackRow] = []
    @State private var topArtists: [ArtistRow] = []
    @State private var bpmBuckets: [BpmBucket] = []
    @State private var keyDistribution: [KeyCount] = []
    @State private var transitionTotal = 0
    @State private var transitionGood = 0
    @State private var transitionBad = 0
    @State private var topStyles: [StyleRow] = []

    private struct TrackRow: Identifiable {
        let id: String
        let title: String
        let artist: String
        let plays: Int
    }

    private struct ArtistRow: Identifiable {
        var id: String { artist }
        let artist: String
        let plays: Int
    }

    private struct BpmBucket: Identifiable {
        var id: String { label }
        let label: String
        let count: Int
    }

    private struct KeyCount: Identifiable {
        var id: String { camelot }
        let camelot: String
        let count: Int
    }

    private struct StyleRow: Identifiable {
        var id: String { style }
        let style: String
        let count: Int
        let good: Int
        let bad: Int
    }

    var body: some View {
        let hasBpm = bpmBuckets.contains { $0.count > 0 }
        let hasAnyData = plays > 0 || !topTracks.isEmpty || !topArtists.isEmpty || hasBpm || !keyDistribution.isEmpty || transitionTotal > 0
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                Button { store.go("/year-in-review?from=statistics") } label: {
                    Label("Смотреть итоги года", systemImage: "record.circle")
                        .frame(maxWidth: .infinity, minHeight: 34)
                }
                .buttonStyle(.bordered)
                .tint(.moraMint)
                if let failure {
                    VStack(spacing: 12) {
                        Text(failure).font(.subheadline).foregroundStyle(Color.moraTextSecondary).multilineTextAlignment(.center)
                        Button("Повторить") { Task { await load() } }
                            .buttonStyle(.borderedProminent).tint(.moraMint).foregroundStyle(Color.moraOnMint)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(24)
                    .background(Color.moraSurface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                } else if !loaded {
                    VStack(alignment: .leading, spacing: 18) {
                        HStack(spacing: 10) {
                            ForEach(0..<3, id: \.self) { _ in
                                RoundedRectangle(cornerRadius: 16, style: .continuous)
                                    .fill(Color.moraSurface)
                                    .frame(height: 86)
                            }
                        }
                        .modifier(MoraShimmer())
                        MoraSearchSkeleton(rows: 5)
                    }
                } else if !hasAnyData {
                    ContentUnavailableView(
                        "Пока нет прослушиваний",
                        systemImage: "chart.bar",
                        description: Text("Включите волну или любимую музыку — итоги за 30 дней появятся здесь.")
                    )
                    .padding(.top, 48)
                } else {
                    summaryCards
                    if hasBpm { bpmSection }
                    if !keyDistribution.isEmpty { keysSection }
                    if transitionTotal > 0 { transitionsSection }
                    if !topArtists.isEmpty { artistsSection }
                    if !topTracks.isEmpty { tracksSection }
                }
            }
            .animation(reduceMotion ? nil : .smooth(duration: 0.3), value: loaded)
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
        }
        .scrollContentBackground(.hidden)
        .background(Color.moraBackground)
        .foregroundStyle(Color.moraTextPrimary)
        .navigationTitle("Статистика")
        .navigationBarTitleDisplayMode(.large)
        .refreshable { await load() }
        .task { await load() }
        .accessibilityIdentifier("native-statistics-screen")
    }

    private var summaryCards: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("За последние 30 дней")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Color.moraTextSecondary)
            HStack(spacing: 10) {
                statCard(title: "Треков", value: "\(plays)", symbol: "play.circle.fill", tint: .moraMint)
                statCard(title: "Время", value: Self.durationText(playedMs), symbol: "clock.fill", tint: .moraGold)
                statCard(title: "Серия", value: "\(longestStreak) \(Self.daysWord(longestStreak))", symbol: "flame.fill", tint: .moraMint)
            }
        }
    }

    private func statCard(title: String, value: String, symbol: String, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Image(systemName: symbol)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(tint)
                .frame(width: 28, height: 28)
                .background(tint.opacity(0.16), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            Text(value)
                .font(.headline.monospacedDigit().weight(.bold))
                .foregroundStyle(Color.moraTextPrimary)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
            Text(title)
                .font(.caption)
                .foregroundStyle(Color.moraTextSecondary)
                .lineLimit(1)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.moraSurface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.moraBorder, lineWidth: 1))
    }

    private var bpmSection: some View {
        let maxCount = max(1, bpmBuckets.map(\.count).max() ?? 1)
        return VStack(alignment: .leading, spacing: 12) {
            Text("Темп медиатеки (BPM)").font(.title3.bold())
            HStack(alignment: .bottom, spacing: 8) {
                ForEach(bpmBuckets) { bucket in
                    let ratio = CGFloat(bucket.count) / CGFloat(maxCount)
                    VStack(spacing: 6) {
                        Text("\(bucket.count)")
                            .font(.caption2.monospacedDigit().weight(.semibold))
                            .foregroundStyle(bucket.count > 0 ? Color.moraMint : Color.moraTextSecondary.opacity(0.5))
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(
                                LinearGradient(
                                    colors: bucket.count > 0 ? [.moraMint, .moraMint.opacity(0.45)] : [Color.moraTextPrimary.opacity(0.08), Color.moraTextPrimary.opacity(0.05)],
                                    startPoint: .top,
                                    endPoint: .bottom
                                )
                            )
                            .frame(height: max(8, 86 * ratio))
                        Text(bucket.label)
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(Color.moraTextSecondary)
                            .lineLimit(1)
                            .minimumScaleFactor(0.7)
                    }
                    .frame(maxWidth: .infinity)
                }
            }
            .padding(14)
            .background(Color.moraSurface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.moraBorder, lineWidth: 1))
        }
    }

    private var keysSection: some View {
        let top = Array(keyDistribution.prefix(10))
        let maxCount = max(1, top.map(\.count).max() ?? 1)
        return VStack(alignment: .leading, spacing: 12) {
            Text("Тональности (Camelot)").font(.title3.bold())
            VStack(spacing: 8) {
                ForEach(top) { item in
                    let ratio = CGFloat(item.count) / CGFloat(maxCount)
                    HStack(spacing: 10) {
                        Text(item.camelot)
                            .font(.caption.monospacedDigit().weight(.bold))
                            .foregroundStyle(Color.moraGold)
                            .frame(width: 36, alignment: .leading)
                        GeometryReader { geo in
                            ZStack(alignment: .leading) {
                                Capsule().fill(Color.moraTextPrimary.opacity(0.08))
                                Capsule()
                                    .fill(LinearGradient(colors: [.moraGold, .moraMint], startPoint: .leading, endPoint: .trailing))
                                    .frame(width: max(8, geo.size.width * ratio))
                            }
                        }
                        .frame(height: 8)
                        Text("\(item.count)")
                            .font(.caption.monospacedDigit().weight(.semibold))
                            .foregroundStyle(Color.moraTextSecondary)
                            .frame(width: 34, alignment: .trailing)
                    }
                }
            }
            .padding(14)
            .background(Color.moraSurface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.moraBorder, lineWidth: 1))
        }
    }

    private var transitionsSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("DJ-переходы").font(.title3.bold())
                Spacer()
                HStack(spacing: 10) {
                    Label("\(transitionGood)", systemImage: "hand.thumbsup.fill")
                        .font(.caption.monospacedDigit().weight(.semibold))
                        .foregroundStyle(Color.moraMint)
                    Label("\(transitionBad)", systemImage: "hand.thumbsdown.fill")
                        .font(.caption.monospacedDigit().weight(.semibold))
                        .foregroundStyle(Color.moraGold)
                }
            }
            VStack(spacing: 8) {
                HStack {
                    Text("Всего выполнено сведений")
                        .font(.subheadline)
                        .foregroundStyle(Color.moraTextSecondary)
                    Spacer()
                    Text("\(transitionTotal)")
                        .font(.subheadline.monospacedDigit().weight(.bold))
                        .foregroundStyle(Color.moraTextPrimary)
                }
                if !topStyles.isEmpty {
                    Divider().overlay(Color.moraBorder)
                    ForEach(topStyles) { row in
                        HStack(spacing: 8) {
                            Text(Self.styleLabel(row.style))
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(Color.moraTextPrimary)
                                .lineLimit(1)
                            Spacer()
                            if row.good > 0 {
                                Text("👍 \(row.good)")
                                    .font(.caption2.monospacedDigit().weight(.semibold))
                                    .foregroundStyle(Color.moraMint)
                            }
                            if row.bad > 0 {
                                Text("👎 \(row.bad)")
                                    .font(.caption2.monospacedDigit().weight(.semibold))
                                    .foregroundStyle(Color.moraGold)
                            }
                            Text("\(row.count)")
                                .font(.caption.monospacedDigit().weight(.bold))
                                .foregroundStyle(Color.moraTextSecondary)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(Color.moraSurfaceElevated, in: Capsule())
                        }
                    }
                }
            }
            .padding(14)
            .background(Color.moraSurface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.moraBorder, lineWidth: 1))
        }
    }

    private var artistsSection: some View {
        let maxPlays = max(1, topArtists.map(\.plays).max() ?? 1)
        return VStack(alignment: .leading, spacing: 12) {
            Text("Топ исполнителей").font(.title3.bold())
            VStack(spacing: 10) {
                ForEach(Array(topArtists.enumerated()), id: \.element.id) { idx, row in
                    let name = row.artist.isEmpty ? "Неизвестный исполнитель" : row.artist
                    let ratio = CGFloat(row.plays) / CGFloat(maxPlays)
                    Button { openArtist(name) } label: {
                        HStack(spacing: 12) {
                            Text("\(idx + 1)")
                                .font(.caption.monospacedDigit().weight(.bold))
                                .foregroundStyle(idx == 0 ? Color.moraMint : Color.moraTextSecondary)
                                .frame(width: 20, alignment: .leading)
                            NativeCover(url: coverForArtist(name), size: 42, radius: 21, monogram: name)
                            VStack(alignment: .leading, spacing: 5) {
                                HStack {
                                    Text(name).font(.subheadline.weight(.semibold)).foregroundStyle(Color.moraTextPrimary).lineLimit(1)
                                    Spacer(minLength: 8)
                                    Text("\(row.plays)").font(.caption.monospacedDigit().weight(.semibold)).foregroundStyle(Color.moraMint)
                                }
                                GeometryReader { geo in
                                    ZStack(alignment: .leading) {
                                        Capsule().fill(Color.moraTextPrimary.opacity(0.08))
                                        Capsule()
                                            .fill(LinearGradient(colors: [.moraMint, .moraMint.opacity(0.5)], startPoint: .leading, endPoint: .trailing))
                                            .frame(width: loaded ? max(8, geo.size.width * ratio) : 8)
                                            .animation(reduceMotion ? nil : .spring(response: 0.45, dampingFraction: 0.85), value: loaded)
                                    }
                                }
                                .frame(height: 5)
                            }
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(Color.moraSurface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.moraBorder, lineWidth: 1))
                    }
                    .buttonStyle(MoraRowPressStyle())
                }
            }
        }
    }

    private var tracksSection: some View {
        let queueTracks = topTracks.compactMap { store.byId[$0.id] }
        return VStack(alignment: .leading, spacing: 12) {
            Text("Топ треков").font(.title3.bold())
            VStack(spacing: 8) {
                ForEach(Array(topTracks.enumerated()), id: \.element.id) { idx, row in
                    let track = store.byId[row.id]
                    Button {
                        if let track {
                            let start = queueTracks.firstIndex(where: { $0.id == track.id }) ?? 0
                            store.play(queueTracks, at: start, type: "library", label: "Топ треков")
                        }
                    } label: {
                        HStack(spacing: 12) {
                            Text("\(idx + 1)")
                                .font(.caption.monospacedDigit().weight(.bold))
                                .foregroundStyle(idx == 0 ? Color.moraGold : Color.moraTextSecondary)
                                .frame(width: 20, alignment: .leading)
                            NativeCover(url: track?.cover, size: 46, radius: 10, monogram: row.title)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(row.title.isEmpty ? "Без названия" : row.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(Color.moraTextPrimary)
                                    .lineLimit(1)
                                Text(row.artist)
                                    .font(.caption)
                                    .foregroundStyle(Color.moraTextSecondary)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 8)
                            Text("\(row.plays)")
                                .font(.caption.monospacedDigit().weight(.semibold))
                                .foregroundStyle(Color.moraGold)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 4)
                                .background(Color.moraGold.opacity(0.14), in: Capsule())
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .background(Color.moraSurface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.moraBorder, lineWidth: 1))
                    }
                    .buttonStyle(MoraRowPressStyle())
                    .disabled(track == nil)
                }
            }
        }
    }

    private func coverForArtist(_ name: String) -> String? {
        let needle = NativeSearchText.normalize(name)
        return store.library.first(where: { $0.cover != nil && NativeSearchText.normalize($0.artist).contains(needle) })?.cover
    }

    private func openArtist(_ name: String) {
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        let encoded = name.addingPercentEncoding(withAllowedCharacters: allowed) ?? name
        store.go("/artist/\(encoded)")
    }

    @MainActor private func load() async {
        do {
            let data = try await NativeServerApp.request("GET", "/api/library/statistics")
            plays = (data["plays"] as? NSNumber)?.intValue ?? 0
            playedMs = (data["playedMs"] as? NSNumber)?.doubleValue ?? 0
            longestStreak = (data["longestStreak"] as? NSNumber)?.intValue ?? 0
            topTracks = (data["topTracks"] as? [[String: Any]] ?? []).compactMap { row in
                guard let id = row["id"] as? String else { return nil }
                return TrackRow(
                    id: id,
                    title: row["title"] as? String ?? "",
                    artist: row["artist"] as? String ?? "",
                    plays: (row["plays"] as? NSNumber)?.intValue ?? 0
                )
            }
            topArtists = (data["topArtists"] as? [[String: Any]] ?? []).map { row in
                ArtistRow(
                    artist: row["artist"] as? String ?? "",
                    plays: (row["plays"] as? NSNumber)?.intValue ?? 0
                )
            }
            bpmBuckets = (data["bpmHistogram"] as? [[String: Any]] ?? []).compactMap { row in
                guard let label = row["label"] as? String else { return nil }
                return BpmBucket(label: label, count: (row["count"] as? NSNumber)?.intValue ?? 0)
            }
            keyDistribution = (data["keyDistribution"] as? [[String: Any]] ?? []).compactMap { row in
                guard let camelot = row["camelot"] as? String, !camelot.isEmpty else { return nil }
                return KeyCount(camelot: camelot, count: (row["count"] as? NSNumber)?.intValue ?? 0)
            }
            let ts = data["transitionStats"] as? [String: Any] ?? [:]
            transitionTotal = (ts["total"] as? NSNumber)?.intValue ?? 0
            transitionGood = (ts["ratedGood"] as? NSNumber)?.intValue ?? 0
            transitionBad = (ts["ratedBad"] as? NSNumber)?.intValue ?? 0
            topStyles = (ts["topStyles"] as? [[String: Any]] ?? []).compactMap { row in
                guard let style = row["style"] as? String, !style.isEmpty else { return nil }
                return StyleRow(
                    style: style,
                    count: (row["count"] as? NSNumber)?.intValue ?? 0,
                    good: (row["good"] as? NSNumber)?.intValue ?? 0,
                    bad: (row["bad"] as? NSNumber)?.intValue ?? 0
                )
            }
            failure = nil
            loaded = true
        } catch is CancellationError {
        } catch {
            failure = error.localizedDescription
            loaded = true
        }
    }

    private static func styleLabel(_ raw: String) -> String {
        if let found = NativeSettingsState.djStyles.first(where: { $0.id == raw }) { return found.name }
        let names = ["fallback_crossfade": "Резервный кроссфейд", "beatmatch_blend": "Битматч", "tempo_bridge": "Смена темпа", "drop_mix": "Дроп", "phrase_cut": "Срез по фразе", "crossfade": "Кроссфейд", "echo_out": "Эхо", "gapless": "Без паузы", "skip_fade": "Быстрый переход"]
        return names[raw] ?? raw
    }

    private static func durationText(_ ms: Double) -> String {
        let minutes = Int((ms / 60000).rounded())
        if minutes < 60 { return "\(max(0, minutes)) мин" }
        let hours = minutes / 60
        let rest = minutes % 60
        return rest == 0 ? "\(hours) ч" : "\(hours) ч \(rest) м"
    }

    private static func daysWord(_ n: Int) -> String {
        let m = n % 100
        if (11...14).contains(m) { return "дн." }
        switch n % 10 {
        case 1: return "день"
        case 2, 3, 4: return "дня"
        default: return "дн."
        }
    }
}

// MARK: - LAN Wi-Fi Sync, Handoff & Desktop Remote

struct NativeLanSyncView: View {
    private static let baseUrlKey = "mora.lan.baseUrl"
    private static let tokenKey = "mora.lan.token"
    private static let deviceNameKey = "mora.lan.deviceName"

    private struct RemotePlayerState: Equatable {
        var trackId: String?
        var title = ""
        var artist = ""
        var playing = false
        var positionSec = 0.0
        var durationSec = 0.0
    }

    private struct LocalTrack {
        let id: String
        let hash: String
        let name: String
        let bytes: Int
        let path: String?

        init?(_ row: [String: Any]) {
            guard let id = row["id"] as? String, let hash = row["hash"] as? String,
                  hash.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
                  let name = row["name"] as? String, name == (name as NSString).lastPathComponent,
                  !name.contains("\\"), name.count <= 200,
                  NativeImportFiles.audioExtensions.contains((name as NSString).pathExtension.lowercased()),
                  let bytes = (row["bytes"] as? NSNumber)?.intValue, bytes > 0, bytes <= 2 * 1024 * 1024 * 1024 else { return nil }
            self.id = id
            self.hash = hash
            self.name = name
            self.bytes = bytes
            self.path = row["path"] as? String
        }
    }

    @EnvironmentObject private var store: NativeShellStore
    @ObservedObject private var themeManager = MoraThemeManager.shared
    @State private var inputText = ""
    @State private var pairedBaseUrl = UserDefaults.standard.string(forKey: baseUrlKey) ?? ""
    @State private var pairedToken = UserDefaults.standard.string(forKey: tokenKey) ?? ""
    @State private var pairedDevice = UserDefaults.standard.string(forKey: deviceNameKey) ?? ""
    @State private var connected = false
    @State private var busy = false
    @State private var statusMessage: String?
    @State private var errorMessage: String?
    @State private var showScanner = false
    @State private var remoteState = RemotePlayerState()

    private static let lanSession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 12
        cfg.timeoutIntervalForResource = 30
        return URLSession(configuration: cfg)
    }()

    private static let transferSession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 45
        cfg.timeoutIntervalForResource = 1800
        return URLSession(configuration: cfg)
    }()

    var body: some View {
        MoraPreferenceScroll {
            if let errorMessage {
                MoraPreferenceGroup { Text(errorMessage).foregroundStyle(.red) }

            }
            if let statusMessage {
                MoraPreferenceGroup { Text(statusMessage).foregroundStyle(Color.moraMint) }

            }

            pairingSection
            if !pairedBaseUrl.isEmpty {
                syncSection
                handoffSection
                remoteSection
            }
        }

        .moraPreferences(.blue)
        .foregroundStyle(Color.moraTextPrimary)
        .tint(.moraMint)
        .navigationTitle("Wi-Fi с ПК")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: "\(pairedBaseUrl)|\(pairedToken)") {
            guard !pairedBaseUrl.isEmpty else { connected = false; return }
            await verifyConnection()
            while !Task.isCancelled && !pairedBaseUrl.isEmpty {
                await pollRemoteState()
                do { try await Task.sleep(for: .milliseconds(1500)) } catch { return }
            }
        }
        .sheet(isPresented: $showScanner) {
            NativeLanQRScannerSheet { payload in
                showScanner = false
                inputText = payload
                Task { await pairFromInput(payload) }
            } onCancel: {
                showScanner = false
            }
            .preferredColorScheme(themeManager.theme == .light ? .light : .dark)
        }
    }

    private var pairingSection: some View {
        MoraPreferenceGroup {
            if !pairedBaseUrl.isEmpty {
                HStack(spacing: 12) {
                    NativeIconBadge(symbol: connected ? "desktopcomputer" : "wifi.exclamationmark", size: 32, tint: connected ? .moraMint : .moraGold)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(pairedDevice.isEmpty ? "ПК MORA" : pairedDevice)
                            .font(.headline)
                            .foregroundStyle(Color.moraTextPrimary)
                        Text(pairedBaseUrl)
                            .font(.caption)
                            .foregroundStyle(Color.moraTextSecondary)
                            .lineLimit(1)
                    }
                    Spacer()
                    Text(connected ? "В сети" : "Нет связи")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(connected ? Color.moraMint : Color.moraGold)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background((connected ? Color.moraMint : Color.moraGold).opacity(0.14), in: Capsule())
                }
                Button("Проверить подключение") { Task { await verifyConnection() } }
                    .disabled(busy)
                Button("Отключить ПК", role: .destructive) { unpair() }
                    .disabled(busy)
            }

            TextField("http://192.168.1.x:3737?token=... или JSON из QR", text: $inputText, axis: .vertical)
                .lineLimit(1...3)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            HStack(spacing: 10) {
                Button {
                    Task { await pairFromInput(inputText) }
                } label: {
                    Label("Подключить", systemImage: "link")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(.moraMint)
                .foregroundStyle(Color.moraOnMint)
                .disabled(busy || inputText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                Button {
                    showScanner = true
                } label: {
                    Label("QR-код", systemImage: "qrcode.viewfinder")
                }
                .buttonStyle(.bordered)
                .tint(.moraMint)
                .disabled(busy)
            }
        } header: {
            Text("Подключение")
        } footer: {
            Text("Откройте на ПК настройки LAN-синхронизации, отсканируйте QR-код или вставьте ссылку подключения.")
        }

    }

    private var syncSection: some View {
        MoraPreferenceGroup {
            Button {
                Task { await runOneTapSync() }
            } label: {
                HStack(spacing: 12) {
                    NativeIconBadge(symbol: "arrow.triangle.2.circlepath", size: 30, tint: .moraMint)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Синхронизировать в 1 касание")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(Color.moraTextPrimary)
                        Text("Локальные треки, BPM-анализ, плейлисты и лайки")
                            .font(.caption)
                            .foregroundStyle(Color.moraTextSecondary)
                    }
                    Spacer()
                    if busy { ProgressView().controlSize(.small) }
                }
            }
            .disabled(busy)
        } header: { Text("Библиотека и анализ") }

    }

    private var handoffSection: some View {
        MoraPreferenceGroup {
            Button {
                Task { await pullHandoffFromDesktop() }
            } label: {
                Label("Забрать воспроизведение с ПК", systemImage: "arrow.down.left.circle.fill")
            }
            .disabled(busy)

            Button {
                Task { await pushHandoffToDesktop() }
            } label: {
                Label("Отправить воспроизведение на ПК", systemImage: "arrow.up.right.circle.fill")
            }
            .disabled(busy)
        } header: { Text("Handoff") }

    }

    private var remoteSection: some View {
        MoraPreferenceGroup {
            VStack(alignment: .leading, spacing: 10) {
                if !remoteState.title.isEmpty {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(remoteState.title)
                            .font(.headline)
                            .foregroundStyle(Color.moraTextPrimary)
                            .lineLimit(1)
                        if !remoteState.artist.isEmpty {
                            Text(remoteState.artist)
                                .font(.subheadline)
                                .foregroundStyle(Color.moraTextSecondary)
                                .lineLimit(1)
                        }
                    }
                    if remoteState.durationSec > 0 {
                        ProgressView(value: min(remoteState.positionSec, remoteState.durationSec), total: max(1, remoteState.durationSec))
                            .tint(.moraMint)
                        HStack {
                            Text(NativePlayerTime.text(remoteState.positionSec))
                            Spacer()
                            Text(NativePlayerTime.text(remoteState.durationSec))
                        }
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(Color.moraTextSecondary)
                    }
                } else {
                    Text("На ПК сейчас ничего не играет")
                        .font(.subheadline)
                        .foregroundStyle(Color.moraTextSecondary)
                }

                HStack(spacing: 10) {
                    remoteBtn("backward.fill", label: "Назад") { await sendRemote("prev") }
                    remoteBtn(remoteState.playing ? "pause.fill" : "play.fill", label: "Пауза / играть", accent: true) { await sendRemote("toggle") }
                    remoteBtn("forward.fill", label: "Дальше") { await sendRemote("next") }
                    remoteBtn("waveform.path.ecg", label: "Свести") { await sendRemote("mixnow") }
                    remoteBtn("hand.thumbsup.fill", label: "Лайк") { await sendRemote("like") }
                    remoteBtn("hand.thumbsdown.fill", label: "Дизлайк") { await sendRemote("dislike") }
                }
            }
            .padding(.vertical, 4)
        } header: { Text("Пульт для ПК") }

    }

    private func remoteBtn(_ symbol: String, label: String, accent: Bool = false, action: @escaping () async -> Void) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            Task { await action() }
        } label: {
            Image(systemName: symbol)
                .font(.subheadline.weight(.bold))
                .foregroundStyle(accent ? Color.moraOnMint : Color.moraTextPrimary)
                .frame(maxWidth: .infinity, minHeight: 40)
                .background(accent ? Color.moraMint : Color.moraSurfaceElevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    // MARK: Pairing & Network

    static func parsePairingInput(_ raw: String) -> (baseUrl: String, token: String, deviceName: String?)? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if trimmed.hasPrefix("{"), let data = trimmed.data(using: .utf8),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let hosts = (json["hosts"] as? [String] ?? []).filter { !$0.isEmpty }
            let port = (json["port"] as? NSNumber)?.intValue ?? 3737
            let token = json["token"] as? String ?? ""
            let device = json["deviceName"] as? String
            if let host = hosts.first {
                return ("http://\(host):\(port)", token, device)
            }
        }
        guard var comps = URLComponents(string: trimmed),
              let scheme = comps.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = comps.host, !host.isEmpty else { return nil }
        let token = comps.queryItems?.first(where: { $0.name == "token" })?.value ?? ""
        comps.query = nil
        comps.fragment = nil
        let base = comps.string?.trimmingCharacters(in: CharacterSet(charactersIn: "/")) ?? ""
        guard !base.isEmpty else { return nil }
        return (base, token, nil)
    }

    private func lanRequest(_ method: String, path: String, body: [String: Any]? = nil,
                            baseUrl: String? = nil, token: String? = nil) async throws -> [String: Any] {
        let base = (baseUrl ?? pairedBaseUrl).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let tok = token ?? pairedToken
        guard !base.isEmpty, let comps = URLComponents(string: base + path) else {
            throw NSError(domain: "MORALan", code: 1, userInfo: [NSLocalizedDescriptionKey: "Неверный адрес ПК"])
        }
        guard let url = comps.url else {
            throw NSError(domain: "MORALan", code: 1, userInfo: [NSLocalizedDescriptionKey: "Некорректный URL"])
        }
        var req = URLRequest(url: url)
        req.httpMethod = method
        if !tok.isEmpty { req.setValue(tok, forHTTPHeaderField: "x-access-token") }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, resp) = try await Self.lanSession.data(for: req)
        guard let http = resp as? HTTPURLResponse else {
            throw NSError(domain: "MORALan", code: 2, userInfo: [NSLocalizedDescriptionKey: "Нет ответа от ПК"])
        }
        let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        guard (200..<300).contains(http.statusCode) else {
            let msg = parsed["error"] as? String ?? "HTTP \(http.statusCode)"
            throw NSError(domain: "MORALan", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: msg])
        }
        return parsed
    }

    @MainActor private func pairFromInput(_ raw: String) async {
        errorMessage = nil; statusMessage = nil
        guard let parsed = Self.parsePairingInput(raw) else {
            errorMessage = "Укажите корректный URL (http://<ip>:<порт>?token=...) или QR-код MORA"
            return
        }
        busy = true
        defer { busy = false }
        do {
            let info = try await lanRequest("GET", path: "/api/lan/info", baseUrl: parsed.baseUrl, token: parsed.token)
            let deviceName = (info["deviceName"] as? String) ?? parsed.deviceName ?? "ПК MORA"
            let resolvedToken = parsed.token.isEmpty ? (info["token"] as? String ?? "") : parsed.token
            pairedBaseUrl = parsed.baseUrl
            pairedToken = resolvedToken
            pairedDevice = deviceName
            connected = true
            UserDefaults.standard.set(pairedBaseUrl, forKey: Self.baseUrlKey)
            UserDefaults.standard.set(pairedToken, forKey: Self.tokenKey)
            UserDefaults.standard.set(pairedDevice, forKey: Self.deviceNameKey)
            inputText = ""
            statusMessage = "Подключено к \(deviceName)"
            await pollRemoteState()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    @MainActor private func unpair() {
        pairedBaseUrl = ""
        pairedToken = ""
        pairedDevice = ""
        connected = false
        remoteState = RemotePlayerState()
        UserDefaults.standard.removeObject(forKey: Self.baseUrlKey)
        UserDefaults.standard.removeObject(forKey: Self.tokenKey)
        UserDefaults.standard.removeObject(forKey: Self.deviceNameKey)
        statusMessage = "Отключено"
    }

    @MainActor private func verifyConnection() async {
        do {
            let info = try await lanRequest("GET", path: "/api/lan/info")
            if let name = info["deviceName"] as? String, !name.isEmpty {
                pairedDevice = name
                UserDefaults.standard.set(name, forKey: Self.deviceNameKey)
            }
            connected = true
        } catch {
            connected = false
        }
    }

    private func audioRequest(_ method: String, track: LocalTrack) throws -> URLRequest {
        guard let url = URL(string: pairedBaseUrl + "/api/lan/tracks/\(track.hash)/audio"), !pairedToken.isEmpty else {
            throw NativeImportFiles.Failure(message: "Подключитесь к ПК заново")
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue(pairedToken, forHTTPHeaderField: "x-access-token")
        return request
    }

    private func localTracks() async throws -> [LocalTrack] {
        let result = try await NativeServerApp.request("GET", "/api/mobile/lan-tracks")
        return (result["tracks"] as? [[String: Any]] ?? []).compactMap(LocalTrack.init)
    }

    private func desktopTracks() async throws -> [LocalTrack] {
        let result = try await lanRequest("GET", path: "/api/lan/tracks")
        return (result["tracks"] as? [[String: Any]] ?? []).compactMap(LocalTrack.init)
    }

    private func pullTrack(_ track: LocalTrack, existing: LocalTrack?) async throws -> String {
        let metadata = try await lanRequest("GET", path: "/api/lan/tracks/\(track.hash)/analysis")
        let analysis = metadata["analysis"] as? [String: Any]
        if let existing {
            if let analysis {
                _ = try? await NativeServerApp.request("PUT", "/api/mobile/lan-tracks", body: ["hash": track.hash, "analysis": analysis])
            }
            return existing.id
        }
        let request = try audioRequest("GET", track: track)
        let (download, response) = try await Self.transferSession.download(for: request)
        defer { try? FileManager.default.removeItem(at: download) }
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              try download.resourceValues(forKeys: [.fileSizeKey]).fileSize == track.bytes else {
            throw NativeImportFiles.Failure(message: "Не удалось получить «\(track.name)» целиком")
        }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: folder) }
        let named = folder.appendingPathComponent(track.name)
        try FileManager.default.moveItem(at: download, to: named)
        let staged = try await Task.detached(priority: .userInitiated) {
            try NativeImportFiles.stage(named, root: NativeServerApp.root)
        }.value
        var body: [String: Any] = ["file": staged.file, "name": staged.name, "hash": track.hash]
        if let analysis { body["analysis"] = analysis }
        let result = try await NativeServerApp.request("POST", "/api/mobile/import-file", body: body, timeout: 600)
        guard let id = result["trackId"] as? String else {
            throw NativeImportFiles.Failure(message: "Трек «\(track.name)» не добавлен")
        }
        return id
    }

    private func pushTrack(_ track: LocalTrack, existing: LocalTrack?) async throws -> String {
        let metadata = try await NativeServerApp.request("GET", "/api/mobile/lan-tracks?hash=\(track.hash)")
        if let analysis = metadata["analysis"] as? [String: Any] {
            _ = try? await lanRequest("PUT", path: "/api/lan/tracks/\(track.hash)/analysis", body: ["analysis": analysis])
        }
        if let existing { return existing.id }
        guard let path = track.path, path.hasPrefix("/data/"), let filename = track.name.addingPercentEncoding(withAllowedCharacters: .alphanumerics) else {
            throw NativeImportFiles.Failure(message: "Файл «\(track.name)» недоступен на iPhone")
        }
        let dataRoot = NativeServerApp.root.appendingPathComponent("data").resolvingSymlinksInPath()
        let file = dataRoot.appendingPathComponent(String(path.dropFirst(6))).resolvingSymlinksInPath()
        guard file.path.hasPrefix(dataRoot.path + "/") else {
            throw NativeImportFiles.Failure(message: "Недопустимый путь аудиофайла")
        }
        var request = try audioRequest("PUT", track: track)
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        request.setValue(String(track.bytes), forHTTPHeaderField: "Content-Length")
        request.setValue(filename, forHTTPHeaderField: "x-mora-filename")
        let (data, response) = try await Self.transferSession.upload(for: request, fromFile: file)
        let result = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        guard (response as? HTTPURLResponse)?.statusCode == 200, let id = result?["trackId"] as? String else {
            throw NativeImportFiles.Failure(message: result?["error"] as? String ?? "Не удалось передать «\(track.name)»")
        }
        return id
    }

    @MainActor private func runOneTapSync() async {
        guard !busy else { return }
        busy = true; errorMessage = nil; statusMessage = nil
        defer { busy = false }
        do {
            let mobileFiles = try await localTracks()
            let desktopFiles = try await desktopTracks()
            let mobileByHash = Dictionary(mobileFiles.map { ($0.hash, $0) }, uniquingKeysWith: { first, _ in first })
            let desktopByHash = Dictionary(desktopFiles.map { ($0.hash, $0) }, uniquingKeysWith: { first, _ in first })
            var received = 0, sent = 0
            var checked = Set<String>()
            for track in desktopFiles where checked.insert(track.hash).inserted {
                _ = try await pullTrack(track, existing: mobileByHash[track.hash])
                if mobileByHash[track.hash] == nil { received += 1 }
            }
            checked.removeAll()
            for track in mobileFiles where checked.insert(track.hash).inserted {
                _ = try await pushTrack(track, existing: desktopByHash[track.hash])
                if desktopByHash[track.hash] == nil { sent += 1 }
            }
            let desktopBundle = try await lanRequest("GET", path: "/api/lan/sync-bundle?analysis=0")
            let mergeLocal = try await NativeServerApp.request("POST", "/api/lan/sync-bundle", body: desktopBundle)
            let mobileBundle = try await NativeServerApp.request("GET", "/api/lan/sync-bundle?analysis=0")
            let mergeRemote = try await lanRequest("POST", path: "/api/lan/sync-bundle", body: mobileBundle)
            try? await store.refreshLibraryAfterMutation()
            if let raw = try? await NativeServerApp.request("GET", "/api/settings") {
                MoraThemeManager.shared.applyServerAppearance(raw["ui"] as? [String: Any])
                if let dl = raw["downloads"] as? [String: Any] {
                    NativeDownloadManager.shared.applySettings(dl)
                }
            }
            let ml = mergeLocal["merged"] as? [String: Any] ?? [:]
            let mr = mergeRemote["merged"] as? [String: Any] ?? [:]
            let pCount = ((ml["playlists"] as? NSNumber)?.intValue ?? 0) + ((mr["playlists"] as? NSNumber)?.intValue ?? 0)
            let rCount = ((ml["reactions"] as? NSNumber)?.intValue ?? 0) + ((mr["reactions"] as? NSNumber)?.intValue ?? 0)
            let deferred = ((ml["deferredPlaylists"] as? NSNumber)?.intValue ?? 0) + ((mr["deferredPlaylists"] as? NSNumber)?.intValue ?? 0)
            var status = "Треков получено: \(received), отправлено: \(sent). Плейлисты: \(pCount), реакции: \(rCount)"
            if deferred > 0 { status += ". Плейлисты с недоступными треками: \(deferred)" }
            statusMessage = status
            connected = true
        } catch {
            errorMessage = "Ошибка синхронизации: \(error.localizedDescription)"
        }
    }

    @MainActor private func pullHandoffFromDesktop() async {
        guard !busy else { return }
        busy = true; errorMessage = nil; statusMessage = nil
        defer { busy = false }
        do {
            let res = try await lanRequest("GET", path: "/api/handoff")
            guard let snap = res["snapshot"] as? [String: Any],
                  let tid = snap["trackId"] as? String, !tid.isEmpty else {
                errorMessage = "На ПК нет сохранённого состояния для Handoff"
                return
            }
            let title = snap["title"] as? String ?? ""
            let artist = snap["artist"] as? String ?? ""
            let pos = max(0.0, (snap["positionSec"] as? NSNumber)?.doubleValue ?? 0)
            let playing = snap["playing"] as? Bool == true
            let rawQueue = snap["queueTrackIds"] as? [String] ?? []
            let rawIndex = (snap["queueIndex"] as? NSNumber)?.intValue ?? rawQueue.firstIndex(of: tid) ?? -1
            let wanted = Set(rawQueue + [tid])
            let desktopFiles = try await desktopTracks()
            let mobileFiles = try await localTracks()
            let mobileByHash = Dictionary(mobileFiles.map { ($0.hash, $0) }, uniquingKeysWith: { first, _ in first })
            var received: [String: String] = [:]
            var receivedByHash: [String: String] = [:]
            for track in desktopFiles where wanted.contains(track.id) {
                let id: String
                if let previous = receivedByHash[track.hash] { id = previous }
                else { id = try await pullTrack(track, existing: mobileByHash[track.hash]) }
                received[track.id] = id
                receivedByHash[track.hash] = id
            }
            if !received.isEmpty { try await store.refreshLibraryAfterMutation() }

            func resolveLocalId(_ id: String, fallbackTitle: String = "", fallbackArtist: String = "") -> String? {
                if let mapped = received[id] { return mapped }
                if store.byId[id] != nil { return id }
                let nt = NativeSearchText.normalize(fallbackTitle)
                let na = NativeSearchText.normalize(fallbackArtist)
                guard !nt.isEmpty else { return nil }
                return store.library.first(where: {
                    NativeSearchText.normalize($0.title) == nt && (na.isEmpty || NativeSearchText.normalize($0.artist).contains(na))
                })?.id
            }

            guard let startId = resolveLocalId(tid, fallbackTitle: title, fallbackArtist: artist) else {
                errorMessage = "Трек «\(title.isEmpty ? tid : title)» не найден на iPhone — сначала синхронизируйте медиатеку"
                return
            }
            var ids = rawQueue.enumerated().compactMap { index, id in
                index == rawIndex && id == tid ? startId : resolveLocalId(id)
            }
            if !ids.contains(startId) { ids.insert(startId, at: 0) }
            let startIdx = rawQueue.indices.contains(rawIndex) && rawQueue[rawIndex] == tid
                ? rawQueue.prefix(rawIndex).compactMap { resolveLocalId($0) }.count
                : ids.firstIndex(of: startId) ?? 0
            try await NativeQueueController.shared.play(
                trackIds: ids,
                at: startIdx,
                context: NativeQueueController.Context(type: "handoff", id: nil, label: "С ПК"),
                startPaused: !playing,
                startPosition: pos
            )
            statusMessage = "Продолжаем с ПК (\(NativePlayerTime.text(pos)))"
        } catch {
            errorMessage = "Не удалось забрать с ПК: \(error.localizedDescription)"
        }
    }

    @MainActor private func pushHandoffToDesktop() async {
        guard !busy else { return }
        busy = true; errorMessage = nil; statusMessage = nil
        defer { busy = false }
        let qc = NativeQueueController.shared
        let trackId = qc.currentEntry?.trackId ?? store.ui.now?.id
        guard let trackId, !trackId.isEmpty else {
            errorMessage = "На iPhone сейчас ничего не выбрано"
            return
        }
        let track = store.byId[trackId]
        let pos: Double = NativeMixHost.shared.active
            ? ((NativeMixHost.shared.snapshot["position"] as? NSNumber)?.doubleValue ?? 0)
            : (store.ui.now?.position ?? qc.restoredPosition)
        let playing = store.miniPlaying
        let queueIds = Array(qc.entries.map(\.trackId).prefix(500))
        let queueIndex = qc.index
        do {
            let wanted = Set(queueIds + [trackId])
            let mobileFiles = try await localTracks()
            let desktopFiles = try await desktopTracks()
            var desktopByHash = Dictionary(desktopFiles.map { ($0.hash, $0.id) }, uniquingKeysWith: { first, _ in first })
            var mapped: [String: String] = [:]
            for file in mobileFiles where wanted.contains(file.id) {
                let existingId = desktopByHash[file.hash]
                let existing = desktopFiles.first(where: { $0.id == existingId })
                let id: String
                if let existingId, existing == nil {
                    id = existingId
                } else {
                    id = try await pushTrack(file, existing: existing)
                }
                mapped[file.id] = id
                desktopByHash[file.hash] = id
            }
            var body: [String: Any] = [
                "trackId": mapped[trackId] ?? trackId,
                "positionSec": max(0, pos),
                "playing": playing,
                "deviceName": UIDevice.current.name,
            ]
            if let title = track?.title ?? store.miniTitle { body["title"] = title }
            if let artist = track?.artist ?? (store.miniArtist.isEmpty ? nil : store.miniArtist) { body["artist"] = artist }
            if !queueIds.isEmpty { body["queueTrackIds"] = queueIds.map { mapped[$0] ?? $0 } }
            if queueIds.indices.contains(queueIndex), queueIds[queueIndex] == trackId { body["queueIndex"] = queueIndex }
            _ = try await lanRequest("POST", path: "/api/handoff", body: body)
            if playing, store.miniPlaying, qc.currentEntry?.trackId == trackId { store.togglePlayback() }
            statusMessage = "Отправлено на ПК"
        } catch {
            errorMessage = "Не удалось отправить на ПК: \(error.localizedDescription)"
        }
    }

    @MainActor private func pollRemoteState() async {
        guard !pairedBaseUrl.isEmpty else { return }
        guard let res = try? await lanRequest("GET", path: "/api/remote/state"),
              let st = res["state"] as? [String: Any] else {
            connected = false
            return
        }
        connected = true
        remoteState = RemotePlayerState(
            trackId: st["trackId"] as? String,
            title: st["title"] as? String ?? "",
            artist: st["artist"] as? String ?? "",
            playing: st["playing"] as? Bool == true,
            positionSec: (st["positionSec"] as? NSNumber)?.doubleValue ?? 0,
            durationSec: (st["durationSec"] as? NSNumber)?.doubleValue ?? 0
        )
    }

    @MainActor private func sendRemote(_ cmd: String) async {
        do {
            _ = try await lanRequest("POST", path: "/api/remote/command", body: ["command": cmd])
            await pollRemoteState()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

private struct NativeLanQRScannerSheet: View {
    let onCode: (String) -> Void
    let onCancel: () -> Void
    @State private var unavailableMessage: String?

    var body: some View {
        NavigationStack {
            ZStack {
                Color.moraBackground.ignoresSafeArea()
                if let unavailableMessage {
                    ContentUnavailableView(
                        "Камера недоступна",
                        systemImage: "qrcode.viewfinder",
                        description: Text(unavailableMessage)
                    )
                } else {
                    ScannerRepresentable(onCode: onCode) { msg in
                        unavailableMessage = msg
                    }
                    .ignoresSafeArea(edges: .bottom)
                }
            }
            .navigationTitle("Сканировать QR-код")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Ввести вручную", action: onCancel)
                }
            }
        }
    }

    private struct ScannerRepresentable: UIViewControllerRepresentable {
        let onCode: (String) -> Void
        let onUnavailable: (String) -> Void

        func makeUIViewController(context: Context) -> ScannerController {
            let vc = ScannerController()
            vc.onCode = onCode
            vc.onUnavailable = onUnavailable
            return vc
        }

        func updateUIViewController(_ uiViewController: ScannerController, context: Context) {}

        final class ScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
            var onCode: ((String) -> Void)?
            var onUnavailable: ((String) -> Void)?
            private let session = AVCaptureSession()
            private var preview: AVCaptureVideoPreviewLayer?
            private var delivered = false

            override func viewDidLoad() {
                super.viewDidLoad()
                view.backgroundColor = .black
                let status = AVCaptureDevice.authorizationStatus(for: .video)
                if status == .denied || status == .restricted {
                    onUnavailable?("Разрешите доступ к камере в Настройках или вставьте ссылку вручную.")
                    return
                }
                guard let device = AVCaptureDevice.default(for: .video),
                      let input = try? AVCaptureDeviceInput(device: device),
                      session.canAddInput(input) else {
                    onUnavailable?("Камера не обнаружена — используйте ручной ввод ссылки.")
                    return
                }
                let output = AVCaptureMetadataOutput()
                guard session.canAddOutput(output) else {
                    onUnavailable?("Сканер QR недоступен — используйте ручной ввод ссылки.")
                    return
                }
                session.addInput(input)
                session.addOutput(output)
                output.setMetadataObjectsDelegate(self, queue: .main)
                if output.availableMetadataObjectTypes.contains(.qr) {
                    output.metadataObjectTypes = [.qr]
                }
                let layer = AVCaptureVideoPreviewLayer(session: session)
                layer.videoGravity = .resizeAspectFill
                layer.frame = view.bounds
                view.layer.addSublayer(layer)
                preview = layer
                let capSession = session
                DispatchQueue.global(qos: .userInitiated).async {
                    capSession.startRunning()
                }
            }

            override func viewDidLayoutSubviews() {
                super.viewDidLayoutSubviews()
                preview?.frame = view.bounds
            }

            override func viewWillDisappear(_ animated: Bool) {
                super.viewWillDisappear(animated)
                if session.isRunning {
                    let capSession = session
                    DispatchQueue.global(qos: .userInitiated).async { capSession.stopRunning() }
                }
            }

            func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
                guard !delivered,
                      let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
                      obj.type == .qr,
                      let value = obj.stringValue, !value.isEmpty else { return }
                delivered = true
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                onCode?(value)
            }
        }
    }
}

private struct MoraImportLink: View {
    @Binding var text: String
    @State private var choice = MoraImportService.spotify
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var service: MoraImportService { MoraImportService.detect(text) ?? choice }

    private func hue(_ item: MoraImportService) -> Color {
        switch item {
        case .spotify: return .green
        case .soundcloud: return .orange
        case .yandex: return .yellow
        case .youtube: return .red
        case .apple: return .pink
        }
    }

    private var hint: String {
        switch service {
        case .spotify: return "Скопируйте ссылку на открытый плейлист или альбом в Spotify."
        case .soundcloud: return "Вставьте полную ссылку soundcloud.com на сет с /sets/ или список лайков."
        case .yandex: return "Подключите Яндекс в настройках или откройте свои плейлисты ниже."
        case .youtube: return "Скопируйте ссылку с параметром list из YouTube или YouTube Music."
        case .apple: return "Вставьте ссылку music.apple.com на открытый плейлист или альбом."
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            ScrollViewReader { reader in
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(MoraImportService.allCases, id: \.self) { item in
                            Button { choice = item } label: {
                                Text(item.rawValue).font(.subheadline.weight(.semibold))
                                    .foregroundStyle(item == service ? Color.black : Color.primary)
                                    .padding(.horizontal, 15).frame(height: 44)
                                    .background(item == service ? hue(item) : Color.primary.opacity(0.06), in: Capsule())
                            }.buttonStyle(MoraPressStyle()).id(item)
                                .disabled(MoraImportService.detect(text) != nil && item != service)
                                .accessibilityAddTraits(item == service ? .isSelected : [])
                        }
                    }
                }
                .onChange(of: service, initial: true) { _, value in
                    withAnimation(reduceMotion ? nil : .spring(duration: 0.38)) { reader.scrollTo(value, anchor: .center) }
                }
            }
            Text(hint).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack {
                Image(systemName: "link").foregroundStyle(hue(service))
                TextField("Ссылка на плейлист", text: $text)
                    .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                if !text.isEmpty {
                    Button { text = "" } label: { Image(systemName: "xmark.circle.fill").frame(width: 44, height: 44) }
                        .buttonStyle(.plain).accessibilityLabel("Очистить ссылку")
                }
            }.padding(.horizontal, 12).frame(minHeight: 52)
                .background(hue(service).opacity(0.09), in: RoundedRectangle(cornerRadius: 16))
        }
        .padding(.vertical, 12)
        .animation(reduceMotion ? nil : .spring(duration: 0.35), value: service)
    }
}
