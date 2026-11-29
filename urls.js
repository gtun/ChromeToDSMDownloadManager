// Finding downloadable URLs in a link, media source or selected text.

const URL_RE = /(?<![\w:/.+-])(?:https?:\/\/|ftps?:\/\/|ed2k:\/\/|magnet:\?)[^\s<>"'`]+/gi;
const TRAILING_PUNCT = /[.,;:!?)\]}>'"]+$/;

/**
 * Return the unique downloadable URLs in `text`, in order.
 * Trailing punctuation is trimmed unless it closes a bracket opened inside the URL.
 */
export function extractUrls(text) {
  const found = [];
  for (const match of String(text || '').matchAll(URL_RE)) {
    let url = match[0];
    while (TRAILING_PUNCT.test(url)) {
      const last = url.at(-1);
      const open = { ')': '(', ']': '[', '}': '{' }[last];
      if (open && count(url, open) >= count(url, last)) break;
      url = url.slice(0, -1);
    }
    if (url.length > 'magnet:?'.length && !found.includes(url)) found.push(url);
  }
  return found;
}

/** True if a link/media URL can be handed to Download Station as-is. */
export function isDownloadableUrl(url) {
  return /^(?:https?|ftps?|ed2k):\/\/\S+$|^magnet:\?\S+$/i.test(String(url || ''));
}

function count(s, ch) {
  return s.split(ch).length - 1;
}
