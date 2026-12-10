"""
Canvas router — real LaTeX compilation via Tectonic (or pdflatex fallback).
POST /api/v1/canvas/compile -> { success, pdf_base64, log, error }
"""

from __future__ import annotations

import asyncio
import base64
import io
import logging
import platform
import shutil
import subprocess
import tarfile
import tempfile
import threading
from pathlib import Path
from typing import Optional

import httpx
from fastapi import APIRouter
from pydantic import BaseModel

logger = logging.getLogger(__name__)
router = APIRouter()

_BACKEND_DIR = Path(__file__).resolve().parents[2]
_LOCAL_TECTONIC_WIN = _BACKEND_DIR / "bin" / "tectonic.exe"
_LOCAL_TECTONIC_UNIX = _BACKEND_DIR / "bin" / "tectonic"
_TECTONIC_LINUX_URL = (
    "https://github.com/tectonic-typesetting/tectonic/releases/download/"
    "tectonic%400.17.0/tectonic-0.17.0-x86_64-unknown-linux-musl.tar.gz"
)
_BOOTSTRAP_LOCK = threading.Lock()


class CompileAsset(BaseModel):
    name: str
    data_url: str


class CompileRequest(BaseModel):
    source: str
    assets: list[CompileAsset] = []


class CompileResponse(BaseModel):
    success: bool
    pdf_base64: Optional[str] = None
    log: str = ""
    error: Optional[str] = None


def _bootstrap_linux_tectonic(force: bool = False) -> str | None:
    """Download static musl Tectonic binary on Linux x86_64 (no glibc dependency)."""
    if platform.system() != "Linux":
        return None
    arch = platform.machine().lower()
    if arch not in ("x86_64", "amd64"):
        return None

    with _BOOTSTRAP_LOCK:
        if _LOCAL_TECTONIC_UNIX.exists() and not force:
            return str(_LOCAL_TECTONIC_UNIX)
        try:
            logger.info("Downloading static musl Tectonic Linux binary…")
            _LOCAL_TECTONIC_UNIX.parent.mkdir(parents=True, exist_ok=True)
            with httpx.Client(timeout=60.0, follow_redirects=True) as client:
                resp = client.get(_TECTONIC_LINUX_URL)
                resp.raise_for_status()
            with tarfile.open(fileobj=io.BytesIO(resp.content), mode="r:gz") as tar:
                tar.extract("tectonic", path=_LOCAL_TECTONIC_UNIX.parent)
            _LOCAL_TECTONIC_UNIX.chmod(0o755)
            logger.info("✅ Static Tectonic Linux binary ready at %s", _LOCAL_TECTONIC_UNIX)
            return str(_LOCAL_TECTONIC_UNIX)
        except Exception as exc:
            logger.warning("Failed to auto-download Tectonic: %s", exc)
            return None


def _is_runnable(exe: Path) -> bool:
    try:
        res = subprocess.run([str(exe), "--version"], capture_output=True, timeout=10)
        return res.returncode == 0
    except Exception:
        return False


def _find_compiler() -> tuple[str, str] | None:
    """Locate Tectonic or pdflatex binary (auto-bootstrapping static musl on Linux if needed)."""
    if _LOCAL_TECTONIC_WIN.exists():
        return ("tectonic", str(_LOCAL_TECTONIC_WIN))
    if _LOCAL_TECTONIC_UNIX.exists():
        if _is_runnable(_LOCAL_TECTONIC_UNIX):
            return ("tectonic", str(_LOCAL_TECTONIC_UNIX))
        replaced = _bootstrap_linux_tectonic(force=True)
        if replaced:
            return ("tectonic", replaced)
    tectonic = shutil.which("tectonic")
    if tectonic:
        return ("tectonic", tectonic)
    pdflatex = shutil.which("pdflatex")
    if pdflatex:
        return ("pdflatex", pdflatex)
    bootstrapped = _bootstrap_linux_tectonic()
    if bootstrapped:
        return ("tectonic", bootstrapped)
    return None


def _decode_data_url(data_url: str) -> bytes | None:
    if "," not in data_url:
        return None
    _, b64 = data_url.split(",", 1)
    try:
        return base64.b64decode(b64)
    except Exception:
        return None


def _run_compile(source: str, assets: list[CompileAsset]) -> CompileResponse:
    compiler = _find_compiler()
    if compiler is None:
        return CompileResponse(
            success=False,
            error="No LaTeX compiler found (expected backend/bin/tectonic.exe or pdflatex on PATH).",
        )

    kind, exe_path = compiler

    with tempfile.TemporaryDirectory(prefix="saraswati_tex_") as tmp:
        workdir = Path(tmp)
        tex_path = workdir / "main.tex"
        tex_path.write_text(source, encoding="utf-8")

        # Write uploaded image assets into the working directory
        for asset in assets:
            safe_name = Path(asset.name).name
            if not safe_name:
                continue
            raw = _decode_data_url(asset.data_url)
            if raw:
                (workdir / safe_name).write_bytes(raw)

        cmd = (
            [exe_path, str(tex_path)]
            if kind == "tectonic"
            else [exe_path, "-interaction=nonstopmode", "-halt-on-error", str(tex_path)]
        )

        try:
            proc = subprocess.run(
                cmd,
                cwd=str(workdir),
                capture_output=True,
                text=True,
                timeout=120,
            )
        except subprocess.TimeoutExpired:
            return CompileResponse(
                success=False,
                error="LaTeX compilation timed out after 120 seconds.",
            )
        except Exception as exc:
            return CompileResponse(
                success=False,
                error=f"Failed to launch LaTeX compiler: {exc}",
            )

        log_output = "\n".join(part for part in [proc.stdout, proc.stderr] if part).strip()
        pdf_path = workdir / "main.pdf"

        if proc.returncode == 0 and pdf_path.exists():
            pdf_b64 = base64.b64encode(pdf_path.read_bytes()).decode("ascii")
            return CompileResponse(success=True, pdf_base64=pdf_b64, log=log_output)

        # Extract the most informative TeX error line(s) (e.g. "! LaTeX Error: ..." and "l.13 ...")
        lines = log_output.splitlines()
        err_lines: list[str] = []
        for idx, ln in enumerate(lines):
            if ln.startswith("! "):
                err_lines.append(ln)
                for follow in lines[idx + 1 : idx + 6]:
                    if follow.startswith("l."):
                        err_lines.append(follow.strip())
                        break
                break
        friendly_error = (
            " | ".join(err_lines)
            if err_lines
            else (lines[-1] if lines else f"Compiler exited with code {proc.returncode}")
        )

        return CompileResponse(
            success=False,
            log=log_output,
            error=friendly_error,
        )


@router.post("/compile", response_model=CompileResponse)
async def compile_latex(body: CompileRequest) -> CompileResponse:
    """Compile LaTeX source + image assets into a real PDF."""
    if not body.source.strip():
        return CompileResponse(success=False, error="LaTeX source is empty.")
    return await asyncio.to_thread(_run_compile, body.source, body.assets)
