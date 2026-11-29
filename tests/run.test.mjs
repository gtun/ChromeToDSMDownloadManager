// node --test tests/*.test.mjs
// Exercises URL extraction and the DSM client against a fake DSM (no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractUrls, isDownloadableUrl } from '../urls.js';

// --- fake chrome.storage ---------------------------------------------------
function makeArea(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(keys) {
      if (typeof keys === 'string') return keys in data ? { [keys]: data[keys] } : {};
      const out = { ...keys };
      for (const k of Object.keys(keys)) if (k in data) out[k] = data[k];
      return out;
    },
    async set(obj) { Object.assign(data, obj); },
    async remove(k) { delete data[k]; },
  };
}
globalThis.chrome = {
  storage: {
    local: makeArea({ baseUrl: 'https://nas.example.com', username: 'dl', password: 'pw', destination: '/volume1/downloads/in/' }),
    session: makeArea(),
  },
};

// --- fake DSM ----------------------------------------------------------------
const calls = [];
let expireNextTask = false;
let ds2 = true; // Download Station 4.x (DSM 7). false = older DS with only the v1 API.
let ds2Default = 'downloads';
let fileStation = true; // false = account without File Station access
const existing = new Set(['/downloads', '/downloads/in', '/video']);
globalThis.fetch = async (url, opts) => {
  const p = Object.fromEntries(opts.body);
  calls.push({ url, p });
  const json = (o) => ({ ok: true, status: 200, json: async () => o });
  if (url.endsWith('/webapi/query.cgi')) {
    return json({ success: true, data: {
      'SYNO.API.Auth': { maxVersion: 7, minVersion: 1, path: 'entry.cgi' },
      'SYNO.DownloadStation.Task': { maxVersion: 3, minVersion: 1, path: 'DownloadStation/task.cgi' },
      'SYNO.DownloadStation.Info': { maxVersion: 2, minVersion: 1, path: 'DownloadStation/info.cgi' },
      ...(ds2 ? {
        'SYNO.DownloadStation2.Task': { maxVersion: 2, minVersion: 1, path: 'entry.cgi', requestFormat: 'JSON' },
        'SYNO.DownloadStation2.Settings.Location': { maxVersion: 1, minVersion: 1, path: 'entry.cgi', requestFormat: 'JSON' },
      } : {}),
      'SYNO.FileStation.List': { maxVersion: 2, minVersion: 1, path: 'entry.cgi' },
      'SYNO.FileStation.CreateFolder': { maxVersion: 2, minVersion: 1, path: 'entry.cgi' },
    } });
  }
  if (p.api === 'SYNO.API.Auth' && p.method === 'login') {
    if (p.passwd !== 'pw') return json({ success: false, error: { code: 400 } });
    return json({ success: true, data: { sid: `sid${calls.length}` } });
  }
  if (p.api === 'SYNO.API.Auth' && p.method === 'logout') return json({ success: true });
  if (p.api === 'SYNO.DownloadStation.Info') return json({ success: true, data: { version_string: '4.0.1' } });
  if (p.api === 'SYNO.FileStation.CreateFolder') {
    const [parent] = JSON.parse(p.folder_path);
    const [name] = JSON.parse(p.name);
    if (name === 'locked') return json({ success: false, error: { code: 407 } });
    existing.add(`${parent}/${name}`);
    return json({ success: true, data: { folders: [{ path: `${parent}/${name}`, name, isdir: true }] } });
  }
  if (p.api === 'SYNO.FileStation.List') {
    if (!fileStation) return json({ success: false, error: { code: 105 } });
    const [path] = JSON.parse(p.path);
    if (path === '/notes.txt') return json({ success: true, data: { files: [{ path, name: 'notes.txt', isdir: false }] } });
    return json({ success: true, data: { files: [existing.has(path)
      ? { path, name: path.split('/').pop(), isdir: true }
      : { path, code: 408 }] } });
  }
  if (p.api === 'SYNO.DownloadStation2.Settings.Location') {
    if (p.method === 'set') {
      ds2Default = JSON.parse(p.default_destination);
      return json({ success: true, data: { default_destination: ds2Default } });
    }
    // Like DS 4.x for an account that never opened the DS UI.
    if (!ds2Default) return json({ success: false, error: { code: 100 } });
    return json({ success: true, data: { default_destination: ds2Default } });
  }
  if (p.api === 'SYNO.DownloadStation2.Task') {
    if (expireNextTask) { expireNextTask = false; return json({ success: false, error: { code: 106 } }); }
    const urls = JSON.parse(p.url);
    if (urls[0].includes('bad')) return json({ success: false, error: { code: 403 } });
    return json({ success: true, data: { list_id: [], task_id: ['dbid_1'] } });
  }
  if (p.api === 'SYNO.DownloadStation.Task') {
    if (expireNextTask) { expireNextTask = false; return json({ success: false, error: { code: 106 } }); }
    if (p.uri.includes('bad')) return json({ success: false, error: { code: 403 } });
    return json({ success: true });
  }
  throw new Error(`unexpected ${url}`);
};

