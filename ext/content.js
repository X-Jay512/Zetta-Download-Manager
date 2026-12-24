(() => {
  'use strict';
  // Only request object URL tracks for the clicked player if the desktop needs them.
  const root = document.createElement('div');
  root.className = 'zdm-root';
  const players = new Map();
  let prepare = false;
  let fieldNames = {};
  let port, active, enabled = false, style = 'square', frame = 0, retry = 0, retired = false;

  function webUrl(value) {
    if (!value || value.length > 16384) return '';
    try {
      const url = new URL(value, document.baseURI);
      return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : '';
    } catch { return ''; }
  }
  const text = el => (el?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 256);
  // Take a small sample from the selected post on an explicit open only.
  // Avoid collecting the surrounding feed or using dynamic text for validation.
  function labelText(el) {
    if (el.tagName === 'IMG') {
      const rect = el.getBoundingClientRect();
      return rect.width >= 80 && rect.height >= 80 ? (el.alt || '').trim() : '';
    }
    if (!el.querySelector('button,[role="button"],time,[hidden],[aria-hidden="true"],svg')) {
      return (el.textContent || '').trim();
    }
    const copy = el.cloneNode(true);
    copy.querySelectorAll('button,[role="button"],time,[hidden],[aria-hidden="true"],svg').forEach(n => n.remove());
    return (copy.textContent || '').trim();
  }
  function postLabels(media, box, card, mediaScope) {
    const labels = [], seen = new Set(), picked = new Set();
    const block = 'nav,aside,footer,form,button,time,[role="textbox"],[contenteditable],' +
      '[hidden],[aria-hidden="true"],[role="comment"],blockquote,[itemprop="comment"]';
    const hardInner = 'video,audio,input,textarea,nav,aside,footer,form,[role="textbox"],[contenteditable],' +
      '[role="comment"],blockquote,[itemprop="comment"]';
    const group = 'article,[role="article"],[role="dialog"],figure,li,[role="listitem"],[itemtype$="/VideoObject"]';
    if (!box || box === media || box.closest(block)) return labels;
    let budget = 250;
    const selector = 'figcaption,[itemprop="description"],[itemprop="caption"],h1,h2,h3,p,[lang],[dir="auto"],[dir="rtl"],span,img[alt]';
    for (const el of box.querySelectorAll(selector)) {
      if (el.closest(block + ',a[href]') || el.contains(media) || el.querySelector(hardInner + ',' + group)) continue;
      const scope = el.closest(group);
      if (scope !== card && scope !== mediaScope) continue;
      const roleBtn = el.closest('[role="button"]');
      const directional = el.matches('figcaption,[itemprop="description"],[itemprop="caption"],h1,h2,h3,p,[lang],[dir="auto"],[dir="rtl"]');
      if (roleBtn && (roleBtn === el || roleBtn.querySelector('input,textarea') ||
          (roleBtn.hasAttribute('aria-label') && roleBtn.querySelector('svg')) ||
          (!directional && (roleBtn.hasAttribute('aria-label') || roleBtn.querySelector('svg'))))) continue;
      if (!el.getClientRects().length) continue;
      let covered = false;
      for (const p of picked) {
        if (p.contains(el) || el.contains(p)) { covered = true; break; }
      }
      if (covered) continue;
      if (--budget < 0 || labels.length >= 16) return labels;
      if (el.children.length && el.querySelector('h1,h2,h3,p,[lang],[dir="auto"],[dir="rtl"]') &&
          !el.matches('h1,h2,h3,p,figcaption,[lang]') &&
          ![...el.childNodes].some(n => n.nodeType === 3 && n.nodeValue.trim())) continue;
      const value = labelText(el).replace(/\s+/g, ' ');
      if (value.length < 2 || value.length > 600 || seen.has(value) || /^(?:https?:|blob:|data:)/i.test(value)) continue;
      seen.add(value);
      picked.add(el);
      labels.push({
        text: value.slice(0, 300),
        tag: el.localName,
        language: el.hasAttribute('lang'),
        dir: el.hasAttribute('dir'),
        description: el.matches('[itemprop="description"],[itemprop="caption"]'),
        after: !!(media.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING),
        ...(roleBtn ? { button: true } : {}),
      });
    }
    return labels;
  }
  function cardFor(media, titles) {
    const postGroup = 'article,[role="article"],[role="dialog"],[itemtype$="/VideoObject"]';
    const listGroup = 'figure,li,[role="listitem"]';
    const group = postGroup + ',' + listGroup;
    const card = media.closest(postGroup) || media.closest('li,[role="listitem"]');
    const mediaScope = media.closest(group);
    const ids = new Set(), playerIds = [];
    function identify(node) {
      if (playerIds.length < 16 && node.id && /\d{6,}/.test(node.id) && node.id.length <= 128 &&
          !playerIds.includes(node.id)) playerIds.push(node.id);
      for (const name of ['data-video-id', 'data-item-id', 'itemid']) {
        const value = node.getAttribute(name);
        if (/^\d{6,22}$/.test(value)) ids.add(value);
      }
    }
    for (let node = media, depth = 0; node && depth < 8; node = node.parentElement, ++depth) {
      if (node === document.body || node === document.documentElement) break;
      identify(node);
      if (node === card) break;
    }
    const ownLink = media.closest('a[href]');
    const links = [], seen = new Map();
    function add(a, dist) {
      const href = webUrl(a?.href);
      if (!href) return;
      const ownText = text(a);
      const aria = !a.title && !!a.getAttribute('aria-label');
      const title = (a.title || a.getAttribute('aria-label') || ownText).slice(0, 256);
      const timed = !!a.querySelector('time,abbr');
      const before = !(media.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);
      const prev = seen.get(href);
      if (prev) {
        if (!prev.title || (prev.aria && ownText && !a.title && !a.getAttribute('aria-label'))) {
          prev.title = title;
          prev.aria = aria;
        }
        prev.timed ||= timed;
        prev.before ||= before;
        prev.dist = Math.min(prev.dist, dist);
        prev.hits = (prev.hits || 1) + 1;
        return;
      }
      if (links.length >= 48) return;
      const row = { href, dist, title, timed, before, hits: 1, ...(aria ? { aria } : {}) };
      seen.set(href, row);
      links.push(row);
    }
    add(ownLink, 0);
    const slide = card && card.matches(postGroup) ? media.closest(listGroup) : null;
    const listBox = slide && slide.parentElement;
    const cardMedia = card ? [...card.querySelectorAll('video,audio')] : [];
    const ownMedia = cardMedia.filter(v => v.closest(postGroup) === card || !card.matches(postGroup));
    const isolated = card && (ownMedia.length === 1 || (listBox &&
      ownMedia.every(v => v === media || (v.closest(listGroup)?.parentElement === listBox && v.closest(listGroup) !== slide))));
    if (isolated) {
      for (const node of card.querySelectorAll('[id],[data-video-id],[data-item-id], [itemid]')) {
        const scope = node.closest(group);
        if (scope === card || scope === mediaScope) identify(node);
        if (playerIds.length === 16) break;
      }
    }
    let box = isolated ? card : null;
    if (isolated || !card) {
      let node = media.parentElement;
      for (let depth = 1; node && depth <= 24; ++depth, node = node.parentElement) {
        if (!card && (node === document.body || node === document.documentElement ||
            node.matches('main,nav,[role="feed"],[role="main"]') ||
            node.querySelectorAll('video,audio').length !== 1 || node.querySelector(postGroup))) break;
        if (!card) box = node;
        for (const a of node.querySelectorAll('a[href]')) {
          if (a.closest('nav,aside,footer,[role="comment"],[itemprop="comment"]')) continue;
          const scope = a.closest(group);
          if (scope === card || scope === mediaScope) add(a, depth);
        }
        if (node === card || (!card && node.matches('[role="dialog"]'))) break;
      }
    }
    const localText = (selector, postScoped = false) => {
      if (!isolated) return '';
      const usePost = postScoped && card.matches(postGroup);
      for (const node of card.querySelectorAll(selector)) {
        const scope = node.closest(usePost ? postGroup : group);
        if ((scope === card || (!usePost && scope === mediaScope)) &&
            !node.closest('aside,blockquote,form,[contenteditable],[hidden],[role="comment"],[itemprop="comment"]'))
          return text(node);
      }
      return '';
    };
    const heading = localText('h1,[itemprop="name"]', true) || localText('h2,h3');
    const caption = localText('figcaption,[itemprop="caption"]');
    const author = localText('[rel="author"],[itemprop="author"]');
    if (titles && box) titles.labels = postLabels(media, box, card, mediaScope);
    let rendered;
    if (ids.size <= 1 && (isolated || !card) && (media.currentSrc || media.src)?.startsWith('blob:')) {
      const item = queryPlayer(media, 'identity')[0];
      if (typeof item?.id === 'string' && /^\d{6,22}$/.test(item.id))
        rendered = { id: item.id, author: typeof item.author === 'string' ? item.author.slice(0, 65) : '',
          caption: typeof item.caption === 'string' ? item.caption.slice(0, 300) : '' };
    }
    const poster = webUrl(media.poster);
    const parts = poster ? new URL(poster).pathname.split('/').filter(v => /^\d{10,24}$/.test(v)) : [];
    const posterId = parts.length === 1 ? parts[0] : '';
    const sharedLinks = [];
    if (posterId && card && !isolated && !links.length) {
      for (const time of card.querySelectorAll('a[href] time')) {
        const anchor = time.closest('a[href]');
        if (anchor.closest(group) === card && webUrl(anchor.href)) sharedLinks.push(anchor.href);
        if (sharedLinks.length >= 2) break;
      }
    }
    return { links, playerIds, posterId, sharedLinks, id: ids.size === 1 ? [...ids][0] : '', primary: !isolated || !links.length,
      heading, caption, author, rendered };
  }

  function queryPlayer(media, field, detail = '', names = fieldNames[field]) {
    const src = media.currentSrc || media.src;
    let rows = field === 'identity' ? [] : undefined;
    if (media.mediaKeys || media.tagName !== 'VIDEO') return rows;
    const reply = 'zdm-player-' + field;
    function receive(event) {
      if (event.target !== media || typeof event.detail !== 'string' || event.detail.length > 550000) return;
      try {
        const data = JSON.parse(event.detail);
        if (data.src !== src) return;
        if (field === 'identity') {
          if (Array.isArray(data.identity)) rows = data.identity.slice(0, 1);
        } else if (data.data && typeof data.data === 'object' && !Array.isArray(data.data)) rows = data.data;
      } catch { /* Ignore malformed page events. */ }
    }
    media.addEventListener(reply, receive);
    try { media.dispatchEvent(new CustomEvent('zdm-query-player-' + field, { detail: detail + '\n' + (names || '') })); }
    finally { media.removeEventListener(reply, receive); }
    return rows;
  }

  function titlesFor(media) {
    const meta = selector => document.querySelector(selector)?.content;
    const titles = {};
    for (const [key, value] of Object.entries({
      element: media?.title, metadata: meta('meta[property="og:title"]') || meta('meta[name="title"]'),
      document: document.title, heading: text(document.querySelector('h1')), accessibility: media?.getAttribute('aria-label'),
    })) {
      if (value && !/^\s*(?:https?:|blob:|data:)/i.test(value)) titles[key] = value.slice(0, 300);
    }
    return titles;
  }
  function describe(media) {
    const audio = media.tagName === 'AUDIO', sources = [], seen = new Set();
    const titles = titlesFor(media);
    function add(el, value) {
      const url = webUrl(value);
      if (!url || seen.has(url) || sources.length >= 128) return;
      seen.add(url);
      const type = (el.getAttribute('type') || '').slice(0, 128);
      // A video's HTML height is its layout, not its encoded resolution.
      const res = (el.getAttribute('res') || el.getAttribute('data-res') || (el !== media && el.getAttribute('height')) || '').slice(0, 24);
      sources.push({ url, type, res, label: (el.getAttribute('label') || (el !== media && el.title) || '').slice(0, 256) });
    }
    const observation = queryPlayer(media, 'sources');
    for (const source of media.querySelectorAll('source[src]')) add(source, source.src);
    add(media, media.currentSrc);
    add(media, media.getAttribute('src'));
    const width = media.videoWidth || 0, height = media.videoHeight || 0;
    const tracks = [...media.querySelectorAll('track[src]')].filter(t => /^(captions|subtitles)$/.test(t.kind) && webUrl(t.src));
    const track = tracks.find(t => t.track?.mode === 'showing') || tracks.find(t => t.default) || tracks[0];
    const transcript = track ? { url: webUrl(track.src), lang: track.srclang || '',
      ext: new URL(track.src).pathname.endsWith('.srt') ? 'srt' : 'vtt' } : null;
    const card = cardFor(media, titles);
    const objectSource = !audio && !media.mediaKeys && /^blob:/.test(media.currentSrc || media.src);
    const detachedSource = !audio && !media.mediaKeys && !media.currentSrc && !media.src && width > 0 && height > 0;
    return { audio, objectSource, detachedSource, sources, observation, transcript, card, pageUrl: location.href, src: webUrl(media.currentSrc) || sources[0]?.url || '',
      titles, currentSrc: webUrl(media.currentSrc), width, height, playerCount: document.querySelectorAll('video,audio').length,
      duration: Number.isFinite(media.duration) ? media.duration : 0 };
  }

  function make(parent, tag, className, label) {
    const el = document.createElement(tag);
    el.className = className;
    if (label) el.textContent = label;
    if (tag === 'button') el.type = 'button';
    parent.appendChild(el);
    return el;
  }
  function applyStyle(button) {
    button.classList.toggle('is-circle', style === 'circle');
    button.classList.toggle('is-square', style === 'square');
    button.replaceChildren();
    const wrap = make(button, 'span', 'zdm-btn-icon-wrap');
    for (const part of ['frame', 'arrow']) {
      const img = make(wrap, 'img', 'zdm-btn-' + part);
      try { img.src = chrome.runtime.getURL('icons/icon-' + style + '-' + part + '.png'); }
      catch { retire(); return; }
      img.alt = '';
      img.draggable = false;
    }
  }
  function changeStyle(value) {
    style = value === 'circle' ? 'circle' : 'square';
    for (const player of players.values()) applyStyle(player.button);
  }
  function post(msg) {
    try { port.postMessage(msg); return true; } catch { return false; }
  }
  function close(cancel = true) {
    if (!active) return;
    const { id, player, timer } = active;
    clearTimeout(active.trackTimer);
    active = null;
    clearInterval(timer);
    if (cancel) post({ type: 'close', id });
    player.button.classList.remove('zdm-btn-down');
    player.menu.classList.remove('zdm-menu-open');
    player.menu.replaceChildren();
  }
  // What identifies the player's item, and nothing else: pages keep rewriting times,
  // counters and lazy links around a player, which must not dismiss its menu.
  function fingerprint(player, card = cardFor(player.media)) {
    const media = player.media;
    return JSON.stringify([location.href, media.currentSrc, media.getAttribute('src'), media.poster,
      card.id, card.posterId, card.rendered?.id, media.closest('a[href]')?.href,
      [...media.querySelectorAll('source[src]')].map(el => el.src)]);
  }
  function valid(job) {
    return job === active && enabled && !document.hidden && job.player.media.isConnected &&
      job.key === fingerprint(job.player) &&
      job.dpr === devicePixelRatio && job.x === window.screenX && job.y === window.screenY;
  }
  // The desktop menu is placed by the button, so scrolling the player away dismisses it.
  // A banner that shifts the page, or a chat that scrolls itself, does not.
  function scrolled(event) {
    const job = active, target = event.target;
    if (job && (target === document || within(target, job.player.media))) {
      const now = job.player.media.getBoundingClientRect();
      if (Math.abs(now.left - job.place.left) > 3 || Math.abs(now.top - job.place.top) > 3) close();
    }
    schedule();
  }
  function open(player, event) {
    if (!event.isTrusted || !enabled || !player.media.isConnected) return;
    event.preventDefault();
    event.stopPropagation();
    const same = active?.player === player;
    close();
    if (same) return;
    player.menu.style.right = '8px';
    player.menu.style.top = '44px';
    const rect = player.button.getBoundingClientRect();
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    const started = performance.now();
    const info = describe(player.media);
    info.scanMs = Math.round(performance.now() - started);
    const job = active = { player, id, place: player.media.getBoundingClientRect(), key: fingerprint(player, info.card), x: window.screenX, y: window.screenY, dpr: devicePixelRatio };
    const anchor = event.type !== 'contextmenu' && event.detail > 0 ? {
      x: (event.screenX - (screen.left || 0)) / screen.width, y: (event.screenY - (screen.top || 0)) / screen.height,
      dx: rect.right - event.clientX, dy: rect.bottom - event.clientY,
      width: rect.width, height: rect.height, dpr: devicePixelRatio,
    } : null;
    player.button.classList.add('zdm-btn-down');
    make(player.menu, 'div', 'zdm-menu-header', 'Loading formats…');
    player.menu.classList.add('zdm-menu-open');
    if (!post({ type: 'open', id, anchor, ...info })) return close(false);
    job.timer = setInterval(() => { if (!valid(job)) close(); }, 200);
  }
  function confirmPlayer(job) {
    if (!valid(job)) return close();
    post({ type: 'confirm', id: job.id });
  }

  function readTracks(job, { attempt = 0, catalog = false, retryMs = 0, scanInline = true, trackFields }) {
    if (job !== active) return;
    if (trackFields) job.trackFields = JSON.stringify(trackFields);
    if (!valid(job)) return close();
    const media = job.player.media, src = media.currentSrc || media.src;
    if ((!catalog && !src?.startsWith('blob:')) || media.mediaKeys) return close();
    if (retryMs) {
      clearTimeout(job.trackTimer);
      job.trackTimer = setTimeout(() => readTracks(job, { catalog, attempt, scanInline }), retryMs);
      return;
    }
    const detail = typeof catalog === 'string' ? catalog : catalog ? 'catalog' : scanInline ? 'fallback' : '';
    const reading = queryPlayer(media, 'tracks', detail, job.trackFields);
    if (!valid(job) || media.mediaKeys) return close();
    post({ type: 'tracks', id: job.id, reading, ready: media.readyState >= 2, attempt });
  }

  // The desktop model already contains every row in the user's chosen ordering.
  function handle(msg) {
    if (msg.type === 'enabled') {
      enabled = msg.value;
      fieldNames = {};
      if (enabled && msg.fields) {
        const f = msg.fields;
        fieldNames.sources = JSON.stringify(f.sources || f);
        fieldNames.identity = JSON.stringify(f.identity || f);
        if (!f.sources) fieldNames.tracks = fieldNames.sources;
      }
      prepare = !!msg.prepare;
      if (!enabled) close();
      schedule();
      return;
    }
    const job = active;
    if (!job || job.id !== msg.id) return;
    if (!valid(job)) return close();
    const { button, menu } = job.player;
    if (msg.type === 'request-tracks') return readTracks(job, msg);
    if (msg.type === 'opened') menu.classList.remove('zdm-menu-open');
    if (msg.type === 'validate') confirmPlayer(job);
    if (msg.type === 'error') {
      menu.replaceChildren();
      make(menu, 'div', 'zdm-menu-header', msg.text);
      menu.classList.add('zdm-menu-open');
    }
    if (msg.type === 'added') {
      button.classList.add('zdm-downloading');
      setTimeout(() => button.classList.remove('zdm-downloading'), 1400);
      close(false);
    }
    if (msg.type === 'closed') close(false);
  }
  function retire() {
    retired = true;
    enabled = false;
    clearTimeout(retry);
    cancelAnimationFrame(frame);
    clearTimeout(poll);
    close(false);
    mutations.disconnect();
    resize.disconnect();
    intersection.disconnect();
    players.clear();
    root.remove();
    port = null;
  }
  function connect() {
    if (retired || port || document.hidden) return;
    let next;
    try {
      if (!chrome.runtime?.id) return retire();
      next = chrome.runtime.connect({ name: 'quality' });
    } catch { return retire(); }
    port = next;
    port.onMessage.addListener(handle);
    port.onDisconnect.addListener(() => {
      if (port !== next) return;
      try { if (!chrome.runtime?.id) return retire(); } catch { return retire(); }
      port = null;
      close(false);
      enabled = false;
      schedule();
      clearTimeout(retry);
      retry = setTimeout(connect, 1200);
    });
  }
  function attach(media) {
    if (players.has(media) || !media.isConnected) return;
    const overlay = make(root, 'div', 'zdm-overlay');
    const button = make(overlay, 'button', 'zdm-btn');
    button.title = 'Download with ZDM';
    button.setAttribute('aria-label', button.title);
    applyStyle(button);
    if (retired) return;
    const menu = make(overlay, 'div', 'zdm-quality-menu');
    const player = { media, overlay, button, menu };
    players.set(media, player);
    button.addEventListener('click', e => open(player, e));
    button.addEventListener('contextmenu', e => open(player, e));
    resize.observe(media);
    intersection.observe(media);
  }
  // The overlay is painted above the whole page, so it has to yield to anything
  // that sits over the video: a dialog, a side panel, an ad card or another post.
  const parentOf = node => node.parentElement || node.getRootNode?.().host || null;
  const within = (outer, node) => {
    for (let n = node; n; n = parentOf(n)) if (n === outer) return true;
    return false;
  };
  function transparent(el) {
    try {
      const css = getComputedStyle(el);
      if (css.display === 'none' || css.visibility === 'hidden' || Number(css.opacity) < 0.05) return true;
      return /^(DIV|A|SPAN)$/.test(el.tagName) && !el.children.length && !el.textContent.trim() &&
        (css.backgroundImage === 'none' || !css.backgroundImage) &&
        (css.backgroundColor === 'rgba(0, 0, 0, 0)' || css.backgroundColor === 'transparent');
    } catch { return false; }
  }
  // Everything that shares a tight wrapper with the video is the player itself: its click
  // shield, icons, captions and controls, however deeply the page nests them. A dialog or a
  // side panel only meets the video high up, at a wrapper far larger than the video.
  function sharesPlayer(media, el, area) {
    const chain = new Set();
    for (let n = media; n; n = parentOf(n)) chain.add(n);
    for (let n = el; n; n = parentOf(n)) {
      if (!chain.has(n)) continue;
      if (n === document.body || n === document.documentElement) return false;
      const r = n.getBoundingClientRect();
      return area <= 0 || r.width * r.height <= area * 4;
    }
    return false;
  }
  // A modal that does not hold the video is always something in front of it.
  function foreignDialog(media, el) {
    const dialog = el.closest?.('dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"]');
    return !!dialog && !within(dialog, media);
  }
  function covered(media, rect) {
    const scope = media.getRootNode?.();
    const from = typeof scope?.elementsFromPoint === 'function' ? scope : document;
    if (typeof from.elementsFromPoint !== 'function') return false;
    const x = (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2;
    const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
    let stack;
    try { stack = from.elementsFromPoint(x, y); } catch { return false; }
    const area = rect.width * rect.height;
    const minW = Math.min(rect.width, 80) * 0.55, minH = Math.min(rect.height, 80) * 0.55;
    for (const el of stack) {
      if (el === document.documentElement || el === document.body || root.contains(el)) continue;
      if (transparent(el)) continue;
      if (within(el, media) || within(media, el)) return false;
      const box = el.getBoundingClientRect();
      if (box.width < minW || box.height < minH) continue;
      if (foreignDialog(media, el) || !sharesPlayer(media, el, area)) return true;
    }
    return false;
  }
  // The part of the player its own page actually shows. A carousel keeps the next and
  // previous videos inside the window but clipped away, and those must get no button.
  function shownRect(media) {
    let { left, top, right, bottom } = media.getBoundingClientRect();
    let position = getComputedStyle(media).position;
    for (let n = parentOf(media); n && n !== document.body && n !== document.documentElement; n = parentOf(n)) {
      const css = getComputedStyle(n);
      if (css.display === 'contents') continue;
      // An absolute or fixed box escapes the clipping of ancestors that do not contain it.
      const contains = css.transform !== 'none' || css.filter !== 'none' || css.perspective !== 'none' ||
        /paint|layout|strict|content/.test(css.contain);
      if ((position === 'fixed' && !contains) ||
          (position === 'absolute' && !contains && css.position === 'static')) continue;
      position = css.position;
      const box = n.getBoundingClientRect();
      if (css.overflowX !== 'visible') { left = Math.max(left, box.left); right = Math.min(right, box.right); }
      if (css.overflowY !== 'visible') { top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom); }
    }
    return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  }
  let poll = 0;
  // Share of the player (or of the screen, if smaller) that must stay in view for the button.
  const SCROLL_LIMIT = 0.7;
  function layout() {
    frame = 0;
    let watching = false;
    for (const [media, player] of players) {
      const { overlay, menu } = player;
      if (!media.isConnected) {
        if (active?.player === player) close();
        players.delete(media);
        resize.unobserve(media);
        intersection.unobserve(media);
        overlay.remove();
        continue;
      }
      const rect = shownRect(media);
      const audio = media.tagName === 'AUDIO';
      // Like the desktop app: the button follows the player only while enough of it is
      // left in view. Once it is scrolled mostly away the button goes too.
      const visibleW = Math.min(innerWidth, rect.right) - Math.max(0, rect.left);
      const visibleH = Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top);
      const needH = Math.max(audio ? 24 : 72, Math.min(rect.height, innerHeight) * SCROLL_LIMIT);
      const onScreen = enabled && !document.hidden && player.intersects !== false &&
        visibleW >= 80 && visibleH >= needH &&
        getComputedStyle(media).visibility !== 'hidden';
      if (onScreen) watching = true;
      const visible = onScreen && (audio || !covered(media, rect));
      overlay.classList.toggle('zdm-visible', visible);
      overlay.hidden = !visible;
      // A toast or a hover card passing over the player hides the button only; the
      // open menu goes when the player itself leaves the screen.
      if (!onScreen && active?.player === player) close();
      if (!visible) continue;
      if (prepare && !audio && !media.mediaKeys && !active) {
        prepare = false;
        post({ type: 'prepare' });
      }
      const inside = rect.top < 50 || window.parent !== window;
      Object.assign(overlay.style, { top: Math.max(0, rect.top + (inside ? 8 : -46)) + 'px',
        left: Math.max(0, rect.left) + 'px', width: Math.min(innerWidth, rect.right) - Math.max(0, rect.left) + 'px' });
      player.button.style.top = '0';
      if (active?.player !== player) { menu.style.right = '8px'; menu.style.top = '44px'; }
    }
    // A dialog can open or close without any scroll, resize or node change, so keep
    // looking while a player is on screen, including while its button is hidden.
    clearTimeout(poll);
    if (watching && !retired) poll = setTimeout(schedule, 300);
  }
  function schedule() { if (!retired && !frame) frame = requestAnimationFrame(layout); }
  const resize = new ResizeObserver(schedule);
  const intersection = new IntersectionObserver(entries => {
    for (const record of entries) {
      const player = players.get(record.target);
      if (player) player.intersects = record.isIntersecting;
    }
    schedule();
  });
  function scan(node) {
    if (retired || node.nodeType !== 1 || root.contains(node)) return;
    if (node.matches('video,audio')) attach(node);
    node.querySelectorAll('video,audio').forEach(attach);
  }
  const mutations = new MutationObserver(records => {
    for (const record of records) for (const node of record.addedNodes) scan(node);
    schedule();
  });
  document.documentElement.append(root);
  mutations.observe(document.documentElement, { childList: true, subtree: true });
  scan(document.documentElement);
  if (retired) return;
  // Only the person dismisses the menu: pages dispatch pointer and key events of their own.
  document.addEventListener('pointerdown', e => { if (e.isTrusted && !root.contains(e.target)) close(); }, true);
  addEventListener('keydown', e => { if (e.isTrusted && e.key === 'Escape') close(); }, true);
  addEventListener('scroll', scrolled, { capture: true, passive: true });
  addEventListener('resize', schedule, { passive: true });
  addEventListener('pagehide', () => {
    close();
    try { port?.disconnect(); } catch { retire(); }
    port = null;
  });
  addEventListener('pageshow', connect);
  document.addEventListener('visibilitychange', () => { if (document.hidden) close(); else connect(); schedule(); });
  try {
    chrome.storage.local.get({ buttonStyle: style }, data => changeStyle(data.buttonStyle));
    chrome.runtime.onMessage.addListener((msg, sender, reply) => {
      if (msg.type === 'page-title' && window === window.top && sender.id === chrome.runtime.id) reply({ titles: titlesFor() });
      // Tells background.js this page already runs the script and needs no refresh.
      if (msg.type === 'zdm-ping' && window === window.top && sender.id === chrome.runtime.id) reply({ ok: true });
    });
    chrome.storage.onChanged.addListener(data => { if (data.buttonStyle) changeStyle(data.buttonStyle.newValue); });
  } catch { return retire(); }
  connect();
  schedule();
})();
