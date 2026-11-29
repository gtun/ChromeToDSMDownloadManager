// Minimal client for the Synology DSM Web API (Auth + Download Station).
// Works in both the service worker and the options page.

export const DEFAULT_SETTINGS = Object.freeze({
  baseUrl: '',
  username: '',
  password: '',
  folders: [], // destination folders offered in the context menu, e.g. ['downloads', 'downloads/video']
  defaultFolder: '', // one of `folders`; '' = Download Station's own default
  resolveInBrowser: true,
});

const SESSION_KEY = 'dsmSession';
const SESSION_NAME = 'DownloadStation';

// Error codes that mean "the sid is no longer valid, log in again".
const SESSION_ERRORS = new Set([105, 106, 107, 119]);

const COMMON_ERRORS = {
  100: 'Unknown error',
  101: 'Invalid parameter',
  102: 'The requested API does not exist',
  103: 'The requested method does not exist',
  104: 'This API version is not supported',
  105: 'The account does not have permission to use Download Station',
  106: 'Session timed out',
  107: 'Session interrupted by a duplicate login',
  119: 'Session ID not found',
};

const AUTH_ERRORS = {
  400: 'Wrong username or password',
  401: 'This DSM account is disabled',
  402: 'Permission denied',
  403: 'This account requires 2-factor sign-in, which the extension does not support. Use an account without 2FA.',
  404: '2-factor sign-in failed',
  406: 'DSM requires 2-factor sign-in for this account. Use an account without 2FA.',
  407: 'DSM has blocked this IP address after too many failed logins',
  408: 'The password has expired and cannot be changed',
  409: 'The password has expired',
  410: 'The password must be changed. Log in to DSM once to change it.',
};

const TASK_ERRORS = {
  400: 'File upload failed',
  401: 'Download Station has reached its maximum number of tasks',
  402: 'The account cannot write to the destination folder',
  403: 'The destination folder does not exist',
  404: 'Invalid task ID',
  405: 'Invalid task action',
  406: 'No default destination. Set one in Download Station or in the extension options.',
  407: 'Could not set the destination folder',
  408: 'File does not exist',
};

const FILE_ERRORS = {
  400: 'Invalid parameter of file operation',
  401: 'Unknown error of file operation',
  407: 'Operation not permitted',
  408: 'No such file or directory',
  414: 'A file or folder with that name already exists',
  418: 'Invalid folder name',
  1100: 'Failed to create the folder',
  1101: 'Too many folders in the parent folder',
};

export class DsmError extends Error {
  constructor(message, { code = null, kind = 'api' } = {}) {
    super(message);
    this.name = 'DsmError';
    this.code = code;
    this.kind = kind; // 'config' | 'network' | 'http' | 'auth' | 'api'
  }
}

/** Normalise a user-entered DSM address to "https://host[:port][/path]" without trailing slash. */
export function normalizeBaseUrl(raw) {
  let text = String(raw || '').trim();
  if (!text) throw new DsmError('Enter the DSM address.', { kind: 'config' });
  if (!/^[a-z]+:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new DsmError(`"${raw}" is not a valid address.`, { kind: 'config' });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new DsmError('The DSM address must start with http:// or https://', { kind: 'config' });
  }
  // Drop a pasted "/webapi/..." or "/#..." suffix; keep any reverse-proxy sub-path.
  const path = url.pathname.replace(/\/webapi(\/.*)?$/i, '').replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${path}`;
}

/** "/volume1/downloads/incoming/" -> "downloads/incoming". Empty means Download Station's default. */
export function normalizeDestination(raw) {
  return String(raw || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/^volume\d+\//i, '');
}

/** The host permission pattern Chrome needs for this DSM address. Ports are matched implicitly. */
export function originPattern(baseUrl) {
  const url = new URL(baseUrl);
  return `${url.protocol}//${url.hostname}/*`;
}

