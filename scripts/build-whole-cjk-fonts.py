#!/usr/bin/env python3
"""Whole CJK faces for the translated PDF page, joined from the slices in the repository.

    python3 scripts/build-whole-cjk-fonts.py        (needs fontTools and brotli)

For each of the Song and the Hei face and each of the weights 400 and 700, the
unicode-range slices of the variable font are cut at that weight, kept to the
letters their range gives them, and joined into one WOFF2. Why: see
apps/web/src/app/styles/fonts/README.md.
"""
import re
import sys
import tempfile
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from fontTools.merge import Merger
from fontTools.subset import Options, Subsetter
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

STYLES = Path(__file__).resolve().parent.parent / "apps/web/src/app/styles"
FACE = re.compile(r"@font-face \{(.*?)\}", re.S)


def ranges(name):
    """Each slice of a face and the letters its `unicode-range` gives it."""
    css = (STYLES / "font-faces-cjk.css").read_text()
    for body in FACE.findall(css):
        file = re.search(rf"fonts/({name}/[^\"]+\.woff2)", body)
        if not file:
            continue
        letters = set()
        for part in re.search(r"unicode-range:(.*?);", body, re.S)[1].split(","):
            a, _, b = part.strip()[2:].partition("-")
            letters.update(range(int(a, 16), int(b or a, 16) + 1))
        yield STYLES / "fonts" / file[1], letters


def build(job):
    name, weight = job
    with tempfile.TemporaryDirectory() as tmp:
        cuts = []
        for i, (path, letters) in enumerate(ranges(name)):
            font = instantiateVariableFont(TTFont(path), {"wght": weight})
            options = Options()
            # Not `chws`: a slice's own pairs miss those of two slices (“），”),
            # and with it the browser leaves its own trimming (`halt`) out.
            # The vertical features are read by no horizontal page.
            options.layout_features = ["ccmp", "halt", "kern", "liga", "locl", "mark", "palt"]
            options.notdef_outline = True
            subsetter = Subsetter(options)
            subsetter.populate(unicodes=letters & font.getBestCmap().keys())
            subsetter.subset(font)
            # Read by no horizontal page; the join does not know them all.
            for table in ("STAT", "BASE", "vhea", "vmtx"):
                if table in font:
                    del font[table]
            font.flavor = None
            cut = Path(tmp) / f"{i:03}.ttf"
            font.save(cut)
            cuts.append(str(cut))
        whole = Merger().merge(cuts)
        whole.flavor = "woff2"
        out = STYLES / "fonts" / "whole" / f"{name}-{weight}.woff2"
        out.parent.mkdir(exist_ok=True)
        whole.save(out)
        return f"{out.name}: {len(cuts)} slices, {len(whole.getBestCmap())} letters, {out.stat().st_size // 1024} KB"


if __name__ == "__main__":
    jobs = [(n, w) for n in ("noto-serif-sc", "noto-sans-sc") for w in (400, 700)]
    with ProcessPoolExecutor(4) as pool:
        for line in pool.map(build, jobs):
            print(line)
    sys.exit(0)
