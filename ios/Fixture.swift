import XCTest

// The fixture fails until told to hold or serve: the app also retries by itself, when it becomes active or the
// network changes, and would spend a failure served only once before the test taps Retry.
@MainActor
func fixture(_ step: String) async throws {
    let host = try XCTUnwrap(ProcessInfo.processInfo.environment["FACTORY_HOST"], "Run these tests with ios/test-rail.py")
    var request = URLRequest(url: try XCTUnwrap(URL(string: "http://\(host)/__\(step)")))
    request.httpMethod = "POST"
    let (_, response) = try await URLSession.shared.data(for: request)
    XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204, "The fixture refused \(step)")
}