/** Normalise, drop empties and duplicates, keep order. */
export function normalizeFolders(list) {
  const out = [];
  for (const f of list || []) {
    const n = normalizeDestination(f);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

/** Folders for menus: the default first, then the rest in the order they were entered. */
export function orderedFolders(s) {
  const folders = normalizeFolders(s.folders);
  const def = normalizeDestination(s.defaultFolder);
  return folders.includes(def) ? [def, ...folders.filter((f) => f !== def)] : folders;
}

export async function loadSettings() {
  // `destination` is the single-folder setting from before 1.4; carry it over.
  const stored = await chrome.storage.local.get({ ...DEFAULT_SETTINGS, folders: null, destination: '' });
  let { folders, defaultFolder, destination, ...rest } = stored;
  if (!Array.isArray(folders)) {
    const old = normalizeDestination(destination);
    folders = old ? [old] : [];
    defaultFolder = old;
  }
  folders = normalizeFolders(folders);
  defaultFolder = normalizeDestination(defaultFolder);
  if (!folders.includes(defaultFolder)) defaultFolder = folders[0] || '';
  return { ...DEFAULT_SETTINGS, ...rest, folders, defaultFolder };
}

export async function clearSession() {
  await chrome.storage.session.remove(SESSION_KEY);
}

function checkConfigured(s) {
  if (!s.baseUrl || !s.username || !s.password) {
    throw new DsmError('Set the DSM address, username and password in the extension options first.', {
      kind: 'config',
    });
  }
}

async function callApi(baseUrl, path, params) {
  let res;
  try {
    res = await fetch(`${baseUrl}/webapi/${path}`, {
      method: 'POST',
      body: new URLSearchParams(params),
      credentials: 'omit', // don't mix with any DSM login you have open in a tab
      cache: 'no-store',
    });
  } catch (err) {
    throw new DsmError(
      `Can't reach DSM at ${baseUrl}. Check the address, and that this PC can reach the NAS. (${err.message})`,
      { kind: 'network' },
    );
  }
  if (!res.ok) {
    throw new DsmError(`DSM returned HTTP ${res.status} ${res.statusText}. Check the DSM address.`, { kind: 'http' });
  }
  try {
    return await res.json();
  } catch {
    throw new DsmError("DSM's reply wasn't JSON. Check the DSM address.", { kind: 'http' });
  }
}

function errorText(table, code) {
  return table[code] || COMMON_ERRORS[code] || `DSM error ${code}`;
}

async function queryApis(baseUrl) {
  const r = await callApi(baseUrl, 'query.cgi', {
    api: 'SYNO.API.Info',
    version: '1',
    method: 'query',
    query: [
      'SYNO.API.Auth',
      'SYNO.DownloadStation.Info',
      'SYNO.DownloadStation.Task',
      'SYNO.DownloadStation2.Task',
      'SYNO.DownloadStation2.Settings.Location',
      'SYNO.FileStation.List',
      'SYNO.FileStation.CreateFolder',
    ].join(','),
  });
  if (!r.success) throw new DsmError(`DSM API query failed (${errorText({}, r.error?.code)}).`, { code: r.error?.code });
  const apis = r.data || {};
  if (!apis['SYNO.API.Auth']) throw new DsmError("This doesn't look like a DSM server.", { kind: 'http' });
  if (!apis['SYNO.DownloadStation.Task'] && !apis['SYNO.DownloadStation2.Task']) {
    throw new DsmError('Download Station is not installed or not running on this NAS.');
  }
  return apis;
}

async function login(s, apis) {
  const auth = apis['SYNO.API.Auth'];
  const r = await callApi(s.baseUrl, auth.path, {
    api: 'SYNO.API.Auth',
    version: String(Math.min(auth.maxVersion, 6)),
    method: 'login',
    account: s.username,
    passwd: s.password,
    session: SESSION_NAME,
    format: 'sid',
  });
  if (!r.success) {
    const code = r.error?.code;
    throw new DsmError(`DSM login failed: ${errorText(AUTH_ERRORS, code)}.`, { code, kind: 'auth' });
  }
  return r.data.sid;
}

async function logout(s, apis, sid) {
  const auth = apis['SYNO.API.Auth'];
  try {
    await callApi(s.baseUrl, auth.path, {
      api: 'SYNO.API.Auth',
      version: '1',
      method: 'logout',
      session: SESSION_NAME,
      _sid: sid,
    });
  } catch {
    // best effort
  }
}

/**
 * Run `fn(sid)` with a cached session, logging in when needed and retrying once
 * if DSM says the session has expired.
 */
async function withSession(s, apis, fn) {
  const key = `${s.baseUrl}|${s.username}`;
  const cached = (await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY];
  let sid = cached?.key === key ? cached.sid : null;
  let fresh = false;

  if (!sid) {
    sid = await login(s, apis);
    fresh = true;
    await chrome.storage.session.set({ [SESSION_KEY]: { key, sid } });
  }

  let r = await fn(sid);
  if (!r.success && SESSION_ERRORS.has(r.error?.code) && !fresh) {
    sid = await login(s, apis);
    await chrome.storage.session.set({ [SESSION_KEY]: { key, sid } });
    r = await fn(sid);
  }
  if (!r.success && SESSION_ERRORS.has(r.error?.code)) await clearSession();
  return r;
}

// DS2 APIs take "requestFormat: JSON": every parameter value is JSON-encoded.
function jsonParams(obj) {
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, JSON.stringify(v)]));
}

