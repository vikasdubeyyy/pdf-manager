import os
import re
from pathlib import Path
from urllib.parse import quote

import pikepdf
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from . import limits, pdfops

# In production set ALLOWED_EMAIL to the address Cloudflare Access
# authenticates; requests without a matching Access identity header are rejected.
ALLOWED_EMAIL = os.environ.get("ALLOWED_EMAIL", "").strip().lower()
MAX_UPLOAD_MB = int(os.environ.get("MAX_UPLOAD_MB", "50"))
MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024
# Protection for a copy that strangers can reach (0 turns the rate limit off).
RATE_LIMIT_PER_MINUTE = int(os.environ.get("RATE_LIMIT_PER_MINUTE", "60"))
MAX_GHOSTSCRIPT_JOBS = int(os.environ.get("MAX_GHOSTSCRIPT_JOBS", "1"))

rate_limit = limits.RateLimit(window_seconds=60)
ghostscript_slots = limits.Slots(MAX_GHOSTSCRIPT_JOBS)

# The page loads only its own scripts, styles and fonts and talks only to its own origin.
CSP = ("default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; "
       "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")

app = FastAPI(title="PDF Manager", docs_url=None, redoc_url=None, openapi_url=None)


@app.middleware("http")
async def privacy_guard(request: Request, call_next):
    # Only the API handles documents; the static page and /healthz hold nothing private,
    # and the deploy health check (GET /) must work without an Access identity.
    if ALLOWED_EMAIL and request.url.path.startswith("/api/"):
        email = request.headers.get("cf-access-authenticated-user-email", "").strip().lower()
        if email != ALLOWED_EMAIL:
            return JSONResponse({"detail": "Forbidden"}, status_code=403)

    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > MAX_UPLOAD_BYTES * 3:
        return JSONResponse({"detail": "Upload too large"}, status_code=413)

    if request.url.path.startswith("/api/") and not rate_limit.allow(limits.visitor(request), RATE_LIMIT_PER_MINUTE):
        return JSONResponse({"detail": "Too many requests. Wait a minute and try again."},
                            status_code=429, headers={"Retry-After": "60"})

    response = await call_next(request)
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Robots-Tag"] = "noindex, nofollow"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Content-Security-Policy"] = CSP
    return response


# Counts the bytes as they arrive, so an upload without a Content-Length cannot slip past the check above.
app.add_middleware(limits.BodyCap, max_bytes=lambda: MAX_UPLOAD_BYTES * 3)


VERSION = "1.2.1"


@app.get("/healthz")
def healthz():
    # Non-sensitive; the page reads it to show limits and to mark Ghostscript tools unavailable.
    return {"ok": True, "version": VERSION, "max_upload_mb": MAX_UPLOAD_MB,
            "ghostscript": pdfops.ghostscript_available()}


def _check_size(upload: UploadFile) -> None:
    upload.file.seek(0, os.SEEK_END)
    size = upload.file.tell()
    upload.file.seek(0)
    if size > MAX_UPLOAD_BYTES:
        raise HTTPException(413, f"File exceeds {MAX_UPLOAD_MB} MB limit")
    if size == 0:
        raise HTTPException(400, "Uploaded file is empty")


def _stem(upload: UploadFile) -> str:
    name = Path(upload.filename or "document").name
    stem = name[:-4] if name.lower().endswith(".pdf") else name
    return re.sub(r"[^\w.\- ]", "_", stem)[:80] or "document"


def _file_response(data: bytes, filename: str, media_type: str = "application/pdf", message: str = "") -> Response:
    disposition = f"attachment; filename=\"{filename.encode('ascii', 'replace').decode()}\"; filename*=UTF-8''{quote(filename)}"
    headers = {"Content-Disposition": disposition}
    if message:
        headers["X-Message"] = message  # plain ASCII; shown by the page after the download starts
    return Response(data, media_type=media_type, headers=headers)


