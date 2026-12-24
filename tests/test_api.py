import io
import shutil
import zipfile

import pikepdf
import pytest
from fastapi.testclient import TestClient

from app import main
from app.main import app

client = TestClient(app)


def make_pdf(pages=3, password=None) -> bytes:
    pdf = pikepdf.new()
    for _ in range(pages):
        pdf.add_blank_page(page_size=(200, 200))
    out = io.BytesIO()
    if password:
        pdf.save(out, encryption=pikepdf.Encryption(user=password, owner=password + "-owner"))
    else:
        pdf.save(out)
    return out.getvalue()


def pdf_from(resp) -> pikepdf.Pdf:
    assert resp.status_code == 200, resp.text
    assert resp.headers["content-type"] == "application/pdf"
    return pikepdf.open(io.BytesIO(resp.content))


def test_remove_password_ok():
    resp = client.post("/api/remove-password",
                       files={"file": ("secret.pdf", make_pdf(password="pw1"), "application/pdf")},
                       data={"password": "pw1"})
    pdf = pdf_from(resp)
    assert not pdf.is_encrypted
    assert "secret-unlocked.pdf" in resp.headers["content-disposition"]


def test_remove_password_wrong():
    resp = client.post("/api/remove-password",
                       files={"file": ("secret.pdf", make_pdf(password="pw1"), "application/pdf")},
                       data={"password": "nope"})
    assert resp.status_code == 401


def test_not_a_pdf():
    resp = client.post("/api/remove-password",
                       files={"file": ("x.pdf", b"hello", "application/pdf")}, data={"password": ""})
    assert resp.status_code == 400


def test_merge():
    resp = client.post("/api/merge", files=[
        ("files", ("a.pdf", make_pdf(2), "application/pdf")),
        ("files", ("b.pdf", make_pdf(3), "application/pdf"))])
    assert len(pdf_from(resp).pages) == 5


def test_merge_needs_two():
    resp = client.post("/api/merge", files=[("files", ("a.pdf", make_pdf(1), "application/pdf"))])
    assert resp.status_code == 400


def test_extract():
    resp = client.post("/api/extract", files={"file": ("a.pdf", make_pdf(5), "application/pdf")},
                       data={"ranges": "1-2,5"})
    assert len(pdf_from(resp).pages) == 3


def test_extract_out_of_range():
    resp = client.post("/api/extract", files={"file": ("a.pdf", make_pdf(3), "application/pdf")},
                       data={"ranges": "9"})
    assert resp.status_code == 400


def test_rotate_subset():
    resp = client.post("/api/rotate", files={"file": ("a.pdf", make_pdf(3), "application/pdf")},
                       data={"degrees": "90", "ranges": "2"})
    pdf = pdf_from(resp)
    assert [int(p.get("/Rotate", 0)) for p in pdf.pages] == [0, 90, 0]


def test_rotate_bad_angle():
    resp = client.post("/api/rotate", files={"file": ("a.pdf", make_pdf(1), "application/pdf")},
                       data={"degrees": "45"})
    assert resp.status_code == 400


def test_privacy_headers_and_access_gate(monkeypatch):
    assert client.get("/").headers["cache-control"] == "no-store"
    monkeypatch.setattr(main, "ALLOWED_EMAIL", "me@example.com")

    def merge_as(email=None):
        headers = {"cf-access-authenticated-user-email": email} if email else {}
        files = [("files", ("a.pdf", make_pdf(1), "application/pdf")),
                 ("files", ("b.pdf", make_pdf(1), "application/pdf"))]
        return client.post("/api/merge", files=files, headers=headers).status_code

    assert merge_as() == 403
    assert merge_as("other@example.com") == 403
    assert merge_as("ME@example.com") == 200
    assert client.get("/").status_code == 200
    assert client.get("/healthz").status_code == 200


# --- reorder, watermark (pure pikepdf) ---

def labelled_pdf(labels) -> bytes:
    """PDF whose pages are distinguishable by width: 100 + 10*label."""
    pdf = pikepdf.new()
    for label in labels:
        pdf.add_blank_page(page_size=(100 + 10 * label, 200))
    out = io.BytesIO()
    pdf.save(out)
    return out.getvalue()


