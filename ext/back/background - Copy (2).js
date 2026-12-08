const NATIVE_URL = 'http://127.0.0.1:29512';
const TICK_URL = 'http://127.0.0.1:29513';
let extSettings = null;

function catchSlice() {
  return (extSettings && extSettings.catch) || null;
}

function sniffAllowed() {
  const c = catchSlice();
  if (!c) return true;
  return c.sniffVideos !== false;
}

function interceptAllowed() {
  const c = catchSlice();
  if (!c) return true;
  return c.interceptDownloads !== false;
}

async function refreshExtSettings() {
  try {
    const res = await fetch(NATIVE_URL + '/settings', {
      headers: {
        'X-FDM-Browser': browserKey(),
      },
    });
    if (res.ok) extSettings = await res.json();
  } catch { /* app not running yet */ }
}

function safePost(port, msg) {
  if (!port) return;
  try {
    port.postMessage(msg);
  } catch { /* page went into back/forward cache */ }
  void chrome.runtime.lastError;
}

function pushSettings() {
  const msg = { type: 'settings', catch: catchSlice() };
  for (const ports of tabPorts.values()) {
    for (const port of ports) safePost(port, msg);
  }
}
const EXTRACT_TIMEOUT_MS = 28000;

const MEDIA_MIME_PATTERNS = [
  'video/', 'audio/',
  'application/vnd.apple.mpegurl', 'application/x-mpegurl',
  'application/dash+xml',
];

const IGNORE_URL_PATTERNS = [
  /\.js(\?|$)/i, /\.css(\?|$)/i, /\.woff/i, /\.ttf/i,
  /\.png(\?|$)/i, /\.jpg(\?|$)/i, /\.jpeg(\?|$)/i, /\.gif(\?|$)/i, /\.svg(\?|$)/i,
  /\.ico(\?|$)/i, /\.webp(\?|$)/i, /\.avif(\?|$)/i,
  /google-analytics\.com/i, /googletagmanager\.com/i,
  /doubleclick\.net/i,
];

const MEDIA_EXT = /\.(mp4|webm|m4v|mkv|flv|avi|mov|m3u8|mpd|ts|m4s|3gp|ogg|ogv)(\?|#|$)/i;
const AUDIO_FILE = /\.(mp3|m4a|aac|wav|flac|opus|oga|weba|wma|mpga|ogg)(\?|#|$)/i;

function isAudioResource(url, contentType) {
  const type = String(contentType || '').toLowerCase().split(';')[0].trim();
  if (type.startsWith('video/')) return false;
  if (type.startsWith('audio/')) return true;
  if (type === 'application/ogg') return true;
  if (AUDIO_FILE.test(url || '')) return true;
  return false;
}

const tabMedia = new Map();
const tabPorts = new Map();
const qualityCache = new Map();

function getTabMedia(tabId) {
  if (!tabMedia.has(tabId)) tabMedia.set(tabId, []);
  return tabMedia.get(tabId);
}

function cacheKey(tabId, fdmId) {
  return `${tabId}:${fdmId}`;
}

function qualityKey(tabId, msg) {
  if (msg && msg.cacheKey) return `${tabId}:${msg.cacheKey}`;
  return cacheKey(tabId, msg.fdmId);
}

function normalizeUrl(url) {
  try {
    const u = new URL(url);
    ['range','rn','rbuf','bytestart','byteend','clen','lmt','dur','sq'].forEach(p => u.searchParams.delete(p));
    u.hash = '';
    return u.href;
  } catch { return url; }
}

function setBadge(tabId, text) {
  try {
    if (!chrome.action || typeof chrome.action.setBadgeText !== 'function') return;
    chrome.action.setBadgeText({ tabId, text: text || '' }).catch(() => {});
    if (text) chrome.action.setBadgeBackgroundColor({ tabId, color: '#0078d4' }).catch(() => {});
  } catch {}
}

function updateBadge(tabId) {
  const list = tabMedia.get(tabId);
  const count = list ? list.length : 0;
  setBadge(tabId, count > 0 ? count.toString() : '');
}

function isStreamAudio(url, contentType) {
  const href = String(url || '');
  const type = String(contentType || '').toLowerCase();
  if (/googlevideo\.com|videoplayback|[?&]mime=audio(?:%2F|\/)|\/audio\/und\/|\/seg-\d+/i.test(href)) return true;
  if (/\.(m4s|ts|mp4|webm)(\?|#|$)/i.test(href) && !AUDIO_FILE.test(href)) return true;
  if ((type.indexOf('audio/webm') === 0 || type.indexOf('audio/mp4') === 0) && !AUDIO_FILE.test(href)) return true;
  return false;
}

function broadcastAudio(tabId, frameId, url, filesize, contentType, pageUrl) {
  const ports = tabPorts.get(tabId);
  if (!ports) return;
  const payload = {
    type: 'audio-seen',
    url,
    filesize: filesize || 0,
    contentType: contentType || '',
    title: dispositionName(url) || '',
    pageUrl: pageUrl || '',
  };
  for (const port of ports) {
    if (port.__frameId != null && frameId != null && port.__frameId !== frameId) continue;
    safePost(port, payload);
  }
}

function replayAudio(port, tabId) {
  const list = tabMedia.get(tabId) || [];
  for (const entry of list) {
    if (!entry.audio && !isAudioResource(entry.url, entry.contentType)) continue;
    if (isStreamAudio(entry.url, entry.contentType)) continue;
    if (!entry.documentUrl) continue;
    if (port.__frameId != null && entry.frameId != null && port.__frameId !== entry.frameId) continue;
    safePost(port, {
      type: 'audio-seen',
      url: entry.url,
      filesize: entry.filesize || 0,
      contentType: entry.contentType || '',
      title: dispositionName(entry.url) || '',
      pageUrl: entry.documentUrl || entry.initiator || '',
    });
  }
}

function addMedia(tabId, entry) {
  const list = getTabMedia(tabId);
  const norm = normalizeUrl(entry.url);
  const existing = list.find(m => normalizeUrl(m.url) === norm);
  if (existing) {
    if (entry.filesize && (!existing.filesize || entry.filesize > existing.filesize)) {
      existing.filesize = entry.filesize;
    }
    return;
  }
  list.push(entry);
  if (isPlaylistUrl(entry.url) || /mpegurl|dash\+xml/i.test(entry.contentType || '')) {
    for (const key of qualityCache.keys()) {
      if (String(key).startsWith(`${tabId}:`)) qualityCache.delete(key);
    }
  }
  updateBadge(tabId);
}

function isMediaUrl(url) {
  if (IGNORE_URL_PATTERNS.some(p => p.test(url))) return false;
  return MEDIA_EXT.test(url);
}

function isMediaMime(ct) {
  if (!ct) return false;
  const l = ct.toLowerCase();
  return MEDIA_MIME_PATTERNS.some(m => l.includes(m));
}

const dispositionNames = new Map();

function filenameFromDisposition(header) {
  const value = String(header || '');
  if (!value) return '';
  const starred = value.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]+)/i);
  if (starred) {
    try { return decodeURIComponent(starred[1].trim().replace(/^"(.*)"$/, '$1')); } catch { /* keep looking */ }
  }
  const quoted = value.match(/filename\s*=\s*"([^"]+)"/i);
  const plain = value.match(/filename\s*=\s*([^;]+)/i);
  let name = quoted ? quoted[1] : (plain ? plain[1].trim().replace(/^"(.*)"$/, '$1') : '');
  if (!name) return '';
  name = name.replace(/\+/g, ' ');
  try { name = decodeURIComponent(name); } catch { /* keep the raw name */ }
  return name;
}

function rememberDisposition(url, name) {
  const clean = cleanDownloadName(name);
  if (!url || !clean) return;
  dispositionNames.set(url, clean);
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    dispositionNames.set(parsed.href, clean);
    dispositionNames.set(`${parsed.origin}${parsed.pathname}`, clean);
  } catch { /* exact url is enough */ }
}

function dispositionName(url) {
  if (!url) return '';
  if (dispositionNames.has(url)) return dispositionNames.get(url);
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    if (dispositionNames.has(parsed.href)) return dispositionNames.get(parsed.href);
    return dispositionNames.get(`${parsed.origin}${parsed.pathname}`) || '';
  } catch {
    return '';
  }
}

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const headers = details.responseHeaders || [];
    const disposition = headers.find((h) => h.name.toLowerCase() === 'content-disposition')?.value || '';
    rememberDisposition(details.url, filenameFromDisposition(disposition));
    if (!sniffAllowed()) return;
    if (details.tabId < 0) return;
    const ct = details.responseHeaders?.find(h => h.name.toLowerCase() === 'content-type')?.value || '';
    const named = filenameFromDisposition(disposition);
    const audio = (isAudioResource(details.url, ct) || (!!named && isAudioResource(named, ct))) && !isStreamAudio(details.url, ct) && !isStreamAudio(named, ct);
    if (!isMediaUrl(details.url) && !isMediaMime(ct) && !audio) return;
    const cl = details.responseHeaders?.find(h => h.name.toLowerCase() === 'content-length')?.value;
    const range = details.responseHeaders?.find(h => h.name.toLowerCase() === 'content-range')?.value || '';
    const rangeSize = range.match(/\/(\d+)\s*$/);
    const filesize = rangeSize ? parseInt(rangeSize[1], 10) : (cl ? parseInt(cl, 10) : null);
    const playlist = isPlaylistUrl(details.url) || /mpegurl|dash\+xml/i.test(ct);
    if (audio) {
      if (filesize !== null && filesize < 1024) return;
    } else if (!playlist && filesize !== null && filesize < 50000) return;
    addMedia(details.tabId, {
      url: details.url,
      contentType: ct,
      frameId: details.frameId,
      filesize,
      initiator: details.initiator || '',
      documentUrl: details.documentUrl || '',
      audio: !!audio,
    });
    if (audio) broadcastAudio(details.tabId, details.frameId, details.url, filesize, ct, details.documentUrl || details.initiator || '');
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders', 'extraHeaders']
);

const sentHeaders = new Map();
const browserOnlyHosts = new Set();
let browserOnlyReady = null;
let replayRuleId = 700000;
const SW_TAB = (chrome.tabs && chrome.tabs.TAB_ID_NONE != null) ? chrome.tabs.TAB_ID_NONE : -1;
const DOCUMENT_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8';

function headerValue(headers, name) {
  if (!headers) return '';
  const wanted = String(name || '').toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) return headers[key] || '';
  }
  return '';
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

function siteHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  const parts = host.split('.');
  if (parts.length >= 3 && /^[a-z]{1,3}\d{1,4}$/i.test(parts[0])) return parts.slice(1).join('.');
  return host;
}

function rememberSentHeaders(url, keep, extra) {
  if (!url || !keep || !Object.keys(keep).length) return;
  const row = Object.assign({ headers: keep }, extra || {});
  const keys = new Set([url]);
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    keys.add(parsed.href);
    keys.add(normalizeUrl(url));
    keys.add(parsed.origin + parsed.pathname);
  } catch { /* the raw url is enough */ }
  for (const key of keys) sentHeaders.set(key, row);
  while (sentHeaders.size > 300) sentHeaders.delete(sentHeaders.keys().next().value);
}

function lookupSent(url) {
  if (!url) return null;
  if (sentHeaders.has(url)) return sentHeaders.get(url);
  const norm = normalizeUrl(url);
  if (sentHeaders.has(norm)) return sentHeaders.get(norm);
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    if (sentHeaders.has(parsed.href)) return sentHeaders.get(parsed.href);
    const pathKey = parsed.origin + parsed.pathname;
    if (sentHeaders.has(pathKey)) return sentHeaders.get(pathKey);
  } catch { /* no match */ }
  return null;
}

function isHumanPage(url) {
  if (!/^https?:\/\//i.test(url || '')) return false;
  try {
    const path = new URL(url).pathname;
    // The file request itself is not the page. A start or file gate still is.
    if (/\/download\/[^/]*$/i.test(path)) return false;
    return true;
  } catch {
    return false;
  }
}

function firstHumanPage(list) {
  for (const value of list || []) {
    if (isHumanPage(value)) return value;
  }
  return '';
}

function ensureBrowserOnly() {
  if (!browserOnlyReady) {
    browserOnlyReady = chrome.storage.local.get({ browserOnlyHosts: [] }).then((stored) => {
      for (const host of (stored && stored.browserOnlyHosts) || []) {
        if (host) browserOnlyHosts.add(String(host).toLowerCase());
      }
    }).catch(() => {});
  }
  return browserOnlyReady;
}

function rememberBrowserOnly(url) {
  const host = siteHost(hostOf(url));
  if (!host || browserOnlyHosts.has(host)) return;
  browserOnlyHosts.add(host);
  chrome.storage.local.set({ browserOnlyHosts: [...browserOnlyHosts] }).catch(() => {});
  console.log('[FDM FILE-PULL] host left to the browser', host);
}

function forgetBrowserOnly(url) {
  const hosts = [siteHost(hostOf(url)), hostOf(url)].filter(Boolean);
  let changed = false;
  for (const host of hosts) {
    if (browserOnlyHosts.delete(host)) changed = true;
  }
  if (!changed) return;
  chrome.storage.local.set({ browserOnlyHosts: [...browserOnlyHosts] }).catch(() => {});
}

function blockedFromApp(url, item) {
  if (hostBlocked(url)) return true;
  if (!isBrowserOnly(url)) return false;
  // A stored "leave it to the browser" mark must not hide this kind of file
  // when the download still has a page the capture method can open.
  return !firstHumanPage([item && item.referrer, item && item.pageUrl]);
}

function isBrowserOnly(url) {
  const full = hostOf(url);
  if (!full) return false;
  const site = siteHost(full);
  for (const known of browserOnlyHosts) {
    if (full === known || site === known || full.endsWith('.' + known)) return true;
  }
  return false;
}

function fetchSite(url, referrer) {
  try {
    const target = new URL(url);
    if (!referrer) return 'none';
    const from = new URL(referrer);
    if (target.origin === from.origin) return 'same-origin';
    if (siteHost(target.hostname) === siteHost(from.hostname)) return 'same-site';
    return 'cross-site';
  } catch {
    return 'cross-site';
  }
}

async function withReplayHeaders(url, referrer, captured, run) {
  let host = '';
  try { host = new URL(url).hostname; } catch { return run(); }
  if (!chrome.declarativeNetRequest) return run();
  const capturedOrigin = headerValue(captured, 'origin');
  let origin = capturedOrigin;
  if (!origin && referrer) {
    try { origin = new URL(referrer).origin; } catch { origin = ''; }
  }
  const accept = headerValue(captured, 'accept') || DOCUMENT_ACCEPT;
  const language = headerValue(captured, 'accept-language');
  const requestHeaders = [
    referrer
      ? { header: 'Referer', operation: 'set', value: referrer }
      : { header: 'Referer', operation: 'remove' },
    origin
      ? { header: 'Origin', operation: 'set', value: origin }
      : { header: 'Origin', operation: 'remove' },
    { header: 'Accept', operation: 'set', value: accept },
    language ? { header: 'Accept-Language', operation: 'set', value: language } : null,
    { header: 'Sec-Fetch-Mode', operation: 'set', value: 'navigate' },
    { header: 'Sec-Fetch-Dest', operation: 'set', value: 'document' },
    { header: 'Sec-Fetch-Site', operation: 'set', value: fetchSite(url, referrer) },
    { header: 'Sec-Fetch-User', operation: 'set', value: '?1' },
  ].filter(Boolean);
  if (captured) {
    for (const key of Object.keys(captured)) {
      if (/^sec-ch-ua/i.test(key) && captured[key]) {
        requestHeaders.push({ header: key, operation: 'set', value: captured[key] });
      }
    }
  }
  const ruleId = ++replayRuleId;
  const condition = {
    urlFilter: '||' + (siteHost(host) || host) + '^',
    tabIds: [SW_TAB],
    resourceTypes: ['xmlhttprequest'],
  };
  const install = (rows) => chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [ruleId],
    addRules: [{
      id: ruleId,
      priority: 2,
      condition,
      action: { type: 'modifyHeaders', requestHeaders: rows },
    }],
  });
  let installed = false;
  try {
    await install(requestHeaders);
    installed = true;
  } catch (err) {
    const safe = requestHeaders.filter((row) => !/^sec-fetch-/i.test(row.header));
    try {
      await install(safe);
      installed = true;
    } catch (err2) {
      console.warn('[FDM FILE-PULL] header rule failed', (err2 && err2.message) || (err && err.message));
    }
  }
  try {
    return await run();
  } finally {
    if (installed) {
      chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
    }
  }
}