/**
 * Download Station 4.x (DSM 7) creates tasks through SYNO.DownloadStation2.Task,
 * exactly like its own "Create > Enter URL" dialog. Tasks made through the
 * legacy SYNO.DownloadStation.Task API can sit on "Waiting" forever there.
 */
async function createTaskDs2(s, apis, uri, destination) {
  const task = apis['SYNO.DownloadStation2.Task'];
  return withSession(s, apis, (sid) => callApi(s.baseUrl, task.path, {
    api: 'SYNO.DownloadStation2.Task',
    version: String(Math.min(task.maxVersion, 2)),
    method: 'create',
    ...jsonParams({ type: 'url', url: [uri], destination, create_list: false }),
    _sid: sid,
  }));
}

/** Download Station's default destination for this account ('' if none), like its UI looks it up. */
async function defaultDestinationDs2(s, apis) {
  const loc = apis['SYNO.DownloadStation2.Settings.Location'];
  if (!loc) return '';
  const r = await withSession(s, apis, (sid) => callApi(s.baseUrl, loc.path, {
    api: 'SYNO.DownloadStation2.Settings.Location',
    version: '1',
    method: 'get',
    _sid: sid,
  }));
  return r.success ? normalizeDestination(r.data?.default_destination) : '';
}

/**
 * Set this account's default destination, as Download Station's UI makes every
 * user do on first use. Without one, Download Station 4.x accepts URL tasks but
 * leaves them on "Waiting" forever (log: "Failed to get default download
 * destination of user"). An account that can't open DSM can't do this itself.
 */
async function setDefaultDestinationDs2(s, apis, destination) {
  const loc = apis['SYNO.DownloadStation2.Settings.Location'];
  if (!loc) return;
  const r = await withSession(s, apis, (sid) => callApi(s.baseUrl, loc.path, {
    api: 'SYNO.DownloadStation2.Settings.Location',
    version: '1',
    method: 'set',
    ...jsonParams({ default_destination: destination }),
    _sid: sid,
  }));
  if (!r.success) {
    throw new DsmError(
      `This account has no default download folder in Download Station, and setting it to "${destination}" failed: ${errorText(TASK_ERRORS, r.error?.code)}.`,
      { code: r.error?.code },
    );
  }
}

async function createTaskV1(s, apis, uri, destination) {
  const task = apis['SYNO.DownloadStation.Task'];
  const params = { api: 'SYNO.DownloadStation.Task', version: '1', method: 'create', uri };
  if (destination) params.destination = destination;
  return withSession(s, apis, (sid) => callApi(s.baseUrl, task.path, { ...params, _sid: sid }));
}

/**
 * Create one Download Station task per URI, saved to `folder` (default: the
 * default folder from the options). Returns [{ uri, ok, error? }] in input order.
 */
export async function addDownloads(uris, folder) {
  const s = await loadSettings();
  checkConfigured(s);
  s.baseUrl = normalizeBaseUrl(s.baseUrl);
  const apis = await queryApis(s.baseUrl);
  const useDs2 = Boolean(apis['SYNO.DownloadStation2.Task']);

  let destination = normalizeDestination(folder ?? s.defaultFolder);
  if (useDs2) {
    const current = await defaultDestinationDs2(s, apis);
    destination ||= current;
    if (!destination) {
      throw new DsmError(
        'This account has no default download folder in Download Station. Add a destination folder in the extension options.',
        { kind: 'config' },
      );
    }
    if (!current) await setDefaultDestinationDs2(s, apis, destination);
  }

  const results = [];
  for (const uri of uris) {
    const r = useDs2
      ? await createTaskDs2(s, apis, uri, destination)
      : await createTaskV1(s, apis, uri, destination);
    results.push(
      r.success ? { uri, ok: true } : { uri, ok: false, error: errorText(TASK_ERRORS, r.error?.code) },
    );
  }
  return results;
}

/** Look up one folder: 'ok' | 'missing' | 'file' | 'noaccess' (no File Station) | an error text. */
async function folderState(s, fs, sid, folder) {
  const r = await callApi(s.baseUrl, fs.path, {
    api: 'SYNO.FileStation.List',
    version: String(Math.min(fs.maxVersion, 2)),
    method: 'getinfo',
    path: JSON.stringify([`/${folder}`]),
    _sid: sid,
  });
  const code = r.success ? r.data?.files?.[0]?.code : r.error?.code;
  if (!r.success && [105, 119].includes(code)) return 'noaccess';
  if (r.success && !r.data?.files?.[0]) return 'missing';
  if (code === 408) return 'missing';
  if (code) return `can't be read (${errorText(FILE_ERRORS, code)})`;
  return r.data.files[0].isdir === false ? 'file' : 'ok';
}

