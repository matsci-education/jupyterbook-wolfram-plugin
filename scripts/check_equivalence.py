#!/usr/bin/env python3
"""Assert that wolfram.mjs and wolfram.py emit byte-identical MyST content.

The two plugins are meant to be interchangeable on the same content and the
same manifest: same directives, same chained digests, same AST. That is easy to
say and easy to break, so this builds the demo site twice -- once with each
plugin -- and compares the resulting content JSON field for field, including
key order.

MyST stamps every node with a random `key` (a nanoid). It is the only
nondeterministic field in the output, no plugin controls it, and two
consecutive builds with the *same* plugin differ in it, so it is stripped
before comparing.

    scripts/check_equivalence.py [project_dir]

Exits non-zero, with the differing paths printed, if the two disagree.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

PLUGIN_YAML = {
    "py": "    - type: executable\n      path: wolfram.py\n",
    "mjs": "    - wolfram.mjs\n",
}
IGNORE = {"_build", ".git", ".github", "node_modules"}


def project_config(plugin: str) -> str:
    return (
        "version: 1\n"
        "project:\n"
        "  id: wolfram-equivalence\n"
        "  title: Equivalence check\n"
        "  plugins:\n"
        f"{PLUGIN_YAML[plugin]}"
        "  exclude:\n"
        "    - README.md\n"
        "site:\n"
        "  template: book-theme\n"
    )


def build(root: Path, plugin: str) -> dict[str, Any]:
    """Swap in one plugin, build, and return the content JSON.

    Both builds must run in the *same* directory: MyST content-hashes copied
    assets (the widget .mjs, the exported source .md) in a way that depends on
    their absolute path, so building in two sibling directories makes identical
    files land at different public URLs and the comparison reports differences
    that are entirely artifacts of the harness.
    """
    shutil.rmtree(root / "_build", ignore_errors=True)
    (root / "myst.yml").write_text(project_config(plugin), encoding="utf-8")
    result = subprocess.run(
        ["myst", "build", "--site"],
        cwd=root,
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        print(f"--- {plugin} build failed ---\n{result.stdout}\n{result.stderr}")
        raise SystemExit(1)
    content = root / "_build" / "site" / "content"
    if not content.is_dir():
        print(f"--- {plugin} produced no content directory ---\n{result.stdout}")
        raise SystemExit(1)
    return {f.name: json.loads(f.read_text(encoding="utf-8")) for f in sorted(content.glob("*.json"))}


def strip_keys(node: Any) -> Any:
    if isinstance(node, dict):
        return {k: strip_keys(v) for k, v in node.items() if k != "key"}
    if isinstance(node, list):
        return [strip_keys(v) for v in node]
    return node


def compare(path: str, left: Any, right: Any, out: list[str]) -> None:
    if type(left) is not type(right):
        out.append(f"{path}: type {type(left).__name__} != {type(right).__name__}")
        return
    if isinstance(left, dict):
        # Key order is compared too: it fixes the byte order of the emitted JSON.
        if list(left) != list(right):
            out.append(f"{path}: keys {list(left)} != {list(right)}")
        for key in left.keys() & right.keys():
            compare(f"{path}.{key}", left[key], right[key], out)
    elif isinstance(left, list):
        if len(left) != len(right):
            out.append(f"{path}: length {len(left)} != {len(right)}")
            return
        for index, (a, b) in enumerate(zip(left, right)):
            compare(f"{path}[{index}]", a, b, out)
    elif left != right:
        out.append(f"{path}: {left!r} != {right!r}")


def main() -> int:
    source = Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
    if not (source / "wolfram.py").exists() or not (source / "wolfram.mjs").exists():
        print(f"expected wolfram.py and wolfram.mjs in {source}")
        return 1

    with tempfile.TemporaryDirectory(prefix="wolfram-equiv-") as tmp:
        root = Path(tmp) / "project"
        shutil.copytree(source, root, ignore=shutil.ignore_patterns(*IGNORE))
        py = build(root, "py")
        mjs = build(root, "mjs")

    if set(py) != set(mjs):
        print(f"different pages built: {sorted(py)} != {sorted(mjs)}")
        return 1
    if not py:
        print("no pages were built; nothing was compared")
        return 1

    failures: list[str] = []
    for name in sorted(py):
        out: list[str] = []
        compare(name, strip_keys(py[name]), strip_keys(mjs[name]), out)
        size = len(json.dumps(strip_keys(py[name]), separators=(",", ":")))
        print(f"{name}: {'identical' if not out else f'{len(out)} difference(s)'} ({size} bytes)")
        failures.extend(out)

    if failures:
        print("\nwolfram.mjs and wolfram.py disagree:")
        for line in failures[:40]:
            print(f"  {line}")
        if len(failures) > 40:
            print(f"  ... and {len(failures) - 40} more")
        return 1

    print(f"\n{len(py)} page(s) identical: wolfram.mjs matches wolfram.py")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