chrome.webRequest.onBeforeSendHeaders.addListener((details) => {
  if (!details || details.tabId < 0) return;
  if (!['main_frame', 'sub_frame', 'other'].includes(details.type)) return;
  const keep = {};
  for (const header of details.requestHeaders || []) {
    if (!header || !header.name) continue;
    if (/^(referer|cookie|user-agent|accept|accept-language|origin|sec-ch-ua.*)$/i.test(header.name)) {
      keep[header.name] = header.value || '';
    }
  }
  rememberSentHeaders(details.url, keep, {
    documentUrl: details.documentUrl || '',
    tabId: details.tabId,
  });
}, { urls: ['<all_urls>'] }, ['requestHeaders', 'extraHeaders']);

chrome.runtime.onConnect.addListener((port) => {
  const tabId = port.sender?.tab?.id;
  if (tabId == null) return;
  port.__frameId = port.sender?.frameId;
  if (!tabPorts.has(tabId)) tabPorts.set(tabId, new Set());
  tabPorts.get(tabId).add(port);
  replayAudio(port, tabId);
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    const ports = tabPorts.get(tabId);
    if (ports) { ports.delete(port); if (!ports.size) tabPorts.delete(tabId); }
  });
  refreshExtSettings().then(() => {
    safePost(port, { type: 'settings', catch: catchSlice() });
    safePost(port, { type: 'set-button-style', style: currentButtonStyle });
  });
  port.onMessage.addListener(async (msg) => {

    if (msg && (msg.type === 'video-found' || msg.type === 'get-qualities' || msg.type === 'download')) {
      try {
        console.log('[FDM-BG] Message received: ' + msg.type, {
          fdmId: msg.fdmId,
          postUrl: msg.postUrl || msg.pageUrl,
          title: msg.pageTitle || msg.fileName,
          src: (msg.src || '').slice(0, 80)
        });
      } catch {}
    }
    switch (msg.type) {

      case 'thread-debug':
        try { console.log('[FDM-THREADS]', ...(msg.args || [])); } catch {}
        break;

      case 'video-found':
        preloadQualities(tabId, msg, port);
        break;
      case 'warm-cache':
        preloadQualities(tabId, msg, port);
        break;
      case 'video-playing':
        if (msg.resetCache) qualityCache.delete(qualityKey(tabId, msg));
        preloadQualities(tabId, msg);
        break;
      case 'video-src-changed':
        preloadQualities(tabId, msg);
        break;
      case 'get-qualities':
        await handleGetQualities(tabId, port, msg);
        break;
      case 'download':
        await handleDownload(tabId, msg, port.__frameId);
        break;
      case 'hls-flight':
        noteSessionFlight(msg);
        break;
    }
  });
});

function preloadQualities(tabId, msg, port) {
  const key = qualityKey(tabId, msg);
  const videoSrc = msg.src || '';
  const pageUrl = msg.pageUrl || '';
  const postUrl = msg.postUrl || '';
  const extractUrl = postUrl || pageUrl;
  const gen = msg.playGen || 0;
  const hasPageFormats = Array.isArray(msg.pageFormats) && msg.pageFormats.length;
  if (!extractUrl && !hasPageFormats) return;

  const sig = (msg.pageFormats || []).map((f) => (f && f.url) || '').sort().join('|');
  const existing = qualityCache.get(key);
  if (existing && existing.sig === sig && (existing.status === 'loading' ||
     (existing.status === 'ready' && existing.formats && existing.formats.length))) {
    if (existing.status === 'ready' && port) postQualities(port, msg, existing.formats, existing.title, existing.transcript);
    return;
  }

  qualityCache.set(key, { status: 'loading', formats: null, src: videoSrc, playGen: gen, cacheKey: msg.cacheKey || '', sig });

  (async () => {
    rememberCaptured(msg.playlists);
    const direct = directAudioFormats(msg.pageFormats);
    if (direct.length) {
      await probeFileSizes(direct, extractUrl);
      const current = qualityCache.get(key);
      if (!(current && current.status === 'loading' && current.sig === sig && (current.playGen || 0) === gen)) return;
      qualityCache.set(key, { status: 'ready', formats: direct, title: msg.pageTitle || '', src: videoSrc, playGen: gen, cacheKey: msg.cacheKey || '', sig, transcript: postedTranscript(msg, null) });
      if (port) postQualities(port, msg, direct, msg.pageTitle || '', postedTranscript(msg, null));
      return;
    }
    const youtube = /(?:youtube\.com|youtu\.be)/i.test(extractUrl || '');
    let fromPage = youtube ? [] : await resolvedHlsFormats(tabId, videoSrc, extractUrl, msg.pageFormats);
    if (fromPage.length) {
      await probeFileSizes(fromPage, extractUrl);
      fromPage = usablePageFormats(fromPage, extractUrl);
    }
    const resolved = fromPage.length
      ? { formats: fromPage, title: msg.pageTitle || '', transcript: null }
      : await formatsFor(tabId, videoSrc, extractUrl, msg.pageFormats);
    const formats = resolved.formats;
    const extractedTitle = resolved.title;

    const current = qualityCache.get(key);
    if (!(current && current.status === 'loading' && current.sig === sig && (current.playGen || 0) === gen)) return;
    if (formats && formats.length) {
      await probeFileSizes(formats, extractUrl);
      fillMissingSizes(formats, resolved.duration);
      fillMissingBitrate(formats, resolved.duration);
      await fillMissingResolution(formats, extractUrl);
      qualityCache.set(key, { status: 'ready', formats, title: extractedTitle, src: videoSrc, playGen: gen, cacheKey: msg.cacheKey || '', sig, transcript: postedTranscript(msg, resolved.transcript) });
      if (port) postQualities(port, msg, formats, extractedTitle, postedTranscript(msg, resolved.transcript));
    } else {
      qualityCache.delete(key);
    }
  })().catch(() => {
    const current = qualityCache.get(key);
    if (current && current.status === 'loading' && current.sig === sig && (current.playGen || 0) === gen) {
      qualityCache.delete(key);
    }
  });
}

function directAudioFormats(pageFormats) {
  return (Array.isArray(pageFormats) ? pageFormats : []).filter((fmt) => fmt && fmt.direct && fmt.url && fmt.hasAudio && !fmt.hasVideo && !isPlaylistUrl(fmt.url));
}

function postedTranscript(msg, extracted) {
  const pageTranscript = msg && msg.pageTranscript && msg.pageTranscript.url ? msg.pageTranscript : null;
  const got = extracted && extracted.url ? extracted : null;
  return got || pageTranscript || null;
}

function postQualities(port, msg, formats, title, transcript) {
  try {
    console.log('[FDM-BG] Sending qualities to content script for #' + msg.fdmId + ':', {
      title: title || '',
      formatsCount: (formats || []).length,
      formats: (formats || []).map(f => (f.quality || f.resolution || '') + (f.filesize ? ' (' + Math.round(f.filesize / 1024) + 'KB)' : ''))
    });
  } catch {}
  safePost(port, {
    type: 'qualities',
    fdmId: msg.fdmId,
    formats: formats || [],
    title: title || '',
    playGen: msg.playGen || 0,
    cacheKey: msg.cacheKey || '',
    transcript: transcript || null,
  });
}

async function handleGetQualities(tabId, port, msg) {
  const videoSrc = msg.src || '';
  const pageUrl = msg.pageUrl || '';
  const postUrl = msg.postUrl || '';
  const extractUrl = postUrl || pageUrl;
  const key = qualityKey(tabId, msg);
  const gen = msg.playGen || 0;
  const sig = (msg.pageFormats || []).map((f) => (f && f.url) || '').sort().join('|');
  rememberCaptured(msg.playlists);
  const direct = directAudioFormats(msg.pageFormats);
  if (direct.length) {
    await probeFileSizes(direct, extractUrl);
    const transcript = postedTranscript(msg, null);
    qualityCache.set(key, { status: 'ready', formats: direct, title: msg.pageTitle || '', src: videoSrc, playGen: gen, cacheKey: msg.cacheKey || '', sig, transcript });
    postQualities(port, msg, direct, msg.pageTitle || '', transcript);
    return;
  }
  const youtube = /(?:youtube\.com|youtu\.be)/i.test(extractUrl || '');
  let fromPage = youtube ? [] : await resolvedHlsFormats(tabId, videoSrc, extractUrl, msg.pageFormats);
  if (fromPage.length) {
    await probeFileSizes(fromPage, extractUrl);
    fromPage = usablePageFormats(fromPage, extractUrl);
  }
  if (fromPage.length) {
    fillMissingSizes(fromPage, 0);
    await fillMissingResolution(fromPage, extractUrl);
    const transcript = postedTranscript(msg, null);
    qualityCache.set(key, { status: 'ready', formats: fromPage, title: msg.pageTitle || '', src: videoSrc, playGen: gen, cacheKey: msg.cacheKey || '', sig, transcript });
    postQualities(port, msg, fromPage, msg.pageTitle || '', transcript);
    return;
  }
  if (!extractUrl) {
    postQualities(port, msg, [], '', postedTranscript(msg, null));
    return;
  }

  const cached = qualityCache.get(key);

  if (cached && cached.status === 'ready' && cached.formats && cached.formats.length) {
    postQualities(port, msg, cached.formats, cached.title, postedTranscript(msg, cached.transcript));
    return;
  }

  if (cached && cached.status === 'loading') {
    const start = Date.now();
    while (Date.now() - start < EXTRACT_TIMEOUT_MS) {
      await new Promise(r => setTimeout(r, 200));
      const c = qualityCache.get(key);
      if (!c || c.status === 'ready') {
        if (c && c.status === 'ready' && c.formats && c.formats.length) {
          postQualities(port, msg, c.formats, c.title, postedTranscript(msg, c.transcript));
          return;
        }
        break;
      }
    }
  }

  const resolved = await formatsFor(tabId, videoSrc, extractUrl, msg.pageFormats);
  const formats = resolved.formats;
  const extractedTitle = resolved.title;
  const transcript = postedTranscript(msg, resolved.transcript);

  if (formats && formats.length) {
    await probeFileSizes(formats, extractUrl);
    fillMissingSizes(formats, resolved.duration);
    fillMissingBitrate(formats, resolved.duration);
    await fillMissingResolution(formats, extractUrl);
  }
  const current = qualityCache.get(key);
  if (formats && formats.length && (!current || current.status !== 'ready' || !(current.formats && current.formats.length))) {
    qualityCache.set(key, { status: 'ready', formats, title: extractedTitle, src: videoSrc, playGen: gen, cacheKey: msg.cacheKey || '', sig, transcript });
  } else if (!formats || !formats.length) {
    qualityCache.delete(key);
  }
  postQualities(port, msg, formats, extractedTitle, transcript);
}

function sizeFromHeaders(res) {
  const cr = res.headers.get('content-range');
  if (cr) {
    const m = cr.match(/\/(\d+)/);
    if (m) return parseInt(m[1], 10);
  }
  if (res.status === 206) return 0;
  const cl = res.headers.get('content-length');
  const size = cl ? parseInt(cl, 10) : 0;
  return size > 1024 ? size : 0;
}

async function probeFileSize(url, referer) {
  if (!url || url.startsWith('blob:') || isPlaylistUrl(url)) return null;
  for (const method of ['HEAD', 'GET']) {
    try {
      const res = await withReplayHeaders(url, referer || '', null, () =>
        fetch(url, { method, headers: { Range: 'bytes=0-1' }, credentials: 'include', signal: AbortSignal.timeout(6000) })
      );
      if (!res.ok && res.status !== 206) continue;
      const size = sizeFromHeaders(res);
      try { await res.body && res.body.cancel(); } catch { /* the range body is unused */ }
      if (size > 0) return size;
    } catch { /* the next method can still see the length */ }
  }
  return null;
}

async function probeFileSizes(formats, pageUrl) {
  const toProbe = formats.filter((fmt) => !fmt.filesize && fmt.url && !fmt.url.startsWith('blob:') && !isPlaylistUrl(fmt.url)).slice(0, 12);
  for (const fmt of toProbe) {
    const size = await probeFileSize(fmt.url, pageUrl);
    if (size && size > 0) fmt.filesize = size;
  }
}

async function readHead(url, referer, limit) {
  const res = await withReplayHeaders(url, referer || '', null, () =>
    fetch(url, {
      headers: { Range: `bytes=0-${limit - 1}` },
      credentials: 'include',
      signal: AbortSignal.timeout(5000),
    })
  );
  if (!res.ok && res.status !== 206) return { status: res.status, bytes: null };
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  while (got < limit) {
    const step = await reader.read();
    if (step.done) break;
    chunks.push(step.value);
    got += step.value.byteLength;
  }
  try { await reader.cancel(); } catch { /* enough bytes read */ }
  const out = new Uint8Array(got);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return { status: res.status, bytes: out };
}

function mp4VideoSide(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let best = 0;
  for (let i = 4; i + 8 < bytes.length; i++) {
    if (bytes[i] !== 0x74 || bytes[i + 1] !== 0x6b || bytes[i + 2] !== 0x68 || bytes[i + 3] !== 0x64) continue;
    const start = i + 4;
    const off = start + (bytes[start] === 1 ? 88 : 76);
    if (off + 8 > bytes.length) continue;
    const w = dv.getUint32(off) / 65536;
    const h = dv.getUint32(off + 4) / 65536;
    if (w > 0 && h > 0) best = Math.max(best, Math.min(w, h));
  }
  return Math.round(best);
}

async function fillMissingResolution(formats, pageUrl) {
  const todo = (formats || []).filter((fmt) =>
    fmt && fmt.hasVideo !== false && fmt.url &&
    !fmt.url.startsWith('blob:') && !isPlaylistUrl(fmt.url) &&
    !/^\d{3,4}p$/i.test(String(fmt.quality || '')) &&
    !/\d{3,4}p/i.test(String(fmt.resolution || ''))
  ).slice(0, 6);
  for (const fmt of todo) {
    try {
      const head = await readHead(fmt.url, pageUrl, 262144);
      const side = head.bytes ? mp4VideoSide(head.bytes) : 0;
      console.log('[FDM] res probe', { note: fmt.note, status: head.status, side });
      if (side > 0) {
        fmt.quality = `${side}p`;
        fmt.resolution = `${side}p`;
      }
    } catch (err) {
      console.log('[FDM] res probe failed', fmt.note, err && err.message);
    }
  }
}

function fillMissingSizes(formats, duration) {
  const dur = Number(duration) || 0;
  if (!dur || !isFinite(dur)) return;
  for (const fmt of formats || []) {
    if (!fmt || Number(fmt.filesize) > 0) continue;
    const kbps = Number(fmt.bitrate) || 0;
    if (!kbps) continue;
    fmt.filesize = Math.round(kbps * 1000 / 8 * dur);
  }
}

function fillMissingBitrate(formats, duration) {
  const dur = Number(duration) || 0;
  if (!dur) return;
  for (const fmt of formats || []) {
    if (fmt && !Number(fmt.bitrate) && Number(fmt.filesize) > 0) {
      fmt.bitrate = Math.round(fmt.filesize * 8 / 1000 / dur);
    }
  }
}

const BAD_RES = /^(unknown|n\/a|none|undefined|null)?$/i;

function cleanQuality(f) {
  const res = String(f.resolution || '').trim();
  if (!BAD_RES.test(res)) return res;
  const h = Number(f.height) || 0;
  if (h) return `${h}p`;
  const note = String(f.note || '').trim();
  if (/watermark/i.test(note)) return 'With watermark';
  if (!BAD_RES.test(note)) return note;
  const id = String(f.id || '').trim();
  if (!BAD_RES.test(id) && !/^\d{1,3}$/.test(id)) return id;
  return 'Original';
}

