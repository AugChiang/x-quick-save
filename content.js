/*
 * X Quick Save — content script (ISOLATED world).
 * Long-press detection, media target resolution, metadata parsing,
 * radial menu and toasts.
 */
(() => {
  'use strict';

  // All X-specific DOM knowledge lives here. Update these when X changes markup.
  const SELECTORS = {
    article: 'article[data-testid="tweet"], article[role="article"], article',
    statusLink: 'a[href*="/status/"]',
    mediaLink: 'a[href*="/photo/"], a[href*="/video/"]',
    // A quoted post is a clickable div inside the outer article.
    quoteContainer: '[data-testid="quoteTweet"], div[role="link"]',
    userName: '[data-testid="User-Name"]',
    photo: 'img[src*="pbs.twimg.com/media/"]',
    video: 'video',
    mediaAny: 'img[src*="pbs.twimg.com/media/"], video',
    mediaContainer: '[data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="videoComponent"]',
    sensitiveWarning: '[data-testid="sensitiveMediaWarning"]',
    modal: '[aria-modal="true"], [role="dialog"]'
  };

  const NS = 'xqs-7c1e';
  const MSG_MEDIA = NS + ':media';
  const MSG_HELLO = NS + ':hello';

  const LONG_PRESS_MS = 400;
  const MOVE_TOLERANCE = 8;
  const R_OUTER = 110;
  const R_INNER = 32;
  const EDGE_MARGIN = 8;
  const TOAST_MS = 2500;
  const PALETTE = ['#1d9bf0', '#f91880', '#00ba7c', '#ffd400', '#7856ff', '#ff7a00', '#f4212e', '#71767b'];

  // ---------------------------------------------------------------------------
  // Settings
  let settings = { rootFolder: 'X Saves', folders: [] };
  const loadSettings = () =>
    chrome.storage.sync.get({ rootFolder: 'X Saves', folders: [] }).then((s) => { settings = s; }, () => {});
  loadSettings();
  chrome.storage.onChanged.addListener((changes, area) => { if (area === 'sync') loadSettings(); });

  // ---------------------------------------------------------------------------
  // Media metadata from page-hook.js (bounded LRU)
  const MEDIA_LIMIT = 500;
  const mediaCache = new Map();
  const cacheGet = (k) => {
    if (!mediaCache.has(k)) return null;
    const v = mediaCache.get(k);
    mediaCache.delete(k);
    mediaCache.set(k, v);
    return v;
  };
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.type !== MSG_MEDIA || !Array.isArray(e.data.entries)) return;
    for (const pair of e.data.entries) {
      if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !pair[1] || typeof pair[1] !== 'object') continue;
      mediaCache.delete(pair[0]);
      mediaCache.set(pair[0], pair[1]);
      if (mediaCache.size > MEDIA_LIMIT) mediaCache.delete(mediaCache.keys().next().value);
    }
  });
  window.postMessage({ type: MSG_HELLO }, location.origin);

  // ---------------------------------------------------------------------------
  // Utilities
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
  const safeClosest = (el, sel) => { try { return el && el.closest ? el.closest(sel) : null; } catch { return null; } };
  const THUMB_RE = /(?:ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\/([A-Za-z0-9_-]+)/;
  const STATUS_RE = /\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/;
  const POS_RE = /\/(?:photo|video)\/(\d+)/;

  // ---------------------------------------------------------------------------
  // Target resolution

  /** Classify an element as photo / gif / video, or null. */
  function classify(el) {
    if (!el || !el.tagName) return null;
    if (el.tagName === 'IMG' && /pbs\.twimg\.com\/media\//.test(el.currentSrc || el.src || '')) return { el, kind: 'image' };
    if (el.tagName === 'VIDEO') {
      const poster = el.getAttribute('poster') || '';
      if (poster.includes('tweet_video_thumb')) return { el, kind: 'gif' };
      const src = el.currentSrc || el.src || '';
      if (/ext_tw_video_thumb|amplify_video_thumb/.test(poster) || src.startsWith('blob:') || safeClosest(el, 'article')) {
        return { el, kind: 'video' };
      }
    }
    return null;
  }

  const contains = (rect, x, y) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;

  /*
   * X stacks overlay divs over its media, so the event target is rarely the
   * <img>/<video>. Try (1) the composed path, (2) the hit-test stack at the
   * point, then (3) search inside the nearest few ancestors for a media
   * element whose box contains the point.
   */
  function resolveTarget(e) {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    for (const n of path) { const c = classify(n); if (c) return c; }
    let stack = [];
    try { stack = document.elementsFromPoint(e.clientX, e.clientY); } catch { /* ignore */ }
    for (const n of stack) { const c = classify(n); if (c) return c; }
    let node = e.target instanceof Element ? e.target : null;
    for (let i = 0; node && i < 8 && node.tagName !== 'ARTICLE' && node !== document.body; i++, node = node.parentElement) {
      for (const m of node.querySelectorAll(SELECTORS.mediaAny)) {
        const c = classify(m);
        if (c && contains(m.getBoundingClientRect(), e.clientX, e.clientY)) return c;
      }
    }
    return null;
  }

  const isBlurred = (style) => /blur\(/.test(style.filter || '') || /blur\(/.test(style.backdropFilter || '');

  /** True if the media sits behind X's sensitive-content overlay. */
  function isBehindSensitiveOverlay(mediaEl, x, y) {
    try {
      const container = safeClosest(mediaEl, SELECTORS.mediaContainer) || mediaEl.parentElement;
      if (container && container.parentElement && container.parentElement.querySelector(SELECTORS.sensitiveWarning)) return true;
      for (const n of document.elementsFromPoint(x, y)) {
        if (n === mediaEl) break;
        if (isBlurred(getComputedStyle(n))) return true;
      }
      for (let n = mediaEl, i = 0; n && i < 10 && n.tagName !== 'ARTICLE'; n = n.parentElement, i++) {
        if (isBlurred(getComputedStyle(n))) return true;
      }
    } catch { /* ignore */ }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Metadata: author, tweet id, position

  /*
   * Quoted posts: media inside the quote card belongs to the *quoted* author.
   * The card is a nested clickable container inside the outer article; it is
   * a quote (not e.g. a link card) when it has its own author line or <time>.
   */
  function findQuoteContainer(mediaEl, article) {
    let q = safeClosest(mediaEl, SELECTORS.quoteContainer);
    while (q && article.contains(q) && q !== article) {
      if (q.querySelector(SELECTORS.userName) || q.querySelector('time')) return q;
      q = safeClosest(q.parentElement, SELECTORS.quoteContainer);
    }
    return null;
  }

  function permalinkIn(scope, excludeScope) {
    const links = Array.from(scope.querySelectorAll(SELECTORS.statusLink)).filter(
      (a) => !(excludeScope && excludeScope.contains(a))
    );
    // The post's own permalink is the one wrapping its timestamp.
    const withTime = links.find((a) => a.querySelector('time'));
    for (const a of withTime ? [withTime] : []) {
      const m = STATUS_RE.exec(a.getAttribute('href') || '');
      if (m) return { handle: m[1], tweetId: m[2] };
    }
    return null;
  }

  function handleFromUserName(scope) {
    const un = scope.querySelector(SELECTORS.userName);
    const m = un && /@([A-Za-z0-9_]{1,15})/.exec(un.textContent || '');
    return m ? m[1] : '';
  }

  /** Media elements belonging to `scope`, excluding any nested quote. */
  function mediaInScope(scope, quote) {
    return Array.from(scope.querySelectorAll(SELECTORS.mediaAny)).filter(
      (m) => classify(m) && !(quote && quote.contains(m))
    );
  }

  /**
   * Returns { handle, tweetId, n, total }. Sources, in order of trust:
   * photo-viewer URL → DOM permalink → GraphQL metadata (meta).
   */
  function resolveMeta(mediaEl, meta) {
    const out = { handle: '', tweetId: '', n: 0, total: 0 };
    const posLink = safeClosest(mediaEl, SELECTORS.mediaLink);
    const posMatch = posLink && POS_RE.exec(posLink.getAttribute('href') || '');
    if (posMatch) out.n = +posMatch[1];

    // Photo / video viewer: /{handle}/status/{id}/photo/{n}
    const viewer = safeClosest(mediaEl, SELECTORS.modal);
    const loc = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)\/(?:photo|video)\/(\d+)/.exec(location.pathname);
    if (viewer && loc && !safeClosest(mediaEl, SELECTORS.article)) {
      out.handle = loc[1];
      out.tweetId = loc[2];
      out.n = out.n || +loc[3];
    } else {
      const article = safeClosest(mediaEl, SELECTORS.article);
      if (article) {
        const quote = findQuoteContainer(mediaEl, article);
        const scope = quote || article;
        const pl = quote ? permalinkIn(quote, null) : permalinkIn(article, outerQuote(article));
        if (pl) Object.assign(out, pl);
        else if (quote) out.handle = handleFromUserName(quote);
        const siblings = mediaInScope(scope, quote ? null : outerQuote(article));
        out.total = new Set(siblings.map((m) => (safeClosest(m, SELECTORS.mediaLink) || m))).size;
        if (!out.n) {
          const i = siblings.indexOf(mediaEl);
          if (i >= 0) out.n = i + 1;
        }
        // Quoted posts usually expose no permalink: trust GraphQL data there.
        if (quote && meta && meta.tweetId) {
          out.tweetId = meta.tweetId;
          out.handle = meta.handle || out.handle;
          if (!posMatch && meta.n) out.n = meta.n;
        }
      }
    }
    if (meta) {
      if (!out.tweetId && meta.tweetId) { out.tweetId = meta.tweetId; out.handle = meta.handle || out.handle; }
      if (!out.n && meta.n) out.n = meta.n;
      if (!out.total && meta.total) out.total = meta.total;
    }
    out.n = out.n || 1;
    return out;
  }

  /** The quote card of an outer article (if any), used to exclude its contents. */
  function outerQuote(article) {
    for (const q of article.querySelectorAll(SELECTORS.quoteContainer)) {
      if (q.querySelector(SELECTORS.userName) || q.querySelector('time')) return q;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Full-quality URL resolution

  function resolveMedia(target) {
    const el = target.el;
    if (target.kind === 'image') {
      const src = el.currentSrc || el.src;
      const m = /pbs\.twimg\.com\/media\/([A-Za-z0-9_-]+)(?:\.([a-z0-9]+))?/i.exec(src);
      if (!m) return { error: 'Unrecognised image URL' };
      let fmt = '';
      try { fmt = new URL(src).searchParams.get('format') || ''; } catch { /* ignore */ }
      fmt = (fmt || m[2] || 'jpg').toLowerCase();
      if (fmt === 'webp') fmt = 'jpg'; // webp is a re-encode; the original is jpg/png
      return {
        url: `https://pbs.twimg.com/media/${m[1]}?format=${fmt}&name=orig`,
        ext: fmt, mediaId: m[1], meta: cacheGet('p:' + m[1])
      };
    }
    const poster = el.getAttribute('poster') || '';
    const tm = THUMB_RE.exec(poster);
    if (target.kind === 'gif') {
      if (!tm) return { error: 'Unrecognised GIF' };
      return {
        url: `https://video.twimg.com/tweet_video/${tm[1]}.mp4`,
        ext: 'mp4', mediaId: tm[1], meta: cacheGet('v:' + tm[1])
      };
    }
    // Video: only blob: URLs in the DOM — use the GraphQL-derived variants.
    let meta = tm ? cacheGet('v:' + tm[1]) : null;
    if (!meta || !meta.videoUrl) {
      const pre = resolveMeta(el, null);
      if (pre.tweetId) meta = cacheGet(`tv:${pre.tweetId}:${pre.n}`) || cacheGet(`tv:${pre.tweetId}:1`);
    }
    if (!meta || !meta.videoUrl || !/^https:\/\/video\.twimg\.com\//.test(meta.videoUrl)) {
      return { error: 'Video not ready — scroll it into view or open the post, then try again.', soft: true };
    }
    return { url: meta.videoUrl, ext: 'mp4', mediaId: (tm && tm[1]) || meta.mediaId || 'video', meta };
  }

  // ---------------------------------------------------------------------------
  // Shadow DOM host: menu + toasts

  let host = null;
  let root = null;
  function ensureHost() {
    if (host && host.isConnected) return;
    host = document.createElement('xqs-host');
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;display:block;';
    root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      * { box-sizing: border-box; font-family: -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
      .menu { position: fixed; width: ${R_OUTER * 2}px; height: ${R_OUTER * 2}px; transform-origin: center;
        animation: pop 120ms ease-out; user-select: none; touch-action: none; }
      @keyframes pop { from { opacity: 0; transform: scale(.85); } to { opacity: 1; transform: scale(1); } }
      svg { position: absolute; inset: 0; overflow: visible; filter: drop-shadow(0 4px 14px rgba(0,0,0,.35)); }
      .slice { fill: var(--bg); stroke: var(--border); stroke-width: 1; transition: fill 80ms; }
      .slice.hot { fill: var(--accent); }
      .hub { fill: var(--hub); stroke: var(--border); }
      .label { position: absolute; display: flex; flex-direction: column; align-items: center; justify-content: center;
        transform: translate(-50%, -50%); color: var(--fg); font-size: 12px; font-weight: 600; line-height: 1.2;
        text-align: center; pointer-events: none; }
      .label .em { font-size: 17px; line-height: 1.1; }
      .label .nm { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .label.hot { color: #fff; }
      .dot { width: 6px; height: 6px; border-radius: 50%; margin-bottom: 2px; }
      .center { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); color: var(--fg);
        display: flex; flex-direction: column; align-items: center; font-size: 10px; pointer-events: none; }
      .center svg { position: static; filter: none; width: 18px; height: 18px; }
      .toast { position: fixed; left: 50%; bottom: 32px; transform: translateX(-50%); max-width: min(90vw, 480px);
        background: var(--toast-bg); color: var(--toast-fg); padding: 10px 16px; border-radius: 8px; font-size: 14px;
        box-shadow: 0 4px 18px rgba(0,0,0,.3); pointer-events: auto; animation: fade 120ms ease-out; }
      .toast:empty { display: none; }
      .toast button { all: unset; cursor: pointer; text-decoration: underline; font-weight: 700; margin-left: 8px; }
      @keyframes fade { from { opacity: 0; } to { opacity: 1; } }
      @media (prefers-reduced-motion: reduce) { .menu, .toast { animation: none; } .slice { transition: none; } }
    `;
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    root.append(style, toast);
    (document.body || document.documentElement).appendChild(host);
  }

  /** Match X's theme by sampling the body background (light / dim / lights-out). */
  function applyTheme() {
    let r = 255, g = 255, b = 255;
    try {
      const m = /(\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(document.body).backgroundColor);
      if (m) [r, g, b] = [+m[1], +m[2], +m[3]];
    } catch { /* ignore */ }
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const t = lum > 128
      ? { bg: 'rgba(255,255,255,.97)', hub: '#f7f9f9', fg: '#0f1419', border: '#cfd9de', toastBg: '#0f1419', toastFg: '#fff' }
      : r + g + b < 30
        ? { bg: 'rgba(22,24,28,.97)', hub: '#000', fg: '#e7e9ea', border: '#2f3336', toastBg: '#e7e9ea', toastFg: '#0f1419' }
        : { bg: 'rgba(30,39,50,.97)', hub: '#15202b', fg: '#f7f9f9', border: '#38444d', toastBg: '#f7f9f9', toastFg: '#15202b' };
    for (const [k, v] of Object.entries({ '--bg': t.bg, '--hub': t.hub, '--fg': t.fg, '--border': t.border,
      '--toast-bg': t.toastBg, '--toast-fg': t.toastFg })) host.style.setProperty(k, v);
  }

  // ---------------------------------------------------------------------------
  // Toasts
  let toastTimer = 0;
  /** parts: array of strings / {b: text} / {link: text, onClick}. */
  function toast(parts, sticky = false) {
    ensureHost();
    applyTheme();
    const el = root.querySelector('.toast');
    el.textContent = '';
    for (const p of parts) {
      if (typeof p === 'string') el.append(p);
      else if (p.b != null) { const s = document.createElement('strong'); s.textContent = p.b; el.append(s); }
      else if (p.link) {
        const btn = document.createElement('button');
        btn.textContent = p.link;
        btn.addEventListener('click', p.onClick);
        el.append(btn);
      }
    }
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.textContent = ''; }, sticky ? 30000 : TOAST_MS);
  }

  const openOptions = () => { try { chrome.runtime.sendMessage({ type: 'openOptions' }); } catch { /* ignore */ } };

  // ---------------------------------------------------------------------------
  // Radial menu

  // Hub icons as [tag, attributes, text?] — built with createElementNS, no
  // innerHTML (x.com may enforce Trusted Types).
  const FRAME = ['rect', { x: 3, y: 5, width: 18, height: 14, rx: 2, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }];
  const ICONS = {
    image: [FRAME, ['circle', { cx: 9, cy: 10, r: 1.8, fill: 'currentColor' }],
      ['path', { d: 'M5 18l5-5 3 3 2-2 4 4', fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }]],
    gif: [FRAME, ['text', { x: 12, y: 14.8, 'font-size': 6.5, 'font-weight': 700, 'text-anchor': 'middle',
      fill: 'currentColor', 'font-family': 'sans-serif' }, 'GIF']],
    video: [FRAME, ['path', { d: 'M10 9l5 3-5 3z', fill: 'currentColor' }]]
  };
  const SVGNS = 'http://www.w3.org/2000/svg';
  function svgEl(tag, attrs, text) {
    const n = document.createElementNS(SVGNS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (text) n.textContent = text;
    return n;
  }

  const polar = (cx, cy, r, deg) => [cx + r * Math.cos((deg * Math.PI) / 180), cy + r * Math.sin((deg * Math.PI) / 180)];

  /** SVG path for an annular sector from a0 to a1 degrees (0° = east, clockwise). */
  function sectorPath(cx, cy, r0, r1, a0, a1) {
    if (a1 - a0 >= 359.99) {
      // Full ring: two half-circles per radius, punched out with evenodd.
      return `M${cx + r1} ${cy}A${r1} ${r1} 0 1 1 ${cx - r1} ${cy}A${r1} ${r1} 0 1 1 ${cx + r1} ${cy}Z` +
        `M${cx + r0} ${cy}A${r0} ${r0} 0 1 0 ${cx - r0} ${cy}A${r0} ${r0} 0 1 0 ${cx + r0} ${cy}Z`;
    }
    const large = a1 - a0 > 180 ? 1 : 0;
    const [x1, y1] = polar(cx, cy, r1, a0);
    const [x2, y2] = polar(cx, cy, r1, a1);
    const [x3, y3] = polar(cx, cy, r0, a1);
    const [x4, y4] = polar(cx, cy, r0, a0);
    return `M${x1} ${y1}A${r1} ${r1} 0 ${large} 1 ${x2} ${y2}L${x3} ${y3}A${r0} ${r0} 0 ${large} 0 ${x4} ${y4}Z`;
  }

  /*
   * Angle → slice. Slice 0 is centred at the top (-90°); slices run clockwise,
   * each `step` = 360/N wide. Rotating the pointer angle by +90° and by half a
   * step puts slice 0's start edge at 0, so floor(angle / step) is the index.
   */
  function sliceAt(dx, dy, count) {
    if (Math.hypot(dx, dy) <= R_INNER) return -1;
    const step = 360 / count;
    const deg = (Math.atan2(dy, dx) * 180) / Math.PI;
    const a = (((deg + 90 + step / 2) % 360) + 360) % 360;
    return Math.min(count - 1, Math.floor(a / step));
  }

  let menu = null; // active menu state, or null

  function openMenu(press) {
    const folders = settings.folders;
    const count = folders.length;
    ensureHost();
    applyTheme();
    host.style.pointerEvents = 'auto';

    // Clamp so the whole ring stays inside the viewport.
    const lim = R_OUTER + EDGE_MARGIN;
    const cx = Math.min(Math.max(press.x, lim), Math.max(lim, window.innerWidth - lim));
    const cy = Math.min(Math.max(press.y, lim), Math.max(lim, window.innerHeight - lim));

    const wrap = document.createElement('div');
    wrap.className = 'menu';
    wrap.style.left = cx - R_OUTER + 'px';
    wrap.style.top = cy - R_OUTER + 'px';
    wrap.setAttribute('role', 'menu');
    wrap.setAttribute('aria-label', 'Save to folder');

    const svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('width', R_OUTER * 2);
    svg.setAttribute('height', R_OUTER * 2);
    const step = 360 / count;
    const midR = (R_OUTER + R_INNER) / 2 + 4;
    const labelW = Math.max(44, Math.min(96, count === 1 ? 96 : 2 * midR * Math.sin(Math.PI / count) * 0.92));
    const slices = [];
    const labels = [];
    folders.forEach((f, i) => {
      const a0 = -90 - step / 2 + i * step;
      const path = document.createElementNS(SVGNS, 'path');
      path.setAttribute('d', sectorPath(R_OUTER, R_OUTER, R_INNER, R_OUTER, a0, a0 + step));
      path.setAttribute('fill-rule', 'evenodd');
      path.setAttribute('class', 'slice');
      path.style.setProperty('--accent', f.color || PALETTE[i % PALETTE.length]);
      svg.appendChild(path);
      slices.push(path);

      const [lx, ly] = count === 1 ? [R_OUTER, R_OUTER - midR] : polar(R_OUTER, R_OUTER, midR, a0 + step / 2);
      const label = document.createElement('div');
      label.className = 'label';
      label.style.left = lx + 'px';
      label.style.top = ly + 'px';
      label.style.width = labelW + 'px';
      label.setAttribute('role', 'menuitem');
      if (f.emoji) {
        const em = document.createElement('span');
        em.className = 'em';
        em.textContent = f.emoji;
        label.append(em);
      } else {
        const dot = document.createElement('span');
        dot.className = 'dot';
        dot.style.background = f.color || PALETTE[i % PALETTE.length];
        label.append(dot);
      }
      const nm = document.createElement('span');
      nm.className = 'nm';
      nm.textContent = (i < 9 ? i + 1 + ' · ' : '') + f.name;
      nm.title = f.name;
      label.append(nm);
      labels.push(label);
    });
    const hub = document.createElementNS(SVGNS, 'circle');
    hub.setAttribute('cx', R_OUTER);
    hub.setAttribute('cy', R_OUTER);
    hub.setAttribute('r', R_INNER - 3);
    hub.setAttribute('class', 'hub');
    svg.appendChild(hub);

    const center = document.createElement('div');
    center.className = 'center';
    const icon = document.createElementNS(SVGNS, 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    for (const [tag, attrs, text] of ICONS[press.target.kind]) icon.appendChild(svgEl(tag, attrs, text));
    center.append(icon);
    if (press.info.kind === 'image' && press.info.total > 1) {
      const nn = document.createElement('span');
      nn.textContent = `${press.info.n}/${press.info.total}`;
      center.append(nn);
    }
    wrap.append(svg, ...labels, center);
    root.appendChild(wrap);

    menu = { wrap, slices, labels, cx, cy, count, hot: -1, press, tapMode: false };
    try { host.setPointerCapture(press.pointerId); } catch { menu.tapMode = true; }
    host.addEventListener('pointermove', onMenuMove, true);
    host.addEventListener('pointerup', onMenuUp, true);
    host.addEventListener('pointerdown', onMenuDown, true);
    host.addEventListener('pointercancel', onMenuCancelPointer, true);
    host.addEventListener('lostpointercapture', onMenuCancelPointer, true);
    window.addEventListener('keydown', onMenuKey, true);
    window.addEventListener('blur', closeMenu);
    setHot(sliceAt(press.lastX - cx, press.lastY - cy, count));
  }

  function setHot(i) {
    if (!menu || menu.hot === i) return;
    if (menu.hot >= 0) {
      menu.slices[menu.hot].classList.remove('hot');
      menu.labels[menu.hot].classList.remove('hot');
    }
    menu.hot = i;
    if (i >= 0) {
      menu.slices[i].classList.add('hot');
      menu.labels[i].classList.add('hot');
    }
  }

  function closeMenu() {
    if (!menu) return;
    const m = menu;
    menu = null;
    try { if (host.hasPointerCapture(m.press.pointerId)) host.releasePointerCapture(m.press.pointerId); } catch { /* ignore */ }
    host.removeEventListener('pointermove', onMenuMove, true);
    host.removeEventListener('pointerup', onMenuUp, true);
    host.removeEventListener('pointerdown', onMenuDown, true);
    host.removeEventListener('pointercancel', onMenuCancelPointer, true);
    host.removeEventListener('lostpointercapture', onMenuCancelPointer, true);
    window.removeEventListener('keydown', onMenuKey, true);
    window.removeEventListener('blur', closeMenu);
    m.wrap.remove();
    host.style.pointerEvents = 'none';
    endPress();
  }

  function onMenuMove(e) {
    e.stopPropagation();
    if (menu) setHot(sliceAt(e.clientX - menu.cx, e.clientY - menu.cy, menu.count));
  }

  function onMenuUp(e) {
    e.stopPropagation();
    e.preventDefault();
    if (!menu) return;
    const dx = e.clientX - menu.cx;
    const dy = e.clientY - menu.cy;
    // Drag-release anywhere picks by angle; in tap mode a tap well outside the ring cancels.
    const i = menu.tapMode && Math.hypot(dx, dy) > R_OUTER + 24 ? -1 : sliceAt(dx, dy, menu.count);
    const press = menu.press;
    closeMenu();
    if (i >= 0) save(press, i);
  }

  // Tap mode (pointer capture lost, e.g. the browser took over a touch):
  // the menu stays open and the next tap picks a slice or cancels.
  function onMenuDown(e) {
    e.stopPropagation();
    e.preventDefault();
    if (menu) setHot(sliceAt(e.clientX - menu.cx, e.clientY - menu.cy, menu.count));
  }

  function onMenuCancelPointer(e) {
    if (menu && e.pointerId === menu.press.pointerId) {
      menu.tapMode = true;
      suppressNextClick(); // keep X's click handlers quiet when the tap lands
    }
  }

  function onMenuKey(e) {
    if (!menu) return;
    // Swallow keys while the menu is open so X's shortcuts don't fire.
    e.stopImmediatePropagation();
    e.preventDefault();
    if (e.key === 'Escape') { closeMenu(); return; }
    const n = Number.parseInt(e.key, 10);
    if (n >= 1 && n <= menu.count) {
      const press = menu.press;
      closeMenu();
      save(press, n - 1);
    }
  }

  // ---------------------------------------------------------------------------
  // Save
  function save(press, index) {
    const folder = settings.folders[index];
    if (!folder) return;
    const { info } = press;
    const rootDir = sanitizeSegment(settings.rootFolder) || 'X Saves';
    const folderName = sanitizeSegment(folder.name);
    const base = info.tweetId && info.handle
      ? `${info.handle}_${info.tweetId}_${info.n}`
      : String(info.mediaId);
    const filename = sanitizeSegment(`${base}.${info.ext}`);
    if (!folderName || !filename) { toast(['Failed: invalid folder or file name']); return; }
    toast(['Saving to ', { b: folder.name }, '…'], true);
    try {
      chrome.runtime.sendMessage(
        { type: 'save', url: info.url, relPath: `${rootDir}/${folderName}/${filename}`, folderName: folder.name },
        (res) => {
          if (chrome.runtime.lastError || !res) {
            toast(['Failed: ' + ((chrome.runtime.lastError && chrome.runtime.lastError.message) || 'no response')]);
          } else if (res.status === 'skipped') {
            toast([res.message.startsWith('Already saving') ? 'Already saving to ' : 'Already saved in ', { b: folder.name }]);
          } else if (res.status === 'error') {
            toast(['Failed: ' + res.message]);
          } // 'saved' = download started; final toast arrives via saveResult
        }
      );
    } catch {
      toast(['Extension was updated — reload the page to keep saving.']);
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== 'saveResult') return;
    if (msg.status === 'saved') toast(['Saved to ', { b: msg.folderName }, ' ✓']);
    else toast(['Failed: ' + (msg.message || 'unknown error')]);
  });

  // ---------------------------------------------------------------------------
  // Gesture state machine
  //
  //   idle ──pointerdown on media──▶ pressing ──400 ms timer──▶ menu
  //     ▲            │ move > 8px / up / cancel / scroll /         │ release / Esc / key
  //     └────────────┘ contextmenu / visibilitychange              ▼
  //     └──────────────────────────────────────────────────── (save or cancel)
  //
  // Nothing is prevented during `pressing`, so short clicks are untouched.
  // Once the menu opens, the click that follows the release is swallowed so
  // X's lightbox doesn't open and videos don't toggle.

  let press = null;

  function onPointerDown(e) {
    if (menu || press) return;
    if (!e.isPrimary || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const target = resolveTarget(e);
    if (!target) return;
    press = {
      target, pointerId: e.pointerId, x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY,
      timer: setTimeout(onLongPress, LONG_PRESS_MS)
    };
    target.el.style.setProperty('-webkit-touch-callout', 'none');
    window.addEventListener('pointermove', onPressMove, true);
    window.addEventListener('pointerup', cancelPress, true);
    window.addEventListener('pointercancel', cancelPress, true);
    window.addEventListener('scroll', cancelPress, true);
    window.addEventListener('contextmenu', onContextMenu, true);
    document.addEventListener('visibilitychange', cancelPress, true);
    document.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
  }

  function onPressMove(e) {
    if (!press || e.pointerId !== press.pointerId) return;
    press.lastX = e.clientX;
    press.lastY = e.clientY;
    if (!menu && Math.hypot(e.clientX - press.x, e.clientY - press.y) > MOVE_TOLERANCE) cancelPress();
  }

  function onContextMenu(e) {
    if (menu) e.preventDefault(); // menu is open: no native menu on top of it
    else cancelPress();
  }

  function onTouchMove(e) {
    if (menu) e.preventDefault(); // don't scroll the page while dragging in the menu
  }

  const cancelPress = () => { if (!menu) endPress(); };

  function endPress() {
    if (!press) return;
    clearTimeout(press.timer);
    try { press.target.el.style.removeProperty('-webkit-touch-callout'); } catch { /* ignore */ }
    window.removeEventListener('pointermove', onPressMove, true);
    window.removeEventListener('pointerup', cancelPress, true);
    window.removeEventListener('pointercancel', cancelPress, true);
    window.removeEventListener('scroll', cancelPress, true);
    window.removeEventListener('contextmenu', onContextMenu, true);
    document.removeEventListener('visibilitychange', cancelPress, true);
    document.removeEventListener('touchmove', onTouchMove, { capture: true });
    press = null;
  }

  let clickGuard = null;
  function suppressNextClick() {
    if (clickGuard) return;
    const swallow = (e) => { e.preventDefault(); e.stopImmediatePropagation(); done(); };
    const done = () => {
      window.removeEventListener('click', swallow, true);
      clickGuard = null;
    };
    window.addEventListener('click', swallow, true);
    clickGuard = done;
  }
  // If the release produced no click (e.g. released off-target), drop the
  // guard shortly after release so the next genuine click works. Checked in
  // the timeout because the menu closes after this capture listener runs.
  window.addEventListener('pointerup', () => {
    if (clickGuard) setTimeout(() => { if (clickGuard && !menu) clickGuard(); }, 400);
  }, true);

  function onLongPress() {
    if (!press) return;
    const p = press;
    const el = p.target.el;
    if (!el.isConnected || isBehindSensitiveOverlay(el, p.x, p.y)) { endPress(); return; }

    if (!settings.folders || settings.folders.length === 0) {
      suppressNextClick();
      endPress();
      toast(['Set up at least one folder first.', { link: 'Open settings', onClick: openOptions }]);
      return;
    }

    const media = resolveMedia(p.target);
    if (media.error) {
      suppressNextClick();
      endPress();
      toast([media.soft ? media.error : 'Failed: ' + media.error]);
      return;
    }
    const meta = resolveMeta(el, media.meta);
    p.info = { kind: p.target.kind, url: media.url, ext: media.ext, mediaId: media.mediaId, ...meta };

    suppressNextClick();
    try { window.getSelection().removeAllRanges(); } catch { /* ignore */ }
    openMenu(p);
  }

  // Suppress native image drag while a press or the menu is active.
  window.addEventListener('dragstart', (e) => { if (press || menu) e.preventDefault(); }, true);
  window.addEventListener('pointerdown', onPointerDown, true);
})();
