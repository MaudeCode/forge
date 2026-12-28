import FactoryCore
import Foundation
import XCTest

final class SessionTests: XCTestCase {
    let dashboard = Dashboard(origin: URL(string: "https://app.example")!)

    func testInstalledSessionIsScopedToTheConfiguredHost() throws {
        let origin = URL(string: "https://app.example")!
        func accepted(_ header: String, from source: URL) throws -> Bool {
            let cookie = try XCTUnwrap(HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: source).first)
            return dashboard.isSession(cookie)
        }
        let session = "factory_session=installed; Path=/; HttpOnly; Secure"
        XCTAssertTrue(try accepted(session, from: origin))
        XCTAssertTrue(try accepted("__Host-" + session, from: origin))
        XCTAssertFalse(try accepted(session, from: URL(string: "https://other.example")!))
        XCTAssertFalse(try accepted("factory_session=other; Secure; Path=/", from: origin))
        XCTAssertFalse(try accepted("factory_session=other; HttpOnly; Path=/", from: origin))
        XCTAssertFalse(try accepted("__Host-factory_login=flow; Path=/; HttpOnly; Secure", from: origin))
    }

    func testOnlyDashboardReturnsReachTheSystemBrowser() throws {
        let path = "/start?ticket=APP-12&q=a%2Fb+c&tag=one&tag=two"
        let login = try Handoff(dashboard: dashboard, returnTo: path)
        let query = try XCTUnwrap(URLComponents(url: login.start, resolvingAgainstBaseURL: false)?.queryItems)
        XCTAssertEqual(query.first { $0.name == "returnTo" }?.value, path)
        for route in ["//elsewhere.example", "/auth/login", "/api/state", "/runs#pair=test", "/?code=test",
                      "/queue/../auth/callback", "https://app.example/queue", "/\\elsewhere.example"] {
            XCTAssertThrowsError(try Handoff(dashboard: dashboard, returnTo: route), route)
        }
    }

    func testHandoffBindsOneCodeToThePresentingAttempt() throws {
        let login = try Handoff(dashboard: dashboard, returnTo: "/")
        let query = try XCTUnwrap(URLComponents(url: login.start, resolvingAgainstBaseURL: false)?.queryItems)
        let state = try XCTUnwrap(query.first { $0.name == "native_challenge" }?.value)
        let code = String(repeating: "a", count: 43)
        let callback = "house.thezoo.t3factory://sign-in?state=\(state)"
        let valid = URL(string: callback + "&code=" + code)!
        XCTAssertEqual(try login.exchange(valid)["code"], code)
        let replacement = try Handoff(dashboard: dashboard, returnTo: "/")
        XCTAssertThrowsError(try replacement.exchange(valid))
        for suffix in ["&error=denied", "&code=bad", "&code=\(code)&state=again", "&code=\(code)#pair=test",
                       "&code=\(code)&code=\(code)"] {
            XCTAssertThrowsError(try login.exchange(URL(string: callback + suffix)!))
        }
    }

    func testPairingAcceptsOnlyACodeOrTheConfiguredHostsLink() throws {
        let code = String(repeating: "x", count: 32)
        XCTAssertEqual(try dashboard.pairingCode(" \(code)\n"), code)
        XCTAssertEqual(try dashboard.pairingCode("https://app.example/#pair=" + code), code)
        for prefix in ["https://other.example/#pair=", "https://app.example:444/#pair=", "factory://#pair=",
                       "https://app.example/?pair=", "https://app.example/#pair=bad&pair=", "#pair="] {
            XCTAssertThrowsError(try dashboard.pairingCode(prefix + code), prefix)
        }
    }
}
