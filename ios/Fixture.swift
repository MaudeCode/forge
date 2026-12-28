import XCTest

// The fixture fails until told to hold or serve: the app also retries by itself, when it becomes active or the
// network changes, and would spend a failure served only once before the test taps Retry.
@MainActor
@discardableResult
func fixture(_ step: String) async throws -> HTTPURLResponse {
    let host = try XCTUnwrap(ProcessInfo.processInfo.environment["FACTORY_HOST"], "Run these tests with ios/test-rail.py")
    var request = URLRequest(url: try XCTUnwrap(URL(string: "http://\(host)/__\(step)")))
    request.httpMethod = "POST"
    request.httpShouldHandleCookies = false
    let (_, response) = try await URLSession.shared.data(for: request)
    let http = try XCTUnwrap(response as? HTTPURLResponse)
    XCTAssertEqual(http.statusCode, 204, "The fixture refused \(step)")
    return http
}
