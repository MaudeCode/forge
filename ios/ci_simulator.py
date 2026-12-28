"""Prepare the preinstalled Duo on a disposable GitHub Mac, never on a developer's device set."""
import json
import re
import subprocess
from time import monotonic


def hosted_duo(devices):
    candidates = []
    for runtime, models in devices.items():
        match = re.fullmatch(r"com\.apple\.CoreSimulator\.SimRuntime\.iOS-(\d+(?:-\d+)*)", runtime)
        if match:
            version = tuple(map(int, match[1].split("-")))
            candidates.extend((version, d) for d in models if d["name"] == "iPhone Duo")
    if candidates:
        _, device = max(candidates, key=lambda pair: pair[0])
        if device["state"] == "Shutdown":
            return device["udid"]
    return None


def prepare(tool):
    start = monotonic()
    try:
        catalog = subprocess.check_output(["xcrun", "simctl", "list", "devices", "available", "-j"], timeout=60)
        device = hosted_duo(json.loads(catalog)["devices"])
        if not device:
            print("::warning::No idle Duo on the latest available Duo runtime. Using Xcode selection.", flush=True)
            return None
        # Keep browser handoff, keychain, notifications and accessibility available.
        subprocess.run([tool, "on", device, "--except", "web,icloud,store",
                        "--keep", "com.apple.voiced,com.apple.sirittsd,com.apple.accessibility.axassetsd"],
                       check=True, timeout=600)
        print(f"Duo ready in {monotonic() - start:.2f}s (overlaps build)", flush=True)
        return f"platform=iOS Simulator,id={device}"
    except (OSError, subprocess.SubprocessError, ValueError, KeyError) as error:
        print(f"::warning::Duo preparation failed, leaving startup to Xcode: {error}", flush=True)
        return None
