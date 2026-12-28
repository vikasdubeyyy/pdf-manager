# PDF Manager

A small PDF toolbox you host yourself, for files you would rather not upload to a stranger's website.
FastAPI and pikepdf on the server, plain HTML and JavaScript in the browser. No database, no accounts.

**Try it:** https://pdf.vikasdubey.com. Files you use there are uploaded to my server, so run your own copy for anything private.

![PDF Manager: four PDFs listed for merging, with their sizes and page counts](docs/screenshot.webp)

## What it does

- **Merge** several PDFs, in the order you choose.
- **Pages:** extract, reorder or repeat pages.
- **Rotate** and **watermark**.
- **Compress** a PDF, or turn its pages **into images** (both need [Ghostscript](https://ghostscript.com)).
- **Unlock:** remove the password from a PDF you have the password for.

## How your files are handled

- Files are sent to the server you run and processed there, not in the browser.
- The app does not keep them. Uploads and Ghostscript's working files are temporary and are deleted
  when the request ends.
- To keep those temporary files off the disk, mount a RAM-backed `tmpfs` as the temporary folder.
- There are no analytics, cookies or third-party requests. Responses are `no-store`, and a strict
  Content-Security-Policy allows only the app's own files.
- Passwords travel in the request body only and are cleared from the page after use. Start uvicorn
  with `--no-access-log` if you do not want requests logged.

## How it fits together

![PDF Manager architecture](docs/architecture.svg)

## Run it

You need Python 3.12 or newer. Ghostscript is optional; without it, Compress and To images are shown
as unavailable.

```
git clone https://github.com/vikasdubeyyy/pdf-manager
cd pdf-manager
python -m venv .venv
.venv/Scripts/activate          # macOS or Linux: source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --port 8000
```

Then open http://localhost:8000.

## Settings

| Variable | What it does | Default |
|---|---|---|
| `MAX_UPLOAD_MB` | Largest file accepted | `50` |
| `RATE_LIMIT_PER_MINUTE` | Requests one visitor may make each minute; `0` for no limit | `60` |
| `MAX_GHOSTSCRIPT_JOBS` | Compress and To images jobs allowed at once | `1` |
| `GS_TIMEOUT_SECONDS` | Longest a Ghostscript job may run | `180` |
| `ALLOWED_EMAIL` | Reject API calls unless Cloudflare Access reports this email | off |

**The app has no login of its own.** Keep it on your own machine, or put it behind something that
does authentication. `ALLOWED_EMAIL` reads a request header, so it is only safe when the app can be
reached through Cloudflare Access and no other way.
If you let strangers use your copy, put it behind a proxy that you trust to set `CF-Connecting-IP`
(the rate limit uses it), and keep the container's memory, CPU and temporary space capped.

## Tests

```
pip install pytest httpx
python -m pytest
node --test tests/js/rules.test.mjs
```

The Compress and To images tests are skipped when Ghostscript is missing.

## Add a tool

1. Add a function in `app/pdfops.py` and a route in `app/main.py`.
2. Add an entry to `TOOLS` in `app/static/app.js` and an icon in `app/static/index.html`.
3. Shared helpers live in `app/static/rules.js` and are covered by `tests/js`.

## License

MIT, see [`LICENSE`](LICENSE). The bundled fonts (Fraunces, Newsreader, JetBrains Mono) are under the
SIL Open Font License, see [`app/static/fonts/OFL.txt`](app/static/fonts/OFL.txt). Dependencies keep
their own licences; Ghostscript, which you install separately, is AGPL.
