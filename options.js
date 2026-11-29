import {
  clearSession,
  DsmError,
  loadSettings,
  normalizeBaseUrl,
  normalizeDestination,
  normalizeFolders,
  originPattern,
  testConnection,
} from './dsm.js';

const form = document.getElementById('form');
const statusEl = document.getElementById('status');
const fields = ['baseUrl', 'username', 'password'];
const buttons = [document.getElementById('save'), document.getElementById('test')];
const foldersEl = document.getElementById('folders');
const rowTemplate = document.getElementById('folderRow');

function showStatus(text, kind = '') {
  statusEl.textContent = text;
  statusEl.className = kind;
}

function addFolderRow(path = '', isDefault = false) {
  const row = rowTemplate.content.firstElementChild.cloneNode(true);
  row.querySelector('.path').value = path;
  row.querySelector('input[type=radio]').checked = isDefault;
  row.querySelector('.remove').addEventListener('click', () => {
    const wasDefault = row.querySelector('input[type=radio]').checked;
    row.remove();
    if (wasDefault) foldersEl.querySelector('input[type=radio]')?.click();
    if (!foldersEl.children.length) addFolderRow('', true);
  });
  foldersEl.append(row);
  return row;
}

function renderFolders(folders, defaultFolder) {
  foldersEl.replaceChildren();
  if (!folders.length) addFolderRow('', true);
  for (const f of folders) addFolderRow(f, f === defaultFolder);
}

/** { folders, defaultFolder } from the rows: normalised, no blanks or duplicates. */
function readFolders() {
  const rows = [...foldersEl.children];
  const folders = normalizeFolders(rows.map((r) => r.querySelector('.path').value));
  const checked = rows.find((r) => r.querySelector('input[type=radio]').checked);
  let defaultFolder = checked ? normalizeDestination(checked.querySelector('.path').value) : '';
  if (!folders.includes(defaultFolder)) defaultFolder = folders[0] || '';
  return { folders, defaultFolder };
}

function readForm() {
  return {
    ...Object.fromEntries(fields.map((f) => [f, form.elements[f].value])),
    ...readFolders(),
    resolveInBrowser: form.elements.resolveInBrowser.checked,
  };
}

function busy(on) {
  for (const b of buttons) b.disabled = on;
}

/**
 * Ask Chrome for access to the DSM host. Must be called synchronously from the
 * click/submit handler (before any await) so it counts as a user gesture.
 * Resolves to the normalised base URL, or throws.
 */
function requestHostAccess(rawUrl) {
  const baseUrl = normalizeBaseUrl(rawUrl);
  return chrome.permissions.request({ origins: [originPattern(baseUrl)] }).then((granted) => {
    if (!granted) {
      throw new DsmError(`Chrome access to ${new URL(baseUrl).hostname} was not granted, so the extension can't reach DSM.`);
    }
    return baseUrl;
  });
}

async function init() {
  const s = await loadSettings();
  for (const f of fields) form.elements[f].value = s[f] ?? '';
  renderFolders(s.folders, s.defaultFolder);
  form.elements.resolveInBrowser.checked = s.resolveInBrowser;
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const raw = readForm();
  busy(true);
  try {
    const baseUrl = await requestHostAccess(raw.baseUrl);
    const settings = {
      baseUrl,
      username: raw.username.trim(),
      password: raw.password,
      folders: raw.folders,
      defaultFolder: raw.defaultFolder,
      resolveInBrowser: raw.resolveInBrowser,
    };
    await chrome.storage.local.set(settings);
    await chrome.storage.local.remove('destination'); // pre-1.4 single-folder setting
    await clearSession();
    form.elements.baseUrl.value = settings.baseUrl;
    renderFolders(settings.folders, settings.defaultFolder);
    const missing = !settings.username || !settings.password;
    showStatus(missing ? 'Saved. Add a username and password before sending downloads.' : 'Saved.', missing ? 'err' : 'ok');
  } catch (err) {
    showStatus(err.message, 'err');
  } finally {
    busy(false);
  }
});

document.getElementById('test').addEventListener('click', async () => {
  const raw = readForm();
  busy(true);
  showStatus('Testing…');
  try {
    await requestHostAccess(raw.baseUrl);
    const { text, warning } = await testConnection(raw);
    showStatus(`${text}\nRemember to save if you changed anything.`, warning ? 'warn' : 'ok');
  } catch (err) {
    showStatus(err.message, 'err');
  } finally {
    busy(false);
  }
});

document.getElementById('addFolder').addEventListener('click', () => {
  addFolderRow().querySelector('.path').focus();
});

document.getElementById('togglePw').addEventListener('click', (e) => {
  const pw = form.elements.password;
  const show = pw.type === 'password';
  pw.type = show ? 'text' : 'password';
  e.currentTarget.textContent = show ? 'Hide' : 'Show';
  e.currentTarget.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
});

init().catch((err) => showStatus(err.message, 'err'));
