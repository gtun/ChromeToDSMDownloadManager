// "Capture next download": for sites whose download buttons have no URL until
// clicked (the page asks its API for a signed link, then starts a download).
// Arm capture, click the site's button, and the Chrome download it starts is
// cancelled and its final URL handed to Download Station instead.

import { baseName, discardDownload } from './resolver.js';
import { isDownloadableUrl } from './urls.js';

export const CAPTURE_SECONDS = 60;
const KEY = 'captureUntil';
const FOLDER_KEY = 'captureFolder';
const ALARM = 'capture-expire';
const IDLE_TITLE = 'Send next download to Download Station';

export async function isArmed() {
  const { [KEY]: until } = await chrome.storage.session.get(KEY);
  return typeof until === 'number' && Date.now() < until;
}

/** Arm capture. `folder` is where the captured download goes (undefined = the default folder). */
export async function armCapture(folder) {
  const until = Date.now() + CAPTURE_SECONDS * 1000;
  await chrome.storage.session.set({ [KEY]: until, [FOLDER_KEY]: folder ?? null });
  await chrome.alarms.create(ALARM, { when: until });
  await chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
  await chrome.action.setBadgeText({ text: 'REC' });
  const where = folder ? ` (to ${folder})` : '';
  await chrome.action.setTitle({ title: `Waiting for a download to send to Download Station${where}. Click to cancel.` });
}

export async function disarmCapture() {
  await chrome.storage.session.remove([KEY, FOLDER_KEY]);
  await chrome.alarms.clear(ALARM);
  await chrome.action.setBadgeText({ text: '' });
  await chrome.action.setTitle({ title: IDLE_TITLE });
}

/** Call from chrome.alarms.onAlarm. Returns true if it was our expiry alarm. */
export async function handleAlarm(alarm) {
  if (alarm.name !== ALARM) return false;
  await disarmCapture();
  return true;
}

let queue = Promise.resolve();

/**
 * Offer a download the user just started. If capture is armed, disarm (one shot),
 * cancel the Chrome download and return { uri, label, folder }. Returns { error } for a
 * download that can't be sent (left running in Chrome), or null if not armed.
 * Calls are serialised so two simultaneous downloads can't both be captured.
 */
export function offerDownload(item) {
  const result = queue.then(() => take(item));
  queue = result.catch(() => {});
  return result;
}

async function take(item) {
  if (!(await isArmed())) return null;
  const { [FOLDER_KEY]: folder } = await chrome.storage.session.get(FOLDER_KEY);
  await disarmCapture();
  const uri = item.finalUrl || item.url;
  const label = baseName(item.filename) || uri;
  if (!isDownloadableUrl(uri)) {
    return {
      label,
      error: "The page built this file itself (blob:/data: URL), so there's no address the NAS can fetch. It's downloading in Chrome instead.",
    };
  }
  await discardDownload(item.id);
  return folder ? { uri, label, folder } : { uri, label };
}
