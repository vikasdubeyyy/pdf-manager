// Pure helpers shared by the page and the Node tests (tests/js). No DOM access here.

export function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
  return (bytes / 1048576).toFixed(bytes < 10 * 1048576 ? 2 : 1) + ' MB';
}

// First problem that can be found without reading the file, or null.
export function checkBasics(file, maxBytes) {
  if (!/\.pdf$/i.test(file.name)) return 'Not a PDF (the file name should end in .pdf).';
  if (file.type && file.type !== 'application/pdf' && file.type !== 'application/x-pdf') {
    return 'Not a PDF (the file type is ' + file.type + ').';
  }
  if (file.size === 0) return 'The file is empty.';
  if (file.size > maxBytes) {
    return 'Too large (' + formatSize(file.size) + '). The limit is ' + formatSize(maxBytes) + ' per file.';
  }
  return null;
}

// Real PDFs start with %PDF- within the first kilobyte.
export function hasPdfHeader(bytes) {
  const head = String.fromCharCode(...bytes.subarray(0, 1024));
  return head.includes('%PDF-');
}

export function fileKey(file) {
  return [file.name, file.size, file.lastModified].join('|');
}

// Mirrors parse_ranges in app/pdfops.py. pageCount may be null (unknown), which skips the upper bound.
// Returns { ok: true, count } or { ok: false, message }.
export function checkRanges(spec, pageCount, { allowBlank = false } = {}) {
  const parts = spec.replace(/\s+/g, '').split(',').filter(Boolean);
  if (!parts.length) {
    return allowBlank ? { ok: true, count: pageCount } : { ok: false, message: 'Enter the pages you want, for example 1-3,5.' };
  }
  let count = 0;
  for (const part of parts) {
    const m = /^(\d*)(-?)(\d*)$/.exec(part);
    if (!m || (!m[1] && !m[3])) return { ok: false, message: "'" + part + "' is not a valid page range. Use numbers like 1-3,5." };
    const start = m[1] ? parseInt(m[1], 10) : 1;
    const end = m[2] ? (m[3] ? parseInt(m[3], 10) : pageCount) : start;
    if (m[2] && !m[3] && pageCount == null) { count += 1; continue; }
    if (start < 1 || start > end || (pageCount != null && end > pageCount)) {
      const limit = pageCount != null ? ' (this PDF has ' + pageCount + (pageCount === 1 ? ' page)' : ' pages)') : '';
      return { ok: false, message: "Range '" + part + "' is outside the document" + limit + '.' };
    }
    count += end - start + 1;
  }
  return { ok: true, count };
}

export function plural(n, one, many) {
  return n + ' ' + (n === 1 ? one : many);
}

// Friendly text for a failed request. `detail` is the server's own plain-language message, if any.
export function requestError(status, detail) {
  if (detail && status >= 400 && status < 500 && status !== 403) return detail;
  if (status === 403) return 'Access was denied. Reload the page and sign in again.';
  if (status === 413) return detail || 'The upload is too large.';
  if (status === 502 || status === 503 || status === 504 || status === 524) {
    return detail || 'The server is busy or took too long. Try again, or use a smaller file.';
  }
  return 'Something went wrong on the server. Try again.';
}

// Download name from a Content-Disposition header, falling back to a sensible default.
export function filenameFrom(disposition, fallback) {
  const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition || '');
  if (star) {
    try { return decodeURIComponent(star[1]); } catch { /* fall through */ }
  }
  const plain = /filename="(.+?)"/i.exec(disposition || '');
  return plain ? plain[1] : fallback;
}
