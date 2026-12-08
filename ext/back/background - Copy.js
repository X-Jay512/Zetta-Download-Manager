const NATIVE_URL = 'http://127.0.0.1:29512';
const EXTRACT_TIMEOUT_MS = 10000;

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
    ['range', 'rn', 'rbuf', 'bytestart', 'byteend', 'clen', 'lmt', 'dur', 'sq'].forEach(p => u.searchParams.delete(p));
    u.hash = '';
    return u.href;
  } catch { return url; }
}

function setBadge(tabId, text) {
  try {
    if (!chrome.action || typeof chrome.action.setBadgeText !== 'function') return;
    chrome.action.setBadgeText({ tabId, text: text || '' }).catch(() => { });
    if (text) chrome.action.setBadgeBackgroundColor({ tabId, color: '#0078d4' }).catch(() => { });
  } catch { }
}

function updateBadge(tabId) {
  const list = tabMedia.get(tabId);
  const count = list ? list.length : 0;
  setBadge(tabId, count > 0 ? count.toString() : '');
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

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const ct = details.responseHeaders?.find(h => h.name.toLowerCase() === 'content-type')?.value || '';
    if (!isMediaUrl(details.url) && !isMediaMime(ct)) return;
    const cl = details.responseHeaders?.find(h => h.name.toLowerCase() === 'content-length')?.value;
    const filesize = cl ? parseInt(cl) : null;
    if (filesize !== null && filesize < 50000) return;
    addMedia(details.tabId, {
      url: details.url,
      contentType: ct,
      frameId: details.frameId,
      filesize,
      initiator: details.initiator || '',
    });
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

chrome.runtime.onConnect.addListener((port) => {
  const tabId = port.sender?.tab?.id;
  if (tabId == null) return;
  if (!tabPorts.has(tabId)) tabPorts.set(tabId, new Set());
  tabPorts.get(tabId).add(port);
  port.onDisconnect.addListener(() => {
    const ports = tabPorts.get(tabId);
    if (ports) { ports.delete(port); if (!ports.size) tabPorts.delete(tabId); }
  });
  port.onMessage.addListener(async (msg) => {
    switch (msg.type) {
      case 'video-found':
        preloadQualities(tabId, msg);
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
        await handleDownload(tabId, msg);
        break;
    }
  });
});

function preloadQualities(tabId, msg) {
  const key = qualityKey(tabId, msg);
  const videoSrc = msg.src || '';
  const pageUrl = msg.pageUrl || '';
  const postUrl = msg.postUrl || '';
  const extractUrl = postUrl || pageUrl;
  const gen = msg.playGen || 0;
  if (!extractUrl) return;

  const existing = qualityCache.get(key);
  if (existing && (existing.status === 'ready' || existing.status === 'loading')) return;

  qualityCache.set(key, { status: 'loading', formats: null, src: videoSrc, playGen: gen, cacheKey: msg.cacheKey || '' });

  (async () => {
    let cookies = '';
    try {
      const domain = new URL(extractUrl).hostname;
      const allCookies = await chrome.cookies.getAll({ domain });
      cookies = allCookies.map(c => `${c.name}=${c.value}`).join('; ');
    } catch { }

    let formats = null;

    if (videoSrc && !videoSrc.startsWith('blob:')) {
      formats = await extractViaYtDlp(extractUrl, videoSrc, cookies);
    } else {
      formats = await extractViaYtDlp(extractUrl, '', cookies);
    }

    if (!formats || !formats.length) {
      formats = buildSnifferFormats(tabId, videoSrc);
    }

    const current = qualityCache.get(key);
    if (current && current.status === 'loading' && (current.playGen || 0) === gen) {
      qualityCache.set(key, { status: 'ready', formats, src: videoSrc, playGen: gen, cacheKey: msg.cacheKey || '' });
    }
  })().catch(() => {
    const current = qualityCache.get(key);
    if (current && current.status === 'loading' && (current.playGen || 0) === gen) {
      qualityCache.delete(key);
    }
  });
}

async function handleGetQualities(tabId, port, msg) {
  const videoSrc = msg.src || '';
  const pageUrl = msg.pageUrl || '';
  const postUrl = msg.postUrl || '';
  const extractUrl = postUrl || pageUrl;
  const key = qualityKey(tabId, msg);
  const gen = msg.playGen || 0;
  if (!extractUrl) {
    port.postMessage({ type: 'qualities', fdmId: msg.fdmId, formats: [], playGen: gen, cacheKey: msg.cacheKey || '' });
    return;
  }

  const cached = qualityCache.get(key);

  if (cached && cached.status === 'ready') {
    port.postMessage({ type: 'qualities', fdmId: msg.fdmId, formats: cached.formats, playGen: gen, cacheKey: msg.cacheKey || '' });
    return;
  }

  if (cached && cached.status === 'loading') {
    const start = Date.now();
    while (Date.now() - start < EXTRACT_TIMEOUT_MS) {
      await new Promise(r => setTimeout(r, 200));
      const c = qualityCache.get(key);
      if (!c || c.status === 'ready') {
        if (c && c.status === 'ready') {
          port.postMessage({ type: 'qualities', fdmId: msg.fdmId, formats: c.formats, playGen: gen, cacheKey: msg.cacheKey || '' });
          return;
        }
        break;
      }
    }
  }

  let cookies = '';
  try {
    const domain = new URL(extractUrl).hostname;
    const allCookies = await chrome.cookies.getAll({ domain });
    cookies = allCookies.map(c => `${c.name}=${c.value}`).join('; ');
  } catch { }

  let formats = null;
  if (videoSrc && !videoSrc.startsWith('blob:')) {
    formats = await extractViaYtDlp(extractUrl, videoSrc, cookies);
  } else {
    formats = await extractViaYtDlp(extractUrl, '', cookies);
  }

  if (!formats || !formats.length) {
    formats = buildSnifferFormats(tabId, videoSrc);
  }

  const current = qualityCache.get(key);
  if (!current || current.status !== 'ready') {
    qualityCache.set(key, { status: 'ready', formats, src: videoSrc, playGen: gen, cacheKey: msg.cacheKey || '' });
  }
  port.postMessage({ type: 'qualities', fdmId: msg.fdmId, formats, playGen: gen, cacheKey: msg.cacheKey || '' });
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
    const bestAudio = data.audioFormats?.sort((a, b) => (b.filesize || 0) - (a.filesize || 0))[0];

    if (data.formats) {
      for (const f of data.formats) {
        result.push({
          quality: f.resolution || 'Original',
          url: f.url,
          audioUrl: (!f.hasAudio && bestAudio) ? bestAudio.url : null,
          ext: guessExt(f.url),
          hasVideo: f.hasVideo !== false,
          hasAudio: f.hasAudio !== false,
          filesize: f.filesize || null,
          note: f.note || '',
        });
      }
    }

    if (data.audioFormats) {
      for (const f of data.audioFormats) {
        result.push({
          quality: f.resolution || 'Audio Only',
          url: f.url,
          ext: guessExt(f.url),
          hasVideo: false,
          hasAudio: true,
          filesize: f.filesize || null,
          note: f.note || '',
        });
      }
    }

    return result.length ? result : null;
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

function buildSnifferFormats(tabId, videoSrc) {
  const media = getTabMedia(tabId);
  const formats = [];
  const seen = new Set();

  if (videoSrc && !videoSrc.startsWith('blob:')) {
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
    const ct = m.contentType || '';
    return (ct.includes('video') || MEDIA_EXT.test(m.url)) && (m.filesize === null || m.filesize > 500000);
  });

  const byHost = new Map();
  for (const m of videoEntries) {
    const norm = normalizeUrl(m.url);
    if (seen.has(norm)) continue;
    try {
      const host = new URL(m.url).hostname;
      const existing = byHost.get(host);
      if (!existing || (m.filesize || 0) > (existing.filesize || 0)) {
        byHost.set(host, m);
      }
    } catch {
      byHost.set(m.url, m);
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

function isPlaylistUrl(url) {
  return /\.(m3u8|mpd)(\?|#|$)/i.test(url || '');
}

function absSegUrl(raw, baseUrl) {
  try {
    const r = new URL(raw, baseUrl);
    if (!r.search && baseUrl) { try { const b = new URL(baseUrl); if (b.search) r.search = b.search; } catch { } }
    return r.href;
  } catch { return raw; }
}

function parseVariants(text, baseUrl) {
  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!/^#EXT-X-STREAM-INF/i.test(line)) continue;
    const height = Number((line.match(/RESOLUTION=\d+x(\d+)/i) || [])[1] || 0);
    let next = '';
    for (let j = i + 1; j < lines.length; j++) { const c = lines[j].trim(); if (c && !c.startsWith('#')) { next = c; break; } }
    if (next) out.push({ height, url: absSegUrl(next, baseUrl) });
  }
  out.sort((a, b) => b.height - a.height);
  return out;
}

function parseSegments(text, baseUrl) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const map = line.match(/^#EXT-X-MAP:.*URI="([^"]+)"/i);
    if (map) { out.push(absSegUrl(map[1], baseUrl)); continue; }
    if (!line || line.startsWith('#') || /\.m3u8(\?|#|$)/i.test(line)) continue;
    out.push(absSegUrl(line, baseUrl));
  }
  return out;
}

let pageCredentials = '';

async function fetchViaPage(tabId, url) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'fdm-page-fetch', url, credentials: pageCredentials }, { frameId: 0 });
    if (res && res.credentials) pageCredentials = res.credentials;
    if (res && res.buffer64) {
      const bin = atob(res.buffer64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      return { ok: (res.status || 200) < 400, status: res.status, buffer: u8.buffer, size: u8.length };
    }
    return { ok: false, status: res && res.status || 0, error: res && res.error || 'no data' };
  } catch (err) {
    return { ok: false, status: 0, error: (err && err.message) || 'unreachable' };
  }
}

async function fetchTextViaPage(tabId, url) {
  const res = await fetchViaPage(tabId, url);
  if (!res.ok || !res.buffer) throw new Error(res.error || 'HTTP ' + res.status);
  const text = new TextDecoder().decode(res.buffer);
  if (!/#EXTM3U/i.test(text)) throw new Error('Not a playlist');
  return text;
}

async function postPiece(id, index, total, body) {
  const res = await fetch(NATIVE_URL + '/session-hls/piece', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-FDM-Id': id, 'X-FDM-Index': String(index), 'X-FDM-Total': String(total) },
    body,
  });
  return await res.json().catch(() => ({}));
}

async function sessionFail(id, message) {
  try {
    await fetch(NATIVE_URL + '/session-hls/fail', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, message: message || 'HTTP 403' }) });
  } catch { }
}