async function extractViaYtDlp(pageUrl, videoSrc, cookies) {
  const urlToExtract = pageUrl || videoSrc;
  if (!urlToExtract || urlToExtract.startsWith('blob:')) {
    if (!pageUrl) return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EXTRACT_TIMEOUT_MS);

  try {
    const resp = await fetch(NATIVE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'grab-extract',
        url: urlToExtract,
        referrer: pageUrl,
        cookies: cookies || '',
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    const data = await resp.json();
    if (data.status === 'error') {
      console.warn('[FDM] yt-dlp error:', data.message);
      return null;
    }
    if (!data.formats?.length && !data.audioFormats?.length) {
      return null;
    }

    const result = [];
    const bestAudio = [...(data.audioFormats || [])].sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0) || (b.filesize || 0) - (a.filesize || 0))[0];

    if (data.formats) {
      for (const f of data.formats) {
        result.push({
          quality: cleanQuality(f),
          url: f.url,
          audioUrl: (!f.hasAudio && bestAudio) ? bestAudio.url : null,
          formatId: f.id || '',
          ext: (f.ext && String(f.ext).toLowerCase()) || guessExt(f.url),
          hasVideo: f.hasVideo !== false,
          hasAudio: f.hasAudio !== false,
          filesize: f.filesize || null,
          note: f.note || '',
          resolution: BAD_RES.test(String(f.resolution || '').trim()) ? '' : (f.resolution || ''),
          bitrate: f.bitrate || 0,
          fps: Math.round(Number(f.fps) || 0),
        });
      }
    }

    if (data.audioFormats) {
      for (const f of data.audioFormats) {
        const kbps = f.bitrate ? `${f.bitrate} kbps` : '';
        result.push({
          quality: f.note || kbps || (BAD_RES.test(String(f.resolution || '').trim()) ? '' : f.resolution) || 'Audio',
          url: f.url,
          formatId: f.id || '',
          ext: (f.ext && String(f.ext).toLowerCase()) || guessExt(f.url),
          hasVideo: false,
          hasAudio: true,
          filesize: f.filesize || null,
          note: f.note || kbps,
          resolution: BAD_RES.test(String(f.resolution || '').trim()) ? '' : (f.resolution || ''),
          bitrate: f.bitrate || 0,
        });
      }
    }

    return result.length ? { formats: result, title: data.title || '', duration: Number(data.duration) || 0, transcript: data.transcript || null } : null;
  } catch (e) {
    clearTimeout(timer);
    if (e.name === 'AbortError') {
      console.warn('[FDM] yt-dlp extraction timed out');
    } else {
      console.warn('[FDM] yt-dlp extraction failed:', e);
    }
    return null;
  }
}

