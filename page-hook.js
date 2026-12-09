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

  const API_RE = /^https:\/\/(?:[\w-]+\.)?x\.com\/(?:i\/api\/)?graphql\//;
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
   * Generic walker: any object carrying `extended_entities.media[]` (tweet
   * legacy objects) or `legacy.extended_entities.media[]` (tweet results) is a
   * post. The tweet id comes from `legacy.id_str` / `rest_id` / `id_str`, the
   * author from the nearest `core` / `user` subtree's `screen_name`.
   */
  function walk(node, depth, out) {
    if (!node || typeof node !== 'object' || depth > 80) return;
    if (Array.isArray(node)) {
      for (const v of node) walk(v, depth + 1, out);
      return;
    }
    const legacy = node.legacy && typeof node.legacy === 'object' ? node.legacy : null;
    const direct = node.extended_entities && node.extended_entities.media;
    const viaLegacy = legacy && legacy.extended_entities && legacy.extended_entities.media;
    const media = Array.isArray(viaLegacy) ? viaLegacy : Array.isArray(direct) ? direct : null;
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
                if (res.ok && ct.includes('json')) res.clone().json().then(handleJson, () => {});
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
                else if (this.responseType === '' || this.responseType === 'text') {
                  const text = this.responseText;
                  if (text && (text[0] === '{' || text[0] === '[')) handleJson(JSON.parse(text));
                }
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
