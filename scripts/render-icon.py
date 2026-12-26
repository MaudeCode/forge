#!/usr/bin/env python3
"""Render design/Factory.icon into design/icon.png and the web icons.

Needs Xcode (for Icon Composer's ictool) and Pillow.
"""
import os
import subprocess
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "design/Factory.icon"
SIZES = {"favicon.png": 64, "apple-touch-icon.png": 180, "icon-192.png": 192, "icon.png": 512}


def find_ictool() -> str:
    """The ictool of the selected Xcode, else of the one in /Applications."""
    selected = os.environ.get("DEVELOPER_DIR") or subprocess.run(
        ["xcode-select", "-p"], capture_output=True, text=True).stdout.strip()
    for xcode in (selected.removesuffix("/").removesuffix("/Contents/Developer"), "/Applications/Xcode.app"):
        tool = Path(xcode, "Contents/Applications/Icon Composer.app/Contents/Executables/ictool")
        if tool.is_file():
            return str(tool)
    raise SystemExit("Icon Composer's ictool was not found; select an Xcode that has it with DEVELOPER_DIR or xcode-select")


ICTOOL = find_ictool()


def render(document: Path, out: Path) -> Image.Image:
    subprocess.run(
        [ICTOOL, str(document), "--export-image", "--output-file", str(out), "--platform", "iOS",
         "--rendition", "Default", "--width", "1024", "--height", "1024", "--scale", "1",
         "--design-generation", "26"],
        check=True, stdout=subprocess.DEVNULL,
    )
    return Image.open(out)


tile = render(SOURCE, ROOT / "design/icon.png").convert("RGBA")
for name, size in SIZES.items():
    tile.resize((size, size), Image.LANCZOS).save(ROOT / "web" / name)
