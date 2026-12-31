import Combine
import FactoryCore
import SwiftUI
import WebKit

/// The icons T3 Code shows for projects, read once from Forge and kept while signed in.
@MainActor final class ProjectIcons: ObservableObject {
    static let shared = ProjectIcons()
    @Published private var images = [String: UIImage]()
    private var read = [String: Date](), failed = Set<String>()
    private weak var store: LiveStore?
    private var connection: AnyCancellable?
    private var canvas: WKWebView?, drawing = 0

    func image(_ id: String) -> UIImage? { images[id] }

    func load(_ id: String, from store: LiveStore) {
        if self.store !== store {
            self.store = store
            images = [:]
            read = [:]
            failed = []
            // Ask again for what a lost connection left out.
            connection = store.$connection.filter { $0 == .live || $0 == .polling }.sink { [weak self, weak store] _ in
                guard let self, let store else { return }
                let ids = self.failed
                self.failed = []
                for id in ids { self.load(id, from: store) }
            }
        }
        if let last = read[id], last.timeIntervalSinceNow > -600 { return }
        read[id] = .now
        Task {
            do {
                let image = try await decode(store.projectIcon(id))
                if self.store === store { images[id] = image }
            } catch LiveError.missing {
                if self.store === store { images[id] = nil }
            } catch {
                guard self.store === store else { return }
                read[id] = nil
                failed.insert(id)
            }
        }
    }

    private func decode(_ data: Data) async throws -> UIImage? {
        let side = 32 * UITraitCollection.current.displayScale
        if let image = UIImage(data: data) {
            let scale = min(1, side / max(image.size.width, image.size.height, 1))
            return await image.byPreparingThumbnail(ofSize: CGSize(width: image.size.width * scale, height: image.size.height * scale)) ?? image
        }
        // UIKit reads no SVG. WebKit draws it as an image, which runs no script and loads nothing.
        let view = canvas ?? WKWebView(frame: .zero, configuration: {
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            return config
        }())
        canvas = view
        drawing += 1
        defer {
            drawing -= 1
            if drawing == 0 { canvas = nil }
        }
        let png = try await view.callAsyncJavaScript("""
            const image = new Image()
            await new Promise((done, fail) => {
              image.onload = done
              image.onerror = () => fail(new Error("Unreadable icon"))
              image.src = "data:image/svg+xml;base64," + svg
            })
            const canvas = document.createElement("canvas")
            canvas.width = canvas.height = side
            const width = image.naturalWidth || side, height = image.naturalHeight || side
            const scale = side / Math.max(width, height)
            canvas.getContext("2d").drawImage(image, (side - width * scale) / 2, (side - height * scale) / 2, width * scale, height * scale)
            return canvas.toDataURL("image/png").split(",")[1]
            """, arguments: ["svg": data.base64EncodedString(), "side": side], contentWorld: .defaultClient)
        return (png as? String).flatMap { Data(base64Encoded: $0) }.flatMap(UIImage.init(data:))
    }
}

/// One project's icon. `symbol` stands in until it loads and on a server that has none.
struct ProjectIcon: View {
    let id: String
    let store: LiveStore?
    var size: CGFloat = 18
    var symbol: String?
    @ObservedObject private var icons = ProjectIcons.shared

    var body: some View {
        Group {
            if let image = icons.image(id) {
                Image(uiImage: image).resizable().scaledToFit()
                    .clipShape(RoundedRectangle(cornerRadius: size / 5))
            } else if let symbol {
                Image(systemName: symbol).foregroundStyle(.tint)
            } else { Color.clear }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
        .task(id: id) { if let store { icons.load(id, from: store) } }
    }
}

/// The projects a row belongs to, the main one first and larger.
struct ProjectIconRow: View {
    let ids: [String]
    let store: LiveStore?
    var size: CGFloat = 18

    var body: some View {
        if !ids.isEmpty {
            HStack(spacing: 4) {
                ForEach(Array(ids.enumerated()), id: \.element) { index, id in
                    ProjectIcon(id: id, store: store, size: index == 0 ? size : 14)
                }
            }
        }
    }
}
