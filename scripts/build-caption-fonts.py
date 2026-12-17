"""
Build the static caption fonts used by burned-in caption export.

Most Google variable fonts render at their default weight inside libass, so
each caption look gets a static instance pinned to the weight it needs, with a
unique family name (CA ...) so the render uses exactly that file.

    pip install fonttools
    python scripts/build-caption-fonts.py

Output: assets/caption-fonts/*.ttf (committed; only re-run to change looks).
"""

import os
import urllib.parse
import urllib.request

from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

REPO_RAW = "https://raw.githubusercontent.com/google/fonts/main/ofl/"
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
OUT_DIR = os.path.join(ROOT, "assets", "caption-fonts")
CACHE_DIR = os.path.join(OUT_DIR, ".source")

# (source folder, source file, pinned axes, output file, family name)
FONTS = [
    ("bebasneue", "BebasNeue-Regular.ttf", {}, "ca-bebas.ttf", "CA Bebas"),
    ("anton", "Anton-Regular.ttf", {}, "ca-anton.ttf", "CA Anton"),
    ("spacemono", "SpaceMono-Bold.ttf", {}, "ca-space-mono.ttf", "CA Space Mono"),
    (
        "fraunces",
        "Fraunces-Italic[SOFT,WONK,opsz,wght].ttf",
        {"wght": 600, "opsz": 72, "SOFT": 0, "WONK": 0},
        "ca-fraunces-italic.ttf",
        "CA Fraunces Italic",
    ),
    (
        "dmsans",
        "DMSans[opsz,wght].ttf",
        {"wght": 700, "opsz": 14},
        "ca-dm-sans.ttf",
        "CA DM Sans",
    ),
    (
        "spacegrotesk",
        "SpaceGrotesk[wght].ttf",
        {"wght": 700},
        "ca-space-grotesk.ttf",
        "CA Space Grotesk",
    ),
    ("caveat", "Caveat[wght].ttf", {"wght": 700}, "ca-caveat.ttf", "CA Caveat"),
    (
        "montserrat",
        "Montserrat-Italic[wght].ttf",
        {"wght": 900},
        "ca-montserrat-italic.ttf",
        "CA Montserrat Italic",
    ),
]


def download(folder: str, filename: str) -> str:
    os.makedirs(CACHE_DIR, exist_ok=True)
    target = os.path.join(CACHE_DIR, filename)
    if os.path.exists(target):
        return target
    url = REPO_RAW + folder + "/" + urllib.parse.quote(filename)
    print(f"download {url}")
    with urllib.request.urlopen(url, timeout=60) as response:
        with open(target, "wb") as handle:
            handle.write(response.read())
    return target


def set_names(font: TTFont, family: str) -> None:
    postscript = family.replace(" ", "")
    names = {
        1: family,
        2: "Regular",
        4: f"{family} Regular",
        6: f"{postscript}-Regular",
    }
    name_table = font["name"]
    for name_id in (16, 17, 25):
        name_table.removeNames(nameID=name_id)
    for name_id, value in names.items():
        name_table.setName(value, name_id, 3, 1, 0x409)
        name_table.setName(value, name_id, 1, 0, 0)


def make_regular(font: TTFont) -> None:
    font["OS/2"].usWeightClass = 400
    font["head"].macStyle = 0
    selection = font["OS/2"].fsSelection
    selection &= ~((1 << 0) | (1 << 5))  # clear italic + bold bits
    selection |= 1 << 6  # REGULAR
    font["OS/2"].fsSelection = selection


def build(folder: str, filename: str, axes: dict, out_name: str, family: str) -> None:
    source = download(folder, filename)
    font = TTFont(source)
    if "fvar" in font:
        font = instancer.instantiateVariableFont(font, axes)
    set_names(font, family)
    make_regular(font)
    out_path = os.path.join(OUT_DIR, out_name)
    font.save(out_path)
    print(f"built {out_path}")


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    for folder, filename, axes, out_name, family in FONTS:
        build(folder, filename, axes, out_name, family)


if __name__ == "__main__":
    main()
