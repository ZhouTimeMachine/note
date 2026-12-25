import logging
import os
import re
import sys
from hashlib import sha256
from pathlib import Path
from typing import TYPE_CHECKING, List, Tuple

_HOOKS_DIR = str(Path(__file__).resolve().parent)
if _HOOKS_DIR not in sys.path:
    sys.path.insert(0, _HOOKS_DIR)

if TYPE_CHECKING:
    from mkdocs.config.defaults import MkDocsConfig
    from mkdocs.structure.files import Files
    from mkdocs.structure.pages import Page

from utils.markdown_utils import (
    get_indentation_level,
    replace_indented_block_start_with_options,
)
from utils.tikz_renderer import TikZAutomataRenderer

enabled = os.getenv("TIKZ", "1") == "1" or os.getenv("FULL", "0") == "true"
logger = logging.getLogger("mkdocs.hooks.tikzautomata")

if __name__ != "__main__":
    if enabled:
        logger.info("hook - tikzautomata is loaded and enabled")
    else:
        logger.info("hook - tikzautomata is disabled")

CACHE = True
CACHE_DIR = Path("cache")
AUTOMATA_PATTERN = r"(?<!\\)\\automata"


def _split_automata_block(raw_contents: str) -> Tuple[str, List[str]]:
    first_line_indentation_level = get_indentation_level(raw_contents)
    contents = raw_contents.splitlines()
    contents_remain: List[str] = []

    for idx, line in enumerate(contents):
        if get_indentation_level(line) < first_line_indentation_level:
            contents_remain = contents[idx:]
            contents = contents[:idx]
            break

    return "\n".join(contents), contents_remain


def namespace_svg_ids(svg_str: str, prefix: str) -> str:
    """Prefix all internal SVG IDs and references to prevent collisions across inline SVGs."""
    ids = {m[1] for m in re.findall(r"""(?<![\w-])id=(['"])([^'"]+)\1""", svg_str)}
    if not ids:
        return svg_str

    svg_str = re.sub(
        r"""(?<![\w-])id=(['"])([^'"]+)\1""",
        lambda m: f"id={m.group(1)}{prefix}{m.group(2)}{m.group(1)}",
        svg_str,
    )
    svg_str = re.sub(
        r"""((?:xlink:)?href=)(['"])#([^'"]+)\2""",
        lambda m: (
            f"{m.group(1)}{m.group(2)}#{prefix}{m.group(3)}{m.group(2)}"
            if m.group(3) in ids
            else m.group(0)
        ),
        svg_str,
    )
    svg_str = re.sub(
        r"""url\(#([^)]+)\)""",
        lambda m: f"url(#{prefix}{m.group(1)})" if m.group(1) in ids else m.group(0),
        svg_str,
    )
    return svg_str


def on_page_markdown(
    markdown: str, page: "Page", config: "MkDocsConfig", files: "Files", **kwargs
) -> str:
    if not enabled:
        return markdown

    diagram_index = 0

    def _replace_automata(matched: re.Match) -> str:
        nonlocal diagram_index
        diagram_index += 1

        options = matched.group("options")
        zoom = matched.group("zoom")
        contents, contents_remain = _split_automata_block(matched.group("contents"))

        tikzcd = TikZAutomataRenderer(options, contents)

        # The string should not be split into lines, since markdown parser won't recognize it
        svg_str = "".join(
            tikzcd.write_to_svg(CACHE, CACHE_DIR)
            .replace("<?xml version='1.0' encoding='UTF-8'?>", "")
            .splitlines()
        )

        # Isolate SVG glyph/group IDs per diagram so multiple inline SVGs on one page never collide
        svg_str = namespace_svg_ids(svg_str, f"tikz-{tikzcd.cache_key[:8]}-{diagram_index}-")

        # Bolden the stroke
        svg_str = svg_str.replace("stroke-width='0.6'", "stroke-width='0.7'")
        svg_str = svg_str.replace("stroke='none'", "stroke='#000' stroke-width='0.2'")

        return (
            matched.group("leading")
            + f'<div class="tikz-automata" style="text-align: center; zoom: {zoom if zoom else "1.5"};">{svg_str}</div>'
            + "\n"
            + "\n".join(contents_remain)
        )

    markdown = replace_indented_block_start_with_options(
        AUTOMATA_PATTERN, _replace_automata, markdown
    )
    markdown = re.sub(r"\\\\automata", r"\\automata", markdown)

    return markdown


def check_cache(docs_dir: Path = Path("docs"), cache_dir: Path = CACHE_DIR) -> int:
    """Return 0 if all \\automata diagrams in docs_dir have cached SVGs, else 1."""
    total = 0
    missing = []

    for md_path in sorted(docs_dir.rglob("*.md")):
        text = md_path.read_text(encoding="utf-8", errors="replace")
        if r"\automata" not in text:
            continue

        def _collect(matched: re.Match) -> str:
            nonlocal total
            total += 1
            options = matched.group("options")
            contents, _ = _split_automata_block(matched.group("contents"))
            key = TikZAutomataRenderer(options, contents).cache_key
            if not (cache_dir / f"{key}.svg").exists():
                missing.append((str(md_path), key))
            return matched.group(0)

        replace_indented_block_start_with_options(AUTOMATA_PATTERN, _collect, text)

    if missing:
        print(f"[tikzautomata] Cache miss: {len(missing)}/{total} SVG(s) need TeX compilation.")
        for md_file, key in missing:
            print(f"  missing: {key}.svg (from {md_file})")
        return 1

    print(f"[tikzautomata] Cache hit: all {total} SVG(s) found in {cache_dir}/.")
    return 0


def compute_cache_hash(docs_dir: Path = Path("docs")) -> str:
    """Compute a deterministic hash covering TikZ hook code and all \\automata blocks."""
    hasher = sha256()
    hooks_dir = Path(__file__).resolve().parent
    for py_file in (hooks_dir / "tikzautomata.py", hooks_dir / "utils" / "tikz_renderer.py"):
        if py_file.is_file():
            hasher.update(py_file.read_bytes())

    for md_path in sorted(docs_dir.rglob("*.md")):
        text = md_path.read_text(encoding="utf-8", errors="replace")
        if r"\automata" not in text:
            continue

        def _collect_key(matched: re.Match) -> str:
            options = matched.group("options")
            contents, _ = _split_automata_block(matched.group("contents"))
            key = TikZAutomataRenderer(options, contents).cache_key
            hasher.update(f"{md_path.as_posix()}:{key}\n".encode("utf-8"))
            return matched.group(0)

        replace_indented_block_start_with_options(AUTOMATA_PATTERN, _collect_key, text)

    return hasher.hexdigest()[:16]


if __name__ == "__main__":
    if "--check-cache" in sys.argv:
        sys.exit(check_cache())
    if "--cache-hash" in sys.argv:
        print(compute_cache_hash())
        sys.exit(0)
    print("Usage: python hooks/tikzautomata.py [--check-cache | --cache-hash]")
    sys.exit(2)
