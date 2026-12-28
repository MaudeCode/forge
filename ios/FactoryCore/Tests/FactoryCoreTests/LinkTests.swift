import FactoryCore
import Foundation
import XCTest

final class LinkTests: XCTestCase {
    let dashboard = Dashboard(origin: URL(string: "https://app.example")!)

    func testOpenPreservesEncodedFiltersOnlyOnDashboardPages() {
        let page = "runs/item?q=a%2Fb&tag=1&tag=2"
        for prefix in ["factory://", "factory:///", "https://app.example:443/"] {
            XCTAssertEqual(dashboard.destination(URL(string: prefix + page)!)?.absoluteString,
                           "https://app.example/" + page, prefix)
        }
        for link in ["factory://api/state", "factory://auth/login", "factory://queue#detail",
                     "https://elsewhere.example/runs", "https://app.example:444/runs"] {
            XCTAssertNil(dashboard.destination(URL(string: link)!), link)
        }
    }

    func testRestoreSkipsComposerWithoutDiscardingItsParent() {
        let saved = URL(string: "https://app.example/queue?q=a")!
        let link = dashboard.destination(URL(string: "factory://runs/item?q=a%2Fb")!)
        XCTAssertEqual(dashboard.resolve(nil, restoring: saved), saved)
        XCTAssertEqual(dashboard.resolve(link, restoring: saved).absoluteString, "https://app.example/runs/item?q=a%2Fb")
        for path in ["/start", "/start/new?ticket=APP-1", "/auth/login", "/queue#pair=private",
                     "/runs?%63ode=private", "/?verifier=private", "/queue?pair=private"] {
            XCTAssertEqual(dashboard.resolve(nil, restoring: URL(string: "https://app.example" + path)).absoluteString, "https://app.example", path)
        }
    }
}
