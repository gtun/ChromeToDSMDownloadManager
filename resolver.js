// Resolve a link the way Chrome would when you click it: with your cookies and
// logins, following every redirect. We start a real Chrome download, read the
// final URL once the server has answered, then cancel it and remove it from the
// downloads list. Useful for sites whose download links redirect to
// a short-lived signed URL that Download Station can fetch without a login.

export class ResolveError extends Error {
  constructor(message, reason) {
    super(message);
    this.name = 'ResolveError';
    this.reason = reason; // Chrome's DownloadInterruptReason, or 'TIMEOUT'
  }
}

const pending = new Map(); // downloadId -> { resolve, reject, timer }
const early = new Map(); // events for ids we haven't been told about yet
const ownUrls = new Map(); // url -> number of resolves in flight for it
let inFlight = 0;

const REASON_TEXT = {
  SERVER_UNAUTHORIZED: 'the site wants you to log in',
  SERVER_FORBIDDEN: 'the site refused access (are you logged in?)',
  SERVER_BAD_CONTENT: 'the site returned no file',
  SERVER_NO_RANGE: 'the site rejected the request',
  SERVER_FAILED: 'the site returned an error',
  SERVER_CERT_PROBLEM: "the site's certificate is invalid",
  NETWORK_FAILED: 'network error',
  NETWORK_TIMEOUT: 'network timeout',
  NETWORK_DISCONNECTED: 'network disconnected',
  NETWORK_SERVER_DOWN: 'the site is down',
  NETWORK_INVALID_REQUEST: 'invalid request',
  TIMEOUT: 'the site took too long to respond',
};

/**
 * Must be called synchronously at service-worker start so events are never missed.
 * `onOtherDownload(item)` is called for every download the resolver didn't start
 * (i.e. the user's own downloads), once Chrome knows its final URL.
 */
export function initResolver(onOtherDownload = () => {}) {
  // Fires after the response headers arrive (redirects done) and before any
  // "Save as" prompt. Not returning true and not calling suggest() lets
  // downloads we don't touch continue normally.
  chrome.downloads.onDeterminingFilename.addListener((item) => {
    if (pending.has(item.id) || ownUrls.has(item.url)) {
      settle(item.id, { finalUrl: item.finalUrl || item.url, filename: item.filename });
    } else {
      onOtherDownload(item);
    }
  });
  chrome.downloads.onChanged.addListener((delta) => {
    if (delta.error?.current) {
      settle(delta.id, { error: delta.error.current });
    } else if (delta.state?.current === 'complete' && (pending.has(delta.id) || inFlight > 0)) {
      // Tiny file that finished before we could cancel it.
      chrome.downloads.search({ id: delta.id }).then(([it]) => {
        if (it) settle(delta.id, { finalUrl: it.finalUrl || it.url, filename: it.filename });
      });
    }
  });
}

function settle(id, result) {
  const p = pending.get(id);
  if (p) {
    pending.delete(id);
    clearTimeout(p.timer);
    discardDownload(id);
    deliver(result, p);
  } else if (inFlight > 0 && !early.has(id)) {
    early.set(id, result);
    setTimeout(() => early.delete(id), 60_000);
  }
}

function deliver(result, { resolve, reject }) {
  if (result.error) {
    reject(new ResolveError(REASON_TEXT[result.error] || result.error, result.error));
  } else {
    resolve({ finalUrl: result.finalUrl, filename: baseName(result.filename) });
  }
}

/** Cancel (or delete, if already finished) a Chrome download and erase it from the list. */
export async function discardDownload(id) {
  try {
    const [item] = await chrome.downloads.search({ id });
    if (item?.state === 'in_progress') await chrome.downloads.cancel(id);
    else if (item?.state === 'complete' && item.exists) await chrome.downloads.removeFile(id);
    await chrome.downloads.erase({ id });
  } catch {
    // Already gone, or the user removed it. Nothing to do.
  }
}

export function baseName(path) {
  return path ? String(path).split(/[\\/]/).pop() : '';
}

/**
 * Resolve `url` inside Chrome. Resolves { finalUrl, filename }.
 * Rejects with ResolveError when the site answers with an error or times out.
 */
export async function resolveInBrowser(url, { timeoutMs = 30_000 } = {}) {
  inFlight++;
  ownUrls.set(url, (ownUrls.get(url) || 0) + 1);
  try {
    const id = await chrome.downloads.download({ url, saveAs: false, conflictAction: 'uniquify' });
    return await new Promise((resolve, reject) => {
      const handlers = { resolve, reject };
      if (early.has(id)) {
        const result = early.get(id);
        early.delete(id);
        discardDownload(id);
        deliver(result, handlers);
        return;
      }
      handlers.timer = setTimeout(() => {
        pending.delete(id);
        discardDownload(id);
        reject(new ResolveError(REASON_TEXT.TIMEOUT, 'TIMEOUT'));
      }, timeoutMs);
      pending.set(id, handlers);
    });
  } finally {
    inFlight--;
    const n = ownUrls.get(url) - 1;
    if (n > 0) ownUrls.set(url, n);
    else ownUrls.delete(url);
  }
}
