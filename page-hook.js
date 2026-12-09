/*
 * X Quick Save — page-hook.js (MAIN world, document_start)
 *
 * ⚠ MAINTENANCE NOTE: this file depends on the shape of X's *internal*
 * GraphQL API. It does not hard-code response paths — it walks the JSON
 * looking for `extended_entities.media[]` — but if X changes how media is
 * described, video saving (and the metadata fallback for quoted posts) will
 * stop working here first.
 *
 * What it does: observes (never modifies) responses from X's GraphQL
 * endpoints, extracts media metadata — highest-bitrate MP4 for videos/GIFs,
 * and tweet id / author / position for every media item — and posts it to the
 * isolated-world content script via window.postMessage.
 *
 * Rules: never alter a response, always read from a clone, swallow every
 * error, never delay the page.
 */
(() => {
  'use strict';

  const NS = 'xqs-7c1e';
  const MSG_MEDIA = NS + ':media';
  const MSG_HELLO = NS + ':hello';
  const BUFFER_LIMIT = 1000;

  // Replay buffer: content.js loads at document_idle, after the first API
  // responses have already arrived, so it asks for a dump with MSG_HELLO.
  const buffer = new Map();

  // Any x.com / api.x.com request: GraphQL today, but X also loads post data
  // through other endpoints. The MEDIA_HINT text check keeps this cheap.
  const API_RE = /^https:\/\/(?:[\w-]+\.)?x\.com\//;
  const SKIP_CT = /event-stream|image\/|video\/|audio\/|font|octet-stream|mpegurl/i;
  const THUMB_RE = /(?:ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\/([A-Za-z0-9_-]+)/;
  const PHOTO_RE = /pbs\.twimg\.com\/media\/([A-Za-z0-9_-]+)/;

  const isApi = (url) => {
    try { return API_RE.test(new URL(url, location.href).href); } catch { return false; }
  };

  // Depth-limited search for a `screen_name` under a user object.
  function findScreenName(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 8) return '';
    if (typeof node.screen_name === 'string') return node.screen_name;
    for (const k in node) {
      const v = findScreenName(node[k], depth + 1);
      if (v) return v;
    }
    return '';
  }

  function bestMp4(media) {
    const variants = media && media.video_info && media.video_info.variants;
    if (!Array.isArray(variants)) return '';
    let best = null;
    for (const v of variants) {
      if (!v || v.content_type !== 'video/mp4' || typeof v.url !== 'string') continue;
      if (!best || (v.bitrate || 0) > (best.bitrate || 0)) best = v;
    }
    return best ? best.url : '';
  }

  function collect(mediaList, tweetId, handle, out) {
    const total = mediaList.length;
    mediaList.forEach((m, i) => {
      if (!m || typeof m !== 'object') return;
      const base = { tweetId: tweetId || '', handle: handle || '', n: i + 1, total, mediaId: m.id_str || '' };
      const thumbUrl = m.media_url_https || m.media_url || '';
      if (m.type === 'photo') {
        const pm = PHOTO_RE.exec(thumbUrl);
        if (pm) out.push(['p:' + pm[1], base]);
      } else if (m.type === 'video' || m.type === 'animated_gif') {
        const entry = Object.assign({ videoUrl: bestMp4(m) }, base);
        const tm = THUMB_RE.exec(thumbUrl);
        if (tm) out.push(['v:' + tm[1], entry]);
        if (m.id_str) out.push(['v:' + m.id_str, entry]);
        if (tweetId) out.push(['tv:' + tweetId + ':' + (i + 1), entry]);
      }
    });
  }

  /*
   * Generic walker: any object carrying a media list is a post. Known shapes:
   *   - `media_entities2[]` / `media_entities[]` on a tweet result (2026 schema)
   *   - `legacy.extended_entities.media[]` on a tweet result (older schema)
   *   - `extended_entities.media[]` on a tweet legacy object
   * The tweet id comes from `legacy.id_str` / `rest_id` / `id_str`, the
   * author from the nearest `core` / `user` subtree's `screen_name`.
   */
  const firstArray = (...xs) => xs.find((x) => Array.isArray(x) && x.length) || null;

  function walk(node, depth, out) {
    if (!node || typeof node !== 'object' || depth > 80) return;
    if (Array.isArray(node)) {
      for (const v of node) walk(v, depth + 1, out);
      return;
    }
    const legacy = node.legacy && typeof node.legacy === 'object' ? node.legacy : null;
    const media = firstArray(
      node.media_entities2,
      node.media_entities,
      legacy && legacy.extended_entities && legacy.extended_entities.media,
      node.extended_entities && node.extended_entities.media
    );
    if (media) {
      const tweetId = (legacy && legacy.id_str) || node.rest_id || node.id_str || '';
      const handle = findScreenName(node.core) || findScreenName(node.user);
      collect(media, tweetId, handle, out);
    }
    for (const k in node) walk(node[k], depth + 1, out);
  }

  function publish(entries) {
    if (!entries.length) return;
    for (const [key, val] of entries) {
      const prev = buffer.get(key);
      // Merge so a later, less complete sighting never erases known fields.
      const merged = Object.assign({}, prev);
      for (const k in val) if (val[k]) merged[k] = val[k];
      buffer.delete(key);
      buffer.set(key, merged);
      if (buffer.size > BUFFER_LIMIT) buffer.delete(buffer.keys().next().value);
    }
    window.postMessage({ type: MSG_MEDIA, entries: entries.map(([k]) => [k, buffer.get(k)]) }, location.origin);
  }

  function handleJson(json) {
    try {
      const out = [];
      walk(json, 0, out);
      publish(out);
    } catch { /* never throw into the page */ }
  }

  // Cheap pre-filter so we only parse text that can contain media.
  const MEDIA_HINT = /video_info|media_url_https/;

  /*
   * Decode the body of a JS double-quoted string literal. JSON.parse handles
   * most escapes; JS-only ones (\xHH, \u{...}, \', \0, \v, line continuation)
   * are rewritten first.
   */
  function decodeJsString(body) {
    const fixed = body.replace(/\\(?:x([0-9a-fA-F]{2})|u\{([0-9a-fA-F]+)\}|(\r\n|[\s\S]))/g, (m, hex, cp, c) => {
      if (hex) return '\\u00' + hex;
      if (cp) return JSON.stringify(String.fromCodePoint(parseInt(cp, 16))).slice(1, -1);
      if (c === "'") return "'";
      if (c === '0') return '\\u0000';
      if (c === 'v') return '\\u000b';
      if (c === '\n' || c === '\r' || c === '\r\n' || c === ' ' || c === ' ') return '';
      return m;
    });
    return JSON.parse('"' + fixed + '"');
  }

  /*
   * Find media in arbitrary text: a JSON document, newline-delimited JSON, or
   * JavaScript (X's server-rendered pages embed the GraphQL response as a JSON
   * string inside a serialized script — `value:"{\"data\":...}"`).
   */
  function scanText(text) {
    try {
      if (typeof text !== 'string' || !MEDIA_HINT.test(text)) return;
      const t = text.trim();
      if (t[0] === '{' || t[0] === '[') {
        try { handleJson(JSON.parse(t)); return; } catch { /* not plain JSON */ }
      }
      // String literals whose content is a JSON object/array.
      const LIT = /"(\{(?:[^"\\]|\\[\s\S])*\}|\[(?:[^"\\]|\\[\s\S])*\])"/g;
      let m;
      while ((m = LIT.exec(text))) {
        if (!MEDIA_HINT.test(m[1])) continue;
        try { handleJson(JSON.parse(decodeJsString(m[1]))); } catch { /* ignore */ }
      }
      // Newline-delimited JSON.
      if (t.includes('\n')) {
        for (const line of t.split('\n')) {
          const l = line.trim();
          if ((l[0] === '{' || l[0] === '[') && MEDIA_HINT.test(l)) {
            try { handleJson(JSON.parse(l)); } catch { /* ignore */ }
          }
        }
      }
    } catch { /* never throw into the page */ }
  }

  // --- server-rendered data in inline <script> tags ------------------------
  // X streams the first page's data into inline scripts that remove
  // themselves after running; the observer still gets the node and its text.
  try {
    const seen = new WeakSet();
    const scanScript = (s) => {
      if (seen.has(s) || s.src) return;
      seen.add(s);
      const text = s.textContent;
      if (text && text.length > 200) scanText(text);
    };
    new MutationObserver((muts) => {
      try {
        for (const mu of muts) for (const n of mu.addedNodes) if (n.nodeName === 'SCRIPT') scanScript(n);
      } catch { /* ignore */ }
    }).observe(document, { childList: true, subtree: true });
    const sweep = () => { try { for (const s of document.scripts) scanScript(s); } catch { /* ignore */ } };
    sweep();
    document.addEventListener('DOMContentLoaded', sweep, { once: true });
  } catch { /* ignore */ }

  // --- fetch ---------------------------------------------------------------
  try {
    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function (...args) {
        const p = origFetch.apply(this, args);
        try {
          const input = args[0];
          const url = typeof input === 'string' ? input : (input && input.url) || String(input);
          if (isApi(url)) {
            // Side branch only: the promise returned to the page is untouched.
            p.then((res) => {
              try {
                const ct = res.headers.get('content-type') || '';
                if (res.ok && !SKIP_CT.test(ct)) res.clone().text().then(scanText, () => {});
              } catch { /* ignore */ }
            }, () => {});
          }
        } catch { /* ignore */ }
        return p;
      };
    }
  } catch { /* ignore */ }

  // --- XMLHttpRequest ------------------------------------------------------
  try {
    const XHR = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (XHR) {
      const origOpen = XHR.open;
      const origSend = XHR.send;
      XHR.open = function (method, url, ...rest) {
        try { this.__xqsUrl = String(url); } catch { /* ignore */ }
        return origOpen.call(this, method, url, ...rest);
      };
      XHR.send = function (...args) {
        try {
          if (this.__xqsUrl && isApi(this.__xqsUrl)) {
            this.addEventListener('load', () => {
              try {
                if (this.responseType === 'json') handleJson(this.response);
                else if (this.responseType === '' || this.responseType === 'text') scanText(this.responseText);
              } catch { /* ignore */ }
            });
          }
        } catch { /* ignore */ }
        return origSend.apply(this, args);
      };
    }
  } catch { /* ignore */ }

  // --- replay on request from the content script ---------------------------
  window.addEventListener('message', (e) => {
    try {
      if (e.source !== window || !e.data || e.data.type !== MSG_HELLO) return;
      if (buffer.size) window.postMessage({ type: MSG_MEDIA, entries: Array.from(buffer) }, location.origin);
    } catch { /* ignore */ }
  });
})();
