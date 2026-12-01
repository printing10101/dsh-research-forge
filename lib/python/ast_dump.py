#!/usr/bin/env python3
"""Deterministic Python AST dumper for dsh-research-forge.

Reads a JSON request from stdin:
    {"root": "<abs dir>", "paths": ["<abs file or dir>", ...],
     "maxFiles": 300, "maxBytes": 524288}

Writes a JSON response to stdout:
    {"python": "3.11.2", "files": [{"path": "rel/to/root.py", "source": "...", "tree": {...}}],
     "skipped": [{"path": "...", "reason": "..."}], "errors": [{"path": "...", "error": "..."}]}

Only the standard library is used. Node keeps all detection rules; this script
only turns source code into a line-annotated syntax tree.
"""
from __future__ import annotations

import ast
import json
import os
import sys
from typing import Any

IGNORED_DIRS = {
    ".git", ".hg", ".svn", "node_modules", "__pycache__", ".pytest_cache",
    ".mypy_cache", ".ruff_cache", ".tox", ".nox", ".venv", "venv", "env",
    ".research-forge", "build", "dist", ".eggs", "site-packages", ".ipynb_checkpoints",
}
IGNORED_FILE_SUFFIXES = (".pyc", ".pyo", ".pyd", ".so")
PYTHON_SUFFIXES = (".py", ".pyw")


def _jsonable(value: Any) -> Any:
    """Return a JSON-serializable representation of a Python constant."""
    if value is None or isinstance(value, (bool, int, float, str)):
        if isinstance(value, float) and (value != value or value in (float("inf"), float("-inf"))):
            return repr(value)
        return value
    if isinstance(value, (bytes, bytearray)):
        return {"__bytes__": value.hex()}
    if isinstance(value, (tuple, list, set, frozenset)):
        return [repr(item) for item in value]
    return repr(value)


def dump_node(node: ast.AST) -> Any:
    if isinstance(node, ast.Constant):
        payload = {"t": "Constant", "f": {"value": _jsonable(node.value), "kind": node.kind}}
    else:
        fields = {}
        for name in node._fields:
            try:
                value = getattr(node, name)
            except AttributeError:
                value = None
            fields[name] = _dump_field(value)
        payload = {"t": type(node).__name__, "f": fields}
    if getattr(node, "lineno", None) is not None:
        payload["ln"] = node.lineno
        payload["el"] = getattr(node, "end_lineno", None) or node.lineno
    return payload


def _dump_field(value: Any) -> Any:
    if isinstance(value, ast.AST):
        return dump_node(value)
    if isinstance(value, list):
        return [dump_node(item) if isinstance(item, ast.AST) else _jsonable(item) for item in value]
    return _jsonable(value)


def iter_python_files(path: str, max_files: int, skipped: list[dict[str, str]]) -> list[str]:
    if os.path.isfile(path):
        return [path]
    collected: list[str] = []
    for current, dirs, files in os.walk(path):
        dirs[:] = sorted(d for d in dirs if d not in IGNORED_DIRS and not d.startswith("."))
        for name in sorted(files):
            full = os.path.join(current, name)
            if name.endswith(IGNORED_FILE_SUFFIXES):
                continue
            if not name.endswith(PYTHON_SUFFIXES):
                continue
            collected.append(full)
            if len(collected) >= max_files:
                skipped.append({"path": full, "reason": "maxFiles reached; remaining files not scanned"})
                return collected
    return collected


def main() -> int:
    # 以字节读写并强制 UTF-8：Windows 管道默认走本地代码页（cp936），中文路径会被解码成乱码。
    try:
        request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        sys.stdout.buffer.write(json.dumps({"error": f"invalid request JSON: {error}"}).encode("utf-8"))
        return 2

    root = os.path.abspath(str(request.get("root") or os.getcwd()))
    paths = [str(p) for p in request.get("paths") or []]
    max_files = max(1, min(int(request.get("maxFiles") or 300), 5000))
    max_bytes = max(1024, min(int(request.get("maxBytes") or 524288), 20 * 1024 * 1024))

    response: dict[str, Any] = {"python": sys.version.split()[0], "files": [], "skipped": [], "errors": []}
    seen: set[str] = set()
    for target in paths:
        if not os.path.exists(target):
            response["errors"].append({"path": target, "error": "path does not exist"})
            continue
        for file_path in iter_python_files(target, max_files, response["skipped"]):
            real = os.path.realpath(file_path)
            if real in seen:
                continue
            seen.add(real)
            if len(seen) > max_files:
                response["skipped"].append({"path": file_path, "reason": "maxFiles reached"})
                break
            try:
                size = os.path.getsize(file_path)
            except OSError as error:
                response["errors"].append({"path": file_path, "error": str(error)})
                continue
            rel = os.path.relpath(file_path, root) if file_path.startswith(root + os.sep) or file_path == root else file_path
            rel = rel.replace(os.sep, "/")
            if size > max_bytes:
                response["skipped"].append({"path": rel, "reason": f"file larger than maxBytes ({size} > {max_bytes})"})
                continue
            try:
                with open(file_path, "r", encoding="utf-8", errors="replace") as handle:
                    source = handle.read()
                tree = ast.parse(source, filename=rel)
            except (SyntaxError, ValueError, OSError) as error:
                response["errors"].append({"path": rel, "error": f"{type(error).__name__}: {error}"})
                continue
            response["files"].append({"path": rel, "source": source, "tree": dump_node(tree)})
    sys.stdout.buffer.write(json.dumps(response, ensure_ascii=False).encode("utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
