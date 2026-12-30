"""Linux checks for the boundaries enforced before simulator work."""
import contextlib
import io
import unittest
from unittest.mock import patch

from test_plan import affected, budget, folders
from test_results import report, xcode_rows


class JourneyBudget(unittest.TestCase):
    def test_removing_a_journey_lowers_the_next_ceiling(self):
        journey = {"boundary": "system-ui", "reason": "SpringBoard presents the consent prompt"}
        before = {"cap": 2, "tests": {"A/testFirst": journey, "A/testSecond": journey}}
        after = {"cap": 1, "tests": {"A/testFirst": journey}}
        budget(after, set(after["tests"]), before)
        with self.assertRaisesRegex(ValueError, "cap"):
            budget(before, set(before["tests"]), after)
        for policy, cases in [(before, after["tests"]), (after, before["tests"])]:
            with self.assertRaisesRegex(ValueError, "unregistered|stale"):
                budget(policy, set(cases), before)

    def test_only_justified_system_boundaries_and_two_smokes_per_surface(self):
        smoke = {"boundary": "e2e-smoke", "surface": "Queue", "reason": "Authenticated end-to-end navigation"}
        tests = {f"A/test{i}": smoke for i in range(2)}
        for entry, error in [(smoke, "two smoke"), ({**smoke, "reason": " "}, "approved boundary"),
                             ({**smoke, "boundary": "layout"}, "approved boundary"),
                             ({**smoke, "surface": ""}, "missing smoke surface")]:
            cases = {**tests, "A/testThird": entry}
            with self.assertRaisesRegex(ValueError, error):
                budget({"cap": 3, "tests": cases}, set(cases), {"cap": 3})
        cases = {**tests, "B/testOther": {**smoke, "surface": "Runs"}}
        budget({"cap": 3, "tests": cases}, set(cases), {"cap": 3})


class Selection(unittest.TestCase):
    def test_hosted_duo_uses_latest_available_ios_without_touching_running_devices(self):
        from ci_simulator import hosted_duo

        duo = {"name": "iPhone Duo", "state": "Shutdown", "udid": "older"}
        devices = {
            "com.apple.CoreSimulator.SimRuntime.iOS-27-2": [duo],
            "com.apple.CoreSimulator.SimRuntime.iOS-27-10": [{**duo, "udid": "latest"}],
            "com.apple.CoreSimulator.SimRuntime.iOS-28-0": [{**duo, "name": "iPhone 17"}],
        }
        self.assertEqual(hosted_duo(devices), "latest")
        devices["com.apple.CoreSimulator.SimRuntime.iOS-27-10"][0]["state"] = "Booted"
        self.assertIsNone(hosted_duo(devices))
        self.assertIsNone(hosted_duo({}))

    def test_direct_changes_combine_and_shared_or_unknown_inputs_widen(self):
        self.assertEqual(affected(["ios/HostedTests/View.swift", "ios/FactoryCore/Tests/Link.swift"]),
                         {"HostedTests", "FactoryCoreTests"})
        self.assertEqual(affected(["ios/Fixture.swift"]), {"HostedTests", "FactoryUITests"})
        # A path the CI router keeps away from the Mac adds nothing to a mixed change.
        for path in ["web/ui/controls.js", "test/browser/ticket.js", "src/web.ts", "test/parity/start.json", "docs/testing.md", "AGENTS.md"]:
            self.assertEqual(affected([path, "ios/HostedTests/View.swift"]), {"HostedTests"}, path)
        for paths in [[], ["ios/test_plan.py"], ["ios/FactoryCore/Sources/Page.swift"], ["unknown"]]:
            self.assertEqual(affected(paths), set(folders))

    def test_ci_keeps_xctest_failure_details_when_the_bundle_is_discarded(self):
        payload = b'''{"testNodes":[{"nodeType":"Test Case","nodeIdentifier":"Links/testRestore()",
            "result":"Failed","durationInSeconds":1,"children":[{"nodeType":"Failure Message",
            "name":"Expected restored query","sourceLocation":{"filePath":"Links.swift","lineNumber":42}}]}]}'''
        with patch("test_results.subprocess.check_output", return_value=payload), contextlib.redirect_stdout(io.StringIO()) as log:
            list(xcode_rows("Tests.xcresult"))
        self.assertIn("Expected restored query", log.getvalue())
        self.assertIn("Links.swift:42", log.getvalue())

    def test_success_requires_the_selected_tests_to_have_passed(self):
        passed = ("A/testOne", "Passed", "1s")
        with contextlib.redirect_stdout(io.StringIO()):
            for rows in [[], [("B/testOther", "Passed", "1s")], [("A/testOne", "Skipped", "0s")],
                         [("A/testOne", "Failed", "1s"), passed]]:
                with self.assertRaises(SystemExit):
                    report({"A/testOne"}, rows, 0, 1)
            report({"A/testOne"}, [passed], 0, 1)


if __name__ == "__main__":
    unittest.main()
