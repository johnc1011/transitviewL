"""Offline build. Produces an immutable function package and separate registry."""

import argparse
import hashlib
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from infra.stack import template
from monitor.profiles import load


def build(path, out):
    config = load(path)
    data = json.dumps(config, sort_keys=True, allow_nan=False).encode()
    if len(data) > 262144:
        raise ValueError("Registry too large")
    out.mkdir(parents=True, exist_ok=True)
    (out / "registry.json").write_bytes(data)
    package = out / "checker.zip"
    with ZipFile(package, "w") as z:
        for file in sorted(Path("monitor").glob("*.py")):
            if file.name != "profiles.py":
                z.writestr(
                    ZipInfo(file.as_posix()),
                    file.read_bytes(),
                    compress_type=ZIP_DEFLATED,
                )
    keys = {
        f: "health/"
        + hashlib.sha256((out / f).read_bytes()).hexdigest()
        + Path(f).suffix
        for f in ["registry.json", "checker.zip"]
    }
    stack = template(config, keys)
    for name, obj in [("stack.json", stack), ("keys.json", keys)]:
        (out / name).write_text(json.dumps(obj, indent=2), encoding="utf8")
    return keys


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("registry")
    parser.add_argument("--out", default=".build")
    args = parser.parse_args()
    print(build(args.registry, Path(args.out)))
