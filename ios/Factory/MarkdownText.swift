import FactoryCore
import MarkdownUI
import SwiftUI

/// Ticket, Epic and comment bodies. The text is untrusted: only HTTPS links
/// open, images stay links and HTML shows as written.
struct MarkdownText: View {
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(MarkdownPart.parts(of: text).enumerated()), id: \.offset) { _, part in
                switch part {
                case .text(let source): Markdown(source)
                case .plain(let source): Text(verbatim: source)
                case let .details(summary, body):
                    DisclosureGroup {
                        MarkdownText(text: body).padding(.top, 8)
                    } label: {
                        Self.inline(summary).font(.subheadline.weight(.semibold)).multilineTextAlignment(.leading)
                    }
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
        .markdownTheme(.forge)
        .markdownSoftBreakMode(.lineBreak)
        .markdownImageProvider(LinkedImage())
        .markdownInlineImageProvider(LinkedImage())
        .environment(\.openURL, OpenURLAction { Screen.webURL($0.absoluteString).map { .systemAction($0) } ?? .discarded })
    }

    fileprivate static func inline(_ source: String) -> Text {
        Text((try? AttributedString(markdown: source, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? AttributedString(source))
    }

    /// MarkdownUI joins one `Text` per inline element, and a few hundred in one
    /// block overflow the main thread's stack. Draw such a block as a single `Text`.
    @ViewBuilder fileprivate static func label(_ label: some View, _ content: MarkdownContent) -> some View {
        let source = content.renderMarkdown()
        if source.utf8.lazy.filter({ "`*_~[<:@\n".utf8.contains($0) }).count > 300 { inline(source) } else { label }
    }
}

/// Never fetch an image a ticket names.
private struct LinkedImage: ImageProvider, InlineImageProvider {
    func makeImage(url: URL?) -> some View {
        if let url = url.flatMap({ Screen.webURL($0.absoluteString) }) {
            Link(destination: url) { Label(url.lastPathComponent, systemImage: "photo") }
        }
    }

    func image(with url: URL, label: String) async throws -> Image {
        Image(systemName: "photo")
    }
}

/// Columns take the width of their text up to a limit, so words stay whole and
/// a wide table scrolls.
private struct CellWidth: Layout {
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        subviews[0].sizeThatFits(.init(width: min(subviews[0].sizeThatFits(.unspecified).width, 220), height: nil))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews[0].place(at: bounds.origin, proposal: .init(bounds.size))
    }
}

private extension Theme {
    static let forge = Theme.basic
        .code {
            FontFamilyVariant(.monospaced)
            FontSize(.em(0.88))
            BackgroundColor(.primary.opacity(0.1))
        }
        .link { ForegroundColor(.accentColor) }
        .heading1 { heading($0, 1.3) }
        .heading2 { heading($0, 1.18) }
        .heading3 { heading($0, 1.06) }
        .heading4 { heading($0, 1) }
        .heading5 { heading($0, 1) }
        .heading6 { heading($0, 1) }
        .paragraph { block in
            MarkdownText.label(block.label, block.content)
                .fixedSize(horizontal: false, vertical: true)
                .relativeLineSpacing(.em(0.15))
                .markdownMargin(top: .zero, bottom: .em(0.8))
        }
        .blockquote { block in
            block.label
                .padding(.leading, 14)
                .overlay(alignment: .leading) { Capsule().fill(.primary.opacity(0.25)).frame(width: 3) }
                .markdownMargin(top: .zero, bottom: .em(0.8))
        }
        .codeBlock { block in
            ScrollView(.horizontal) {
                block.label
                    .fixedSize()
                    .relativeLineSpacing(.em(0.15))
                    .markdownTextStyle {
                        FontFamilyVariant(.monospaced)
                        FontSize(.em(0.82))
                    }
                    .padding(12)
            }
            .background(.primary.opacity(0.08), in: .rect(cornerRadius: 8))
            .markdownMargin(top: .zero, bottom: .em(0.8))
        }
        .listItem { $0.label.markdownMargin(top: .em(0.3)) }
        .table { block in
            ScrollView(.horizontal) { block.label.fixedSize() }
                .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                .markdownMargin(top: .zero, bottom: .em(0.8))
        }
        .tableCell { cell in
            CellWidth { MarkdownText.label(cell.label, cell.content) }
                .markdownTextStyle {
                    FontSize(.em(0.88))
                    if cell.row == 0 { FontWeight(.semibold) }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
        }

    private static func heading(_ block: BlockConfiguration, _ scale: Double) -> some View {
        MarkdownText.label(block.label, block.content)
            .fixedSize(horizontal: false, vertical: true)
            .markdownTextStyle {
                FontWeight(.semibold)
                FontSize(.em(scale))
            }
            .markdownMargin(top: .em(1.1), bottom: .em(0.5))
            .accessibilityAddTraits(.isHeader)
    }
}
