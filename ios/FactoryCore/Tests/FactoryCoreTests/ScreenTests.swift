import XCTest
@testable import FactoryCore

final class ScreenTests: XCTestCase {
    private let mode = #"{"id":"mode","text":"Mode","control":"segment","required":true,"value":"open","options":[{"text":"Open","value":"open"},{"text":"All","value":"all"}]}"#
    private let search = #"{"id":"q","text":"Search","control":"search","value":"","maxLength":3,"when":{"field":"mode","equals":"all"}}"#

    private func page(_ fields: [String], rows: String = "", requires: String = "controls") throws -> Screen {
        try Screen.decode(Data("""
        {"version":1,"presentation":"native","route":"/new","requires":["\(requires)"],"revision":"one",
         "layout":"list","state":"ready","panel":{"text":"Review"},
         "form":{"id":"filters","trigger":"submit","fields":[\(fields.joined(separator: ","))],
           "buttons":[{"intent":"apply","text":"Apply"}]},
         "sections":[{"id":"recent","rows":[\(rows)]}]}
        """.utf8), route: "/new")
    }

    func testMobileRecordsKeepTheRunTargetWithoutAServerLayout() throws {
        let data = Data("""
        {"contract":"forge.data.v1","route":"/runs","version":1,"requires":[],"revision":"example","state":"ready",
         "actions":{},"collections":{"runs":{"items":[{"id":"run-1","text":"APP-1",
         "link":{"route":"/runs/:id","presentation":"native","input":{"id":"run-1"}}}]}}}
        """.utf8)
        let response = try Screen.decode(data, route: "/runs")
        XCTAssertEqual(response.sections.first?.visibleRows.first?.link?.path, "/runs/run-1")
        XCTAssertThrowsError(try Screen.decode(data, route: "/queue"))

        // Detail navigation and cached previews must still enforce the requested identity.
        for route in ["/runs/:id", "/ticket"] {
            let detail = Data("""
            {"contract":"forge.data.v1","route":"\(route)","version":1,"requires":[],"revision":"detail",
             "state":"ready","actions":{},"collections":{},"subject":{"id":"example","text":"Example"}}
            """.utf8)
            XCTAssertEqual(try Screen.decode(detail, route: route).layout, "detail")
        }
    }

