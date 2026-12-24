import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatSize, checkBasics, hasPdfHeader, checkRanges, requestError, filenameFrom, fileKey,
} from '../../app/static/rules.js';

const pdf = (over = {}) => ({ name: 'a.pdf', type: 'application/pdf', size: 1000, lastModified: 1, ...over });
const MAX = 50 * 1024 * 1024;

test('formatSize', () => {
  assert.equal(formatSize(500), '500 B');
  assert.equal(formatSize(744_550), '727 KB');
  assert.equal(formatSize(5 * 1048576), '5.00 MB');
  assert.equal(formatSize(20 * 1048576), '20.0 MB');
});

test('checkBasics accepts a PDF and rejects the rest with a reason', () => {
  assert.equal(checkBasics(pdf(), MAX), null);
  assert.equal(checkBasics(pdf({ type: '' }), MAX), null, 'missing MIME type is only a hint');
  assert.match(checkBasics(pdf({ name: 'a.docx' }), MAX), /Not a PDF/);
  assert.match(checkBasics(pdf({ type: 'image/png' }), MAX), /Not a PDF/);
  assert.match(checkBasics(pdf({ size: 0 }), MAX), /empty/);
  assert.match(checkBasics(pdf({ size: MAX + 1 }), MAX), /Too large/);
});

test('hasPdfHeader looks for %PDF- near the start', () => {
  assert.equal(hasPdfHeader(new TextEncoder().encode('%PDF-1.7\n...')), true);
  assert.equal(hasPdfHeader(new TextEncoder().encode('junk\n%PDF-1.4')), true);
  assert.equal(hasPdfHeader(new TextEncoder().encode('<html>nope</html>')), false);
});

test('fileKey tells different files apart', () => {
  assert.notEqual(fileKey(pdf()), fileKey(pdf({ size: 2 })));
  assert.equal(fileKey(pdf()), fileKey(pdf()));
});

test('checkRanges mirrors the server rules', () => {
  assert.deepEqual(checkRanges('1-3,5', 10), { ok: true, count: 4 });
  assert.deepEqual(checkRanges('8-', 10), { ok: true, count: 3 });
  assert.deepEqual(checkRanges('3,1,1', 3), { ok: true, count: 3 });
  assert.equal(checkRanges('9', 3).ok, false);
  assert.equal(checkRanges('3-1', 5).ok, false);
  assert.equal(checkRanges('0', 5).ok, false);
  assert.equal(checkRanges('a-b', 5).ok, false);
  assert.match(checkRanges('9', 3).message, /3 pages/);
  assert.equal(checkRanges('', 5).ok, false);
  assert.equal(checkRanges('', 5, { allowBlank: true }).ok, true);
  assert.equal(checkRanges('9', null).ok, true, 'unknown page count skips the upper bound');
});

test('requestError prefers the server message and hides internals', () => {
  assert.equal(requestError(401, 'Incorrect password.'), 'Incorrect password.');
  assert.equal(requestError(400, 'Range 9 is outside 1-3'), 'Range 9 is outside 1-3');
  assert.match(requestError(403, 'Forbidden'), /Access was denied/);
  assert.match(requestError(500, 'Traceback...'), /Something went wrong/);
  assert.doesNotMatch(requestError(500, 'Traceback...'), /Traceback/);
  assert.match(requestError(504, ''), /took too long/);
});

test('filenameFrom reads Content-Disposition', () => {
  assert.equal(filenameFrom('attachment; filename="a-unlocked.pdf"; filename*=UTF-8\'\'a-unlocked.pdf', 'x'), 'a-unlocked.pdf');
  assert.equal(filenameFrom('attachment; filename="r_.pdf"; filename*=UTF-8\'\'r%C3%A9.pdf', 'x'), 'ré.pdf');
  assert.equal(filenameFrom(null, 'output.pdf'), 'output.pdf');
});