def _pdf_response(data: bytes, filename: str) -> Response:
    return _file_response(data, filename)


def _run(operation, password: str = ""):
    try:
        return operation()
    except pikepdf.PasswordError:
        raise HTTPException(401, "Incorrect password." if password else
                            "This PDF is password protected. Enter its password.")
    except pdfops.BadRequest as e:
        raise HTTPException(400, str(e))
    except pdfops.ToolUnavailable:
        raise HTTPException(503, "This tool is not available on this server.")
    except pikepdf.PdfError:
        raise HTTPException(400, "Could not read this PDF. It may be corrupted or not a PDF.")
    except RuntimeError:
        # qpdf reports damaged streams and unsupported encryption this way
        raise HTTPException(400, "Could not process this PDF. It may be damaged or use unsupported protection.")


@app.post("/api/inspect")
def inspect(file: UploadFile = File(...), password: str = Form("")):
    _check_size(file)
    return _run(lambda: pdfops.inspect(file.file, password), password)


@app.post("/api/remove-password")
def remove_password(file: UploadFile = File(...), password: str = Form("")):
    _check_size(file)
    data = _run(lambda: pdfops.remove_password(file.file, password), password)
    return _pdf_response(data, f"{_stem(file)}-unlocked.pdf")


@app.post("/api/merge")
def merge(files: list[UploadFile] = File(...)):
    for f in files:
        _check_size(f)
    data = _run(lambda: pdfops.merge([f.file for f in files]))
    return _pdf_response(data, "merged.pdf")


@app.post("/api/extract")
def extract(file: UploadFile = File(...), ranges: str = Form(...), password: str = Form("")):
    _check_size(file)
    data = _run(lambda: pdfops.extract_pages(file.file, ranges, password), password)
    return _pdf_response(data, f"{_stem(file)}-pages.pdf")


@app.post("/api/rotate")
def rotate(file: UploadFile = File(...), degrees: int = Form(...), ranges: str = Form(""), password: str = Form("")):
    _check_size(file)
    data = _run(lambda: pdfops.rotate(file.file, degrees, ranges, password), password)
    return _pdf_response(data, f"{_stem(file)}-rotated.pdf")


@app.post("/api/compress")
def compress(file: UploadFile = File(...), level: str = Form("balanced"), password: str = Form("")):
    _check_size(file)
    with ghostscript_slots.hold():
        data, message = _run(lambda: pdfops.compress(file.file, level, password), password)
    return _file_response(data, f"{_stem(file)}-compressed.pdf", message=message)


@app.post("/api/to-images")
def to_images(file: UploadFile = File(...), fmt: str = Form("png"), dpi: int = Form(150),
              ranges: str = Form(""), password: str = Form("")):
    _check_size(file)
    with ghostscript_slots.hold():
        data = _run(lambda: pdfops.to_images(file.file, fmt, dpi, ranges, password), password)
    return _file_response(data, f"{_stem(file)}-images.zip", media_type="application/zip")


@app.post("/api/watermark")
def watermark(file: UploadFile = File(...), text: str = Form(...), opacity: float = Form(0.2),
              password: str = Form("")):
    _check_size(file)
    data = _run(lambda: pdfops.watermark(file.file, text, opacity, password), password)
    return _pdf_response(data, f"{_stem(file)}-watermarked.pdf")


STATIC = Path(__file__).parent / "static"


def _versioned(name: str, media_type: str) -> Response:
    # Asset URLs carry ?v=<version>, so a release can never be served with a previous release's script or styles.
    text = (STATIC / name).read_text(encoding="utf-8").replace("__V__", VERSION)
    return Response(text, media_type=media_type)


@app.get("/")
@app.get("/index.html")
def index():
    return _versioned("index.html", "text/html; charset=utf-8")


@app.get("/app.js")
def app_js():
    return _versioned("app.js", "text/javascript; charset=utf-8")


app.mount("/", StaticFiles(directory=Path(__file__).parent / "static", html=True), name="static")