    func testBodiesCutAtTheStringLimitRejoinWithoutMergingTheirNeighbors() throws {
        let rows = try XCTUnwrap(page([], rows: #"""
        {"id":"description-0","kind":"markdown","text":"```\none "},{"id":"description-1","kind":"markdown","text":"two\n```"},
        {"id":"note","format":"markdown","text":"Owner","detail":"**bo"},{"id":"note:1","format":"markdown","text":"Owner","detail":"ld**"},
        {"id":"reply","format":"markdown","text":"Owner","detail":"Next"}
        """#).sections.first).visibleRows
        XCTAssertEqual(rows.map(\.id), ["description-0", "note", "reply"])
        XCTAssertEqual(rows[0].text, "```\none two\n```")
        XCTAssertEqual(rows.map(\.detail), [nil, "**bold**", "Next"])
    }

    func testMarkdownSplitsDisclosuresAndRefusesRunawayNesting() {
        let fenced = "```html\n<details>\n```"
        XCTAssertEqual(MarkdownPart.parts(of: "Before\r\n<details open>\n<summary>Old\n notes</summary>\n\n<details>\nInner\n</details>\n</details>\n" + fenced), [
            .text("Before"), .details(summary: "Old notes", body: "\n\n<details>\nInner\n</details>\n"), .text(fenced)])
        XCTAssertEqual(MarkdownPart.parts(of: "<details>\nNever closed"), [.details(summary: "Details", body: "\nNever closed")])
        // Indented code may show a tag, and a quoted list is ordinary. A thousand levels would overflow the stack.
        for ordinary in ["> > - quoted", "```\n" + String(repeating: " ", count: 60) + "log\n```",
                         "Use:\n\n    <details>\n    <summary>Example</summary>\n    </details>"] {
            XCTAssertEqual(MarkdownPart.parts(of: ordinary), [.text(ordinary)])
        }
        for runaway in [String(repeating: ">", count: 1_000), String(repeating: "- ", count: 1_000) + "x", String(repeating: "a", count: 80_001)] {
            XCTAssertEqual(MarkdownPart.parts(of: runaway), [.plain(runaway)])
        }
    }

    func testNotificationsKeepDecisionsFirstWhenTheServerReordersEvents() async throws {
        let data = Data("""
        {"contract":"forge.data.v1","route":"/settings","version":1,"requires":[],"base":"\(String(repeating: "a", count: 64))",
         "changes":0,"domains":[{"id":"notifications","records":[{"id":"cowtail","text":"Delivery","menu":[],"actions":[],
          "parameters":[{"id":"cowtail.finished","text":"Finished","type":"boolean","value":"false"},
                        {"id":"cowtail.needsYou","text":"Waiting","type":"boolean","value":"true"}]}]}]}
        """.utf8)
        let settings = try await Screen.Settings.decode(data)
        let events = try XCTUnwrap(settings.tabs.first?.records.first)
        XCTAssertEqual(events.mobileFields.map(\.id), ["cowtail.needsYou", "cowtail.finished"])
    }

    func testSubmissionExcludesHiddenUnsupportedAndUnavailableValues() throws {
        let other = #"{"id":"other","control":"future","text":"New","value":"old","required":false}"#
        let locked = #"{"id":"locked","control":"toggle","text":"Lock","value":"true","available":false}"#
        let form = try XCTUnwrap(page([search, mode, locked, other]).form)
        var draft = ["mode":"open", "q":"old", "other":"old", "locked":"true", "injected":"bad"]
        XCTAssertEqual(form.submission(draft), ["mode":"open"])
        draft["mode"] = "all"
        XCTAssertEqual(form.submission(draft), ["mode":"all", "q":"old"])
        draft["q"] = "😀😀"
        XCTAssertNil(form.submission(draft))
        draft["mode"] = "missing"
        draft["q"] = ""
        XCTAssertNil(form.submission(draft))
    }

    func testRequiredIncompatibleControlsAndMalformedDocumentsFallBack() throws {
        let row = #"{"id":"one","text":"Item"}"#
        XCTAssertNoThrow(try page([mode], rows: row))
        XCTAssertThrowsError(try page([mode], requires: "future"))
        XCTAssertThrowsError(try page([mode, mode]))
        XCTAssertThrowsError(try page([mode.replacingOccurrences(of: "segment", with: "script")]))
        XCTAssertThrowsError(try page([mode], rows: #"{"id":"one","text":"Item","rows":[]}"#))
        XCTAssertThrowsError(try page([mode], rows: (0...100).map { row.replacingOccurrences(of: "one", with: String($0)) }.joined(separator: ",")))
        XCTAssertThrowsError(try page([mode], rows: row.replacingOccurrences(of: "Item", with: String(repeating: "a", count: 4097))))
        XCTAssertThrowsError(try page([search]))
    }

    func testModelChoicesFollowProviderChipsIncludingEmptyAutoSelection() throws {
        let model = #"{"id":"model","control":"picker","text":"Model","value":"auto","options":[{"text":"Auto","value":"auto"},{"text":"One","value":"one"},{"text":"Two","value":"two"},{"text":"Three","value":"three"}]}"#
        let field = try XCTUnwrap(page([model]).form?.fields.first)
        let drivers = ["one": "claude", "two": "codex", "three": "antigravity"]
        func models(_ selection: String) -> [String] {
            field.forProvider(selection, drivers: drivers).choices([:]).map(\.id)
        }
        XCTAssertEqual(models(""), ["auto", "one", "two", "three"])
        XCTAssertEqual(models("auto"), models(""))
        XCTAssertEqual(models("codex,claude"), ["auto", "one", "two"])
        XCTAssertEqual(models("codex"), ["auto", "two"])
    }

    func testOnlyListedAvailableChoicesCanBeApplied() throws {
        let choices = #"{"id":"tag","control":"picker","text":"Tag","required":true,"value":"a","options":[{"text":"A","value":"a"},{"text":"B","value":"b","when":{"field":"mode","equals":"all"}},{"text":"C","value":"c","available":false}]}"#
        let form = try XCTUnwrap(page([mode, choices]).form)
        XCTAssertNotNil(form.submission(["mode":"all","tag":"b"]))
        XCTAssertNil(form.submission(["mode":"open","tag":"b"]))
        XCTAssertNil(form.submission(["mode":"all","tag":"c"]))
        XCTAssertNil(form.submission(["mode":"all","tag":"d"]))
    }

    func testDateTimeAcceptsServerMillisecondsAndWholeSeconds() throws {
        let plain = "2026-12-28T00:00:00Z", milliseconds = "2026-12-28T00:00:00.000Z"
        for (initial, edit) in [(plain, milliseconds), (milliseconds, plain)] {
            let field = #"{"id":"at","text":"Start","control":"datetime","value":"\#(initial)","required":true}"#
            let form = try XCTUnwrap(page([field]).form)
            XCTAssertEqual(form.submission(form.initial), ["at": initial])
            XCTAssertEqual(form.submission(["at": edit]), ["at": edit])
            XCTAssertNil(form.submission(["at": "tomorrow"]))
        }
    }

    func testBoundedNumbersAndUnavailableRequiredFieldsBlockApply() throws {
        let numeric = #"{"id":"count","control":"stepper","text":"Slots","required":true,"min":0,"max":12,"step":3,"unlimited":true,"value":"3"}"#
        let form = try XCTUnwrap(page([numeric]).form)
        for valid in ["0", "3", "12", "unlimited"] {
            XCTAssertEqual(form.submission(["count": valid]), ["count": valid])
        }
        for invalid in ["-3", "4", "15", "3.0", ""] {
            XCTAssertNil(form.submission(["count": invalid]))
        }
        let hidden = numeric.replacingOccurrences(of: #""text":"Slots""#, with: #""text":"""#)
        XCTAssertThrowsError(try page([hidden]))
        let locked = numeric.replacingOccurrences(of: #""text":"Slots""#, with: #""text":"Slots","available":false"#)
        XCTAssertNil(try page([locked]).form?.submission(["count":"3"]))
    }

    func testBrokenEntryDoesNotBlockSessionOrLegacyNavigation() throws {
        let data = Data(#"{"mode":"pairing","signedIn":true,"screen":{"route":4}}"#.utf8)
        let status = try JSONDecoder().decode(SessionTransport.Status.self, from: data)
        XCTAssertEqual(status.signedIn, true)
        XCTAssertNil(status.screen)
    }

    func testBadLinksLeaveSafeRowsNavigable() throws {
        var rows = ["/queue", "javascript:alert(1)", "//outside", "/api/session", "/runs?token=x"].enumerated().map { index, path in
            #"{"text":"Run","id":"\#(index)","link":{"route":"\#(path)","presentation":"legacy"}}"#
        }
        for id in ["run-1", "../session"] {
            rows.append(#"{"text":"Run","id":"\#(id)","link":{"route":"/runs/:id","presentation":"legacy","input":{"id":"\#(id)"}}}"#)
        }
        rows.append(#"{"text":"Detail","id":"selected","link":{"route":"/runs/:id","presentation":"native","input":{"id":"run-2"}}}"#)
        for key in ["APP-8", "APP-8&token=bad"] {
            rows.append(#"{"text":"Related","id":"\#(rows.count)","link":{"route":"/ticket","presentation":"native","input":{"id":"\#(key)"}}}"#)
        }
        XCTAssertNotNil(Screen.webURL("https://example.test/build"))
        for href in ["http://example.test", "https://user:pass@example.test", "file:///tmp/private", "javascript:alert(1)"] {
            XCTAssertNil(Screen.webURL(href))
        }
        let screen = try page([mode], rows: rows.joined(separator: ","))
        XCTAssertEqual(screen.sections[0].rows.compactMap { $0.link?.path }, ["/queue", "/runs/run-1", "/runs/run-2", "/queue?ticket=APP-8"])
    }
}

extension ScreenTests {
    func testEpicGroupsKeepUnassignedAndFinishedOutOfTheProjectList() throws {
        let sections = ["Finished", "Zulu", "No project", "Atlas"].map {
            #"{"id":"group-\#($0)","rows":[{"id":"epic:\#($0)","text":"Task"}]}"#
        }
        let page = try Screen.decode(Data("""
        {"version":1,"presentation":"native","route":"/queue","requires":[],"revision":"groups",
         "layout":"list","state":"ready","panel":{"text":"Queue"},"sections":[\(sections.joined(separator: ","))]}
        """.utf8), route: "/queue")
        guard case .epics(let groups) = page.destinationData(in: page.sections, inspecting: false, epic: false, editingPlan: false)
        else { return XCTFail("Missing Epic groups") }
        XCTAssertEqual(groups.map(\.id), ["group-Zulu", "group-Atlas", "group-No project", "group-Finished"])
        var list = Screen.ListState()
        list.reconcile(page, address: "view=epics")
        XCTAssertEqual(list.folded, ["group-No project", "group-Finished"])
        list.folded.remove("group-Finished")
        list.reconcile(page, address: "view=epics")
        XCTAssertEqual(list.folded, ["group-No project"], "A refresh must respect an explicit expansion")
        list.reconcile(page, address: "view=epics&q=Task")
        XCTAssertTrue(list.folded.isEmpty, "Searching should reveal matches in every group")
    }

    func testScrollingAppendsRowsAndKeepsTheRightWorktreeInspectionPage() throws {
        func batch(_ cursor: Int, _ ids: [String]) throws -> Screen {
            let rows = ids.map { #"{"id":"\#($0)","text":"Worktree"}"# }.joined(separator: ",")
            let matches = ids.map { "\"\($0)\"" }.joined(separator: ",")
            return try Screen.decode(Data("""
            {"version":1,"presentation":"native","route":"/cleanup","requires":["lists"],"revision":"page",
             "layout":"list","state":"ready","panel":{"text":"Worktrees"},
             "selection":{"matches":[[\(matches)]],"menu":[]},
             "pagination":{"limit":2,"offset":\(cursor),"total":4,"next":\(cursor == 0 ? "2" : "null")},
             "sections":[{"id":"list0","rows":[\(rows)]},{"id":"history0","rows":[{"id":"previous","text":"History"}]}]}
            """.utf8), route: "/cleanup")
        }
        let first = try batch(0, ["a","b"])
        let result = try first.appending(batch(2, ["c","d"]))
        XCTAssertEqual(result.sections.flatMap(\.rows).map(\.id), ["a","b","c","d","previous"])
        XCTAssertEqual(result.selection?.ids, ["a","b","c","d"])
        XCTAssertEqual(result.offset(for: result.sections[0].rows[2]), 2)
        XCTAssertNil(result.pagination?.next)
        XCTAssertThrowsError(try first.appending(first))
    }

    func testSelectionTracksMatchesAcrossPagesButNeverAcrossChangedViews() throws {
        func list(_ ids: [String], visible: String) throws -> Screen {
            let matches = String(decoding: try JSONEncoder().encode([ids]), as: UTF8.self)
            return try Screen.decode(Data("""
            {"version":1,"presentation":"native","route":"/runs","requires":["listActions"],"revision":"one",
             "layout":"list","state":"ready","panel":{"text":"Runs"},"selection":{"matches":\(matches),"menu":[]},
             "sections":[{"id":"recent","rows":[{"id":"\(visible)","text":"Same label"}]}]}
            """.utf8), route: "/runs")
        }
        var state = Screen.ListState()
        let first = try list(["a","b"], visible: "a")
        state.reconcile(first, address: "state=open")
        state.toggleAll(try XCTUnwrap(first.selection).ids)
        state.anchor = "a"
        state.folded = ["recent"]
        state.reconcile(try list(["a","b","c"], visible: "a"), address: "state=open")
        XCTAssertEqual(state.selected, ["a","b"])
        XCTAssertEqual(state.anchor, "a")
        let next = try list(["b","c"], visible: "b")
        state.reconcile(next, address: "state=open")
        XCTAssertEqual(state.selected, ["b"])
        XCTAssertNil(state.anchor)
        XCTAssertEqual(state.folded, ["recent"])
        state.reconcile(next, address: "state=all")
        XCTAssertFalse(state.selecting)
        XCTAssertTrue(state.selected.isEmpty)
        XCTAssertTrue(state.folded.isEmpty)
    }

    func testFilterAddressPreservesRepeatedValuesAndComposedSearchWithoutChangingTheDraft() throws {
        let form = try JSONDecoder().decode(FilterForm.self, from: Data("""
        {"searchLabel":"Search","text":"old","fields":[{"key":"tags","label":"Tags","multiple":true,
         "selected":["a,b"],"reset":[],"options":[{"id":"a,b","title":"First"},{"id":"c+d","title":"Second"}]}]}
        """.utf8))
        let query = try form.address(values: ["tags":["a,b","c+d"],"token":["secret"]], search: "東京 & +")
        XCTAssertEqual(query, "tags=a,b&tags=c%2Bd&q=%E6%9D%B1%E4%BA%AC%20%26%20%2B")
        XCTAssertEqual(form.values, ["tags":["a,b"]])
        XCTAssertEqual(form.text, "old")
        XCTAssertThrowsError(try form.address(values: ["tags":["unknown"]], search: ""))
    }
}

extension ScreenTests {
    func testFilterPagesPreserveChoicesAndSelections() throws {
        let page = try Screen.decode(Data("""
        {"version":1,"presentation":"native","route":"/runs","requires":["listActions"],"revision":"one",
         "layout":"list","state":"ready","panel":{"text":"Runs"},"sections":[],
         "filters":{"text":"","searchLabel":"Search","fields":[
          {"key":"tags","label":"Tags","multiple":true,"selected":["ios"],"selectedPages":[["docs"]],"reset":[],
           "options":[{"id":"ios","title":"iOS"}],"optionPages":[[{"id":"docs","title":"Docs"}]]}]}}
        """.utf8), route: "/runs")
        let form = try XCTUnwrap(page.filters)
        XCTAssertEqual(form.fields.first?.options.map(\.title), ["iOS", "Docs"])
        XCTAssertEqual(try form.address(values: form.values, search: ""), "tags=ios&tags=docs")
    }
}

extension ScreenTests {
    func testCleanupReviewIsBoundToStorageAndNeverStartsWork() throws {
        func review(_ route: String, _ type: String) throws -> Screen {
            try Screen.decode(Data("""
            {"version":1,"presentation":"native","route":"\(route)","requires":["controls"],"revision":"one",
             "layout":"list","state":"ready","panel":{"text":"Review"},"sections":[],
             "cleanup":{"title":"Delete?","message":"Remove the reviewed folder","confirm":"Delete",
               "items":[{"type":"\(type)","projectId":"p","path":"/work/app","fingerprint":"\(String(repeating: "a", count: 64))"}]}}
            """.utf8), route: route)
        }
        XCTAssertThrowsError(try review("/start", "remove"))
        XCTAssertThrowsError(try review("/cleanup", "force"))
        XCTAssertNil(try review("/cleanup", "remove").decision)
    }
}
