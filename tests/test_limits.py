import pytest
from fastapi.testclient import TestClient

from app import main
from app.main import app
from test_api import make_pdf

client = TestClient(app)


@pytest.fixture(autouse=True)
def fresh_counts():
    main.rate_limit.hits.clear()
    yield
    main.rate_limit.hits.clear()


def inspect(**headers):
    return client.post("/api/inspect", files={"file": ("a.pdf", make_pdf(), "application/pdf")}, headers=headers)


def test_rate_limit_is_per_visitor(monkeypatch):
    monkeypatch.setattr(main, "RATE_LIMIT_PER_MINUTE", 2)
    one, two = {"cf-connecting-ip": "203.0.113.1"}, {"cf-connecting-ip": "203.0.113.2"}
    assert [inspect(**one).status_code for _ in range(3)] == [200, 200, 429]
    assert inspect(**two).status_code == 200
    assert client.get("/healthz").status_code == 200


def test_ghostscript_busy(monkeypatch):
    monkeypatch.setattr(main.ghostscript_slots, "wait", 0.01)
    assert main.ghostscript_slots.semaphore.acquire(blocking=False)
    try:
        resp = client.post("/api/compress", files={"file": ("a.pdf", make_pdf(), "application/pdf")})
    finally:
        main.ghostscript_slots.semaphore.release()
    assert resp.status_code == 429
    assert "busy" in resp.json()["detail"]


def test_body_without_length_is_capped(monkeypatch):
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 1000)

    def chunks():
        yield b'--b\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n\r\n'
        for _ in range(10):
            yield b"x" * 1000
        yield b"\r\n--b--\r\n"

    resp = client.post("/api/inspect", content=chunks(), headers={"content-type": "multipart/form-data; boundary=b"})
    assert resp.status_code == 413