function isPlaylistUrl(url) {
  return /\.(m3u8|mpd)(\?|#|$)/i.test(url || '');
}

function longMediaId(url) {
  return (String(url || '').match(/\d{10,}/) || [])[0] || '';
}

function keepOneFamily(formats, videoSrc) {
  const list = formats || [];
  if (list.length && list.every((fmt) => fmt && fmt.samePost)) return list;
  const ids = new Set();
  for (const fmt of list) {
    const num = longMediaId(fmt && fmt.url);
    if (num) ids.add(num);
  }
  if (ids.size <= 1) return list;
  const srcId = longMediaId(videoSrc);
  if (srcId && ids.has(srcId)) return list.filter((fmt) => String(fmt && fmt.url || '').includes(srcId));
  return [];
}

function urlHasItem(url) {
  if (!url) return false;
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  const queryId = parsed.searchParams.get('v') || parsed.searchParams.get('video') || '';
  if (/^[A-Za-z0-9_-]{6,}$/.test(queryId)) return true;
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (!parts.length) return false;
  if (parts.length === 1 && /^(home|explore|index|feed|reels|watch|trending|search|notifications)$/i.test(parts[0])) return false;
  if (/\d{6,}/.test(parsed.pathname + parsed.search)) return true;
  const tail = parts[parts.length - 1] || '';
  if (parts.length === 1 && tail.length >= 8) return true;
  return parts.length >= 2 && tail.length >= 5;
}

function ownedItemUrl(url) {
  const value = String(url || '');
  if (/(?:^|\/\/)(?:www\.)?(?:x|twitter)\.com\/[^/?#]+\/status\/\d+/i.test(value)) return true;
  if (/(?:^|\/\/)(?:www\.)?(?:x|twitter)\.com\/i\/status\/\d+/i.test(value)) return true;
  if (/threads\.(?:com|net)\/@[^/]+\/post\/[A-Za-z0-9_-]+/i.test(value)) return true;
  if (/tiktok\.com\/@[^/]+\/(?:video|photo)\/\d+/i.test(value)) return true;
  return false;
}

function solidEnough(fmt) {
  if (!fmt || !fmt.url) return false;
  if (fmt.hasVideo === false) return true;
  if (isPlaylistUrl(fmt.url)) return true;
  const size = Number(fmt.filesize) || 0;
  if (size && size < 150 * 1024) return false;
  return true;
}

function usablePageFormats(formats, extractUrl) {
  const list = formats || [];
  if (!urlHasItem(extractUrl)) return list;
  const solid = list.filter(solidEnough);
  if (solid.length) return solid;
  return list.filter((fmt) => fmt && (isPlaylistUrl(fmt.url) || fmt.hasVideo === false));
}

function hlsPullMode() {
  const mode = extSettings && extSettings.behavior && extSettings.behavior.hlsPull;
  if (mode === 'browser' || mode === 'native' || mode === 'native-then-browser') return mode;
  return 'native-then-browser';
}

function isSegmentUrl(url) {
  return /\.(ts|m4s)(\?|#|$)/i.test(url || '');
}

function bindMasterAudio(videos, audios) {
  if (!audios.length) return;
  const fallback = audios.find((item) => item.isDefault) || audios[0];
  for (const video of videos) {
    if (!video || video.hasVideo === false) continue;
    const pool = video.audioGroup ? audios.filter((item) => item.group === video.audioGroup) : audios;
    const audio = pool.find((item) => item.isDefault) || pool[0] || fallback;
    if (!audio || !audio.url || audio.url === video.url) continue;
    video.audioUrl = audio.url;
    video.hasAudio = true;
  }
}

function mediaTrack(url) {
  const path = String(url || '');
  const video = /\/(avc1|hvc1|hev1|vp09|av01)\//i.test(path);
  const audio = /\/(mp4a|opus|ac-3|ec-3)\//i.test(path);
  if (video && !audio) return 'video';
  if (audio && !video) return 'audio';
  return '';
}

function playlistScore(url) {
  if (/master\.m3u8|\/urlset\//i.test(url || '')) return 2;
  if (isPlaylistUrl(url)) return 1;
  return 0;
}

function parseMasterPlaylist(text, baseUrl) {
  if (!text || !/#EXT-X-STREAM-INF|#EXT-X-MEDIA:/i.test(text)) return [];
  const variants = [];
  const audios = [];
  const lines = text.split(/\r?\n/);
  const abs = (raw) => {
    try {
      const resolved = new URL(raw, baseUrl);
      if (!resolved.search && baseUrl) {
        try { const base = new URL(baseUrl); if (base.search) resolved.search = base.search; } catch {}
      }
      return resolved.href;
    } catch { return raw; }
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!/^#EXT-X-MEDIA:/i.test(line) || !/TYPE=AUDIO/i.test(line)) continue;
    const uri = (line.match(/URI="([^"]+)"/i) || [])[1];
    if (!uri) continue;
    const name = (line.match(/NAME="([^"]+)"/i) || [])[1] || 'Audio';
    audios.push({
      group: (line.match(/GROUP-ID="([^"]+)"/i) || [])[1] || '',
      quality: name,
      url: abs(uri),
      bandwidth: 0,
      height: 0,
      hasVideo: false,
      hasAudio: true,
      isDefault: /DEFAULT=YES/i.test(line),
    });
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!/^#EXT-X-STREAM-INF/i.test(line)) continue;
    const bandwidth = Number((line.match(/BANDWIDTH=(\d+)/i) || [])[1] || 0);
    const height = Number((line.match(/RESOLUTION=\d+x(\d+)/i) || [])[1] || 0);
    const named = (line.match(/\bNAME="([^"]+)"/i) || [])[1] || '';
    const codecs = (line.match(/CODECS="([^"]*)"/i) || [])[1] || '';
    const audioCodec = /mp4a|ac-3|ec-3|opus/i.test(codecs);
    const videoCodec = /avc1|hev1|hvc1|vp09|av01|dvh1/i.test(codecs);
    const audioGroup = (line.match(/\bAUDIO="([^"]+)"/i) || [])[1] || '';
    let next = '';
    for (let j = i + 1; j < lines.length; j++) {
      const candidate = lines[j].trim();
      if (!candidate || candidate.startsWith('#')) continue;
      next = candidate;
      break;
    }
    if (!next) continue;
    const variantUrl = abs(next);
    let hasVideo = true;
    let hasAudio = true;
    if (codecs) {
      hasVideo = videoCodec || height > 0;
      hasAudio = audioCodec;
      if (!videoCodec && !height && audioCodec) {
        hasVideo = false;
        hasAudio = true;
      }
    }
    if (audioGroup && hasVideo) hasAudio = false;
    const quality = named || (!hasVideo ? 'Audio' : (height ? `${height}p` : (bandwidth ? `${Math.round(bandwidth / 1000)} kbps` : 'Video')));
    variants.push({ quality, url: variantUrl, bandwidth, height, hasVideo, hasAudio, audioGroup });
  }
  bindMasterAudio(variants, audios);
  for (const audio of audios) {
    if (variants.some((row) => row.url === audio.url)) continue;
    variants.push(audio);
  }
  variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
  return variants;
}

const capturedPlaylists = new Map();
const playlistFetchCache = new Map();

function rememberCaptured(list) {
  for (const item of list || []) {
    if (!item || !item.url || !item.text || item.text.length > 1500000) continue;
    if (!/#EXTM3U/i.test(item.text) && !/<MPD[\s>]/i.test(item.text)) continue;
    capturedPlaylists.set(normalizeUrl(item.url), item.text);
  }
}

function qualityFromPath(url) {
  const match = String(url || '').match(/_([slnhp])(?:\/|\.mp4)/i);
  const map = { s: '240p', l: '360p', n: '480p', h: '720p', p: '1080p' };
  return match ? (map[match[1].toLowerCase()] || '') : '';
}

function looksGeneric(quality) {
  return !quality || /^(full video(?: \d+)?|video|original)$/i.test(String(quality).trim());
}

function mediaDuration(text) {
  let total = 0;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const inf = raw.trim().match(/^#EXTINF:\s*([0-9.]+)/i);
    if (inf) total += Number(inf[1]) || 0;
  }
  return total ? Math.round(total) : 0;
}

async function fetchPlaylistText(url, pageUrl) {
  const norm = normalizeUrl(url);
  if (capturedPlaylists.has(norm)) return capturedPlaylists.get(norm);
  if (playlistFetchCache.has(norm)) return playlistFetchCache.get(norm);
  const job = fetchPlaylistTextNow(url, pageUrl);
  playlistFetchCache.set(norm, job);
  const text = await job;
  if (!text) playlistFetchCache.delete(norm);
  return text;
}

async function fetchPlaylistTextNow(url, pageUrl) {
  const headers = { Accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,*/*' };
  try { headers['User-Agent'] = navigator.userAgent; } catch { /* service worker has no page agent */ }
  if (pageUrl) {
    headers.Referer = pageUrl;
    try { headers.Origin = new URL(pageUrl).origin; } catch { /* ignore bad page url */ }
  }
  try {
    const res = await fetch(url, { headers, credentials: 'include' });
    if (!res.ok) return '';
    const text = await res.text();
    if (/#EXTM3U/i.test(text) || /<MPD[\s>]/i.test(text)) return text;
    return '';
  } catch {
    return '';
  }
}

function parseDashManifest(text) {
  const xml = String(text || '');
  if (!/<MPD[\s>]/i.test(xml)) return [];
  const rows = [];
  const sets = xml.split(/<AdaptationSet\b/i).slice(1);
  const chunks = sets.length ? sets : [xml];
  for (const chunk of chunks) {
    const setMime = (chunk.match(/mimeType="([^"]+)"/i) || [])[1] || '';
    const reps = chunk.split(/<Representation\b/i).slice(1);
    for (const rep of reps) {
      const tag = rep.slice(0, Math.max(0, rep.indexOf('>')));
      const mime = (tag.match(/mimeType="([^"]+)"/i) || [])[1] || setMime;
      const codecs = (tag.match(/codecs="([^"]+)"/i) || [])[1] || '';
      const bandwidth = Number((tag.match(/bandwidth="(\d+)"/i) || [])[1] || 0);
      const width = Number((tag.match(/\bwidth="(\d+)"/i) || [])[1] || 0);
      const height = Number((tag.match(/\bheight="(\d+)"/i) || [])[1] || 0);
      const base = (rep.match(/<BaseURL[^>]*>([^<]+)<\/BaseURL>/i) || [])[1] || '';
      const url = base.trim().replace(/&amp;/g, '&');
      if (!/^https?:/i.test(url)) continue;
      const hasVideo = /video/i.test(mime) || /avc1|vp09|hev1|av01/i.test(codecs);
      const hasAudio = /audio/i.test(mime) || /mp4a|opus|ac-3/i.test(codecs);
      const side = width && height ? Math.min(width, height) : height;
      const kbps = bandwidth ? Math.round(bandwidth / 1000) : 0;
      rows.push({
        quality: hasVideo ? (side ? `${side}p` : (kbps ? `${kbps} kbps` : 'Video')) : (kbps ? `${kbps} kbps` : 'Audio'),
        url,
        bandwidth,
        height: side || 0,
        hasVideo,
        hasAudio: hasAudio || !hasVideo,
        bitrate: kbps,
      });
    }
  }
  return rows;
}

function pushExpanded(out, seen, fmt, splitHls) {
  const externalAudio = !!(fmt.audioUrl && fmt.audioUrl !== fmt.url);
  const audioOnly = fmt.hasVideo === false && fmt.hasAudio !== false && !externalAudio;
  const exts = splitHls && !audioOnly && !externalAudio ? ['ts', 'mp4'] : [audioOnly ? 'm4a' : (externalAudio ? 'mp4' : (fmt.ext || 'm3u8'))];
  for (const ext of exts) {
    const key = `${normalizeUrl(fmt.url)}|${ext}|${fmt.bitrate || 0}|${externalAudio ? 'mux' : ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const kbps = Number(fmt.bitrate) || (fmt.bandwidth ? Math.round(fmt.bandwidth / 1000) : 0);
    const height = Number(fmt.height) || 0;
    const pathLabel = qualityFromPath(fmt.url);
    const quality = !looksGeneric(fmt.quality) ? fmt.quality : (height ? `${height}p` : (pathLabel || fmt.quality || 'Video'));
    out.push({
      quality,
      url: fmt.url,
      audioUrl: externalAudio ? fmt.audioUrl : null,
      ext,
      hasVideo: !audioOnly && fmt.hasVideo !== false,
      hasAudio: externalAudio ? true : (fmt.hasAudio !== false),
      filesize: fmt.filesize || null,
      note: fmt.note || (kbps ? `${kbps} kbps` : quality),
      bitrate: kbps,
      resolution: fmt.resolution || (height ? `${height}p` : pathLabel),
      duration: Number(fmt.duration) || 0,
    });
  }
}

function shareAudioById(formats) {
  const audioById = new Map();
  for (const fmt of formats || []) {
    const source = fmt && (fmt.audioUrl || (fmt.hasVideo === false ? fmt.url : ''));
    if (!source) continue;
    const id = longMediaId(fmt.url) || longMediaId(source);
    if (id && !audioById.has(id)) audioById.set(id, source);
  }
  for (const fmt of formats || []) {
    if (!fmt || fmt.hasVideo === false || fmt.audioUrl) continue;
    const id = longMediaId(fmt.url);
    const audio = id && audioById.get(id);
    if (!audio || audio === fmt.url) continue;
    fmt.audioUrl = audio;
    fmt.hasAudio = true;
  }
}

async function expandHlsFormats(formats, pageUrl) {
  shareAudioById(formats);
  const out = [];
  const seen = new Set();
  for (const fmt of formats || []) {
    if (!fmt || !fmt.url || !isPlaylistUrl(fmt.url)) continue;
    const text = await fetchPlaylistText(fmt.url, pageUrl);
    if (/<MPD[\s>]/i.test(text)) {
      const rows = parseDashManifest(text);
      const list = rows.length ? rows : [fmt];
      for (const row of list) {
        const url = row.url || fmt.url;
        pushExpanded(out, seen, {
          ...fmt,
          ...row,
          url,
          ext: /\.m3u8(\?|#|$)/i.test(url) ? 'm3u8' : 'mp4',
          bitrate: row.bitrate || (row.bandwidth ? Math.round(row.bandwidth / 1000) : fmt.bitrate || 0),
          duration: fmt.duration || 0,
        }, false);
      }
      continue;
    }
    const variants = parseMasterPlaylist(text, fmt.url);
    if (variants.length) {
      for (const row of variants) {
        let duration = Number(fmt.duration) || 0;
        if (row.hasVideo !== false && isPlaylistUrl(row.url)) {
          const media = await fetchPlaylistText(row.url, pageUrl);
          duration = mediaDuration(media) || duration;
        }
        const kbps = row.bandwidth ? Math.round(row.bandwidth / 1000) : 0;
        pushExpanded(out, seen, {
          quality: row.quality,
          url: row.url,
          audioUrl: row.audioUrl || null,
          hasVideo: row.hasVideo,
          hasAudio: row.hasAudio,
          bitrate: kbps,
          height: row.height || 0,
          resolution: row.height ? `${row.height}p` : '',
          note: kbps ? `${kbps} kbps` : row.quality,
          duration,
          ext: row.hasVideo === false ? 'm4a' : 'm3u8',
        }, row.hasVideo !== false && !row.audioUrl);
      }
      continue;
    }
    const duration = mediaDuration(text) || Number(fmt.duration) || 0;
    const masterLeft = /master\.m3u8|\/urlset\//i.test(fmt.url) && !/#EXTINF:/i.test(text);
    const guessed = qualityFromPath(fmt.url);
    const track = mediaTrack(fmt.url);
    let audioUrl = fmt.audioUrl || null;
    if (!audioUrl && fmt.hasVideo !== false && track !== 'audio') {
      const id = longMediaId(fmt.url);
      const sibling = (formats || []).find((other) => {
        if (!other || !other.url || other.url === fmt.url) return false;
        const otherAudio = other.hasVideo === false || mediaTrack(other.url) === 'audio';
        if (!otherAudio) return false;
        return !!(id && longMediaId(other.url) === id);
      });
      if (sibling) audioUrl = sibling.url;
    }
    const videoOnly = track === 'video';
    pushExpanded(out, seen, {
      ...fmt,
      quality: looksGeneric(fmt.quality) && guessed ? guessed : (fmt.quality || guessed || (track === 'audio' ? 'Audio' : 'Video')),
      resolution: fmt.resolution || guessed || '',
      duration,
      hasVideo: track === 'audio' ? false : (fmt.hasVideo !== false),
      hasAudio: videoOnly ? !!audioUrl : (track === 'audio' ? true : (fmt.hasAudio !== false || !!audioUrl)),
      audioUrl,
      ext: masterLeft ? 'm3u8' : (fmt.ext || 'm3u8'),
    }, !masterLeft && fmt.hasVideo !== false && track !== 'audio' && !audioUrl);
  }
  return out;
}

async function resolvePageFormats(pageFormats, pageUrl) {
  const list = (Array.isArray(pageFormats) ? pageFormats : []).filter((fmt) => fmt && fmt.url);
  if (!list.length) return [];
  const playlists = list.filter((fmt) => isPlaylistUrl(fmt.url));
  const direct = list.filter((fmt) => !isPlaylistUrl(fmt.url));
  if (!playlists.length) return direct;
  const expanded = await expandHlsFormats(playlists, pageUrl);
  return expanded.length ? expanded.concat(direct) : playlists.concat(direct);
}

async function resolvedHlsFormats(tabId, videoSrc, extractUrl, pageFormats) {
  const fromPage = keepOneFamily(await resolvePageFormats(pageFormats, extractUrl), videoSrc);
  if (fromPage.length) return fromPage;
  if (ownedItemUrl(extractUrl)) return [];
  const sniffed = (buildSnifferFormats(tabId, videoSrc) || []).filter((fmt) => fmt && isPlaylistUrl(fmt.url));
  const fromNet = sniffed.length ? await expandHlsFormats(sniffed, extractUrl) : [];
  return keepOneFamily(fromNet, videoSrc);
}

function mergeFormats(primary, extra) {
  const out = [];
  const seen = new Set();
  for (const fmt of [...(primary || []), ...(extra || [])]) {
    if (!fmt || !fmt.url) continue;
    const kind = `${fmt.hasVideo ? 'v' : ''}${fmt.hasAudio ? 'a' : ''}`;
    const key = `${normalizeUrl(fmt.url)}|${fmt.ext || ''}|${fmt.bitrate || 0}|${fmt.filesize || 0}|${kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(fmt);
  }
  return out;
}

async function formatsFor(tabId, videoSrc, extractUrl, pageFormats) {
  const pageList = keepOneFamily(await resolvePageFormats(pageFormats, extractUrl), videoSrc);
  const concrete = (pageList || []).filter((fmt) => fmt && fmt.url && !isPlaylistUrl(fmt.url));
  if (concrete.length) {
    return { formats: usablePageFormats(pageList, extractUrl), title: '', duration: 0, transcript: null };
  }

  const sniffed = keepOneFamily(buildSnifferFormats(tabId, videoSrc), videoSrc);
  const youtube = /(?:youtube\.com|youtu\.be)/i.test(extractUrl || '');
  const playlists = (sniffed || []).filter((fmt) => isPlaylistUrl(fmt.url));
  if (!youtube && playlists.length && !ownedItemUrl(extractUrl)) {
    const expanded = await expandHlsFormats(playlists, extractUrl);
    if (expanded.length) return { formats: expanded, title: '', transcript: null };
  }

  if (!urlHasItem(extractUrl)) {
    if (isTikTokDownload('', extractUrl)) {
      return { formats: pageList.length ? pageList : [], title: '', duration: 0, transcript: null };
    }
    return { formats: pageList.length ? pageList : (sniffed || []), title: '', duration: 0, transcript: null };
  }

  if (/tiktok\.com\/music\//i.test(String(extractUrl || ''))) {
    return { formats: pageList.length ? pageList : (sniffed || []), title: '', duration: 0, transcript: null };
  }

  if (/threads\.(com|net)\//i.test(extractUrl || '')) {
    return { formats: pageList.length ? pageList : [], title: '', duration: 0, transcript: null };
  }

  let cookies = '';
  try {
    const domain = new URL(extractUrl).hostname;
    const allCookies = await chrome.cookies.getAll({ domain });
    cookies = allCookies.map((c) => `${c.name}=${c.value}`).join('; ');
  } catch { /* cookies stay empty */ }

  let formats = null;
  let title = '';
  let duration = 0;
  const src = videoSrc && !videoSrc.startsWith('blob:') ? videoSrc : '';
  const res = await extractViaYtDlp(extractUrl, src, cookies);
  let transcript = null;
  if (res) {
    formats = res.formats;
    title = res.title || '';
    duration = Number(res.duration) || 0;
    transcript = res.transcript || null;
  }
  if (!formats || !formats.length) {
    if (isTikTokDownload('', extractUrl)) {
      const id = ((extractUrl || '').match(/\/(?:video|photo)\/(\d+)/) || [])[1];
      if (id) {
        try {
          const apiUrls = await tiktokUrlsFromApi(id);
          if (apiUrls && apiUrls.length) {
            formats = [{
              quality: 'Original (No Watermark)',
              resolution: '720p',
              url: apiUrls[0],
              ext: 'mp4',
              hasVideo: true,
              hasAudio: true,
              filesize: null,
            }];
          }
        } catch { /* api fallback failed */ }
      }
    }
  }
  if (!formats || !formats.length) {
    if (isTikTokDownload('', extractUrl) || ownedItemUrl(extractUrl)) formats = pageList.length ? pageList : [];
    else formats = sniffed;
  }
  return { formats: mergeFormats(formats, pageList), title, duration, transcript };
}

function buildSnifferFormats(tabId, videoSrc) {
  const media = getTabMedia(tabId);
  const formats = [];
  const seen = new Set();
  const playlists = media.filter((m) => isPlaylistUrl(m.url) || /mpegurl|dash\+xml/i.test(m.contentType || ''));
  playlists.sort((a, b) => playlistScore(b.url) - playlistScore(a.url));

  if (playlists.length) {
    const ids = new Set();
    for (const item of playlists) {
      const num = longMediaId(item.url);
      if (num) ids.add(num);
    }
    const srcId = longMediaId(videoSrc);
    const mixed = ids.size > 1 && (!srcId || !ids.has(srcId));
    if (!mixed) {
      for (const m of playlists) {
        const num = longMediaId(m.url);
        if (srcId && num && num !== srcId) continue;
        const norm = normalizeUrl(m.url);
        if (seen.has(norm)) continue;
        seen.add(norm);
        const label = qualityFromPath(m.url);
        const master = playlistScore(m.url) > 1;
        formats.push({
          quality: label || (master ? 'Full video' : 'Video'),
          resolution: label,
          url: m.url,
          ext: guessExt(m.url),
          hasVideo: true,
          hasAudio: true,
          filesize: m.filesize || null,
        });
      }
      if (formats.length) return formats;
    } else if (!videoSrc || videoSrc.startsWith('blob:') || isSegmentUrl(videoSrc)) {
      return [];
    }
  }

  if (videoSrc && !videoSrc.startsWith('blob:') && !isSegmentUrl(videoSrc)) {
    seen.add(normalizeUrl(videoSrc));
    const sniffed = media.find(m => normalizeUrl(m.url) === normalizeUrl(videoSrc));
    formats.push({
      quality: 'Original',
      url: videoSrc,
      ext: guessExt(videoSrc),
      hasVideo: true,
      hasAudio: true,
      filesize: sniffed?.filesize || null,
    });
    return formats;
  }

  const videoEntries = media.filter(m => {
    if (isSegmentUrl(m.url)) return false;
    const ct = m.contentType || '';
    return (ct.includes('video') || MEDIA_EXT.test(m.url)) && (m.filesize === null || m.filesize > 500000);
  });

  const byHost = new Map();
  for (let i = videoEntries.length - 1; i >= 0; i--) {
    const m = videoEntries[i];
    const norm = normalizeUrl(m.url);
    if (seen.has(norm)) continue;
    try {
      const host = new URL(m.url).hostname;
      if (!byHost.has(host)) {
        byHost.set(host, m);
      }
    } catch {
      if (!byHost.has(m.url)) byHost.set(m.url, m);
    }
  }

  let idx = 0;
  for (const m of byHost.values()) {
    const norm = normalizeUrl(m.url);
    if (seen.has(norm)) continue;
    seen.add(norm);
    idx++;
    const sizeLabel = m.filesize ? formatBytes(m.filesize) : '';
    formats.push({
      quality: sizeLabel ? `Video ${idx} (${sizeLabel})` : `Video ${idx}`,
      url: m.url,
      ext: guessExt(m.url),
      hasVideo: true,
      hasAudio: true,
      filesize: m.filesize,
    });
  }

  return formats;
}

function guessExt(url) {
  const m = url?.match(/\.(mp4|webm|mkv|flv|avi|mov|m4v|3gp|ogg|ogv|ts|m3u8|mpd)(\?|#|$)/i);
  return m ? m[1].toLowerCase() : 'mp4';
}

function formatBytes(b) {
  if (!b) return '';
  if (b > 1073741824) return (b / 1073741824).toFixed(1) + ' GB';
  if (b > 1048576) return (b / 1048576).toFixed(1) + ' MB';
  if (b > 1024) return (b / 1024).toFixed(0) + ' KB';
  return b + ' B';
}

function isTikTokDownload(url, pageUrl) {
  return /tiktok\.com|tiktokcdn|musical\.ly/i.test(`${url || ''} ${pageUrl || ''}`);
}

function askPageForMedia(tabId, mediaUrl, shareUrl) {
  const ports = tabPorts.get(tabId);
  if (!ports || !ports.size) return Promise.resolve(null);
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      chrome.runtime.onMessage.removeListener(onReply);
      resolve(null);
    }, 20000);
    function onReply(msg) {
      if (!msg || msg.type !== 'page-fetch-result' || msg.requestId !== requestId) return;
      clearTimeout(timer);
      chrome.runtime.onMessage.removeListener(onReply);
      resolve(msg.ok && msg.bytes && msg.bytes.byteLength > 50000 ? msg.bytes : null);
    }
    chrome.runtime.onMessage.addListener(onReply);
    for (const port of ports) {
      safePost(port, { type: 'fetch-media', requestId, url: mediaUrl, shareUrl: shareUrl || '' });
    }
  });
}

const TIKTOK_APP_UA = 'com.zhiliaoapp.musically/2023501030 (Linux; U; Android 13; en_US; Pixel 7; Build/TD1A.220804.031; Cronet/58.0.2991.0)';

function looksLikeVideoBytes(buf) {
  return looksLikeMedia(buf, false);
}

function looksLikeMedia(buf, audio) {
  if (!buf || buf.byteLength < (audio ? 20000 : 50000)) return false;
  const head = new Uint8Array(buf.slice(0, 16));
  let text = '';
  for (let i = 0; i < head.length; i++) text += String.fromCharCode(head[i]);
  if (text.indexOf('ftyp') !== -1 || text.startsWith('ID3')) return true;
  if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return true;
  return head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
}

async function tiktokUrlsFromApi(videoId) {
  const hosts = [
    'api16-normal-c-useast1a.tiktokv.com',
    'api19-normal-c-useast1a.tiktokv.com',
    'api22-normal-c-useast2a.tiktokv.com',
  ];
  const urls = [];
  const add = (addr) => {
    const list = (addr && (addr.url_list || addr.UrlList)) || [];
    list.forEach((url) => {
      if (url && urls.indexOf(url) === -1) urls.push(url);
    });
  };
  for (const host of hosts) {
    try {
      const res = await fetch(`https://${host}/aweme/v1/feed/?aweme_id=${videoId}`, {
        headers: { 'User-Agent': TIKTOK_APP_UA, Accept: 'application/json' },
      });
      if (!res.ok) continue;
      const json = await res.json();
      const aweme = (json.aweme_list && json.aweme_list[0]) || json.aweme_detail;
      const video = aweme && aweme.video;
      if (!video) continue;
      add(video.play_addr);
      add(video.download_addr);
      add(video.play_addr_h264);
      (video.bit_rate || []).forEach((row) => add(row.play_addr));
      if (urls.length) break;
    } catch { /* try the next host */ }
  }
  return urls;
}

async function fetchRealVideo(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': TIKTOK_APP_UA, Referer: 'https://www.tiktok.com/' },
    });
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    return looksLikeVideoBytes(buf) ? buf : null;
  } catch {
    return null;
  }
}

function ssstikLinks(html, audioOnly) {
  const scored = [];
  const tags = html.match(/<a\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const href = (tag.match(/href="([^"]+)"/i) || [])[1];
    if (!href || href === '/') continue;
    const url = href.replace(/&amp;/g, '&');
    if (!/^https?:/i.test(url)) continue;
    let score = 0;
    if (audioOnly) {
      if (/mp3|audio|music/i.test(tag + url)) score += 4;
      if (/\.mp4(\?|$)/i.test(url)) score -= 2;
    } else {
      if (/without_watermark|no-watermark|nowatermark/i.test(tag)) score += 4;
      if (/\.mp4(\?|$)/i.test(url)) score += 2;
      if (/music|mp3|audio/i.test(tag + url)) score -= 3;
    }
    if (score > 0) scored.push({ url, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((row) => row.url);
}

async function saveTikTokViaSssTik(fileName, pageUrl, audioOnly, recordId) {
  if (!/\/(?:video|photo)\/\d+/.test(pageUrl || '')) return false;
  const home = await fetch('https://ssstik.io/', { credentials: 'include', redirect: 'follow' });
  const html = await home.text();
  const tt = (html.match(/s_tt\s*=\s*'([^']+)'/) || [])[1];
  const furl = (html.match(/s_furl\s*=\s*'([^']+)'/) || [])[1] || 'abc';
  if (!tt) return false;
  const posted = await fetch(`https://ssstik.io/${furl}?url=dl`, {
    method: 'POST',
    credentials: 'include',
    redirect: 'follow',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'HX-Request': 'true',
      Origin: 'https://ssstik.io',
      Referer: 'https://ssstik.io/',
    },
    body: new URLSearchParams({ id: pageUrl, locale: 'en', tt }).toString(),
  });
  const out = await posted.text();
  const links = ssstikLinks(out, audioOnly);
  for (const url of links) {
    let bytes = null;
    try {
      const file = await fetch(url, { redirect: 'follow' });
      if (file.ok) bytes = await file.arrayBuffer();
    } catch { /* next link */ }
    if (!looksLikeMedia(bytes, !!audioOnly)) continue;
    const saved = await fetch(NATIVE_URL + '/browser-save', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-FDM-Name': encodeURIComponent(fileName || 'video.mp4'),
        'X-FDM-Page': encodeURIComponent(pageUrl),
        'X-FDM-Source': encodeURIComponent(url),
        'X-FDM-Id': recordId || '',
        'X-FDM-Audio': audioOnly ? '1' : '0',
      },
      body: bytes,
    });
    if (saved.ok) return true;
  }
  return false;
}

async function saveTikTokFromApi(fileName, pageUrl) {
  const id = ((pageUrl || '').match(/\/(?:video|photo)\/(\d+)/) || [])[1];
  if (!id) return false;
  const urls = await tiktokUrlsFromApi(id);
  for (const url of urls) {
    const bytes = await fetchRealVideo(url);
    if (!bytes) continue;
    const saved = await fetch(NATIVE_URL + '/browser-save', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-FDM-Name': encodeURIComponent(fileName || 'video.mp4'),
        'X-FDM-Page': encodeURIComponent(pageUrl || ''),
        'X-FDM-Source': encodeURIComponent(url),
      },
      body: bytes,
    });
    if (saved.ok) return true;
  }
  return false;
}

async function saveTikTokFromPage(tabId, fileName, pageUrl, mediaUrl) {
  const bytes = await askPageForMedia(tabId, mediaUrl, pageUrl);
  if (!bytes) return false;
  const saved = await fetch(NATIVE_URL + '/browser-save', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-FDM-Name': encodeURIComponent(fileName || 'video.mp4'),
      'X-FDM-Page': encodeURIComponent(pageUrl || ''),
      'X-FDM-Source': encodeURIComponent(mediaUrl || ''),
    },
    body: bytes,
  });
  return saved.ok;
}