/** Create "share/a/b" (and any missing parents). Returns null on success or an error text. */
async function createFolder(s, apis, sid, folder) {
  const cf = apis['SYNO.FileStation.CreateFolder'];
  if (!cf) return 'File Station on this NAS cannot create folders';
  const cut = folder.lastIndexOf('/');
  const r = await callApi(s.baseUrl, cf.path, {
    api: 'SYNO.FileStation.CreateFolder',
    version: String(Math.min(cf.maxVersion, 2)),
    method: 'create',
    folder_path: JSON.stringify([`/${folder.slice(0, cut)}`]),
    name: JSON.stringify([folder.slice(cut + 1)]),
    force_parent: 'true',
    _sid: sid,
  });
  return r.success ? null : errorText(FILE_ERRORS, r.error?.code);
}

/**
 * Check each folder with File Station and create the missing ones (shared
 * folders themselves can't be created this way). Returns
 * { created: [...], problems: [{ folder, why }], notChecked: reason|null }.
 * Accounts without File Station access can't look, so that's reported, not failed.
 */
async function ensureFolders(s, apis, sid, folders) {
  const out = { created: [], problems: [], notChecked: null };
  if (!folders.length) return out;
  const fs = apis['SYNO.FileStation.List'];
  if (!fs) return { ...out, notChecked: 'File Station is not available on this NAS' };
  for (const folder of folders) {
    const state = await folderState(s, fs, sid, folder);
    if (state === 'noaccess') return { ...out, notChecked: 'this account has no File Station access' };
    if (state === 'ok') continue;
    if (state === 'file') {
      out.problems.push({ folder, why: 'is a file, not a folder' });
    } else if (state !== 'missing') {
      out.problems.push({ folder, why: state });
    } else if (!folder.includes('/')) {
      out.problems.push({ folder, why: 'is not a shared folder. Create it in DSM under Control Panel → Shared Folder' });
    } else {
      const err = await createFolder(s, apis, sid, folder);
      if (err) out.problems.push({ folder, why: `does not exist, and creating it failed: ${err}` });
      else out.created.push(folder);
    }
  }
  return out;
}

/**
 * Check settings end to end without saving them: reach DSM, log in, confirm
 * the account can use Download Station, and look up each destination folder,
 * creating any that are missing. Returns { text, warning } where warning is
 * true if a folder is still unusable or couldn't be checked.
 */
export async function testConnection(raw) {
  const s = {
    baseUrl: normalizeBaseUrl(raw.baseUrl),
    username: String(raw.username || '').trim(),
    password: String(raw.password || ''),
  };
  checkConfigured(s);
  const folders = normalizeFolders(raw.folders);
  const apis = await queryApis(s.baseUrl);
  const sid = await login(s, apis);
  try {
    const info = apis['SYNO.DownloadStation.Info'];
    const r = await callApi(s.baseUrl, info?.path || 'DownloadStation/info.cgi', {
      api: 'SYNO.DownloadStation.Info',
      version: '1',
      method: 'getinfo',
      _sid: sid,
    });
    if (!r.success) {
      throw new DsmError(`Logged in, but Download Station refused: ${errorText({}, r.error?.code)}.`, {
        code: r.error?.code,
      });
    }
    const v = r.data?.version_string ? ` (Download Station ${r.data.version_string})` : '';
    const lines = [`Connected as ${s.username}${v}.`];
    const loc = apis['SYNO.DownloadStation2.Settings.Location'];
    if (loc) {
      const l = await callApi(s.baseUrl, loc.path, {
        api: 'SYNO.DownloadStation2.Settings.Location', version: '1', method: 'get', _sid: sid,
      });
      const def = l.success ? normalizeDestination(l.data?.default_destination) : '';
      lines.push(def
        ? `Account's default download folder in Download Station: ${def}.`
        : 'This account has no default download folder in Download Station yet. The first download will set it to the folder you send to.');
    }

    const { created, problems, notChecked } = await ensureFolders(s, apis, sid, folders);
    if (notChecked) {
      lines.push(`Couldn't check that the folders exist: ${notChecked}. Give the account File Station access to check them here.`);
    } else if (folders.length && !problems.length) {
      lines.push(`All ${folders.length} folder${folders.length === 1 ? '' : 's'} ready.`);
    }
    for (const f of created) lines.push(`Created "${f}".`);
    for (const p of problems) lines.push(`Warning: "${p.folder}" ${p.why}.`);
    return { text: lines.join('\n'), warning: problems.length > 0 || Boolean(notChecked) };
  } finally {
    await logout(s, apis, sid);
  }
}
