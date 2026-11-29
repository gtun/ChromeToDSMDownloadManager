// node --test tests/*.test.mjs
// Exercises resolver.js against a fake chrome.downloads (no network).
import test from 'node:test';
import assert from 'node:assert/strict';

function event() {
  const ls = [];
  return { addListener: (f) => ls.push(f), fire: (...a) => ls.forEach((f) => f(...a)) };
}

const items = new Map();
const log = [];
let nextId = 1;
let behaviour = () => {}; // (id, url) => schedules events for the new download

globalThis.chrome = {
  downloads: {
    onDeterminingFilename: event(),
    onChanged: event(),
    async download({ url }) {
      const id = nextId++;
      items.set(id, { id, url, finalUrl: url, state: 'in_progress', exists: true });
      behaviour(id, url);
      return id;
    },
    async search({ id }) { return items.has(id) ? [items.get(id)] : []; },
    async cancel(id) { log.push(['cancel', id]); items.get(id).state = 'interrupted'; },
    async removeFile(id) { log.push(['removeFile', id]); },
    async erase({ id }) { log.push(['erase', id]); items.delete(id); },
  },
};

const { initResolver, resolveInBrowser, ResolveError } = await import('../resolver.js');
initResolver();
const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => { for (let i = 0; i < 5; i++) await tick(); };

const PAGE = 'https://site.example/posts/1/download/2';
const SIGNED = 'https://cdn.example.com/uploads/file/2/video.mp4?Key-Pair-Id=K&Policy=P&Signature=S';

test('redirect: returns the signed URL, then cancels and erases the Chrome download', async () => {
  log.length = 0;
  behaviour = (id) => setTimeout(() => {
    items.get(id).finalUrl = SIGNED;
    chrome.downloads.onDeterminingFilename.fire({ id, url: PAGE, finalUrl: SIGNED, filename: 'video.mp4' }, () => {});
  }, 5);
  const r = await resolveInBrowser(PAGE);
  assert.deepEqual(r, { finalUrl: SIGNED, filename: 'video.mp4' });
  await flush();
  assert.deepEqual(log.map((l) => l[0]), ['cancel', 'erase']);
});

test('event arriving before download() returns is not lost', async () => {
  behaviour = (id) => chrome.downloads.onDeterminingFilename.fire({ id, url: PAGE, finalUrl: SIGNED, filename: 'C:\\Users\\x\\Downloads\\v.mp4' });
  const r = await resolveInBrowser(PAGE);
  assert.deepEqual(r, { finalUrl: SIGNED, filename: 'v.mp4' });
});

test('site error becomes a ResolveError with the reason', async () => {
  behaviour = (id) => setTimeout(() => chrome.downloads.onChanged.fire({ id, error: { current: 'SERVER_FORBIDDEN' } }), 5);
  await assert.rejects(resolveInBrowser(PAGE), (e) => e instanceof ResolveError && e.reason === 'SERVER_FORBIDDEN');
});

test('tiny file that completes instantly still resolves and its file is removed', async () => {
  log.length = 0;
  behaviour = (id) => setTimeout(() => {
    Object.assign(items.get(id), { state: 'complete', finalUrl: SIGNED, filename: '/dl/a.bin' });
    chrome.downloads.onChanged.fire({ id, state: { current: 'complete' } });
  }, 5);
  const r = await resolveInBrowser(PAGE);
  assert.equal(r.finalUrl, SIGNED);
  await flush();
  assert.deepEqual(log.map((l) => l[0]), ['removeFile', 'erase']);
});

test('timeout rejects and cleans up', async () => {
  log.length = 0;
  behaviour = () => {};
  await assert.rejects(resolveInBrowser(PAGE, { timeoutMs: 20 }), (e) => e.reason === 'TIMEOUT');
  await flush();
  assert.deepEqual(log.map((l) => l[0]), ['cancel', 'erase']);
});

test("the user's own downloads are left alone", async () => {
  log.length = 0;
  items.set(999, { id: 999, url: 'https://x/y', state: 'in_progress' });
  chrome.downloads.onDeterminingFilename.fire({ id: 999, url: 'https://x/y', finalUrl: 'https://x/y', filename: 'y' });
  chrome.downloads.onChanged.fire({ id: 999, state: { current: 'complete' } });
  await flush();
  assert.deepEqual(log, []);
});
