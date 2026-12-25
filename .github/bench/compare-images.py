"""Compare the static files in two independently built local images."""

import gzip
from pathlib import Path
import re
import sys


def files(path):
    return {p.relative_to(path) for p in path.rglob("*") if p.is_file()}


def without_honkit_time(text):
    return re.sub(
        rb'("gitbook":\{"version":"[^"]+","time":")[0-9T:.Z-]+(")',
        rb'\1\2',
        text,
    )


a, b = map(Path, sys.argv[1:])
assert files(a) == files(b), files(a) ^ files(b)
mismatches = []
timestamps = []
compressed = []
for p in sorted(files(a)):
    x, y = (a / p).read_bytes(), (b / p).read_bytes()
    if p.suffix == ".gz":
        assert gzip.decompress(x) == (a / p.with_suffix("")).read_bytes()
        assert gzip.decompress(y) == (b / p.with_suffix("")).read_bytes()
        compressed.append(p)
        continue
    if x == y:
        continue
    if p.parts[0] == "tutorial-books" and p.suffix == ".html" and without_honkit_time(x) == without_honkit_time(y):
        timestamps.append(p)
        continue
    mismatches.append(p)
    if len(mismatches) <= 5:
        print(p, len(x), len(y))
        for pos, (old, new) in enumerate(zip(x, y)):
            if old != new:
                print("First difference at", pos)
                if p.suffix in (".html", ".json"):
                    print(x[max(0, pos-40):pos+60], y[max(0, pos-40):pos+60])
                break
print(len(files(a)), "files,", len(compressed), "verified gzip copies,", len(timestamps), "HonKit timestamp differences")
assert len(compressed) and not mismatches, mismatches[:15]