async function handleDownload(tabId, msg, frameId) {
  if (!interceptAllowed()) return;
  try {
    console.log('[FDM-BG] handleDownload:', {
      fileName: buildFilename(msg),
      pageUrl: msg.pageUrl,
      mediaUrl: (msg.url || '').slice(0, 80),
      size: msg.filesize || 0
    });
  } catch {}
  const pageUrl = msg.pageUrl || '';
  const payload = {
    type: 'new-download',
    url: msg.url,
    audioUrl: msg.audioUrl || null,
    fileName: buildFilename(msg),
    size: msg.filesize || 0,
    audioSize: msg.audioFilesize || 0,
    duration: Number(msg.duration) || 0,
    headers: {
      'Referer': pageUrl,
      'User-Agent': msg.userAgent || (typeof navigator !== 'undefined' ? navigator.userAgent : '') || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
    },
    referrer: pageUrl,
    sourcePage: pageUrl,
    frameId: frameId || 0,
    formatId: msg.formatId || '',
    audioFormatId: msg.audioFormatId || '',
    isPageGrab: false,
  };

  payload.audioOnly = !!msg.audioOnly && !msg.transcript;
  if (msg.audioOnly && !msg.transcript && !isTikTokDownload(msg.url, pageUrl)) {
    const ext = String(msg.ext || '').toLowerCase();
    if (!/^(mp3|m4a|aac|wav|flac|ogg|opus|oga|webm)$/.test(ext)) {
      payload.fileName = payload.fileName.replace(/\.[a-z0-9]+$/i, '') + '.m4a';
    }
  }

  await attachRequestCookies(payload, pageUrl);

  if (isTikTokDownload(msg.url, pageUrl)) {
    payload.headers.Referer = pageUrl && /tiktok\.com/i.test(pageUrl) ? pageUrl : 'https://www.tiktok.com/';
    payload.headers.Origin = 'https://www.tiktok.com';
    payload.referrer = payload.headers.Referer;
    try {
      const map = new Map();
      for (const u of [pageUrl, msg.url]) {
        if (!u || u.startsWith('blob:')) continue;
        const list = await chrome.cookies.getAll({ url: u });
        for (const c of list) map.set(c.name, c.value);
      }
      const cookies = [...map.entries()].map(([n, v]) => `${n}=${v}`).join('; ');
      if (cookies) {
        payload.headers.Cookie = cookies;
        payload.cookies = cookies;
      }
    } catch {}
    payload.confirm = true;
    if (msg.audioOnly) payload.fileName = payload.fileName.replace(/\.[a-z0-9]+$/i, '') + '.mp3';
    const reply = await sendToNative(payload);
    broadcastToTab(tabId, { type: 'download-started', fdmId: msg.fdmId });
    if (!reply || !reply.go) return;
    const mediaUrl = String(msg.url || '');
    const directMedia = /^https?:/i.test(mediaUrl) && !/\/@[^/]+\/(?:video|photo)\/\d+/i.test(mediaUrl);
    if (directMedia) return;
    const savedName = reply.fileName || payload.fileName;
    try {
      if (await saveTikTokViaSssTik(savedName, pageUrl, !!msg.audioOnly, reply.id)) return;
      if (!msg.audioOnly && await saveTikTokFromApi(savedName, pageUrl)) return;
      if (!msg.audioOnly && await saveTikTokFromPage(tabId, savedName, pageUrl, msg.url)) return;
    } catch (err) {
      console.warn('[FDM] TikTok page fetch failed', err);
    }
    sendToNative({
      type: 'new-download',
      notice: true,
      fileName: savedName,
      noticeTitle: 'TikTok did not give the file',
      noticeBody: 'The video is playing in the browser, but TikTok refused a second copy. Let it play for a moment, then press Download again.',
    });
    return;
  }

  if (isPlaylistUrl(payload.url)) {
    await attachMediaCookies(payload);
    const dash = /\.mpd(\?|#|$)/i.test(payload.url || '');
    const useBrowser = dash;
    const started = await sendToNative({ ...payload, browserPull: useBrowser, confirm: true });
    if (!started || !started.id || started.go === false) return;
    broadcastToTab(tabId, { type: 'download-started', fdmId: msg.fdmId });
    if (!useBrowser) return;
    pullSessionHls(tabId, frameId, started.id, payload, started.connections).catch((err) => {
      sessionFail(started.id, (err && err.message) || 'HTTP 403');
    });
    return;
  }

  sendToNative(payload);
  broadcastToTab(tabId, { type: 'download-started', fdmId: msg.fdmId });
}

function absoluteMediaUrl(raw, baseUrl) {
  try {
    const resolved = new URL(raw, baseUrl);
    if (!resolved.search && baseUrl) {
      try {
        const base = new URL(baseUrl);
        if (base.search) resolved.search = base.search;
      } catch { /* keep the resolved url */ }
    }
    return resolved.href;
  } catch {
    return raw;
  }
}

function mediaEntries(text, baseUrl) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    const map = line.match(/^#EXT-X-MAP:.*URI="([^"]+)"/i);
    if (map) {
      out.push(absoluteMediaUrl(map[1], baseUrl));
      continue;
    }
    if (!line || line.startsWith('#')) continue;
    if (/\.m3u8(\?|#|$)/i.test(line)) continue;
    out.push(absoluteMediaUrl(line, baseUrl));
  }
  return out;
}

function cachedPlaylist(url) {
  const norm = normalizeUrl(url);
  if (capturedPlaylists.has(norm)) return capturedPlaylists.get(norm);
  for (const [key, text] of capturedPlaylists) {
    if (key.split('?')[0] === norm.split('?')[0]) return text;
  }
  return '';
}

let pageCredentials = '';
const detachedPulls = new Set();
const pullsByTab = new Map();
const keeperTabs = new Map();
const hlsCookieStore = new Map();
let hlsRuleIdCounter = 900000;
const hlsRuleIds = new Map();

async function captureHlsCookies(id, urls) {
  const map = new Map();
  const domains = new Set();
  for (const u of urls) {
    if (!u || String(u).startsWith('blob:')) continue;
    try {
      const list = await chrome.cookies.getAll({ url: u });
      for (const c of list) map.set(c.name, c.value);
      domains.add(new URL(u).hostname);
    } catch {}
  }
  const cookies = [...map.entries()].map(([n, v]) => `${n}=${v}`).join('; ');
  if (cookies) hlsCookieStore.set(id, cookies);
  return cookies;
}

async function installHlsHeaderRules(id, mediaUrl, pageUrl) {
  if (!chrome.declarativeNetRequest) return;
  const cookies = hlsCookieStore.get(id) || '';
  if (!cookies) return;
  let host;
  try { host = new URL(mediaUrl).hostname; } catch { return; }
  let origin = '';
  try { origin = new URL(pageUrl).origin; } catch {}
  const ruleId = ++hlsRuleIdCounter;
  const oldIds = hlsRuleIds.get(id) || [];
  hlsRuleIds.set(id, [...oldIds, ruleId]);
  const requestHeaders = [
    { header: 'Cookie', operation: 'set', value: cookies },
  ];
  if (pageUrl) requestHeaders.push({ header: 'Referer', operation: 'set', value: pageUrl });
  if (origin) requestHeaders.push({ header: 'Origin', operation: 'set', value: origin });
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [{
        id: ruleId,
        priority: 1,
        condition: {
          urlFilter: '||' + host,
          tabIds: [SW_TAB],
          resourceTypes: ['xmlhttprequest', 'media', 'other'],
        },
        action: { type: 'modifyHeaders', requestHeaders },
      }],
    });
    console.log('[FDM] HLS header rule installed for', host, 'ruleId', ruleId);
  } catch (err) {
    console.warn('[FDM] declarativeNetRequest rule failed', err);
  }
}

async function removeHlsHeaderRules(id) {
  const ruleIds = hlsRuleIds.get(id);
  hlsRuleIds.delete(id);
  hlsCookieStore.delete(id);
  if (!ruleIds || !ruleIds.length) return;
  if (!chrome.declarativeNetRequest) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ruleIds });
  } catch {}
}

async function postPiece(id, index, total, body, lane, lanes, range) {
  const headers = {
    'Content-Type': 'application/octet-stream',
    'X-FDM-Id': id,
    'X-FDM-Index': String(index),
    'X-FDM-Total': String(total),
    'X-FDM-Lane': String(lane || 0),
    'X-FDM-Lanes': String(lanes || 0),
  };
  if (range) headers['X-FDM-Range'] = String(range);
  const saved = await fetch(NATIVE_URL + '/session-hls/piece', {
    method: 'POST',
    headers,
    body,
  });
  const ack = await saved.json().catch(() => ({}));
  return { ok: saved.ok, ack };
}

function noteSessionFlight(msg) {
  if (!msg || !msg.id || !Array.isArray(msg.rows) || !msg.rows.length) return;
  fetch(TICK_URL + '/session-hls/tick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: msg.id, rows: msg.rows }),
  }).catch(() => {});
}

async function announceLanes(id, lanes, total) {
  try {
    await fetch(NATIVE_URL + '/session-hls/lanes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, lanes, total: Number(total) || 0 }),
    });
  } catch { /* the first saved piece still tells the app how many connections are open */ }
}

async function bytesFromExtension(url, pageUrl, piece, byteRange) {
  const headers = { Accept: '*/*' };
  if (byteRange) headers.Range = byteRange;
  if (pageUrl) {
    headers.Referer = pageUrl;
    try { headers.Origin = new URL(pageUrl).origin; } catch { /* ignore a bad page url */ }
  }
  const ctrl = new AbortController();
  let idle = setTimeout(() => ctrl.abort(), 20000);
  const bump = () => {
    clearTimeout(idle);
    idle = setTimeout(() => ctrl.abort(), 20000);
  };
  let res;
  try {
    res = await fetch(url, { headers, credentials: 'include', cache: 'no-store', signal: ctrl.signal });
  } catch (err) {
    clearTimeout(idle);
    const aborted = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
    return { status: 0, contentRange: '', error: aborted ? 'timed out' : ((err && err.message) || 'failed') };
  }
  bump();
  const contentRange = res.headers.get('content-range') || '';
  if (piece && piece.id && byteRange && res.status !== 206) {
    clearTimeout(idle);
    return { status: res.status, contentRange, error: 'range refused' };
  }
  if (!res.ok || !res.body) {
    clearTimeout(idle);
    return { status: res.status, contentRange, error: 'HTTP ' + res.status };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  let lastNote = 0;
  const note = (force) => {
    if (!(piece && piece.id)) return;
    const now = Date.now();
    if (!force && now - lastNote < 32) return;
    lastNote = now;
    noteSessionFlight({
      id: piece.id,
      rows: [{ lane: piece.lane || 0, index: piece.index, loaded }],
    });
  };
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      bump();
      chunks.push(step.value);
      loaded += step.value.byteLength;
      note(false);
    }
  } catch (err) {
    clearTimeout(idle);
    const aborted = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
    return { status: 0, contentRange, error: aborted ? 'timed out' : ((err && err.message) || 'failed') };
  }
  clearTimeout(idle);
  note(true);
  const buffer = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (!(piece && piece.id)) {
    return { status: res.status, buffer: buffer.buffer, contentRange, error: '' };
  }
  const posted = await postPiece(piece.id, piece.index, piece.total, buffer.buffer, piece.lane, piece.lanes, byteRange);
  return { status: res.status, size: loaded, contentRange, ack: posted.ack, error: posted.ok ? '' : 'HTTP 403' };
}

async function bytesFromPage(tabId, frameId, url, pageUrl, piece) {
  const byteRange = (piece && piece.range) || '';
  if (tabId == null || tabId < 0 || (piece && piece.id && detachedPulls.has(piece.id))) {
    return bytesFromExtension(url, pageUrl, piece, byteRange);
  }
  const opts = frameId == null ? {} : { frameId };
  console.log('[FDM HLS-PULL] bytesFromPage', { tabId, frameId, piece: !!(piece && piece.id), range: !!byteRange, url: url.slice(0, 80) });
  try {
    const res = await chrome.tabs.sendMessage(tabId, {
      type: 'fdm-page-fetch',
      url,
      credentials: pageCredentials,
      range: byteRange,
      progress: piece && piece.id ? { id: piece.id, lane: piece.lane || 0, index: piece.index } : null,
    }, opts);
    console.log('[FDM HLS-PULL] page-fetch result', { status: res && res.status, error: res && res.error, size: res && res.size, hasB64: !!(res && res.buffer64) });
    if (res && res.credentials) pageCredentials = res.credentials;
    const pageGone = !!(res && (res.aborted || res.error === 'aborted'));
    if (pageGone && piece && piece.id) detachedPulls.add(piece.id);
    if (!pageGone) {
    let buf = res && res.buffer;
    if (res && res.buffer64 && !buf) {
      const bin = atob(res.buffer64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      buf = u8.buffer;
    }
    const contentRange = (res && res.contentRange) || '';
    if (piece && piece.id && byteRange && buf && (res && res.status) !== 206) {
      return { status: (res && res.status) || 200, contentRange, error: 'range refused' };
    }
    if (piece && piece.id && buf && (res.status || 200) < 400 && !res.error) {
      const posted = await postPiece(piece.id, piece.index, piece.total, buf, piece.lane, piece.lanes, byteRange);
      return { status: res.status, size: res.size || buf.byteLength, contentRange, ack: posted.ack, error: posted.ok ? '' : 'post failed' };
    }
    if (!piece && buf && (res.status || 200) < 400 && !res.error) return { ...res, buffer: buf, contentRange };
    }
  } catch (err) {
    console.warn('[FDM HLS-PULL] sendMessage failed', err && err.message);
    if (piece && piece.id) detachedPulls.add(piece.id);
  }
  console.log('[FDM HLS-PULL] fallback to service worker fetch');
  return bytesFromExtension(url, pageUrl, piece, byteRange);
}

async function textFromPage(tabId, frameId, url, pageUrl) {
  const saved = cachedPlaylist(url);
  if (saved && /#EXTM3U/i.test(saved)) return saved;
  const res = await bytesFromPage(tabId, frameId, url, pageUrl);
  if (!res || !res.buffer || (res.status || 0) >= 400) {
    throw new Error((res && res.error) || ('HTTP ' + ((res && res.status) || 403)));
  }
  const text = new TextDecoder().decode(res.buffer);
  if (!/#EXTM3U/i.test(text)) throw new Error('HTTP ' + (res.status || 403));
  return text;
}

async function sessionFail(id, message) {
  try {
    await fetch(NATIVE_URL + '/session-hls/fail', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, message: message || 'HTTP 403' }),
    });
  } catch { /* the app already closed the download */ }
}