const dsm = await import('../dsm.js');

test('extractUrls', () => {
  assert.deepEqual(extractUrls('see https://a.com/x.iso, and (ftp://b.org/y).'), ['https://a.com/x.iso', 'ftp://b.org/y']);
  assert.deepEqual(extractUrls('https://en.wikipedia.org/wiki/Foo_(bar)'), ['https://en.wikipedia.org/wiki/Foo_(bar)']);
  assert.deepEqual(extractUrls('magnet:?xt=urn:btih:abc&dn=x y'), ['magnet:?xt=urn:btih:abc&dn=x']);
  assert.deepEqual(extractUrls('https://a.com https://a.com'), ['https://a.com']);
  assert.deepEqual(extractUrls('blob:https://x/123'), []);
  assert.deepEqual(extractUrls('javascript:alert(1)'), []);
  assert.deepEqual(extractUrls('x\nhttps://c.net/a.zip\nmagnet:?xt=1'), ['https://c.net/a.zip', 'magnet:?xt=1']);
});

test('isDownloadableUrl', () => {
  assert.ok(isDownloadableUrl('https://a.com/f.mp4'));
  assert.ok(isDownloadableUrl('magnet:?xt=urn:btih:abc'));
  assert.ok(!isDownloadableUrl('blob:https://a.com/123'));
  assert.ok(!isDownloadableUrl('data:image/png;base64,xx'));
  assert.ok(!isDownloadableUrl('javascript:void(0)'));
  assert.ok(!isDownloadableUrl('mailto:a@b.c'));
});

test('normalizers', () => {
  assert.equal(dsm.normalizeBaseUrl('nas.example.com/'), 'https://nas.example.com');
  assert.equal(dsm.normalizeBaseUrl('http://192.168.1.10:5000/webapi/entry.cgi'), 'http://192.168.1.10:5000');
  assert.throws(() => dsm.normalizeBaseUrl('ftp://x'));
  assert.equal(dsm.normalizeDestination('/volume1/downloads/in/'), 'downloads/in');
  assert.equal(dsm.originPattern('http://192.168.1.10:5000'), 'http://192.168.1.10/*');
});

test('addDownloads logs in once, reuses sid, sends destination', async () => {
  calls.length = 0;
  const r = await dsm.addDownloads(['https://a.com/1', 'https://bad.com/2']);
  assert.deepEqual(r, [
    { uri: 'https://a.com/1', ok: true },
    { uri: 'https://bad.com/2', ok: false, error: 'The destination folder does not exist' },
  ]);
  const logins = calls.filter((c) => c.p.method === 'login');
  assert.equal(logins.length, 1);
  assert.equal(logins[0].p.version, '6');
  const tasks = calls.filter((c) => c.p.api === 'SYNO.DownloadStation2.Task');
  assert.equal(tasks[0].url, 'https://nas.example.com/webapi/entry.cgi');
  // Same JSON-encoded params as Download Station's own "Enter URL" dialog.
  assert.deepEqual(
    { method: tasks[0].p.method, version: tasks[0].p.version, type: tasks[0].p.type, url: tasks[0].p.url,
      destination: tasks[0].p.destination, create_list: tasks[0].p.create_list },
    { method: 'create', version: '2', type: '"url"', url: '["https://a.com/1"]',
      destination: '"downloads/in"', create_list: 'false' },
  );
  assert.equal(tasks[0].p._sid, tasks[1].p._sid);
});

test('expired session triggers one re-login and retry', async () => {
  calls.length = 0;
  expireNextTask = true;
  const r = await dsm.addDownloads(['https://a.com/3']);
  assert.deepEqual(r, [{ uri: 'https://a.com/3', ok: true }]);
  assert.equal(calls.filter((c) => c.p.method === 'login').length, 1);
  assert.equal(calls.filter((c) => c.p.api === 'SYNO.DownloadStation2.Task').length, 2);
});

test('wrong password surfaces an auth error', async () => {
  await chrome.storage.session.remove('dsmSession');
  chrome.storage.local.data.password = 'nope';
  await assert.rejects(dsm.addDownloads(['https://a.com/4']), (e) => e.kind === 'auth' && /Wrong username or password/.test(e.message));
  chrome.storage.local.data.password = 'pw';
});

test('missing settings is a config error', async () => {
  chrome.storage.local.data.username = '';
  await assert.rejects(dsm.addDownloads(['https://a.com/5']), (e) => e.kind === 'config');
  chrome.storage.local.data.username = 'dl';
});

test('DS2 with no destination set uses Download Station\'s default', async () => {
  calls.length = 0;
  chrome.storage.local.data.destination = '';
  const r = await dsm.addDownloads(['https://a.com/6']);
  assert.equal(r[0].ok, true);
  const t = calls.find((c) => c.p.api === 'SYNO.DownloadStation2.Task');
  assert.equal(t.p.destination, '"downloads"');
});

