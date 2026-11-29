// node --test tests/*.test.mjs
// Exercises capture.js + resolver.js hand-off with a fake chrome API (no network).
import test from 'node:test';
import assert from 'node:assert/strict';

function event() {
  const ls = [];
  return { addListener: (f) => ls.push(f), fire: (...a) => ls.forEach((f) => f(...a)) };
}
const session = {};
const log = [];
const items = new Map();
let badge = '';

globalThis.chrome = {
  storage: { session: {
    async get(k) { return k in session ? { [k]: session[k] } : {}; },
    async set(o) { Object.assign(session, o); },
    async remove(k) { for (const key of [].concat(k)) delete session[key]; },
  } },
  alarms: { async create() {}, async clear() { return true; } },
  action: {
    async setBadgeText({ text }) { badge = text; },
    async setBadgeBackgroundColor() {},
    async setTitle() {},
  },
  downloads: {
    onDeterminingFilename: event(),
    onChanged: event(),
    async search({ id }) { return items.has(id) ? [items.get(id)] : []; },
    async cancel(id) { log.push(['cancel', id]); },
    async removeFile() {},
    async erase({ id }) { log.push(['erase', id]); items.delete(id); },
  },
};

const { armCapture, isArmed, offerDownload } = await import('../capture.js');
const { initResolver } = await import('../resolver.js');

// Typical flow: page fetches a signed S3 URL, then clicks a hidden <a download>.
const SIGNED = 'https://cdn.example.com/videos/12345_video.mp4?response-content-disposition=x&Expires=1&Signature=s&AWSAccessKeyId=k';
function userDownload(id, url = SIGNED, filename = 'C:\\Users\\me\\Downloads\\12345_video.mp4') {
  const item = { id, url, finalUrl: url, filename, state: 'in_progress' };
  items.set(id, item);
  return item;
}

test('not armed: downloads are left alone', async () => {
  log.length = 0;
  assert.equal(await offerDownload(userDownload(1)), null);
  assert.deepEqual(log, []);
});

test('armed: next download is cancelled and its final URL returned; capture is one-shot', async () => {
  log.length = 0;
  await armCapture();
  assert.equal(badge, 'REC');
  const r = await offerDownload(userDownload(2));
  assert.deepEqual(r, { uri: SIGNED, label: '12345_video.mp4' });
  assert.deepEqual(log, [['cancel', 2], ['erase', 2]]);
  assert.equal(await isArmed(), false);
  assert.equal(badge, '');
  assert.equal(await offerDownload(userDownload(3)), null);
});

test('capture armed for a folder returns that folder, once', async () => {
  await armCapture('downloads/video');
  const r = await offerDownload(userDownload(9));
  assert.deepEqual(r, { uri: SIGNED, label: '12345_video.mp4', folder: 'downloads/video' });
  await armCapture();
  assert.equal((await offerDownload(userDownload(10))).folder, undefined);
});

test('two simultaneous downloads: only the first is captured', async () => {
  await armCapture();
  const [a, b] = await Promise.all([offerDownload(userDownload(4)), offerDownload(userDownload(5))]);
  assert.equal(a.uri, SIGNED);
  assert.equal(b, null);
});

test('blob: download is reported and left running', async () => {
  log.length = 0;
  await armCapture();
  const r = await offerDownload(userDownload(6, 'blob:https://site/abc', '/dl/file.bin'));
  assert.match(r.error, /blob/);
  assert.deepEqual(log, []);
});

test('expired capture does nothing', async () => {
  session.captureUntil = Date.now() - 1;
  assert.equal(await offerDownload(userDownload(7)), null);
});

test('resolver passes user downloads to the callback, keeps its own', async () => {
  const seen = [];
  initResolver((item) => seen.push(item.id));
  chrome.downloads.onDeterminingFilename.fire(userDownload(8));
  assert.deepEqual(seen, [8]);
});
