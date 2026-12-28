"""Compare observed XCTest IDs to the selected methods, including on a failing run."""
import argparse
import json
import re
import subprocess
import sys
from time import monotonic

from test_plan import inventory, root


def report(selected, rows, status, elapsed):
    executed = set()
    failures = set()
    for case, outcome, duration in rows:
        print(f"{case}: {outcome} ({duration})")
        executed.add(case)
        if outcome.lower() != "passed":
            failures.add(case)
    missing = selected - executed
    print(f"Selected {len(selected)}, executed {len(executed)}, failures {len(failures)}, elapsed {elapsed:.2f}s")
    for case in sorted(failures | missing):
        print("Failed" if case in failures else "Missing", case)
        print("Rerun: python3 ios/test_results.py --filter " + case if case.startswith("FactoryCoreTests/")
              else "Rerun: python3 ios/test-rail.py -only-testing:" + case)
    if status or failures or not selected or selected != executed:
        raise SystemExit(f"Test run failed (exit {status}, unexpected {sorted(executed - selected)})")


def xcode_rows(bundle):
    data = json.loads(subprocess.check_output(
        ["xcrun", "xcresulttool", "get", "test-results", "tests", "--path", bundle]))

    def visit(node, target=""):
        if node["nodeType"].endswith("test bundle"):
            target = node["name"]
        if node["nodeType"] == "Test Case":
            key = node["nodeIdentifier"].removesuffix("()")
            yield f"{target}/{key}", node["result"], str(node["durationInSeconds"]) + "s"
        if node["nodeType"] == "Failure Message":
            # Quiet xcodebuild names only the failed method. CI discards the bundle.
            location = node.get("sourceLocation") or {}
            print(f"{location.get('filePath', 'XCTest')}:{location.get('lineNumber', '?')}: {node['name']}")
        for child in node.get("children", []):
            yield from visit(child, target)

    for node in data["testNodes"]:
        yield from visit(node)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--filter")
    args = parser.parse_args()
    selected = {"FactoryCoreTests/" + key for key in inventory("FactoryCoreTests")}
    command = ["swift", "test", "--disable-index-store", "--package-path", str(root / "ios/FactoryCore")]
    if args.filter:
        if args.filter not in selected:
            sys.exit("No matching package test")
        selected = {args.filter}
        command += ["--filter", args.filter.split("/", 1)[1]]
    print("Selected:", *sorted(selected), flush=True)
    start = monotonic()
    cases = []
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True) as run:
        for line in run.stdout:
            print(line, end="", flush=True)
            match = re.search(r"Test Case '-\[FactoryCoreTests\.(\w+) (\w+)\]' (\w+) \(([^)]+)\)", line)
            if match:
                cases.append(match.groups())
    report(selected, [(f"FactoryCoreTests/{suite}/{method}", result, duration)
                      for suite, method, result, duration in cases], run.returncode, monotonic() - start)
