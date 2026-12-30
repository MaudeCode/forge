"""Inventory XCTest cases before spending a Mac runner. Unknown changes run every tier."""
import argparse
from collections import Counter
from fnmatch import fnmatchcase
import json
from pathlib import Path
import re
import subprocess

root = Path(__file__).resolve().parents[1]
manifest = ".github/ui-tests.json"
routing = json.loads((root / ".github/ci-suites.json").read_text())["rules"]
folders = {
    "FactoryCoreTests": "ios/FactoryCore/Tests",
    "HostedTests": "ios/HostedTests",
    "FactoryUITests": "ios/FactoryUITests",
}
boundaries = {"cold-relaunch", "system-ui", "webkit-gesture", "duo-hinge", "e2e-smoke"}


def inventory(target):
    # One XCTestCase per suite file. Refuse ambiguous declarations instead of silently dropping tests.
    cases = set()
    for path in (root / folders[target]).rglob("*.swift"):
        source = re.sub(r"//[^\n]*|/\*.*?\*/", "", path.read_text(), flags=re.S)
        suites = re.findall(r"\bclass\s+(\w+)\s*:\s*(?:XCTest\.)?XCTestCase\b", source)
        methods = re.findall(r"\bfunc\s+`?(test\w*)`?\s*\(", source)
        if not suites and not methods and target != "FactoryUITests":
            continue
        if len(suites) != 1 or not methods or (target == "FactoryUITests" and suites != ["RailNavigationTests"]):
            raise ValueError(f"{path}: unapproved or ambiguous suite, use FactoryCore or HostedTests")
        for method in methods:
            key = f"{suites[0]}/{method}"
            if key in cases:
                raise ValueError(f"duplicate {key}")
            cases.add(key)
    if not cases:
        raise ValueError(f"no tests in {target}")
    return cases


def budget(policy, cases, previous):
    tests = policy["tests"]
    if cases != tests.keys():
        raise ValueError(f"unregistered {cases - tests.keys()} (use FactoryCore or HostedTests), stale {tests.keys() - cases}")
    if type(policy["cap"]) is not int or policy["cap"] != len(tests) or policy["cap"] > previous["cap"]:
        raise ValueError("UI cap must equal the test count and can only fall")
    smoke = Counter()
    for key, entry in tests.items():
        reason = entry.get("reason")
        if entry["boundary"] not in boundaries or not isinstance(reason, str) or not reason.strip():
            raise ValueError(f"{key}: name an approved boundary and explain why it requires XCUITest")
        if entry["boundary"] == "e2e-smoke":
            surface = entry.get("surface")
            if not isinstance(surface, str) or not surface.strip():
                raise ValueError(f"{key}: missing smoke surface")
            surface = surface.strip().casefold()
            smoke[surface] += 1
            if smoke[surface] > 2:
                raise ValueError(f"{surface}: at most two smoke journeys")


def reaches_ios(path):
    # The CI router's rules, first match first. fnmatch lets * cross a slash, which can only select more.
    for rule in routing:
        if any(fnmatchcase(path, glob) or fnmatchcase("/" + path, glob) for glob in rule["paths"]):
            return rule["suites"] == "*" or "ios" in rule["suites"]
    return True


def affected(paths):
    selected = set()
    for path in filter(reaches_ios, paths):
        for target, folder in folders.items():
            if path.startswith(folder + "/"):
                selected.add(target)
                break
        else:
            if path == manifest:
                selected.add("FactoryUITests")
            elif path.startswith(("ios/Factory/", "design/")) or path == "ios/Fixture.swift":
                selected.update(["HostedTests", "FactoryUITests"])
            else:
                return set(folders)
    return selected or set(folders)


def git(*args):
    return subprocess.check_output(["git", *args], cwd=root, text=True).strip()


def plan(base, head, full):
    previous = {"cap": 3}  # First introduction, before the base has a manifest.
    paths = []
    ancestor = None
    if base:
        try:
            ancestor = git("merge-base", base, "HEAD")
        except subprocess.CalledProcessError:
            print("Comparison base unavailable, running every tier")
    if ancestor:
        if git("ls-tree", ancestor, "--", manifest):
            previous = json.loads(git("show", f"{ancestor}:{manifest}"))
        if not full:
            try:
                paths = git("diff", "--no-renames", "--name-only", "-z", ancestor, head, "--").split("\0")[:-1]
            except (subprocess.CalledProcessError, UnicodeError):
                print("Diff unavailable, running every tier")
    suites = {target: inventory(target) for target in folders}
    budget(json.loads((root / manifest).read_text()), suites["FactoryUITests"], previous)
    selected = affected(paths)
    return {target: cases for target, cases in suites.items() if target in selected}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--base")
    parser.add_argument("--head", default="HEAD")
    parser.add_argument("--full", action="store_true")
    args = parser.parse_args()
    targets = plan(args.base, args.head, args.full)
    print("Selected:", *targets)
    for target in targets:
        for case in sorted(targets[target]):
            print(f"  {target}/{case}")
    print("package=" + str("FactoryCoreTests" in targets).lower())
    print("simulator=" + " ".join(t for t in targets if t != "FactoryCoreTests"))