def test_reorder_and_repeat_pages():
    resp = client.post("/api/extract", files={"file": ("a.pdf", labelled_pdf([1, 2, 3]), "application/pdf")},
                       data={"ranges": "3,1,1"})
    widths = [int(float(p.mediabox[2])) for p in pdf_from(resp).pages]
    assert widths == [130, 110, 110]


def test_watermark_stamps_every_page_and_keeps_content():
    resp = client.post("/api/watermark", files={"file": ("a.pdf", make_pdf(3), "application/pdf")},
                       data={"text": "CONFIDENTIAL (draft)", "opacity": "0.2"})
    pdf = pdf_from(resp)
    assert len(pdf.pages) == 3
    for page in pdf.pages:
        content = b"".join(s.read_bytes() for s in page.Contents) if isinstance(page.Contents, pikepdf.Array) \
            else page.Contents.read_bytes()
        assert rb"CONFIDENTIAL \(draft\)" in content
        assert content.startswith(b"q") and b"Q\n" in content
        assert "/Font" in page.Resources and "/ExtGState" in page.Resources
    assert "watermarked.pdf" in resp.headers["content-disposition"]


def test_watermark_validation():
    pdf = make_pdf(1)
    for data in ({"text": "   "}, {"text": "x" * 61}, {"text": "日本語"}, {"text": "ok", "opacity": "0"}):
        data.setdefault("opacity", "0.2")
        resp = client.post("/api/watermark", files={"file": ("a.pdf", pdf, "application/pdf")}, data=data)
        assert resp.status_code == 400, data


def test_watermark_encrypted_input():
    resp = client.post("/api/watermark", files={"file": ("a.pdf", make_pdf(1, password="pw"), "application/pdf")},
                       data={"text": "X", "opacity": "0.5", "password": "pw"})
    assert resp.status_code == 200


# --- Ghostscript tools: need gs on PATH (always present in the Docker image) ---

needs_gs = pytest.mark.skipif(
    not any(shutil.which(n) for n in ("gs", "gswin64c", "gswin32c")), reason="Ghostscript not installed")


@needs_gs
def test_compress_returns_valid_pdf_never_bigger():
    original = make_pdf(2)
    resp = client.post("/api/compress", files={"file": ("a.pdf", original, "application/pdf")},
                       data={"level": "balanced"})
    assert len(pdf_from(resp).pages) == 2
    assert len(resp.content) <= len(original)
    assert resp.headers["x-message"]


def test_compress_bad_level():
    resp = client.post("/api/compress", files={"file": ("a.pdf", make_pdf(1), "application/pdf")},
                       data={"level": "extreme"})
    assert resp.status_code == 400


@needs_gs
def test_to_images_zip():
    resp = client.post("/api/to-images", files={"file": ("a.pdf", make_pdf(3), "application/pdf")},
                       data={"fmt": "png", "dpi": "72", "ranges": "1-2"})
    assert resp.status_code == 200 and resp.headers["content-type"] == "application/zip"
    names = zipfile.ZipFile(io.BytesIO(resp.content)).namelist()
    assert names == ["page-001.png", "page-002.png"]


def test_to_images_validation():
    pdf = make_pdf(1)
    for data in ({"fmt": "gif", "dpi": "150"}, {"fmt": "png", "dpi": "9999"}):
        resp = client.post("/api/to-images", files={"file": ("a.pdf", pdf, "application/pdf")}, data=data)
        assert resp.status_code == 400, data


# --- page support: inspect, config, headers, clearer messages ---

def test_inspect_reports_pages():
    resp = client.post("/api/inspect", files={"file": ("a.pdf", make_pdf(4), "application/pdf")})
    assert resp.status_code == 200
    assert resp.json() == {"pages": 4, "encrypted": False, "needs_password": False}