function playlistLocked(text) {
  const keys = String(text || '').match(/#EXT-X-KEY:[^\n]*/gi) || [];
  return keys.some((line) => {
    const method = (line.match(/METHOD=([^,\s]+)/i) || [])[1] || '';
    return method && !/^NONE$/i.test(method);
  });
}

function mediaPieces(text, baseUrl) {
  const out = [];
  let pending = null;
  let offset = 0;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const ranged = line.match(/^#EXT-X-BYTERANGE:\s*(\d+)(?:@(\d+))?/i);
    if (ranged) {
      const length = Number(ranged[1]);
      const start = ranged[2] != null ? Number(ranged[2]) : offset;
      if (length > 0 && start >= 0) {
        pending = { start, length };
        offset = start + length;
      }
      continue;
    }
    if (line.startsWith('#')) continue;
    if (/\.m3u8(\?|#|$)/i.test(line)) continue;
    const range = pending ? `bytes=${pending.start}-${pending.start + pending.length - 1}` : '';
    out.push({ url: absoluteMediaUrl(line, baseUrl), range });
    pending = null;
  }
  return out;
}

async function rangedFilePieces(tabId, frameId, url, pageUrl, lanes) {
  const probe = await bytesFromPage(tabId, frameId, url, pageUrl, { range: 'bytes=0-1' });
  const match = /\/(\d+)\s*$/.exec(String(probe && probe.contentRange || ''));
  const size = match ? Number(match[1]) : 0;
  if (!probe || probe.status !== 206 || !(size > 1024 * 1024)) return null;
  const count = Math.max(2, Math.min(lanes, Math.floor(size / (256 * 1024)) || 1));
  if (count < 2 || count > lanes) return null;
  const chunk = Math.floor(size / count);
  const pieces = [];
  for (let i = 0; i < count; i++) {
    const start = i * chunk;
    const end = i === count - 1 ? size - 1 : start + chunk - 1;
    pieces.push({ url, range: `bytes=${start}-${end}` });
  }
  return pieces;
}

async function holdSession(id, hold) {
  try {
    await fetch(NATIVE_URL + '/session-hls/hold', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, hold: !!hold }),
    });
  } catch { /* the app is closed */ }
}

async function abortPagePull(tabId, frameId) {
  try {
    const opts = frameId == null ? {} : { frameId };
    await chrome.tabs.sendMessage(tabId, { type: 'fdm-pull-abort' }, opts);
  } catch { /* the frame is gone */ }
}

function rememberPull(tabId, id) {
  if (tabId == null || tabId < 0 || !id) return;
  let ids = pullsByTab.get(tabId);
  if (!ids) {
    ids = new Set();
    pullsByTab.set(tabId, ids);
  }
  ids.add(id);
}

function forgetPull(tabId, id) {
  const ids = pullsByTab.get(tabId);
  if (!ids) return;
  ids.delete(id);
  if (!ids.size) pullsByTab.delete(tabId);
}

function waitForTab(tabId) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      setTimeout(resolve, 600);
    };
    const timer = setTimeout(done, 12000);
    function onUpdated(id, info) {
      if (id === tabId && info.status === 'complete') done();
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab && tab.status === 'complete') done();
    }).catch(() => done());
  });
}

async function openKeeperTab(pageUrl) {
  if (!pageUrl) return null;
  try {
    const tab = await chrome.tabs.create({ url: pageUrl, active: false });
    if (!tab || tab.id == null) return null;
    await waitForTab(tab.id);
    return tab.id;
  } catch {
    return null;
  }
}

async function pullSessionHls(tabId, frameId, id, payload, connections) {
  console.log('[FDM HLS-PULL] START pullSessionHls', { tabId, frameId, id, url: (payload.url || '').slice(0, 80) });
  rememberPull(tabId, id);
  await holdSession(id, true);
  try {
    return await pullSessionHlsInner(tabId, frameId, id, payload, connections);
  } finally {
    forgetPull(tabId, id);
    detachedPulls.delete(id);
    await removeHlsHeaderRules(id);
    await holdSession(id, false);
    const keeper = keeperTabs.get(id);
    if (keeper != null && keeper === tabId) {
      keeperTabs.delete(id);
      chrome.tabs.remove(keeper).catch(() => {});
    }
  }
}

async function pullSessionHlsInner(tabId, frameId, id, payload, connections) {
  const pageUrl = payload.referrer || payload.sourcePage || '';
  let mediaUrl = payload.url;
  await captureHlsCookies(id, [mediaUrl, pageUrl]);
  await installHlsHeaderRules(id, mediaUrl, pageUrl);
  const fetchText = async (url) => {
    const saved = cachedPlaylist(url);
    if (saved && /#EXTM3U/i.test(saved)) return saved;
    const res = await bytesFromExtension(url, pageUrl, null, '');
    if (!res || !res.buffer || (res.status || 0) >= 400) {
      throw new Error((res && res.error) || ('HTTP ' + ((res && res.status) || 403)));
    }
    const t = new TextDecoder().decode(res.buffer);
    if (!/#EXTM3U/i.test(t)) throw new Error('HTTP ' + (res.status || 403));
    return t;
  };
  let text = await fetchText(mediaUrl);
  console.log('[FDM HLS-PULL] playlist fetched, length:', text.length, 'isVariant:', !/#EXT-X-STREAM-INF/i.test(text));
  if (/#EXT-X-STREAM-INF/i.test(text)) {
    const variants = parseMasterPlaylist(text, mediaUrl).filter((row) => row && row.hasVideo !== false && row.url);
    const wanted = ((payload.fileName || '').match(/_(\d{3,4})p/i) || [])[1];
    const pick = variants.find((row) => String(row.height) === wanted || String(row.quality || '').toLowerCase().startsWith(String(wanted || ''))) || variants[0];
    if (!pick) throw new Error('HTTP 403');
    mediaUrl = pick.url;
    await captureHlsCookies(id, [mediaUrl, pageUrl]);
    await installHlsHeaderRules(id, mediaUrl, pageUrl);
    text = await fetchText(mediaUrl);
  }
  let pieces = mediaPieces(text, mediaUrl);
  if (!pieces.length) throw new Error('HTTP 403');
  const wantedLanes = Math.max(1, Math.min(32, Number(connections) || 8));
  if (pieces.length === 1 && !pieces[0].range && !playlistLocked(text)) {
    const probe = await bytesFromExtension(pieces[0].url, pageUrl, { range: 'bytes=0-1' }, 'bytes=0-1');
    const match = /\/(\d+)\s*$/.exec(String(probe && probe.contentRange || ''));
    const size = match ? Number(match[1]) : 0;
    if (probe && probe.status === 206 && size > 1024 * 1024) {
      const count = Math.max(2, Math.min(wantedLanes, Math.floor(size / (256 * 1024)) || 1));
      if (count >= 2 && count <= wantedLanes) {
        const chunk = Math.floor(size / count);
        const split = [];
        for (let i = 0; i < count; i++) {
          const start = i * chunk;
          const end = i === count - 1 ? size - 1 : start + chunk - 1;
          split.push({ url: pieces[0].url, range: `bytes=${start}-${end}` });
        }
        pieces = split;
      }
    }
  }
  const lanes = Math.min(wantedLanes, pieces.length);
  await announceLanes(id, lanes, pieces.length);
  let cursor = 0;
  let failure = null;
  const pullPiece = async (item, piece) => {
    let last = null;
    let beatTimer = 0;
    const stopBeat = () => clearInterval(beatTimer);
    const beat = async () => {
      try {
        const status = await fetch(NATIVE_URL + '/session-hls/status?id=' + encodeURIComponent(id));
        const body = await status.json();
        if (body && (body.paused || body.stopped)) {
          stopBeat();
        }
      } catch { /* the next status check handles it */ }
    };
    beatTimer = setInterval(() => { beat().catch(() => {}); }, 400);
    beat().catch(() => {});
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        let gate = {};
        try {
          const status = await fetch(NATIVE_URL + '/session-hls/status?id=' + encodeURIComponent(id));
          gate = await status.json();
        } catch { /* a refused piece stops the lane */ }
        if (gate.paused || gate.stopped) {
          return { aborted: true, ack: { status: 'paused', paused: !!gate.paused } };
        }
        const byteRange = (piece && piece.range) || '';
        const res = await bytesFromExtension(item.url, pageUrl, piece, byteRange);
        if (res && (res.aborted || res.error === 'aborted')) return { aborted: true, ack: { status: 'paused', paused: true } };
        const ack = (res && res.ack) || {};
        if (ack.paused || ack.status === 'stopped' || ack.status === 'paused') return res;
        const failed = !res || res.error || (res.status || 0) >= 400 || ack.status === 'error';
        if (!failed) return res;
        last = res;
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
      }
      return last;
    } finally {
      stopBeat();
    }
  };
  const skip = new Set();
  const retry = [];
  let leave = false;
  const worker = async (lane) => {
    while (!failure && !leave) {
      let body = {};
      try {
        const status = await fetch(NATIVE_URL + '/session-hls/status?id=' + encodeURIComponent(id));
        body = await status.json();
      } catch { /* keep going until a piece is refused */ }
      if (Array.isArray(body.have)) {
        for (const index of body.have) skip.add(Number(index));
      }
      if (body.paused) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        continue;
      }
      if (body.stopped) {
        leave = true;
        return;
      }
      const index = retry.length ? retry.shift() : cursor++;
      if (index >= pieces.length) return;
      if (skip.has(index)) continue;
      const item = pieces[index];
      const res = await pullPiece(item, {
        id,
        index,
        total: pieces.length,
        lane,
        lanes,
        range: item.range || '',
      });
      const ack = (res && res.ack) || {};
      if (res && (res.aborted || ack.paused || ack.status === 'paused')) {
        retry.push(index);
        continue;
      }
      if (ack.status === 'stopped') {
        leave = true;
        return;
      }
      if (!res || res.error || (res.status || 0) >= 400 || ack.status === 'error') {
        failure = new Error((res && (res.error || (res.ack && res.ack.message))) || ('HTTP ' + ((res && res.status) || 403)));
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: lanes }, (_, lane) => worker(lane)));
  if (leave) return;
  if (failure) {
    await sessionFail(id, failure.message);
    return;
  }
  const done = await fetch(NATIVE_URL + '/session-hls/finish', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, total: pieces.length }),
  });
  const result = await done.json().catch(() => ({}));
  if (!done.ok || (result && result.status === 'error')) {
    await sessionFail(id, (result && result.message) || 'HTTP 403');
  }
}

