"""PDF operations: streams in, bytes out. Nothing is kept; scratch files for Ghostscript live in a
temporary directory (tmpfs in production) that is deleted as soon as the call returns."""
import io
import math
import os
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path
from typing import BinaryIO, Sequence

import pikepdf
from pikepdf import Name

GS_TIMEOUT_SECONDS = int(os.environ.get("GS_TIMEOUT_SECONDS", "180"))
MAX_IMAGE_PAGES = 100
MAX_MERGE_FILES = 20

COMPRESS_LEVELS = {"screen": "/screen", "balanced": "/ebook", "high": "/printer"}
IMAGE_FORMATS = {"png": ("png16m", "png"), "jpg": ("jpeg", "jpg")}
IMAGE_DPIS = (72, 100, 150, 200, 300)


class BadRequest(ValueError):
    """User-correctable problem (bad range, bad angle, ...)."""


class ToolUnavailable(RuntimeError):
    """A required external program (Ghostscript) is missing on this machine."""


def _save(pdf: pikepdf.Pdf) -> bytes:
    out = io.BytesIO()
    pdf.save(out)
    return out.getvalue()


def _size(src: BinaryIO) -> int:
    src.seek(0, 2)
    size = src.tell()
    src.seek(0)
    return size


def _decrypted(src: BinaryIO, password: str) -> bytes:
    with pikepdf.open(src, password=password) as pdf:
        return _save(pdf)


def _find_ghostscript() -> str | None:
    for name in ("gs", "gswin64c", "gswin32c"):
        found = shutil.which(name)
        if found:
            return found
    return None


def ghostscript_available() -> bool:
    return _find_ghostscript() is not None


def _ghostscript() -> str:
    found = _find_ghostscript()
    if not found:
        raise ToolUnavailable("Ghostscript is not installed")
    return found