async function pullSessionHls(tabId, id, payload) {
  const pageUrl = payload.referrer || '';
  let mediaUrl = payload.url;
  let text = await fetchTextViaPage(tabId, mediaUrl);
  if (/#EXT-X-STREAM-INF/i.test(text)) {
    const variants = parseVariants(text, mediaUrl);
    const wanted = ((payload.fileName || '').match(/_(\d{3,4})p/i) || [])[1];
    const pick = variants.find(v => String(v.height) === wanted) || variants[0];
    if (!pick) throw new Error('No variant found');
    mediaUrl = pick.url;
    text = await fetchTextViaPage(tabId, mediaUrl);
  }
  const segments = parseSegments(text, mediaUrl);
  if (!segments.length) throw new Error('No segments');
  const lanes = Math.min(6, segments.length);
  let cursor = 0;
  let failure = null;
  const worker = async () => {
    while (!failure) {
      const index = cursor++;
      if (index >= segments.length) return;
      const res = await fetchViaPage(tabId, segments[index]);
      if (!res.ok || !res.buffer) { failure = new Error(res.error || 'HTTP 403'); return; }
      const ack = await postPiece(id, index, segments.length, res.buffer);
      if (ack.status === 'stopped') return;
      if (ack.status === 'error') { failure = new Error(ack.message || 'rejected'); return; }
    }
  };
  await Promise.all(Array.from({ length: lanes }, () => worker()));
  if (failure) { await sessionFail(id, failure.message); return; }
  await fetch(NATIVE_URL + '/session-hls/finish', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, total: segments.length }),
  });
}

