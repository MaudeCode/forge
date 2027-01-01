import Foundation

/// The pieces of a tracker body that reach the Markdown renderer separately.
/// CommonMark has no disclosure, so `<details>` is split out here, as the dashboard does.
public enum MarkdownPart: Equatable, Sendable {
    case text(String)
    case details(summary: String, body: String)
    /// Shown as written: too long, or nested deeply enough to exhaust the main thread's stack.
    case plain(String)

    public static func parts(of source: String) -> [MarkdownPart] {
        guard source.utf8.count <= 80_000 else { return [.plain(source)] }
        var parts = [MarkdownPart](), lines = [Substring](), fence: Substring?, depth = 0, deep = false
        func finish() {
            let text = lines.joined(separator: "\n")
            if depth > 0 {
                let inner = text.replacing(#/^\s*<details[^>]*>/#.ignoresCase(), with: "", maxReplacements: 1)
                    .replacing(#/</details\s*>\s*$/#.ignoresCase(), with: "")
                let summary = inner.prefixMatch(of: #/\s*<summary[^>]*>(.*?)</summary\s*>/#.ignoresCase().dotMatchesNewlines())
                let title = summary.map { $0.1.split(whereSeparator: \.isWhitespace).joined(separator: " ") } ?? ""
                parts.append(.details(summary: title.isEmpty ? "Details" : title,
                                      body: String(summary.map { inner[$0.range.upperBound...] } ?? inner[...])))
            } else if text.contains(where: { !$0.isWhitespace }) {
                parts.append(deep ? .plain(text) : .text(text))
            }
            lines = []
            deep = false
        }
        for line in source.replacing("\r\n", with: "\n").split(separator: "\n", omittingEmptySubsequences: false) {
            if let open = fence {
                lines.append(line)
                let mark = line.trimmingCharacters(in: .whitespaces)
                if mark.count >= open.count, mark.allSatisfy({ $0 == open.first }) { fence = nil }
                continue
            }
            if let open = line.prefixMatch(of: #/\s*(`{3,}|~{3,})/#) {
                // Backticks later on the line make it a code span rather than a fence.
                if open.1.first == "~" || !line[open.range.upperBound...].contains("`") { fence = open.1 }
                lines.append(line)
                continue
            }
            // Four spaces or a tab make it a code block that shows the tag.
            if depth == 0, line.prefixMatch(of: #/[ ]{0,3}<details(\s[^>]*)?>/#.ignoresCase()) != nil { finish() }
            else if depth == 0 {
                deep = deep || line.prefixMatch(of: #/[ ]{40}|\t{10}|([ \t]*(>|[-*+][ \t]|\d{1,9}[.)][ \t])){13}/#) != nil
                lines.append(line)
                continue
            }
            lines.append(line)
            let change = line.matches(of: #/<details(\s[^>]*)?>/#.ignoresCase()).count - line.matches(of: #/</details\s*>/#.ignoresCase()).count
            if depth + change <= 0 {
                depth = 1
                finish()
                depth = 0
            } else { depth += change }
        }
        finish()
        return parts
    }
}