async function attachMediaCookies(payload) {
  const urls = [payload.referrer, payload.sourcePage, payload.url];
  const text = cachedPlaylist(payload.url);
  const found = String(text || '').match(/https?:\/\/[^ \s"'<>]+/gi) || [];
  for (const item of found.slice(0, 40)) urls.push(item);
  const map = new Map();
  for (const part of String(payload.cookies || '').split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq > 0) map.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }
  const hosts = new Set();
  for (const item of urls) {
    try { hosts.add(new URL(item).hostname); } catch { /* skip a bad address */ }
  }
  for (const host of hosts) {
    try {
      const list = await chrome.cookies.getAll({ domain: host });
      for (const cookie of list) map.set(cookie.name, cookie.value);
    } catch { /* this host has no cookie jar entry */ }
  }
  const cookies = [...map.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  if (!cookies) return;
  payload.headers = payload.headers || {};
  payload.headers.Cookie = cookies;
  payload.cookies = cookies;
}

async function attachRequestCookies(payload, pageUrl) {
  if (pageUrl) {
    try { payload.headers.Origin = new URL(pageUrl).origin; } catch { /* ignore bad page url */ }
  }
  try {
    const map = new Map();
    for (const u of [pageUrl, payload.url, payload.audioUrl]) {
      if (!u || String(u).startsWith('blob:')) continue;
      const list = await chrome.cookies.getAll({ url: u });
      for (const c of list) map.set(c.name, c.value);
    }
    const cookies = [...map.entries()].map(([n, v]) => `${n}=${v}`).join('; ');
    if (cookies) {
      payload.headers.Cookie = cookies;
      payload.cookies = cookies;
    }
  } catch { /* download still goes out with the referer */ }
}

function buildFilename(msg) {
  let title = (msg.pageTitle || '').replace(/[<>:"/\\|?*]/g, '_').trim();
  const generic = !title || /^(video|download|file)$/i.test(title);
  if (generic && msg.url) {
    try {
      const base = decodeURIComponent(new URL(msg.url).pathname.split('/').pop() || '');
      title = base.replace(/\.(m3u8|mpd|mp4|webm|mkv|ts|m4s)(\?.*)?$/i, '').replace(/[<>:"/\\|?*]+/g, '_').trim();
    } catch { title = ''; }
  }
  if (!title) title = 'video';
  if (title.length > 100) title = title.substring(0, 100);
  const ext = msg.ext || 'mp4';
  const quality = String(msg.quality || '').replace(/[<>:"/\\|?*\s]+/g, '');
  const q = quality ? `_${quality}` : '';
  if (q && title.toLowerCase().endsWith(q.toLowerCase())) return `${title}.${ext}`;
  return `${title}${q}.${ext}`;
}

function broadcastToTab(tabId, msg) {
  const ports = tabPorts.get(tabId);
  if (ports) for (const p of ports) safePost(p, msg);
}

async function sendToNative(msg) {
  try {
    const res = await fetch(NATIVE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(msg),
    });
    return await res.json().catch(() => ({ ok: res.ok }));
  } catch {
    console.warn('[FDM] Could not reach Flash DM app');
    return null;
  }
}

const takenDownloads = new Set();
const waitingFilename = new Map();
const pendingGates = new Map();

const FALLBACK_EXTENSIONS = [
  '7z', 'aac', 'apk', 'avi', 'bin', 'deb', 'dmg', 'doc', 'docx', 'exe', 'flac',
  'flv', 'gz', 'iso', 'm4a', 'mkv', 'mov', 'mp3', 'mp4', 'mpeg', 'msi', 'ogg',
  'pdf', 'rar', 'tar', 'wav', 'webm', 'zip',
];

let detectedBrowserKey = null;

try {
  if (typeof chrome !== 'undefined' && (chrome.braveShields || chrome.brave)) {
    detectedBrowserKey = 'brave';
  }
} catch {}

if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
  try {
    chrome.storage.local.get(['fdmBrowserKey'], (data) => {
      if (data && data.fdmBrowserKey) {
        detectedBrowserKey = data.fdmBrowserKey;
      }
    });
  } catch {}
}

let currentButtonStyle = 'square';

function updateActionIcon(style) {
  const isCircle = style === 'circle';
  const prefix = isCircle ? 'icons/icon-circle-' : 'icons/icon-square-';
  if (chrome.action && typeof chrome.action.setIcon === 'function') {
    chrome.action.setIcon({
      path: {
        16: prefix + '16.png',
        48: prefix + '48.png',
        128: prefix + '128.png',
      },
    }).catch(() => {});
  }
}

function broadcastButtonStyle(style) {
  currentButtonStyle = style === 'circle' ? 'circle' : 'square';
  updateActionIcon(currentButtonStyle);
  const msg = { type: 'set-button-style', style: currentButtonStyle };
  for (const ports of tabPorts.values()) {
    for (const port of ports) safePost(port, msg);
  }
  if (chrome.tabs && chrome.tabs.query) {
    chrome.tabs.query({}, (tabs) => {
      for (const tab of tabs || []) {
        if (tab && tab.id != null) {
          chrome.tabs.sendMessage(tab.id, msg).catch(() => {});
        }
      }
    });
  }
}

if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
  chrome.storage.local.get({ buttonStyle: 'square' }, (stored) => {
    currentButtonStyle = stored && stored.buttonStyle === 'circle' ? 'circle' : 'square';
    updateActionIcon(currentButtonStyle);
  });
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'button-style-changed') {
      broadcastButtonStyle(msg.style);
      return;
    }
    if (msg && msg.type === 'settings-changed') {
      refreshExtSettings().then(pushSettings);
      return;
    }
    if (msg && msg.type === 'fdm-browser-detected' && msg.browser) {
      if (detectedBrowserKey !== msg.browser) {
        detectedBrowserKey = msg.browser;
        try {
          chrome.storage.local.set({ fdmBrowserKey: msg.browser });
        } catch {}
        refreshExtSettings();
      }
    }
  });
}

function browserKey() {
  if (detectedBrowserKey) return detectedBrowserKey;
  if (typeof chrome !== 'undefined' && (chrome.braveShields || chrome.brave)) return 'brave';
  if (typeof navigator !== 'undefined' && navigator.brave) return 'brave';
  const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
  if (/Edg\//.test(ua)) return 'edge';
  if (/OPR\//.test(ua) || /Opera\//.test(ua)) return 'opera';
  if (/Firefox\//.test(ua)) return 'firefox';
  if (/Vivaldi\//.test(ua)) return 'vivaldi';
  if (/Chromium\//.test(ua)) return 'chromium';
  if (/Chrome\//.test(ua)) return 'chrome';
  if (/Safari\//.test(ua)) return 'safari';
  return 'chrome';
}

function thisBrowserAllowed() {
  const detected = catchSlice() && catchSlice().detected;
  const key = browserKey();
  if (Array.isArray(detected) && detected.length) {
    const row = detected.find((item) => item && item.id === key);
    if (!row) return true;
    return row.enabled !== false;
  }
  const browsers = catchSlice() && catchSlice().browsers;
  if (!browsers) return true;
  return browsers[key] !== false;
}

function fileExt(value) {
  const clean = String(value || '').split('?')[0].split('#')[0];
  const base = clean.split(/[/\\]/).pop() || '';
  const match = base.match(/\.([a-z0-9]{1,8})$/i);
  return match ? match[1].toLowerCase() : '';
}

function listedExtensions() {
  const types = extSettings && extSettings.types;
  const list = types && Array.isArray(types.extensions) ? types.extensions : [];
  const cleaned = list
    .map((ext) => String(ext || '').replace(/^\./, '').trim().toLowerCase())
    .filter(Boolean);
  return cleaned.length ? cleaned : FALLBACK_EXTENSIONS.slice();
}

function fileTooSmall(item) {
  const min = Number(catchSlice() && catchSlice().minCaptureKB) || 0;
  if (!min || !item) return false;
  const bytes = item.fileSize > 0 ? item.fileSize : (item.totalBytes > 0 ? item.totalBytes : 0);
  if (!bytes) return false;
  return bytes < min * 1024;
}

function extensionListed(name, url) {
  const list = listedExtensions();
  if (!list.length) return false;
  const ext = fileExt(name) || fileExt(nameFromUrl(url)) || fileExt(url);
  return !!ext && list.includes(ext);
}

function hostBlocked(url) {
  let host = '';
  let href = '';
  try {
    const parsed = new URL(url);
    host = parsed.hostname.toLowerCase();
    href = parsed.href;
  } catch {
    return false;
  }
  const types = (extSettings && extSettings.types) || {};
  const sites = Array.isArray(types.skipSites) ? types.skipSites : [];
  for (const raw of sites) {
    const pattern = String(raw || '').trim().toLowerCase();
    if (!pattern) continue;
    const bare = pattern.replace(/^\*\./, '');
    if (pattern.startsWith('*.')) {
      if (host === bare || host.endsWith('.' + bare)) return true;
    } else if (host === bare || host.endsWith('.' + bare)) {
      return true;
    }
  }
  const addresses = Array.isArray(types.skipAddresses) ? types.skipAddresses : [];
  return addresses.some((pattern) => addressBlocked(href, pattern));
}

function addressBlocked(href, pattern) {
  const raw = String(pattern || '').trim().toLowerCase();
  if (!raw) return false;
  if (!raw.includes('*')) return href.startsWith(raw);
  const body = raw.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(body, 'i').test(href);
}

function cleanDownloadName(raw) {
  let name = String(raw || '').trim().split(/[/\\]/).pop() || '';
  try { name = decodeURIComponent(name); } catch { /* already decoded */ }
  name = name.replace(/\.crdownload$/i, '').replace(/[<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim();
  name = name.replace(/[. ]+$/g, '');
  if (!name || /^unconfirmed\b/i.test(name)) return '';
  if (/^(download|file|document)$/i.test(name)) return '';
  return name.slice(0, 180);
}

function nameFromUrl(url) {
  try {
    const seg = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '');
    const clean = cleanDownloadName(seg);
    if (!clean) return '';
    return fileExt(clean) ? clean : '';
  } catch {
    return '';
  }
}

function ensureExtension(name, url) {
  if (!name) return '';
  if (fileExt(name)) return name;
  const ext = fileExt(nameFromUrl(url));
  return ext ? `${name}.${ext}` : name;
}

function sameStem(a, b) {
  const stem = (value) => String(value || '').replace(/\.[a-z0-9]{1,8}$/i, '').toLowerCase();
  return !!a && !!b && stem(a) === stem(b);
}

function isUrlSlug(name, url) {
  return sameStem(name, nameFromUrl(url));
}

function bestDownloadName(item) {
  const url = item.finalUrl || item.url || '';
  const header = dispositionName(url);
  const fromBrowser = cleanDownloadName(item.filename);
  if (header && !isUrlSlug(header, url)) return ensureExtension(header, url);
  if (fromBrowser && !isUrlSlug(fromBrowser, url)) return ensureExtension(fromBrowser, url);
  if (item._nameReady) return ensureExtension(fromBrowser || header || nameFromUrl(url), url);
  return '';
}

async function appIsUp() {
  try {
    const res = await fetch(NATIVE_URL + '/ping', {
      headers: {
        'X-FDM-Browser': browserKey(),
      },
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function cookiesFor(urls) {
  const map = new Map();
  for (const url of urls) {
    if (!url || url.startsWith('blob:') || url.startsWith('data:')) continue;
    try {
      const list = await chrome.cookies.getAll({ url });
      for (const cookie of list) map.set(cookie.name, cookie.value);
    } catch { /* cookie store blocked */ }
  }
  return [...map.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

async function pageFromTab(tabId) {
  if (tabId == null || tabId < 0) return '';
  try {
    const tab = await chrome.tabs.get(tabId);
    return (tab && tab.url) || '';
  } catch {
    return '';
  }
}

async function takeBrowserDownload(item, fileName) {
  const url = item.finalUrl || item.url;
  const up = await appIsUp();
  if (!up) {
    takenDownloads.delete(item.id);
    return false;
  }
  const captured = lookupSent(url);
  const headerMap = captured && captured.headers;
  const tabPage = captured ? await pageFromTab(captured.tabId) : '';
  const page = firstHumanPage([
    captured && captured.documentUrl,
    tabPage,
    item.referrer,
  ]) || item.referrer || '';
  let headers;
  let cookies = '';
  let exactHeaders = false;
  if (headerMap && Object.keys(headerMap).length) {
    headers = Object.assign({}, headerMap);
    cookies = headerValue(headers, 'cookie');
    exactHeaders = true;
  } else {
    cookies = await cookiesFor([url, page]);
    headers = { 'User-Agent': navigator.userAgent };
    if (page) headers.Referer = page;
    if (cookies) headers.Cookie = cookies;
  }
  const result = await sendToNative({
    type: 'new-download',
    url,
    fileName: fileName || '',
    size: item.fileSize > 0 ? item.fileSize : (item.totalBytes > 0 ? item.totalBytes : 0),
    headers,
    referrer: headerValue(headers, 'referer') || page,
    cookies,
    sourcePage: page,
    isPageGrab: false,
    immediate: true,
    exactHeaders,
  });
  const started = !!(result && result.status === 'started');
  if (!started) takenDownloads.delete(item.id);
  return started;
}

const EXT_STARTED = Date.now();

function isOldDownload(item) {
  if (!item) return true;
  if (item.state === 'complete' || item.state === 'interrupted') return true;
  if (item.paused) return true;
  if ((item.bytesReceived || 0) > 0) return true;
  const started = Date.parse(item.startTime || '');
  return Number.isFinite(started) && started < EXT_STARTED - 4000;
}

async function considerBrowserDownload(item) {
  if (!item || takenDownloads.has(item.id)) return;
  if (isOldDownload(item)) return;
  await refreshExtSettings();
  await ensureBrowserOnly();
  if (!extSettings) return;
  if (!interceptAllowed() || !thisBrowserAllowed()) return;
  const url = item.finalUrl || item.url || '';
  if (!/^https?:\/\//i.test(url)) return;
  if (blockedFromApp(url, item)) return;
  const name = bestDownloadName(item);
  const headerName = dispositionName(url);
  if (!item._nameReady && !headerName) {
    if (!waitingFilename.has(item.id)) {
      waitingFilename.set(item.id, item);
      setTimeout(() => {
        const waiting = waitingFilename.get(item.id);
        if (!waiting || takenDownloads.has(waiting.id)) return;
        waitingFilename.delete(item.id);
        waiting._nameReady = true;
        considerBrowserDownload(waiting);
      }, 2500);
    }
    return;
  }
  waitingFilename.delete(item.id);
  if (isCaptureDownload(item)) return;
  if (!extensionListed(name, url)) return;
  if (takenDownloads.has(item.id)) return;
  const up = await appIsUp();
  if (!up) return;
  takenDownloads.add(item.id);
  await cancelDownload(item.id);
  const started = await takeBrowserDownload(item, name);
  if (!started) {
    console.log('[FDM] browser download cancelled but the app did not start', { id: item.id });
  }
}

function downloadUrlOf(item) {
  return (item && (item.finalUrl || item.url)) || '';
}

function sameCaptureUrl(left, right) {
  try {
    const a = new URL(left);
    const b = new URL(right);
    if (a.href.split('#')[0] === b.href.split('#')[0]) return true;
    return a.hostname === b.hostname && a.pathname === b.pathname;
  } catch {
    return String(left || '') === String(right || '');
  }
}

function isCaptureDownload(item) {
  if (!item || captureFileTabs.size === 0) return false;
  const url = downloadUrlOf(item);
  const referrer = item.referrer || '';
  for (const [, entry] of captureFileTabs) {
    if (!entry) continue;
    if (entry.url && sameCaptureUrl(entry.url, url)) return true;
    if (entry.pageUrl && sameCaptureUrl(entry.pageUrl, url)) return true;
    if (entry.pageUrl && sameCaptureUrl(entry.pageUrl, referrer)) {
      // A confirmation page is a document, not the file this capture is waiting for.
      if (isHumanPage(url)) continue;
      return true;
    }
  }
  return false;
}

function takeoverDecision(item) {
  if (!item || isOldDownload(item)) return { take: false };
  if (isCaptureDownload(item)) return { take: false, own: true };
  if (!extSettings || !interceptAllowed() || !thisBrowserAllowed()) return { take: false };
  const url = downloadUrlOf(item);
  if (!/^https?:\/\//i.test(url) || blockedFromApp(url, item)) return { take: false };
  const headerName = dispositionName(url);
  const named = bestDownloadName(item) || headerName;
  const knownExt = fileExt(named) || fileExt(cleanDownloadName(item.filename)) || fileExt(url);
  if (!item._nameReady && !headerName && !knownExt) return { take: false, wait: true };
  if (!extensionListed(named, url)) return { take: false };
  if (fileTooSmall(item)) return { take: false };
  return { take: true, name: named || nameFromUrl(url) };
}

function closeGate(id) {
  const gate = pendingGates.get(id);
  if (!gate || gate.closed) return;
  gate.closed = true;
  if (gate.timer) clearTimeout(gate.timer);
  pendingGates.delete(id);
  // Suggest while the download is still in progress. Calling it after cancel
  // makes Chrome report "Download must be in progress".
  try { gate.suggest(); } catch { /* download already settled */ }
}

function takeGate(id) {
  closeGate(id);
  return cancelDownload(id);
}

function cancelDownload(id) {
  return new Promise((resolve) => {
    try {
      chrome.downloads.cancel(id, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

function gateBrowserDownload(item, suggest) {
  const id = item && item.id;
  if (id == null) {
    try { suggest(); } catch { /* nothing to settle */ }
    return;
  }
  if (isCaptureDownload(item)) {
    console.log('[FDM CAPTURE] skipping takeover for capture-tab download', { downloadId: id, url: (item.url || '').slice(0, 120) });
    takenDownloads.add(id);
    try { suggest(); } catch { /* already settled */ }
    cancelDownload(id);
    return;
  }
  const existing = pendingGates.get(id);
  if (existing && !existing.closed) {
    existing.item = Object.assign(existing.item, item);
    existing.suggest = suggest;
  } else {
    pendingGates.set(id, { item, suggest, timer: 0, busy: false, closed: false, rerun: false });
  }
  settleGate(id);
}

function settleGate(id) {
  const gate = pendingGates.get(id);
  if (!gate || gate.closed || gate.busy) return;
  gate.busy = true;
  (async () => {
    try {
      await refreshExtSettings();
      await ensureBrowserOnly();
      if (gate.closed) return;
      const decision = takeoverDecision(gate.item);
      if (decision.wait) {
        gate.busy = false;
        if (gate.rerun) {
          gate.rerun = false;
          settleGate(id);
          return;
        }
        if (!gate.timer) {
          gate.timer = setTimeout(() => {
            gate.timer = 0;
            if (gate.closed) return;
            gate.item._nameReady = true;
            settleGate(id);
          }, 1500);
        }
        return;
      }
      if (decision.own || isCaptureDownload(gate.item)) {
        takenDownloads.add(id);
        await takeGate(id);
        return;
      }
      if (!decision.take || takenDownloads.has(id)) {
        closeGate(id);
        return;
      }
      const up = await appIsUp();
      if (gate.closed) return;
      if (!up) {
        closeGate(id);
        return;
      }
      const item = gate.item;
      const name = decision.name;
      takenDownloads.add(id);
      waitingFilename.delete(id);
      await takeGate(id);
      const started = await takeBrowserDownload(item, name);
      if (!started) {
        console.log('[FDM] browser download cancelled but the app did not start', { id });
      }
    } catch {
      closeGate(id);
    }
  })();
}

if (chrome.downloads && chrome.downloads.onCreated) {
  if (chrome.downloads.onDeterminingFilename) {
    // Hold the download here, before Chrome opens the save dialog. suggest()
    // is called with no filename so a download we leave to Chrome still opens
    // in the last folder. A download the app takes is released, then cancelled.
    chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
      gateBrowserDownload(item, suggest);
      return true;
    });
  } else {
    chrome.downloads.onCreated.addListener((item) => {
      considerBrowserDownload(item);
    });
  }
  chrome.downloads.onChanged.addListener((delta) => {
    if (!delta.filename || !delta.filename.current) return;
    const gate = pendingGates.get(delta.id);
    if (gate && !gate.closed) {
      gate.item.filename = delta.filename.current;
      gate.item._nameReady = true;
      if (gate.busy) gate.rerun = true;
      else settleGate(delta.id);
      return;
    }
    const waiting = waitingFilename.get(delta.id);
    if (!waiting || takenDownloads.has(delta.id)) return;
    waiting.filename = delta.filename.current;
    waiting._nameReady = true;
    considerBrowserDownload(waiting);
  });
}

refreshExtSettings().then(pushSettings);
setInterval(() => refreshExtSettings().then(pushSettings), 15000);
try {
  chrome.alarms.create('fdm-beat', { periodInMinutes: 1 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === 'fdm-beat') refreshExtSettings().then(pushSettings);
  });
} catch { /* this browser has no alarms API */ }

const resumePulls = new Set();

async function findPageTarget(pageUrl, frameId) {
  if (!pageUrl) return null;
  let wanted = '';
  try { wanted = new URL(pageUrl).href.split('#')[0]; } catch { return null; }
  const tabs = await chrome.tabs.query({});
  const tab = tabs.find((row) => row && row.url && row.url.split('#')[0] === wanted);
  if (!tab || tab.id == null) return null;
  return { tabId: tab.id, frameId: Number(frameId) || 0 };
}

async function resumePendingPulls() {
  let list = [];
  try {
    const res = await fetch(NATIVE_URL + '/session-hls/pending');
    list = await res.json();
  } catch { return; }
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (!item || !item.id || resumePulls.has(item.id)) continue;
    resumePulls.add(item.id);
    const payload = {
      url: item.url,
      referrer: item.sourcePage,
      sourcePage: item.sourcePage,
      fileName: item.fileName || '',
    };
    const target = await findPageTarget(item.sourcePage, item.frameId);
    const run = async () => {
      if (target) return pullSessionHls(target.tabId, target.frameId, item.id, payload, item.connections);
      try {
        return await pullSessionHls(-1, 0, item.id, payload, item.connections);
      } catch (err) {
        const keeper = await openKeeperTab(item.sourcePage);
        if (keeper == null) throw err;
        keeperTabs.set(item.id, keeper);
        return pullSessionHls(keeper, 0, item.id, payload, item.connections);
      }
    };
    run()
      .catch((err) => sessionFail(item.id, (err && err.message) || 'HTTP 403'))
      .finally(() => resumePulls.delete(item.id));
  }
}

const filePulls = new Set();

async function fileStatus(id) {
  const res = await fetch(NATIVE_URL + '/session-file/status?id=' + encodeURIComponent(id));
  return res.json().catch(() => ({ status: 'stopped' }));
}

async function postFileChunk(id, offset, bytes, total) {
  const res = await fetch(NATIVE_URL + '/session-file/chunk', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-FDM-Id': id,
      'X-FDM-Offset': String(offset),
      'X-FDM-Total': String(total || 0),
    },
    body: bytes,
  });
  return res.json().catch(() => ({ status: 'error' }));
}

async function fileNote(id, path, body) {
  const res = await fetch(NATIVE_URL + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ id }, body || {})),
  }).catch(() => null);
  if (!res) return null;
  return res.json().catch(() => null);
}

const captureFileTabs = new Map();
const captureEpoch = new Map();

function retireCaptures(id) {
  const epoch = (captureEpoch.get(id) || 0) + 1;
  captureEpoch.set(id, epoch);
  for (const [tabId, entry] of captureFileTabs) {
    if (!entry || entry.id !== id || entry.pulling) continue;
    captureFileTabs.delete(tabId);
    chrome.tabs.remove(tabId).catch(() => {});
  }
  return epoch;
}

async function humanPageFor(item) {
  const url = (item && (item.finalUrl || item.url)) || '';
  const captured = lookupSent(url);
  const tabPage = captured ? await pageFromTab(captured.tabId) : '';
  const direct = firstHumanPage([
    item && item.pageUrl,
    captured && captured.documentUrl,
    tabPage,
    item && item.referrer,
  ]);
  if (direct) return direct;
  const host = siteHost(hostOf(url));
  if (!host) return '';
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (!isHumanPage(tab && tab.url)) continue;
      const tabHost = hostOf(tab.url);
      if (tabHost === host || siteHost(tabHost) === host || tabHost.endsWith('.' + host)) return tab.url;
    }
  } catch { /* no open file page */ }
  return '';
}

async function showCapturePage(page) {
  let wanted = page;
  try { wanted = new URL(page).href.split('#')[0]; } catch { /* use the raw url */ }
  try {
    const tabs = await chrome.tabs.query({});
    const existing = tabs.find((tab) => {
      const raw = (tab && (tab.url || tab.pendingUrl)) || '';
      try { return new URL(raw).href.split('#')[0] === wanted; } catch { return raw === page; }
    });
    if (existing && existing.id != null) {
      await chrome.tabs.update(existing.id, { active: true });
      return existing;
    }
  } catch { /* open a new tab */ }
  return chrome.tabs.create({ url: page, active: true });
}

async function captureFileFromTab(item, epoch) {
  const id = item.id;
  const fileUrl = (item && (item.finalUrl || item.url)) || '';
  const page = (await humanPageFor(item)) || (/^https?:\/\//i.test(fileUrl) ? fileUrl : '');
  if (!page) {
    console.log('[FDM CAPTURE] no file page', { id });
    await fileNote(id, '/session-file/fail', { message: 'Could not find the file page in the browser.' });
    return;
  }
  console.log('[FDM CAPTURE] opening tab for human check', { id, page: String(page).slice(0, 140) });
  let tab;
  try {
    tab = await showCapturePage(page);
  } catch (err) {
    console.log('[FDM CAPTURE] tab create failed', { id, err: err && err.message });
    await fileNote(id, '/session-file/fail', { message: 'Could not open a browser tab.' });
    return;
  }
  if (!tab || tab.id == null) {
    await fileNote(id, '/session-file/fail', { message: 'Could not open a browser tab.' });
    return;
  }
  const tabId = tab.id;
  const entry = { id, epoch, url: item.url, pageUrl: page, referrer: item.referrer || page, capturedUrl: null, pulling: false };
  captureFileTabs.set(tabId, entry);
  console.log('[FDM CAPTURE] tab opened, waiting for real file response', { id, tabId });

  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      chrome.webRequest.onHeadersReceived.removeListener(onHeaders);
      captureFileTabs.delete(tabId);
      clearTimeout(timer);
      resolve();
    };

    const onHeaders = (details) => {
      if (details.tabId !== tabId || settled) return;
      const ctHeader = (details.responseHeaders || [])
        .find(h => h.name.toLowerCase() === 'content-type');
      const dispHeader = (details.responseHeaders || [])
        .find(h => h.name.toLowerCase() === 'content-disposition');
      const lengthHeader = (details.responseHeaders || [])
        .find(h => h.name.toLowerCase() === 'content-length');
      const length = Number(lengthHeader && lengthHeader.value) || 0;
      const ct = (ctHeader && ctHeader.value || '').toLowerCase();
      if (/text\/html|application\/xhtml/i.test(ct) && !dispHeader) return;
      const isBinary = !!dispHeader
        || /octet-stream|zip|rar|7z|gzip|bzip|force-download/i.test(ct)
        || (/^(video|audio|application)\//i.test(ct) && !/html|xml|json|javascript|mpegurl|dash/i.test(ct))
        || (!ct && length >= 256 * 1024);
      if (!isBinary) return;

      console.log('[FDM CAPTURE] real file detected', {
        id, tabId, url: (details.url || '').slice(0, 140),
        contentType: ct, hasDisposition: !!dispHeader,
      });
      entry.capturedUrl = details.url;
      entry.pulling = true;
      cleanup();

      (async () => {
        try {
          await pullBrowserFile({
            id,
            url: details.url,
            referrer: entry.referrer || entry.pageUrl,
            pageUrl: entry.pageUrl,
            offset: 0,
            size: item.size || length || 0,
            needsHuman: false,
            fromCapture: true,
          });
        } catch (err) {
          console.log('[FDM CAPTURE] pullBrowserFile with captured URL failed', { id, err: err && err.message });
          await fileNote(id, '/session-file/fail', {
            message: (err && err.message) || 'Download failed after captcha.',
          });
        }
        setTimeout(() => {
          console.log('[FDM CAPTURE] closing tab', { tabId });
          chrome.tabs.remove(tabId).catch(() => {});
        }, 2000);
      })();
    };

    chrome.webRequest.onHeadersReceived.addListener(
      onHeaders,
      { urls: ['<all_urls>'], tabId },
      ['responseHeaders', 'extraHeaders']
    );

    const timer = setTimeout(() => {
      if (settled || captureEpoch.get(id) !== epoch) return;
      console.log('[FDM CAPTURE] timed out waiting for user', { id, tabId });
      cleanup();
      fileNote(id, '/session-file/fail', {
        message: 'Timed out waiting for the download to start in the browser.',
      });
      chrome.tabs.remove(tabId).catch(() => {});
    }, 5 * 60 * 1000);
  });
}
function pageLooksHuman(text) {
  return /are you a human|cf-browser-verification|just a moment|challenge-platform/i.test(String(text || ''));
}

async function pullBrowserFile(item) {
  const epoch = retireCaptures(item.id);
  const outcome = await pullFileDirect(item);
  if (outcome !== 'human' || captureEpoch.get(item.id) !== epoch) return;
  if (item.fromCapture) {
    await fileNote(item.id, '/session-file/fail', { message: 'The server sent a web page instead of the file.' });
    return;
  }
  forgetBrowserOnly(item.url);
  console.log('[FDM FILE-PULL] page instead of file, opening the gate page', { id: item.id });
  await captureFileFromTab(item, epoch);
}

async function pullFileDirect(item) {
  const id = item.id;
  const captured = lookupSent(item.url);
  const headerMap = (captured && captured.headers) || null;
  const referrer = headerValue(headerMap, 'referer') || item.referrer || item.pageUrl || '';
  console.log('[FDM FILE-PULL] starting direct pull', { id, url: (item.url || '').slice(0, 120), referrer: String(referrer).slice(0, 120) });
  let offset = Number(item.offset) || 0;
  const headers = {};
  if (offset > 0) headers.Range = 'bytes=' + offset + '-';
  let res;
  try {
    res = await withReplayHeaders(item.url, referrer, headerMap, () =>
      fetch(item.url, { headers, credentials: 'include', cache: 'no-store' })
    );
  } catch (err) {
    await fileNote(id, '/session-file/fail', { message: (err && err.message) || 'The browser could not reach the file.' });
    return;
  }
  const type = (res.headers.get('content-type') || '').toLowerCase();
  if (/text\/html|application\/xhtml\+xml/.test(type)) {
    let body = '';
    try { body = (await res.text()).slice(0, 65536); } catch { body = ''; }
    console.log('[FDM FILE-PULL] got HTML', { status: res.status, finalUrl: res.url, redirected: res.redirected, body: body.slice(0, 600) });
    // This file type comes through a page. Open that page and catch the real
    // response. Do not retire the whole host, or the next click shows nothing.
    if (pageLooksHuman(body) || body) return 'human';
    await fileNote(id, '/session-file/fail', { message: 'The browser was sent a page instead of the file.' });
    return 'done';
  }
  if (!(res.ok || res.status === 206) || !res.body) {
    await fileNote(id, '/session-file/fail', { message: 'HTTP ' + res.status });
    return;
  }
  if (offset > 0 && res.status !== 206) {
    const reset = await fileNote(id, '/session-file/restart', {});
    if (!reset || reset.status !== 'ok') {
      await fileNote(id, '/session-file/fail', { message: 'The server would not resume this file from the browser.' });
      return;
    }
    offset = 0;
  }
  const totalHeader = Number(res.headers.get('content-length')) || 0;
  const total = res.status === 206 ? (offset + totalHeader) : (totalHeader || Number(item.size) || 0);
  const reader = res.body.getReader();
  const limit = 2 * 1024 * 1024;
  let pending = new Uint8Array(0);
  const take = async (bytes) => {
    const ack = await postFileChunk(id, offset, bytes, total);
    if (!ack || ack.status === 'stopped') return false;
    if (ack.status === 'retry') {
      offset = Number(ack.offset) || 0;
      return false;
    }
    offset += bytes.byteLength;
    return ack.status === 'ok';
  };
  try {
    while (true) {
      const state = await fileStatus(id);
      if (!state || state.status !== 'ok') {
        try { await reader.cancel(); } catch { /* already closed */ }
        return;
      }
      const step = await reader.read();
      if (step.value && step.value.byteLength) {
        const next = new Uint8Array(pending.length + step.value.byteLength);
        next.set(pending, 0);
        next.set(step.value, pending.length);
        pending = next;
        while (pending.length >= limit) {
          const piece = pending.slice(0, limit);
          pending = pending.slice(limit);
          if (!(await take(piece))) return;
        }
      }
      if (step.done) break;
    }
  } catch (err) {
    await fileNote(id, '/session-file/fail', { message: (err && err.message) || 'The browser lost the file.' });
    return;
  }
  if (pending.length && !(await take(pending))) return;
  await fileNote(id, '/session-file/finish', { size: offset });
}

async function resumePendingFiles() {
  let list = [];
  try {
    const res = await fetch(NATIVE_URL + '/session-file/pending');
    list = await res.json();
  } catch { return; }
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (!item || !item.id || !item.url || filePulls.has(item.id)) continue;
    filePulls.add(item.id);
    pullBrowserFile(item).catch((err) => fileNote(item.id, '/session-file/fail', {
      message: (err && err.message) || 'The browser could not download this file.',
    })).finally(() => filePulls.delete(item.id));
  }
}

setInterval(() => {
  resumePendingPulls().catch(() => {});
  resumePendingFiles().catch(() => {});
}, 2000);

const refreshedForBuild = new Map();

chrome.tabs.onRemoved.addListener((tabId) => {
  const capture = captureFileTabs.get(tabId);
  if (capture && !capture.pulling) {
    captureFileTabs.delete(tabId);
    if (captureEpoch.get(capture.id) === capture.epoch) {
      console.log('[FDM CAPTURE] tab closed by user before download started', { id: capture.id, tabId });
      fileNote(capture.id, '/session-file/fail', {
        message: 'The browser tab was closed before the download started.',
      });
    }
  }
  const ids = pullsByTab.get(tabId);
  if (ids) {
    for (const id of ids) detachedPulls.add(id);
    pullsByTab.delete(tabId);
  }
  tabMedia.delete(tabId);
  tabPorts.delete(tabId);
  refreshedForBuild.delete(tabId);
  for (const key of qualityCache.keys()) {
    if (key.startsWith(`${tabId}:`)) qualityCache.delete(key);
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    tabMedia.delete(tabId);
    for (const key of qualityCache.keys()) {
      if (key.startsWith(`${tabId}:`)) qualityCache.delete(key);
    }
    setBadge(tabId, '');
  }
});

const QUALITY_DEFAULTS = { qualityMode: 'full', fpsDisplay: '60', qualityStamp: 0 };

function pageCanRefresh(tab) {
  const url = (tab && (tab.url || tab.pendingUrl)) || '';
  if (!/^https?:\/\//i.test(url)) return false;
  if (tab.discarded) return false;
  return true;
}

function refreshTabIfStale(tabId) {
  if (captureFileTabs.has(tabId)) return;
  chrome.tabs.get(tabId, (tab) => {
    if (chrome.runtime.lastError || !tab || !tab.active || !pageCanRefresh(tab)) return;
    if (tab.status === 'loading') return;
    chrome.storage.local.get(QUALITY_DEFAULTS, (stored) => {
      const version = chrome.runtime.getManifest().version;
      const stamp = Number(stored && stored.qualityStamp) || 0;
      const token = `${version}:${stamp}`;
      chrome.tabs.sendMessage(tabId, { type: 'fdm-ping' }, { frameId: 0 }, (res) => {
        const missing = !!chrome.runtime.lastError;
        const stale = missing || !res || res.version !== version || Number(res.stamp) !== stamp;
        if (!stale) {
          refreshedForBuild.delete(tabId);
          return;
        }
        if (refreshedForBuild.get(tabId) === token) return;
        chrome.tabs.get(tabId, (latest) => {
          if (chrome.runtime.lastError || !latest || !latest.active || !pageCanRefresh(latest)) return;
          if (latest.status === 'loading') return;
          refreshedForBuild.set(tabId, token);
          chrome.tabs.reload(tabId, {}, () => void chrome.runtime.lastError);
        });
      });
    });
  });
}

chrome.tabs.onActivated.addListener(({ tabId }) => {
  refreshTabIfStale(tabId);
});

function syncContextMenu() {
  if (!chrome.contextMenus) return;
  chrome.storage.local.get({ contextMenu: true }, (stored) => {
    const enabled = stored && stored.contextMenu !== false;
    chrome.contextMenus.removeAll(() => {
      void chrome.runtime.lastError;
      if (enabled) {
        chrome.contextMenus.create({
          id: 'fdm-download-link',
          title: 'Download with Flash DM',
          contexts: ['link', 'image', 'video', 'audio'],
        }, () => void chrome.runtime.lastError);
      }
    });
  });
}

chrome.runtime.onInstalled.addListener((details) => {
  if (!details || (details.reason !== 'install' && details.reason !== 'update')) return;
  chrome.storage.local.get(QUALITY_DEFAULTS, (stored) => {
    const validModes = ['full', 'average', 'simple'];
    const qualityMode = stored && validModes.includes(stored.qualityMode) ? stored.qualityMode : 'full';
    const fpsDisplay = stored && (stored.fpsDisplay === '30' || stored.fpsDisplay === 'off') ? stored.fpsDisplay : '60';
    chrome.storage.local.set({ qualityMode, fpsDisplay });
  });
  syncContextMenu();
});

syncContextMenu();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.contextMenu) {
    syncContextMenu();
  }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'fdm-download-link') return;
  const url = info.linkUrl || info.srcUrl;
  if (!url || !/^https?:\/\//i.test(url)) return;
  const pageUrl = (tab && tab.url) || info.pageUrl || '';
  let cookies = '';
  try {
    const all = await chrome.cookies.getAll({ url });
    cookies = all.map(c => `${c.name}=${c.value}`).join('; ');
  } catch {}
  const payload = {
    type: 'new-download',
    url,
    confirm: true,
    sourcePage: pageUrl,
    referrer: pageUrl,
    cookies,
    fileName: decodeURIComponent(url.split('/').pop()?.split('?')[0] || ''),
  };
  try {
    await fetch(NATIVE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {}
});
