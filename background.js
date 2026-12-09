/*
 * X Quick Save — background service worker.
 * Save pipeline, duplicate detection, saved-history bookkeeping, options page.
 *
 * MV3 workers are killed when idle, so nothing important lives only in memory:
 *  - chrome.storage.local  "history": { [relPath]: { t, id, file } }   (saved files)
 *  - chrome.storage.session "pending": { [downloadId]: { key, tabId, folderName } }
 */
'use strict';

const HISTORY_KEY = 'history';
const PENDING_KEY = 'pending';
const HISTORY_LIMIT = 10000;
const ALLOWED_HOSTS = new Set(['pbs.twimg.com', 'video.twimg.com']);

// ---------------------------------------------------------------------------
// Options page entry points
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') chrome.runtime.openOptionsPage();
});
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());

// ---------------------------------------------------------------------------
// Helpers

/** Same rules as content.js / options.js: a single safe path segment. */
function sanitizeSegment(input) {
  let s = String(input == null ? '' : input)
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '');
  s = Array.from(s).slice(0, 100).join('').replace(/[\s.]+$/g, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(s)) s = '_' + s;
  return s;
}

function cleanRelPath(relPath) {
  const parts = String(relPath || '').split('/').map(sanitizeSegment);
  if (parts.length !== 3 || parts.some((p) => !p)) return '';
  return parts.join('/');
}

function validUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && ALLOWED_HOSTS.has(u.hostname) ? u.href : '';
  } catch {
    return '';
  }
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\\-]/g, '\\$&');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const basename = (p) => String(p || '').split(/[\\/]/).pop();

/* Serialize every read-modify-write of history/pending so concurrent saves
 * and download events never clobber each other. */
let chain = Promise.resolve();
function locked(fn) {
  const p = chain.then(fn, fn);
  chain = p.catch(() => {});
  return p;
}

async function getHistory() {
  return (await chrome.storage.local.get(HISTORY_KEY))[HISTORY_KEY] || {};
}
async function setHistory(h) {
  const keys = Object.keys(h);
  if (keys.length > HISTORY_LIMIT) {
    keys.sort((a, b) => (h[a].t || 0) - (h[b].t || 0));
    for (const k of keys.slice(0, keys.length - HISTORY_LIMIT)) delete h[k];
  }
  await chrome.storage.local.set({ [HISTORY_KEY]: h });
}
async function getPending() {
  return (await chrome.storage.session.get(PENDING_KEY))[PENDING_KEY] || {};
}
async function setPending(p) {
  await chrome.storage.session.set({ [PENDING_KEY]: p });
}

function notifyTab(tabId, msg) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  chrome.tabs.sendMessage(tabId, msg).catch(() => {});
}

/*
 * Does the previously saved file still exist on disk?
 * downloads.search() only *triggers* Chrome's existence check and returns
 * before it finishes, so: query once to kick it off, wait briefly, re-query
 * with `exists: true`. (Chrome re-checks a given file at most every 10 s.)
 */
async function fileStillExists(rec, relPath) {
  const regex = rec.file
    ? '^' + escapeRe(rec.file) + '$'
    : relPath.split('/').map(escapeRe).join('[\\\\/]') + '$';
  try {
    await chrome.downloads.search({ filenameRegex: regex, limit: 1 });
    await sleep(350);
    const items = await chrome.downloads.search({ filenameRegex: regex, exists: true, state: 'complete', limit: 1 });
    return items.length > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Save pipeline

async function handleSave(msg, sender) {
  const folderName = String(msg.folderName || '');
  const url = validUrl(msg.url);
  if (!url) return { status: 'error', message: 'Unsupported media URL' };
  const relPath = cleanRelPath(msg.relPath);
  if (!relPath) return { status: 'error', message: 'Invalid file path' };

  return locked(async () => {
    const history = await getHistory();
    const rec = history[relPath];
    if (rec) {
      if (await fileStillExists(rec, relPath)) {
        return { status: 'skipped', message: `Already saved in ${folderName}` };
      }
      delete history[relPath]; // user deleted the file → allow saving again
      await setHistory(history);
    }

    const pending = await getPending();
    if (Object.values(pending).some((p) => p.key === relPath)) {
      return { status: 'skipped', message: `Already saving to ${folderName}` };
    }

    // Direct download of the original URL: bytes are identical to the source.
    const id = await chrome.downloads.download({
      url,
      filename: relPath,
      saveAs: false,
      conflictAction: 'uniquify'
    });
    pending[id] = { key: relPath, tabId: sender.tab ? sender.tab.id : -1, folderName };
    await setPending(pending);
    return { status: 'saved', message: 'started', downloadId: id };
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return undefined;
  if (msg.type === 'openOptions') {
    chrome.runtime.openOptionsPage();
    return undefined;
  }
  if (msg.type === 'save') {
    handleSave(msg, sender).then(sendResponse, (err) =>
      sendResponse({ status: 'error', message: String((err && err.message) || err) })
    );
    return true; // async response
  }
  return undefined;
});

// ---------------------------------------------------------------------------
// Completion tracking. Runs under the same lock as handleSave, so a download
// that finishes very fast still finds its "pending" record.
chrome.downloads.onChanged.addListener((delta) => {
  if (delta.exists && delta.exists.current === false) {
    locked(async () => {
      const history = await getHistory();
      const key = Object.keys(history).find((k) => history[k].id === delta.id);
      if (key) {
        delete history[key];
        await setHistory(history);
      }
    });
  }

  const state = delta.state && delta.state.current;
  if (state !== 'complete' && state !== 'interrupted') return;

  locked(async () => {
    const pending = await getPending();
    const p = pending[delta.id];
    if (!p) return; // not one of ours
    delete pending[delta.id];
    await setPending(pending);

    if (state === 'complete') {
      let file = '';
      try {
        const [item] = await chrome.downloads.search({ id: delta.id });
        file = (item && item.filename) || '';
      } catch { /* ignore */ }
      const history = await getHistory();
      history[p.key] = { t: Date.now(), id: delta.id, file };
      await setHistory(history);
      notifyTab(p.tabId, { type: 'saveResult', status: 'saved', folderName: p.folderName, file: basename(file) });
    } else {
      const reason = (delta.error && delta.error.current) || 'download interrupted';
      notifyTab(p.tabId, { type: 'saveResult', status: 'error', folderName: p.folderName, message: reason });
    }
  });
});