test('DS2 with no destination anywhere is a config error', async () => {
  ds2Default = '';
  await assert.rejects(dsm.addDownloads(['https://a.com/7']), (e) => e.kind === 'config' && /destination/.test(e.message));
  ds2Default = 'downloads';
  chrome.storage.local.data.destination = '/volume1/downloads/in/';
});

test('older Download Station without DS2 falls back to the v1 API', async () => {
  calls.length = 0;
  ds2 = false;
  const r = await dsm.addDownloads(['https://a.com/8']);
  ds2 = true;
  assert.equal(r[0].ok, true);
  const t = calls.find((c) => c.p.api === 'SYNO.DownloadStation.Task');
  assert.equal(t.url, 'https://nas.example.com/webapi/DownloadStation/task.cgi');
  assert.equal(t.p.uri, 'https://a.com/8');
  assert.equal(t.p.destination, 'downloads/in');
});

test('account with no DS default destination gets it set before the task is created', async () => {
  calls.length = 0;
  ds2Default = '';
  const r = await dsm.addDownloads(['https://a.com/9']);
  assert.equal(r[0].ok, true);
  const order = calls.filter((c) => c.p.api?.startsWith('SYNO.DownloadStation2')).map((c) => `${c.p.api.split('.').pop()}.${c.p.method}`);
  assert.deepEqual(order, ['Location.get', 'Location.set', 'Task.create']);
  const set = calls.find((c) => c.p.method === 'set');
  assert.equal(set.p.default_destination, '"downloads/in"');
  assert.equal(ds2Default, 'downloads/in');
  // Next time it's already set: no second "set".
  calls.length = 0;
  await dsm.addDownloads(['https://a.com/10']);
  assert.equal(calls.filter((c) => c.p.method === 'set').length, 0);
  ds2Default = 'downloads';
});

test('old single destination setting becomes the one (default) folder', async () => {
  const s = await dsm.loadSettings();
  assert.deepEqual(s.folders, ['downloads/in']);
  assert.equal(s.defaultFolder, 'downloads/in');
});

test('orderedFolders puts the default first', () => {
  assert.deepEqual(dsm.orderedFolders({ folders: ['a', '/volume1/b/', 'c', 'a', ''], defaultFolder: 'c' }), ['c', 'a', 'b']);
  assert.deepEqual(dsm.orderedFolders({ folders: ['a', 'b'], defaultFolder: 'gone' }), ['a', 'b']);
});

test('multiple folders: default used unless a folder is given', async () => {
  const local = chrome.storage.local.data;
  Object.assign(local, { folders: ['video', 'downloads/in'], defaultFolder: 'downloads/in' });
  try {
    calls.length = 0;
    await dsm.addDownloads(['https://a.com/11']);
    await dsm.addDownloads(['https://a.com/12'], 'video');
    const dests = calls.filter((c) => c.p.api === 'SYNO.DownloadStation2.Task').map((c) => c.p.destination);
    assert.deepEqual(dests, ['"downloads/in"', '"video"']);
    // A default that's no longer in the list falls back to the first folder.
    local.defaultFolder = 'removed';
    assert.equal((await dsm.loadSettings()).defaultFolder, 'video');
  } finally {
    delete local.folders;
    delete local.defaultFolder;
  }
});

test('testConnection checks folders and creates missing sub-folders', async () => {
  const raw = { baseUrl: 'nas.example.com', username: 'dl', password: 'pw' };
  const good = await dsm.testConnection({ ...raw, folders: ['downloads/in', 'video'] });
  assert.equal(good.warning, false);
  assert.match(good.text, /Connected as dl \(Download Station 4.0.1\)/);
  assert.match(good.text, /All 2 folders ready/);

  calls.length = 0;
  const made = await dsm.testConnection({ ...raw, folders: ['downloads', 'downloads/new/deep'] });
  assert.equal(made.warning, false);
  assert.match(made.text, /Created "downloads\/new\/deep"/);
  const create = calls.find((c) => c.p.api === 'SYNO.FileStation.CreateFolder');
  assert.deepEqual([create.p.folder_path, create.p.name, create.p.force_parent], ['["/downloads/new"]', '["deep"]', 'true']);
  assert.ok(existing.has('/downloads/new/deep'));

  const bad = await dsm.testConnection({ ...raw, folders: ['noshare', 'notes.txt', 'downloads/locked'] });
  assert.equal(bad.warning, true);
  assert.match(bad.text, /"noshare" is not a shared folder/);
  assert.match(bad.text, /"notes.txt" is a file/);
  assert.match(bad.text, /"downloads\/locked" does not exist, and creating it failed: Operation not permitted/);

  fileStation = false;
  const unchecked = await dsm.testConnection({ ...raw, folders: ['downloads/nope'] });
  fileStation = true;
  assert.equal(unchecked.warning, true);
  assert.match(unchecked.text, /Couldn't check that the folders exist: this account has no File Station access/);
});