def _run_gs(args: list[str]) -> None:
    try:
        done = subprocess.run(
            [_ghostscript(), "-dNOPAUSE", "-dBATCH", "-dQUIET", "-dSAFER", *args],
            capture_output=True, timeout=GS_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        raise BadRequest("This PDF took too long to process")
    if done.returncode != 0:
        raise BadRequest("Could not process this PDF")


def parse_ranges(spec: str, page_count: int) -> list[int]:
    """'1-3,5,8-' -> zero-based page indexes, in the order given (repeats allowed)."""
    pages: list[int] = []
    for part in spec.replace(" ", "").split(","):
        if not part:
            continue
        try:
            if "-" in part:
                start_s, end_s = part.split("-", 1)
                start = int(start_s) if start_s else 1
                end = int(end_s) if end_s else page_count
            else:
                start = end = int(part)
        except ValueError:
            raise BadRequest(f"Invalid page range: '{part}'")
        if start < 1 or end > page_count or start > end:
            raise BadRequest(f"Range '{part}' is outside 1-{page_count}")
        pages.extend(range(start - 1, end))
    if not pages:
        raise BadRequest("No pages selected")
    return pages


def remove_password(src: BinaryIO, password: str) -> bytes:
    # Raises pikepdf.PasswordError on a wrong password.
    return _decrypted(src, password)


def inspect(src: BinaryIO, password: str = "") -> dict:
    """Cheap validity check for the page: is it a readable PDF, how many pages, does it need a password.
    Raises pikepdf.PdfError when the content is not a PDF."""
    try:
        with pikepdf.open(src, password=password) as pdf:
            return {"pages": len(pdf.pages), "encrypted": pdf.is_encrypted, "needs_password": False}
    except pikepdf.PasswordError:
        return {"pages": None, "encrypted": True, "needs_password": True}


def merge(sources: Sequence[BinaryIO]) -> bytes:
    if len(sources) < 2:
        raise BadRequest("Select at least two PDFs to merge")
    if len(sources) > MAX_MERGE_FILES:
        raise BadRequest(f"Select at most {MAX_MERGE_FILES} PDFs to merge")
    out = pikepdf.new()
    for position, src in enumerate(sources, start=1):
        try:
            with pikepdf.open(src) as pdf:
                out.pages.extend(pdf.pages)
        except pikepdf.PasswordError:
            raise BadRequest(f"File {position} is password protected. Remove its password first, then merge.")
    return _save(out)


def extract_pages(src: BinaryIO, ranges: str, password: str = "") -> bytes:
    """Also reorders and repeats pages: '3,1,2' puts page 3 first."""
    with pikepdf.open(src, password=password) as pdf:
        wanted = parse_ranges(ranges, len(pdf.pages))
        out = pikepdf.new()
        for index in wanted:
            out.pages.append(pdf.pages[index])
        return _save(out)


def rotate(src: BinaryIO, degrees: int, ranges: str = "", password: str = "") -> bytes:
    if degrees not in (90, 180, 270):
        raise BadRequest("Angle must be 90, 180 or 270")
    with pikepdf.open(src, password=password) as pdf:
        indexes = parse_ranges(ranges, len(pdf.pages)) if ranges.strip() else range(len(pdf.pages))
        for index in indexes:
            pdf.pages[index].rotate(degrees, relative=True)
        return _save(pdf)


def compress(src: BinaryIO, level: str, password: str = "") -> tuple[bytes, str]:
    """Re-encode with Ghostscript. Returns (pdf, human message). Never returns a bigger file."""
    preset = COMPRESS_LEVELS.get(level)
    if not preset:
        raise BadRequest("Unknown compression level")
    original_size = _size(src)
    original = _decrypted(src, password)
    with tempfile.TemporaryDirectory() as tmp:
        source, target = Path(tmp, "in.pdf"), Path(tmp, "out.pdf")
        source.write_bytes(original)
        _run_gs(["-sDEVICE=pdfwrite", "-dCompatibilityLevel=1.5", f"-dPDFSETTINGS={preset}",
                 f"-sOutputFile={target}", str(source)])
        result = target.read_bytes()
    if len(result) >= min(original_size, len(original)):
        return original, "Already well compressed, so the file is unchanged."
    saved = round(100 * (1 - len(result) / original_size))
    return result, f"Reduced from {_mb(original_size)} to {_mb(len(result))} ({saved}% smaller)."


def _mb(size: int) -> str:
    return f"{size / 1_048_576:.2f} MB" if size >= 102_400 else f"{size / 1024:.0f} KB"


def to_images(src: BinaryIO, fmt: str, dpi: int, ranges: str = "", password: str = "") -> bytes:
    """Render pages to PNG/JPEG and return them as a zip."""
    if fmt not in IMAGE_FORMATS:
        raise BadRequest("Format must be PNG or JPG")
    if dpi not in IMAGE_DPIS:
        raise BadRequest("Unsupported resolution")
    device, ext = IMAGE_FORMATS[fmt]
    data = extract_pages(src, ranges, password) if ranges.strip() else _decrypted(src, password)
    with pikepdf.open(io.BytesIO(data)) as pdf:
        if len(pdf.pages) > MAX_IMAGE_PAGES:
            raise BadRequest(f"Too many pages ({len(pdf.pages)}). Select at most {MAX_IMAGE_PAGES}.")
    with tempfile.TemporaryDirectory() as tmp:
        source = Path(tmp, "in.pdf")
        source.write_bytes(data)
        args = [f"-sDEVICE={device}", f"-r{dpi}", "-dTextAlphaBits=4", "-dGraphicsAlphaBits=4"]
        if ext == "jpg":
            args.append("-dJPEGQ=90")
        _run_gs([*args, f"-sOutputFile={Path(tmp, 'page-%03d.' + ext)}", str(source)])
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w", zipfile.ZIP_STORED) as archive:
            for image in sorted(Path(tmp).glob(f"page-*.{ext}")):
                archive.write(image, image.name)
    return out.getvalue()


def watermark(src: BinaryIO, text: str, opacity: float, password: str = "") -> bytes:
    """Stamp diagonal grey text across the centre of every page."""
    text = text.strip()
    if not text or len(text) > 60:
        raise BadRequest("Watermark text must be 1-60 characters")
    try:
        encoded = text.encode("latin-1")
    except UnicodeEncodeError:
        raise BadRequest("Watermark text supports Latin characters only")
    if not 0.05 <= opacity <= 1:
        raise BadRequest("Opacity must be between 5% and 100%")
    escaped = encoded.replace(b"\\", b"\\\\").replace(b"(", b"\\(").replace(b")", b"\\)")

    with pikepdf.open(src, password=password) as pdf:
        font = pdf.make_indirect(pikepdf.Dictionary(
            Type=Name.Font, Subtype=Name.Type1, BaseFont=Name.Helvetica, Encoding=Name.WinAnsiEncoding))
        state = pdf.make_indirect(pikepdf.Dictionary(Type=Name.ExtGState, ca=opacity, CA=opacity))
        cos = sin = math.sqrt(0.5)  # 45 degrees

        for page in pdf.pages:
            x0, y0, x1, y1 = (float(v) for v in page.mediabox)
            width, height = x1 - x0, y1 - y0
            size = min(max(0.7 * math.hypot(width, height) / (0.6 * len(text)), 14), 140)
            half = 0.6 * size * len(text) / 2  # approximate half text width
            x = x0 + width / 2 - half * cos + 0.36 * size * sin
            y = y0 + height / 2 - half * sin - 0.36 * size * cos

            font_name = page.add_resource(font, Name.Font, prefix="WmF")
            state_name = page.add_resource(state, Name.ExtGState, prefix="WmG")
            stamp = (f"q {state_name} gs 0.45 g BT {font_name} {size:.1f} Tf "
                     f"{cos:.4f} {sin:.4f} {-sin:.4f} {cos:.4f} {x:.2f} {y:.2f} Tm (").encode() \
                + escaped + b") Tj ET Q"
            # Isolate the original content so its graphics state cannot affect the stamp.
            page.contents_add(pdf.make_stream(b"q"), prepend=True)
            page.contents_add(pdf.make_stream(b"Q\n" + stamp), prepend=False)
        return _save(pdf)