def test_inspect_encrypted_needs_password_then_accepts_it():
    pdf = make_pdf(2, password="pw")
    locked = client.post("/api/inspect", files={"file": ("a.pdf", pdf, "application/pdf")}).json()
    assert locked == {"pages": None, "encrypted": True, "needs_password": True}
    wrong = client.post("/api/inspect", files={"file": ("a.pdf", pdf, "application/pdf")}, data={"password": "no"})
    assert wrong.json()["needs_password"] is True
    ok = client.post("/api/inspect", files={"file": ("a.pdf", pdf, "application/pdf")}, data={"password": "pw"})
    assert ok.json() == {"pages": 2, "encrypted": True, "needs_password": False}


def test_inspect_rejects_non_pdf_and_empty():
    bad = client.post("/api/inspect", files={"file": ("a.pdf", b"not a pdf at all", "application/pdf")})
    assert bad.status_code == 400 and "PDF" in bad.json()["detail"]
    empty = client.post("/api/inspect", files={"file": ("a.pdf", b"", "application/pdf")})
    assert empty.status_code == 400


def test_inspect_is_behind_the_access_gate(monkeypatch):
    monkeypatch.setattr(main, "ALLOWED_EMAIL", "me@example.com")
    resp = client.post("/api/inspect", files={"file": ("a.pdf", make_pdf(1), "application/pdf")})
    assert resp.status_code == 403


def test_healthz_reports_limits_and_tools():
    body = client.get("/healthz").json()
    assert body["ok"] is True and body["version"] == main.VERSION
    assert body["max_upload_mb"] == main.MAX_UPLOAD_MB
    assert isinstance(body["ghostscript"], bool)


def test_security_headers():
    headers = client.get("/").headers
    assert "script-src 'self'" in headers["content-security-policy"]
    assert "frame-ancestors 'none'" in headers["content-security-policy"]
    assert headers["x-frame-options"] == "DENY"
    assert headers["referrer-policy"] == "no-referrer"


def test_missing_password_message_differs_from_wrong_password():
    pdf = make_pdf(1, password="pw")
    missing = client.post("/api/remove-password", files={"file": ("a.pdf", pdf, "application/pdf")}, data={"password": ""})
    wrong = client.post("/api/remove-password", files={"file": ("a.pdf", pdf, "application/pdf")}, data={"password": "x"})
    assert missing.status_code == wrong.status_code == 401
    assert "protected" in missing.json()["detail"]
    assert wrong.json()["detail"] == "Incorrect password."


def test_merge_names_the_protected_file():
    resp = client.post("/api/merge", files=[
        ("files", ("a.pdf", make_pdf(1), "application/pdf")),
        ("files", ("b.pdf", make_pdf(1, password="pw"), "application/pdf"))])
    assert resp.status_code == 400
    assert "File 2" in resp.json()["detail"]


def test_merge_file_count_limit():
    pdf = make_pdf(1)
    files = [("files", (f"{i}.pdf", pdf, "application/pdf")) for i in range(21)]
    assert client.post("/api/merge", files=files).status_code == 400


def test_assets_are_versioned_so_releases_never_mix():
    page = client.get("/")
    assert page.status_code == 200
    assert f"app.js?v={main.VERSION}" in page.text and f"style.css?v={main.VERSION}" in page.text
    script = client.get("/app.js")
    assert script.headers["content-type"].startswith("text/javascript")
    assert f"rules.js?v={main.VERSION}" in script.text
    assert "__V__" not in page.text + script.text


def test_fonts_are_served_from_the_app_itself():
    resp = client.get("/fonts/fraunces-latin-wght-normal.woff2")
    assert resp.status_code == 200 and len(resp.content) > 10_000
    assert "font-src 'self'" in resp.headers["content-security-policy"]


def test_damaged_encrypted_pdf_is_a_clean_400_not_a_500():
    # Trailing junk makes qpdf rebuild the file and then fail on its encrypted streams.
    data = make_pdf(1, password="pw") + b"\x00" * 4096
    resp = client.post("/api/rotate", files={"file": ("a.pdf", data, "application/pdf")}, data={"degrees": "90"})
    assert resp.status_code in (400, 401), resp.text
    assert "detail" in resp.json()
