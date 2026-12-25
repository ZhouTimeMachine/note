import logging
import subprocess
import tempfile
from hashlib import sha256
from pathlib import Path
from typing import Optional, Union

logger = logging.getLogger("mkdocs.hooks.tikzautomata")


class TeXError(Exception):
    pass


class TeXWriterConfig:
    def __init__(self) -> None:
        self.compiler = "xelatex"
        self.preamble = ""


class TeXWriter:
    def __init__(self, config: Optional[TeXWriterConfig] = None) -> None:
        self.config = config if config is not None else TeXWriterConfig()

    def create_tex_file(
        self, content: str, tex_name: str, work_dir: Path
    ) -> Path:
        """Write content into <work_dir>/<tex_name>.tex with preamble set by config."""
        full_tex = (
            "\n\n".join(
                (self.config.preamble, "\\begin{document}", content, "\\end{document}")
            )
            + "\n"
        )
        tex_path = work_dir / f"{tex_name}.tex"
        try:
            tex_path.write_text(full_tex, encoding="utf-8")
        except OSError as exc:
            logger.error("[tikzautomata] unable to create tex file: %s", tex_path)
            raise TeXError(f"Unable to create tex file: {tex_path}") from exc
        return tex_path

    def create_svg_from_tex(self, tex_name: str, work_dir: Path) -> Path:
        """Generate <work_dir>/<tex_name>.svg from <work_dir>/<tex_name>.tex."""
        if self.config.compiler == "xelatex":
            compiler_cmd = [
                "xelatex",
                "-no-pdf",
                "-halt-on-error",
                "-interaction=batchmode",
                f"{tex_name}.tex",
            ]
        else:
            raise NotImplementedError(
                f"Compiler {self.config.compiler} is not implemented!"
            )

        logger.info("[tikzautomata] rendering %s.svg", tex_name)

        succeeded = False
        try:
            logger.debug("running %s in %s", " ".join(compiler_cmd), work_dir)
            tex_proc = subprocess.run(
                compiler_cmd,
                cwd=work_dir,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
                check=False,
            )
            if tex_proc.returncode != 0:
                logger.error(
                    "[tikzautomata] LaTeX Error for %s.tex (code %s): %s",
                    tex_name,
                    tex_proc.returncode,
                    tex_proc.stderr.strip(),
                )
                raise TeXError(
                    f"LaTeX Error while compiling {tex_name}.tex! Look into {work_dir / (tex_name + '.log')} for details."
                )

            dvisvgm_cmd = [
                "dvisvgm",
                f"{tex_name}.xdv",
                "-n",
                "-v",
                "0",
                "-o",
                f"{tex_name}.svg",
            ]
            logger.debug("running %s in %s", " ".join(dvisvgm_cmd), work_dir)
            svg_proc = subprocess.run(
                dvisvgm_cmd,
                cwd=work_dir,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
                check=False,
            )
            if svg_proc.returncode != 0:
                logger.error(
                    "[tikzautomata] dvisvgm Error for %s.xdv (code %s): %s",
                    tex_name,
                    svg_proc.returncode,
                    svg_proc.stderr.strip(),
                )
                raise TeXError(f"dvisvgm Error while converting {tex_name}.xdv!")

            succeeded = True
            return work_dir / f"{tex_name}.svg"
        finally:
            cleanup_exts = (".log", ".aux", ".xdv", ".tex") if succeeded else (".aux", ".xdv")
            for ext in cleanup_exts:
                try:
                    (work_dir / f"{tex_name}{ext}").unlink()
                except FileNotFoundError:
                    pass


class TikZAutomataRenderer:
    PREAMBLE = r"""
\documentclass[dvisvgm]{standalone}
\usepackage{tikz}

\usetikzlibrary {arrows.meta,automata,positioning,shapes.geometric}
"""

    DEFAULT_TIKZ_OPTIONS = (
        "->,>={Stealth[round]},shorten >=1pt,auto,node distance=2cm,"
        "on grid,semithick,inner sep=2pt,bend angle=50,initial text="
    )

    def __init__(self, options: Optional[str], contents: str) -> None:
        self.options = options
        self.contents = contents

    @property
    def cache_key(self) -> str:
        return sha256(
            self.contents.encode() + (self.options.encode() if self.options else b"")
        ).hexdigest()

    def _compile_in_dir(self, work_dir: Path, filename: str) -> str:
        writer = TeXWriter()
        writer.config.preamble = self.PREAMBLE
        opts = self.options if self.options else self.DEFAULT_TIKZ_OPTIONS
        begin_command = rf"\begin{{tikzpicture}}[{opts}]"
        writer.create_tex_file(
            "\n".join((begin_command, self.contents.strip(), "\\end{tikzpicture}\n")),
            filename,
            work_dir,
        )
        svg_path = writer.create_svg_from_tex(filename, work_dir)
        return svg_path.read_text(encoding="utf-8")

    def write_to_svg(
        self, cachefile: bool, cache_dir: Union[str, Path] = "cache"
    ) -> str:
        filename = self.cache_key

        if cachefile:
            cache_path = Path(cache_dir)
            cache_path.mkdir(parents=True, exist_ok=True)
            svg_path = cache_path / f"{filename}.svg"
            if svg_path.exists():
                logger.debug("[tikzautomata] load from existing cache: %s", svg_path)
                return svg_path.read_text(encoding="utf-8")
            return self._compile_in_dir(cache_path, filename)

        with tempfile.TemporaryDirectory(prefix="tikzautomata_") as tmpdir:
            return self._compile_in_dir(Path(tmpdir), filename)