async function handleDownload(tabId, msg) {
  const pageUrl = msg.pageUrl || '';
  const payload = {
    type: 'new-download',
    url: msg.url,
    audioUrl: msg.audioUrl || null,
    fileName: buildFilename(msg),
    size: msg.filesize || 0,
    headers: {
      'Referer': pageUrl,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    },
    referrer: pageUrl,
    isPageGrab: false,
  };

  if (isTikTokDownload(msg.url, pageUrl)) {
    payload.headers.Referer = 'https://www.tiktok.com/';
    payload.headers.Origin = 'https://www.tiktok.com';
    payload.referrer = 'https://www.tiktok.com/';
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
    } catch { }
  }

  if (isPlaylistUrl(payload.url)) {
    const started = await sendToNative({ ...payload, browserPull: true });
    broadcastToTab(tabId, { type: 'download-started', fdmId: msg.fdmId });
    if (started && started.id) {
      pullSessionHls(tabId, started.id, payload).catch(err => sessionFail(started.id, (err && err.message) || 'HTTP 403'));
    }
    return;
  }

  sendToNative(payload);
  broadcastToTab(tabId, { type: 'download-started', fdmId: msg.fdmId });
}

function buildFilename(msg) {
  let title = (msg.pageTitle || 'video').replace(/[<>:"/\\|?*]/g, '_').trim();
  if (title.length > 100) title = title.substring(0, 100);
  const ext = msg.ext || 'mp4';
  const q = msg.quality ? `_${msg.quality}` : '';
  return `${title}${q}.${ext}`;
}

function broadcastToTab(tabId, msg) {
  const ports = tabPorts.get(tabId);
  if (ports) for (const p of ports) { try { p.postMessage(msg); } catch { } }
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

chrome.tabs.onRemoved.addListener((tabId) => {
  tabMedia.delete(tabId);
  tabPorts.delete(tabId);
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
