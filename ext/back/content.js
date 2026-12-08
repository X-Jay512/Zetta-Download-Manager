(function() {
  if (window.__fdm_init__) return;
  window.__fdm_init__ = true;

  const DOWNLOAD_SVG = '<svg viewBox="0 0 24 24"><path d="M12 16l-5-5h3V4h4v7h3l-5 5zm-7 2h14v2H5v-2z"/></svg>';
  const MIN_VIDEO_SIZE = 80;
  const POSITION_THROTTLE = 200;
  const RESCAN_INTERVAL = 2000;
  const IG_POST_RE = /\/(p|reel|reels|tv)\/([A-Za-z0-9_-]+)/;

  let port = null;
  let portWasDead = false;
  let nextId = 1;
  const tracked = new Map();
  let positionTimer = null;
  let activeId = null;
  let playGen = 0;
  let settleRaf = 0;
  const qualityMem = new Map();

  function keyFromUrl(raw) {
    if (!raw) return '';
    let href = String(raw);
    try { href = new URL(href, location.href).href; } catch { return ''; }
    let m = href.match(/tiktok\.com\/@[^/]+\/(?:video|photo)\/(\d+)/i);
    if (m) return 'tt:' + m[1];
    m = href.match(/\/shorts\/([\w-]{6,})/);
    if (m) return 'yt:' + m[1];
    m = href.match(/[?&]v=([\w-]{6,})/);
    if (m) return 'yt:' + m[1];
    m = href.match(/youtu\.be\/([\w-]{6,})/);
    if (m) return 'yt:' + m[1];
    m = href.match(/instagram\.com\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i);
    if (m) return 'ig:' + m[1];
    m = href.match(/facebook\.com\/(?:reel\/|watch\/).*?[?&]v=(\d+)/i) || href.match(/facebook\.com\/[^?#]*\/videos\/(\d+)/i);
    if (m) return 'fb:' + m[1];
    return '';
  }

  function isTikTok() {
    return /(^|\.)tiktok\.com$/i.test(location.hostname);
  }

  function tiktokItem(video) {
    const marked = video.closest('section[id^="media-card-"], [data-e2e="recommend-list-item-container"], [data-e2e="browse-video"], article');
    if (marked && marked.querySelectorAll('video').length <= 1) return marked;
    let best = video.parentElement;
    let el = video.parentElement;
    for (let i = 0; i < 10 && el && el !== document.body; i++) {
      if (el.querySelectorAll('video').length > 1) break;
      best = el;
      el = el.parentElement;
    }
    return best;
  }

  function canonicalTikTok(href) {
    if (!href) return '';
    let abs = String(href);
    try { abs = new URL(abs, location.href).href; } catch { return ''; }
    const m = abs.match(/tiktok\.com\/@([^/?#]+)\/(video|photo)\/(\d+)/i);
    if (!m) return '';
    return `https://www.tiktok.com/@${m[1]}/${m[2]}/${m[3]}`;
  }

  function getTikTokCaption(video) {
    if (!isTikTok()) return '';
    const item = tiktokItem(video);
    if (!item) return '';
    const desc = item.querySelector('[data-e2e="video-desc"]');
    if (desc && desc.textContent) return desc.textContent.trim();
    // Fallback: search for poster img alt text (which often holds the caption)
    const img = item.querySelector('img[alt]');
    if (img && img.getAttribute('alt')) return img.getAttribute('alt').trim();
    return '';
  }

  function probeTikTokShare(video) {
    if (!video || !video.dispatchEvent) return '';
    video.removeAttribute('data-fdm-share');
    try {
      video.dispatchEvent(new CustomEvent('fdm-tiktok-probe', { bubbles: true }));
    } catch {}
    return canonicalTikTok(video.getAttribute('data-fdm-share') || '') || video.getAttribute('data-fdm-share') || '';
  }

  function tiktokShareUrl(video) {
    // 1. Try React Component probe (most reliable for exact Video IDs)
    const probed = probeTikTokShare(video);
    if (probed) return probed;

    // 2. Try DOM extraction fallback
    const item = tiktokItem(video);
    if (item) {
      const links = item.querySelectorAll('a[href]');
      for (const a of links) {
        const url = canonicalTikTok(a.href || a.getAttribute('href'));
        if (url) return url;
      }
      
      let id = '';
      let author = '';
      for (const node of item.querySelectorAll('[id]')) {
        const xm = (node.id || '').match(/(?:xgwrapper|xgplayer)[^0-9]*(\d{8,})/i);
        if (xm) { id = xm[1]; break; }
      }
      for (const a of links) {
        const href = a.getAttribute('href') || '';
        const am = href.match(/\/@([^/?#]+)/);
        if (!am) continue;
        if (!/\/(?:video|photo)\//.test(href)) { author = am[1]; break; }
        if (!author) author = am[1];
      }
      if (id && author) return `https://www.tiktok.com/@${author}/video/${id}`;
    }
    
    return '';
  }

  function pageUrlFor(video) {
    if (isTikTok()) return tiktokShareUrl(video) || '';
    return location.href;
  }

  function postUrlFor(video) {
    if (isTikTok()) return tiktokShareUrl(video) || null;
    return resolvePostUrl(video);
  }

  function mediaKey(video) {
    if (isTikTok()) {
      const share = keyFromUrl(tiktokShareUrl(video));
      if (share) return share;
      return 'dom:' + (video.getAttribute('__fdm_id__') || '');
    }
    let el = video;
    for (let i = 0; i < 8 && el && el !== document.body; i++) {
      const videos = el.querySelectorAll ? el.querySelectorAll('video') : [];
      if (videos.length > 1) break;
      const links = el.querySelectorAll ? el.querySelectorAll('a[href]') : [];
      for (const a of links) {
        const key = keyFromUrl(a.href || a.getAttribute('href'));
        if (key) return key;
      }
      el = el.parentElement;
    }
    const fromPage = keyFromUrl(resolvePostUrl(video)) || keyFromUrl(location.href);
    if (fromPage) return fromPage;
    const src = video.currentSrc || video.src || '';
    if (src && !src.startsWith('blob:') && !src.startsWith('data:')) return 'src:' + src.split('#')[0];
    return 'dom:' + (video.getAttribute('__fdm_id__') || '');
  }

  function resolvePostUrl(video) {
    if (!/instagram\.com/i.test(location.hostname)) return null;
    const urlMatch = location.href.match(IG_POST_RE);
    if (urlMatch) return location.href.split('?')[0].replace(/\/$/, '') + '/';
    const article = video.closest('article');
    if (article) {
      const timeLink = article.querySelector('a[href] time');
      if (timeLink) {
        const a = timeLink.closest('a[href]');
        const m = a?.getAttribute('href')?.match(IG_POST_RE);
        if (m) return `https://www.instagram.com/${m[1]}/${m[2]}/`;
      }
      const links = article.querySelectorAll('a[href]');
      for (const a of links) {
        const m = a.getAttribute('href')?.match(IG_POST_RE);
        if (m) return `https://www.instagram.com/${m[1]}/${m[2]}/`;
      }
    }
    let el = video.parentElement;
    for (let i = 0; i < 8 && el && el !== document.body; i++) {
      const links = el.querySelectorAll(':scope > a[href]');
      for (const a of links) {
        const m = a.getAttribute('href')?.match(IG_POST_RE);
        if (m) return `https://www.instagram.com/${m[1]}/${m[2]}/`;
      }
      el = el.parentElement;
    }
    return null;
  }

  const srcObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.attributeName === 'src' || m.attributeName === 'currentSrc') {
        const id = parseInt(m.target.getAttribute('__fdm_id__'));
        const entry = tracked.get(id);
        if (entry) {
          send({
            type: 'video-src-changed',
            fdmId: id,
            cacheKey: mediaKey(entry.video),
            src: entry.video.currentSrc || entry.video.src || '',
            pageUrl: pageUrlFor(entry.video),
            postUrl: postUrlFor(entry.video),
          });
        }
      }
    }
  });

  function connect() {
    if (port) return true;
    try {
      const next = chrome.runtime.connect({ name: window.self === window.top ? 'top' : 'sub' });
      next.onMessage.addListener(onBackgroundMessage);
      next.onDisconnect.addListener(() => {
        if (port === next) port = null;
        portWasDead = true;
      });
      port = next;
      return true;
    } catch {
      port = null;
      return false;
    }
  }

  function send(msg) {
    if (!port) connect();
    try {
      if (!port) return false;
      port.postMessage(msg);
      return true;
    } catch {
      port = null;
      if (!connect()) return false;
      try {
        port.postMessage(msg);
        return true;
      } catch {
        port = null;
        return false;
      }
    }
  }

  function refreshAfterIdle() {
    if (document.visibilityState !== 'visible' || !portWasDead) return;
    portWasDead = false;
    connect();
    const entry = activeId != null ? tracked.get(activeId) : null;
    if (!entry || entry.video.paused) return;
    entry._lastPlayPage = '';
    onVideoPlay(entry);
  }

  function onBackgroundMessage(msg) {
    switch (msg.type) {
      case 'qualities': {
        const entry = tracked.get(msg.fdmId);
        const stale = entry && msg.playGen && msg.playGen !== entry.playGen;
        if (msg.cacheKey && msg.formats && !stale) qualityMem.set(msg.cacheKey, { formats: msg.formats, title: msg.title });
        if (!entry || entry.id !== activeId || stale) return;
        buildQualityMenu(entry, msg.formats, msg.title);
        break;
      }
      case 'download-started': {
        const entry = tracked.get(msg.fdmId);
        if (entry && entry.btn) {
          entry.btn.style.background = 'linear-gradient(135deg, #4caf50, #66bb6a)';
          setTimeout(() => {
            entry.btn.style.background = '';
          }, 1500);
        }
        break;
      }
    }
  }

  function createOverlay(video) {
    const id = nextId++;
    video.setAttribute('__fdm_id__', id);

    const overlay = document.createElement('div');
    overlay.className = 'fdm-overlay';
    overlay.setAttribute('data-fdm-id', id);

    const btn = document.createElement('button');
    btn.className = 'fdm-btn';
    btn.innerHTML = DOWNLOAD_SVG;
    btn.title = 'Download with Flash DM';

    const menu = document.createElement('div');
    menu.className = 'fdm-quality-menu';

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const entry = tracked.get(id);
      if (!entry) return;

      if (menu.classList.contains('fdm-menu-open')) {
        menu.classList.remove('fdm-menu-open');
        return;
      }

      const remembered = qualityMem.get(mediaKey(video));
      if (remembered && remembered.formats) {
        buildQualityMenu(entry, remembered.formats, remembered.title);
        menu.classList.add('fdm-menu-open');
        return;
      }

      menu.innerHTML = '<div style="padding:12px;display:flex;align-items:center;justify-content:center"><div class="fdm-spinner"></div></div>';
      menu.classList.add('fdm-menu-open');

      const sent = send({
        type: 'get-qualities',
        fdmId: id,
        playGen: entry.playGen || 0,
        cacheKey: mediaKey(video),
        src: video.currentSrc || video.src || '',
        pageUrl: pageUrlFor(video),
        postUrl: postUrlFor(video),
        cookies: document.cookie || '',
        tagName: video.tagName.toLowerCase(),
      });
      if (!sent) {
        menu.innerHTML = '<div class="fdm-menu-header">Extension reconnect failed. Refresh the page.</div>';
      }
    });

    btn.addEventListener('mousedown', (e) => e.stopPropagation());

    overlay.appendChild(btn);
    overlay.appendChild(menu);

    document.addEventListener('click', (e) => {
      if (!overlay.contains(e.target)) {
        menu.classList.remove('fdm-menu-open');
      }
    }, true);

    const entry = { id, video, overlay, btn, menu, visible: false, rect: null, _lastPlaySrc: '', _lastPlayPage: '', _lastSrcSent: '', playGen: 0, settling: false };
    tracked.set(id, entry);

    document.documentElement.appendChild(overlay);
    hideEntry(entry);
    observeElement(entry);

    srcObserver.observe(video, { attributes: true, attributeFilter: ['src'] });

    video.addEventListener('play', () => onVideoPlay(entry));

    video.addEventListener('loadeddata', () => {
      const newSrc = video.currentSrc || video.src || '';
      if (newSrc && newSrc !== entry._lastSrcSent) {
        entry._lastSrcSent = newSrc;
        send({
          type: 'video-src-changed',
          fdmId: id,
          cacheKey: mediaKey(video),
          src: newSrc,
          pageUrl: pageUrlFor(video),
          postUrl: postUrlFor(video),
        });
      }
      if (!video.paused) onVideoPlay(entry);
    });

    const initSrc = video.currentSrc || video.src || '';

    send({
      type: 'video-found',
      fdmId: id,
      cacheKey: mediaKey(video),
      src: initSrc,
      poster: video.poster || '',
      pageUrl: pageUrlFor(video),
      postUrl: postUrlFor(video),
      pageTitle: getTikTokCaption(video) || document.title,
      tagName: video.tagName.toLowerCase(),
      frameId: window.self !== window.top ? 1 : 0,
    });

    if (!video.paused) onVideoPlay(entry);

    return entry;
  }

  function buildQualityMenu(entry, formats, backendTitle = '') {
    const menu = entry.menu;
    menu.innerHTML = '';
    
    // DEBUG URL Helper - uncomment if link debug is needed
    // const debugHeader = document.createElement('div');
    // debugHeader.style.fontSize = '9px'; debugHeader.style.opacity = '0.5';
    // debugHeader.textContent = pageUrlFor(entry.video) || 'NO URL';
    // menu.appendChild(debugHeader);

    if (!formats || !formats.length) {
      const src = entry.video.currentSrc || entry.video.src;
      if (src && !src.startsWith('blob:')) {
        const item = document.createElement('button');
        item.className = 'fdm-quality-item';
        item.innerHTML = '<span class="fdm-quality-label">Download Video</span>';
        item.addEventListener('click', (e) => {
          e.stopPropagation();
          send({
            type: 'download',
            fdmId: entry.id,
            url: src,
            pageUrl: pageUrlFor(entry.video),
            pageTitle: backendTitle || getTikTokCaption(entry.video) || document.title,
          });
          menu.classList.remove('fdm-menu-open');
        });
        menu.appendChild(item);
      } else {
        menu.innerHTML = '<div class="fdm-menu-header">No downloadable formats found</div>';
      }
      return;
    }

    const videoFormats = formats.filter(f => f.hasVideo);
    const audioFormats = formats.filter(f => f.hasAudio && !f.hasVideo);

    if (videoFormats.length) {
      const header = document.createElement('div');
      header.className = 'fdm-menu-header';
      header.textContent = 'Video';
      menu.appendChild(header);

      for (const fmt of videoFormats) {
        menu.appendChild(createQualityItem(entry, fmt, backendTitle));
      }
    }

    if (audioFormats.length) {
      const header = document.createElement('div');
      header.className = 'fdm-menu-header';
      header.textContent = 'Audio Only';
      menu.appendChild(header);

      for (const fmt of audioFormats) {
        menu.appendChild(createQualityItem(entry, fmt, backendTitle));
      }
    }
  }

  function createQualityItem(entry, fmt, backendTitle = '') {
    const item = document.createElement('button');
    item.className = 'fdm-quality-item';

    let label = fmt.quality || fmt.resolution || 'Unknown';
    let meta = [];
    if (fmt.ext) meta.push(fmt.ext.toUpperCase());
    if (fmt.filesize) meta.push(formatSize(fmt.filesize));

    let badge = '';
    if (fmt.hasVideo && fmt.hasAudio) badge = '<span class="fdm-quality-badge fdm-badge-muxed">A+V</span>';
    else if (fmt.hasVideo) badge = '<span class="fdm-quality-badge fdm-badge-video">V</span>';
    else if (fmt.hasAudio) badge = '<span class="fdm-quality-badge fdm-badge-audio">A</span>';

    item.innerHTML = `<span class="fdm-quality-label">${label}${badge}</span><span class="fdm-quality-meta">${meta.join(' · ')}</span>`;

    item.addEventListener('click', (e) => {
      e.stopPropagation();
      send({
        type: 'download',
        fdmId: entry.id,
        url: fmt.url,
        audioUrl: fmt.audioUrl || null,
        quality: fmt.quality,
        ext: fmt.ext,
        filesize: fmt.filesize || 0,
        pageUrl: pageUrlFor(entry.video),
        pageTitle: backendTitle || getTikTokCaption(entry.video) || document.title,
      });
      entry.menu.classList.remove('fdm-menu-open');
    });
    return item;
  }

  function formatSize(bytes) {
    if (!bytes) return '';
    if (bytes > 1073741824) return (bytes / 1073741824).toFixed(1) + ' GB';
    if (bytes > 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
    if (bytes > 1024) return (bytes / 1024).toFixed(0) + ' KB';
    return bytes + ' B';
  }

  function hideEntry(entry) {
    entry.overlay.classList.remove('fdm-visible');
    entry.overlay.style.visibility = 'hidden';
    entry.visible = false;
    entry.menu.classList.remove('fdm-menu-open');
  }

  function onScreen(video) {
    const rect = video.getBoundingClientRect();
    const viewH = window.innerHeight || 0;
    const viewW = window.innerWidth || 0;
    const visibleH = Math.min(rect.bottom, viewH) - Math.max(rect.top, 0);
    const visibleW = Math.min(rect.right, viewW) - Math.max(rect.left, 0);
    return rect.width >= MIN_VIDEO_SIZE && rect.height >= MIN_VIDEO_SIZE
      && visibleW >= MIN_VIDEO_SIZE
      && visibleH >= Math.min(rect.height, viewH) * 0.35;
  }

  function onVideoPlay(entry) {
    if (!entry || !document.contains(entry.video) || entry.video.paused) return;
    if (!onScreen(entry.video)) return;
    const src = entry.video.currentSrc || entry.video.src || '';
    const page = location.href;
    if (entry.id === activeId && src === entry._lastPlaySrc && page === entry._lastPlayPage) return;
    hardResetPlaying(entry, src, page);
  }

  function hardResetPlaying(entry, src, page) {
    playGen += 1;
    entry.playGen = playGen;
    entry._lastPlaySrc = src;
    entry._lastPlayPage = page;
    activeId = entry.id;
    for (const other of tracked.values()) {
      other.menu.innerHTML = '';
      other.menu.classList.remove('fdm-menu-open');
      if (other !== entry) hideEntry(other);
    }
    entry.visible = false;
    entry.rect = null;
    entry.settling = true;
    updatePosition(entry);
    followUntilSettled(entry);
    const key = mediaKey(entry.video);
    const resetCache = isTikTok();
    if (resetCache) qualityMem.delete(key);
    send({
      type: 'video-playing',
      reset: true,
      resetCache,
      playGen,
      fdmId: entry.id,
      cacheKey: key,
      src,
      pageUrl: pageUrlFor(entry.video),
      postUrl: postUrlFor(entry.video),
      pageTitle: getTikTokCaption(entry.video) || document.title,
    });
  }

  function followUntilSettled(entry) {
    const started = performance.now();
    let last = '';
    let stable = 0;
    const step = () => {
      settleRaf = 0;
      if (activeId !== entry.id || !document.contains(entry.video)) {
        entry.settling = false;
        return;
      }
      updatePosition(entry);
      const r = entry.video.getBoundingClientRect();
      const now = [Math.round(r.top), Math.round(r.left), Math.round(r.width), Math.round(r.height)].join(':');
      if (now === last) stable += 1;
      else stable = 0;
      last = now;
      const elapsed = performance.now() - started;
      if ((stable >= 4 && elapsed > 80) || elapsed > 1600) {
        entry.settling = false;
        updatePosition(entry);
        return;
      }
      settleRaf = requestAnimationFrame(step);
    };
    if (settleRaf) cancelAnimationFrame(settleRaf);
    settleRaf = requestAnimationFrame(step);
  }

  function overlayMatchesVideo(entry) {
    const v = entry.video.getBoundingClientRect();
    const o = entry.overlay.getBoundingClientRect();
    return Math.abs(v.left - o.left) < 16
      && Math.abs(v.top - o.top) < 16
      && Math.abs(v.width - o.width) < 16
      && Math.abs(v.height - o.height) < 16;
  }

  function onFeedMoved() {
    const entry = activeId != null ? tracked.get(activeId) : null;
    if (!entry || !entry.visible || entry.settling) return;
    if (!document.contains(entry.video)) return;
    if (!overlayMatchesVideo(entry)) hideEntry(entry);
  }

  function onPageUrlChanged() {
    const entry = activeId != null ? tracked.get(activeId) : null;
    if (!entry || entry.video.paused) return;
    if (entry._lastPlayPage === location.href) return;
    onVideoPlay(entry);
  }

  function hookHistory() {
    const wrap = (name) => {
      const orig = history[name];
      history[name] = function () {
        const before = location.href;
        const ret = orig.apply(this, arguments);
        if (location.href !== before) onPageUrlChanged();
        return ret;
      };
    };
    wrap('pushState');
    wrap('replaceState');
    window.addEventListener('popstate', onPageUrlChanged);
  }

  function updatePosition(entry) {
    const video = entry.video;
    if (!document.contains(video)) {
      removeEntry(entry);
      return;
    }

    if (entry.id !== activeId) {
      hideEntry(entry);
      return;
    }

    const rect = video.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    const viewH = window.innerHeight || 0;
    const viewW = window.innerWidth || 0;
    const visibleH = Math.min(rect.bottom, viewH) - Math.max(rect.top, 0);
    const visibleW = Math.min(rect.right, viewW) - Math.max(rect.left, 0);

    if (w < MIN_VIDEO_SIZE || h < MIN_VIDEO_SIZE || visibleW < MIN_VIDEO_SIZE || visibleH < Math.min(h, viewH) * 0.35) {
      hideEntry(entry);
      return;
    }

    const x = rect.left + (window.scrollX || window.pageXOffset);
    const y = rect.top + (window.scrollY || window.pageYOffset);
    entry.overlay.style.position = 'absolute';
    entry.overlay.style.visibility = '';
    entry.overlay.style.left = x + 'px';
    entry.overlay.style.top = y + 'px';
    entry.overlay.style.width = w + 'px';
    entry.overlay.style.height = h + 'px';
    entry.overlay.classList.add('fdm-visible');
    entry.visible = true;
    entry.rect = {
      x: Math.round(x),
      y: Math.round(y),
      w: Math.round(w),
      h: Math.round(h),
    };
  }

  function removeEntry(entry) {
    if (activeId === entry.id) activeId = null;
    tracked.delete(entry.id);
    entry.overlay.remove();
    send({ type: 'video-gone', fdmId: entry.id });
  }

  const resizeObserver = new ResizeObserver((entries) => {
    for (const re of entries) {
      const id = parseInt(re.target.getAttribute('__fdm_id__'));
      const entry = tracked.get(id);
      if (entry) updatePosition(entry);
    }
  });

  const intersectionObserver = new IntersectionObserver((entries) => {
    for (const ie of entries) {
      const id = parseInt(ie.target.getAttribute('__fdm_id__'));
      const entry = tracked.get(id);
      if (!entry) continue;
      if (ie.isIntersecting && !entry.video.paused) onVideoPlay(entry);
      if (entry.id !== activeId) {
        hideEntry(entry);
        continue;
      }
      if (ie.isIntersecting) updatePosition(entry);
      else hideEntry(entry);
    }
  }, { threshold: 0.1 });

  function observeElement(entry) {
    resizeObserver.observe(entry.video);
    intersectionObserver.observe(entry.video);
  }

  function scanForVideos() {
    const elements = document.querySelectorAll('video, audio');
    for (const el of elements) {
      if (el.hasAttribute('__fdm_id__')) continue;
      if (el.tagName === 'AUDIO') continue;
      createOverlay(el);
    }
  }

  const mutationObserver = new MutationObserver((mutations) => {
    let found = false;
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.tagName === 'VIDEO' || node.tagName === 'AUDIO') {
          found = true;
        } else if (node.querySelectorAll) {
          const sub = node.querySelectorAll('video, audio');
          if (sub.length) found = true;
        }
      }
      for (const node of m.removedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.hasAttribute && node.hasAttribute('__fdm_id__')) {
          const id = parseInt(node.getAttribute('__fdm_id__'));
          const entry = tracked.get(id);
          if (entry) removeEntry(entry);
        }
      }
    }
    if (found) scanForVideos();
  });

  function throttledUpdateAll() {
    if (positionTimer) return;
    positionTimer = setTimeout(() => {
      positionTimer = null;
      for (const entry of tracked.values()) {
        updatePosition(entry);
      }
    }, POSITION_THROTTLE);
  }

  function init() {
    connect();

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', onReady);
    } else {
      onReady();
    }
  }

  function onReady() {
    scanForVideos();

    mutationObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });

    hookHistory();
    document.addEventListener('visibilitychange', refreshAfterIdle);
    window.addEventListener('focus', refreshAfterIdle);
    window.addEventListener('scroll', throttledUpdateAll, { passive: true });
    window.addEventListener('resize', throttledUpdateAll, { passive: true });
    document.addEventListener('scroll', onFeedMoved, { capture: true, passive: true });
    window.addEventListener('wheel', () => requestAnimationFrame(onFeedMoved), { capture: true, passive: true });
    window.addEventListener('touchmove', () => requestAnimationFrame(onFeedMoved), { capture: true, passive: true });

    setInterval(scanForVideos, RESCAN_INTERVAL);
  }

  init();
})();
