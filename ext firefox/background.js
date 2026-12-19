'use strict';

// Only the local application interprets player metadata or constructs quality lists.
const app = 'http://127.0.0.1:29512';
const clients = new Map();
const browserName = /Firefox\//.test(navigator.userAgent) ? 'firefox'
  : /Edg\//.test(navigator.userAgent) ? 'edge' : /OPR\//.test(navigator.userAgent) ? 'opera'
  : /Vivaldi\//.test(navigator.userAgent) ? 'vivaldi' : navigator.brave ? 'brave' : 'chrome';

function webUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 16384) return '';
  try {
    const url = new URL(raw);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}

async function call(path, body, timeout = 4000) {
  const response = await fetch(app + path, {
    method: body ? 'POST' : 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error',
    headers: { 'X-ZDM-Browser': browserName, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw Error('Desktop application unavailable');
  return response.json();
}

let pendingSettings, pendingQuality;
function settings(quality = false) {
  if (pendingSettings) return pendingSettings;
  if (quality) return pendingQuality ??= call('/settings?view=quality').finally(() => { pendingQuality = null; });
  return pendingSettings = call('/settings?view=player').finally(() => { pendingSettings = null; });
}
const enabled = s => s?.active !== false && s?.catch?.sniffVideos !== false;
function notify(port, msg) {
  try { port.postMessage(msg); } catch { /* The document closed. */ }
}
function updateClient(port, prefs) {
  if (!clients.has(port)) return;
  const value = !!prefs && enabled(prefs);
  const { tab, frameId, url } = port.sender;
  const prepare = value && !frameId && !tab.incognito && prefs.qualityPanel === true &&
    Array.isArray(prefs.rules?.prepareOrigins) && prefs.rules.prepareOrigins.includes(new URL(url).origin);
  clients.set(port, prepare);
  // Static public field names only. Never pass the desktop's site rules to a tab.
  notify(port, { type: 'enabled', value, prepare, fields: value ? prefs.rules?.playerFields : undefined });
}
async function refresh() {
  if (!clients.size) return;
  const prefs = await settings().catch(() => null);
  for (const port of clients.keys()) updateClient(port, prefs);
}

async function resolvePlayer(input, scope, prefs) {
  const pageUrl = webUrl(input.pageUrl);
  const decision = await call('/capture/interpret', { kind: 'resolve', evidence: 'player', captureScope: scope,
    pageUrl, documentOrigin: new URL(pageUrl).origin, card: input.card, audio: !!input.audio,
    titles: input.titles, parentTitles: input.parentTitles, embedded: input.embedded, playerCount: input.playerCount,
    currentSrc: webUrl(input.currentSrc), width: input.width, height: input.height,
    sources: input.sources.slice(0, 128), objectSource: !!input.objectSource, detachedSource: !!input.detachedSource,
    bufferOnly: !!input.bufferOnly, observation: input.observation, reading: input.reading }, 8000);
  const identity = decision.identity || {};
  const formats = (decision.rows || []).filter(row => webUrl(row.url));
  const quality = prefs.quality || {};
  return {
    requestTracks: decision.requestTracks === true, measured: !!decision.measured,
    catalog: typeof decision.catalog === 'string' && /^\d{6,22}$/.test(decision.catalog) ? decision.catalog : decision.catalog === true,
    tracksFirst: decision.tracksFirst, canExtract: decision.canExtract, retryBuffer: decision.retryBuffer,
    audioTracks: decision.audioTracks, status: decision.status, retryMs: decision.retryMs, scanInline: decision.scanInline,
    mediaId: /^\d{10,24}$/.test(identity.mediaId) ? identity.mediaId : undefined,
    captureScope: scope, extractUrl: webUrl(identity.url) || pageUrl, cardTitle: decision.cardTitle || input.title || '',
    titleSource: decision.titleSource || input.titleSource || 'none', deferTitle: true,
    videoSrc: webUrl(input.currentSrc) || webUrl(decision.sourceUrl) || webUrl(input.src), duration: input.duration, pageFormats: formats,
    unloadedPlayer: !!input.embedded && !input.audio && !input.objectSource && !input.width && !input.height,
    pageTranscript: webUrl(input.transcript?.url) ? input.transcript : null,
    qualityMode: quality.qualityMode || 'full', fpsDisplay: quality.fpsDisplay || '60',
    playlists: (decision.playlists || input.playlists || []).filter(p => formats.some(f => f.url === p.url)).slice(0, 8),
    sniffed: [], listed: [], pageScripts: [],
  };
}

function panel(job, action) {
  return call('/capture/panel', { action, scope: job.scope, panelId: job.panelId, openId: job.id,
    ...(action === 'open' ? { title: job.title, anchor: job.anchor } : {}),
    ...(action === 'title' ? { title: job.title } : {}) }, action === 'wait' ? 14000 : 3000);
}
function menuRows(rows) {
  return rows.map(({ label, format }) => ({
    label: label || format.quality || format.ext, size: format.filesize || 0, muxed: !!format.hasAudio,
  }));
}
function fromMenu(job, choice) {
  const row = job.menu.choices[choice.index]?.format;
  if (!row) return null;
  const track = job.menu.audio[choice.audio]?.format;
  if (choice.action === 'transcript') return job.transcript?.url
    ? { format: { ...job.transcript, transcript: true, ext: job.transcript.ext || 'vtt' } } : null;
  if (choice.action === 'audio') {
    if (track) return { format: track };
    return row.hasAudio ? { format: { ...row, hasVideo: false, ext: 'm4a' } } : null;
  }
  if (choice.action !== 'download') return null;
  return { format: row, audio: job.menu.video?.length && !row.hasAudio ? track : null };
}

async function handoff(job, result, valid) {
  const f = result.format, a = result.audio;
  const url = webUrl(f?.url);
  if (!url) throw Error('Invalid selection');
  const pageUrl = webUrl(result.storyUrl) || job.page;
  const audioOnly = !f.transcript && f.hasAudio && !f.hasVideo;
  const gate = await call('/browser/gate', { source: 'menu', url, pageUrl, referrer: pageUrl,
    title: result.title || job.title, ext: f.ext, quality: f.quality,
    transcript: !!f.transcript, size: f.filesize || 0, audioOnly: !!audioOnly });
  if (!valid()) return;
  if (!gate.take || !gate.name) throw Error('No file name');
  const audioUrl = webUrl(a?.url === url ? f.audioUrl : a?.url || f.audioUrl);
  const headers = {};
  const isHls = f.ext === 'm3u8' || /\.m3u8(?:[?#]|$)/i.test(url) || f.isHls === true;
  // Keep the article as the source, and the actual player origin as the
  // cross-origin request context. Do not forward arbitrary response headers.
  const page = new URL(pageUrl), target = new URL(url);
  if (isHls && !(page.protocol === 'https:' && target.protocol === 'http:')) {
    const ref = webUrl(gate.headers?.Referer);
    headers.Referer = ref && new URL(ref).origin === page.origin && target.origin === page.origin
      ? ref.split('#')[0] : page.origin + '/';
    headers.Origin = page.origin;
    const agent = gate.headers?.['User-Agent'];
    if (typeof agent === 'string' && /^[\x20-\x7e]{1,512}$/.test(agent)) headers['User-Agent'] = agent;
  }
  const reply = await call('/', { type: 'new-download', url, fileName: gate.name,
    referrer: isHls ? headers.Referer || '' : pageUrl, ...(isHls ? { headers } : {}),
    sourcePage: pageUrl, frameId: job.frameId, audioOnly: !!audioOnly, formatId: f.formatId || '',
    audioUrl: !audioOnly && audioUrl && audioUrl !== url ? audioUrl : null,
    audioFormatId: !audioOnly && audioUrl ? a?.formatId || f.audioFormatId || '' : '',
    size: f.filesize || 0, audioSize: a?.filesize || 0,
    duration: Number(f.duration) || job.duration || 0, isHls });
  if (!['accepted', 'started'].includes(reply.status)) throw Error('Could not add download');
}

// Keep the desktop trace numeric and categorical. Never send a copy of a page,
// title, URL, selection payload or raw exception to the diagnostic endpoint.
function traceData(job) {
  if (!job.trace) return;
  return { ...job.trace, sequence: ++job.sequence, elapsedMs: Date.now() - job.started + job.trace.scanMs };
}
function trace(job, stage, fields) {
  if (!job?.trace) return;
  call('/capture/quality-log', { ...traceData(job), stage, ...fields }, 2000).catch(() => {});
}
async function frameTitle(tabId, msg) {
  try {
    const top = await chrome.tabs.sendMessage(tabId, { type: 'page-title' }, { frameId: 0 });
    msg.parentTitles = top?.titles;
  } catch { /* Top-level content script is unavailable. */ }
}
function connect(port) {
  const sender = port.sender;
  if (port.name !== 'quality' || !sender?.tab || !webUrl(sender.url)) return;
  const frameId = sender.frameId || 0;
  const scope = JSON.stringify([sender.tab.id, frameId, sender.documentId || '', crypto.randomUUID()]);
  clients.set(port, false);
  let job, lastPrepare = 0;
  const send = (current, type, fields) => {
    if (job !== current) return;
    if (type === 'error') trace(current, current.failure || 'failed');
    if (type === 'opened') trace(current, 'native-shown');
    if (type === 'closed') trace(current, 'closed');
    notify(port, { type, id: current.id, ...fields });
  };
  const close = () => {
    const old = job;
    job = null;
    if (old && !old.sending) trace(old, 'cancelled');
    if (old?.panelId) panel(old, 'cancel').catch(() => {});
  };
  async function show(current, msg, pending) {
    msg.embedded = !!frameId;
    const parent = frameId && !current.prefs ? frameTitle(sender.tab.id, msg) : null;
    const prefs = current.prefs ??= await settings(true);
    if (job !== current || !enabled(prefs)) return send(current, 'closed');
    if (!(prefs.captureSchema >= 6)) return send(current, 'error', { text: 'Update and restart ZettaDM to read player details.' });
    if (prefs.qualityLog && !current.trace) {
      current.trace = { id: crypto.randomUUID(), phase: 'settings', scanMs: msg.scanMs || 0,
        settingsMs: Date.now() - current.started, players: msg.playerCount, sources: msg.sources.length,
        playlists: msg.playlists?.length || 0, cards: msg.card?.links?.length || 0,
        objectSource: !!msg.objectSource, embedded: !!frameId, width: msg.width, height: msg.height,
        titleSource: msg.titleSource, hasTranscript: !!msg.transcript };
      trace(current, 'start');
    }
    const native = !!msg.anchor && prefs.qualityPanel === true;
    if (native && !current.anchorReady) current.anchorReady = panel(current, 'anchor').catch(() => null);
    if (parent) await parent;
    if (job !== current) return;
    if (current.trace) current.trace.phase = 'interpret';
    const before = Date.now();
    const { requestTracks, tracksFirst, canExtract, retryBuffer, catalog, measured, audioTracks,
      status, retryMs, scanInline, ...input } = await resolvePlayer(msg, scope, prefs);
    if (job !== current || (pending && pending !== current.awaitingTracks)) return;
    if (pending) {
      if (current.trace) Object.assign(current.trace, { tracksMs: Date.now() - pending.since,
        tracks: status?.tracks || 0, trackSource: status?.trackSource || 'none', bridge: !!msg.reading.bridge,
        objectBound: status?.objectBound, appends: status?.appends, component: status?.component,
        poster: status?.poster, ambiguous: status?.ambiguous, trackAttempts: pending.attempt + 1 });
      if (retryMs && pending.attempt < 6) {
        pending.busy = false;
        return send(current, 'request-tracks', { catalog: pending.catalog, canExtract: !!pending.fallback,
          attempt: ++pending.attempt, scanInline, retryMs: Math.min(200, retryMs) });
      }
      current.awaitingTracks = null;
      if (!input.pageFormats.length && !input.mediaId) {
        if (pending.fallback) return present(current, pending.fallback);
        current.failure = 'no-tracks';
        return send(current, 'error', { text: 'No formats found for this player.' });
      }
    }
    if (current.trace) Object.assign(current.trace, { interpretMs: (current.trace.interpretMs || 0) + Date.now() - before,
      measured, audioTracks, titleSource: input.titleSource, titleLength: input.cardTitle?.length || 0, mode: input.qualityMode,
      itemLink: canExtract, hasMediaId: !!input.mediaId, playlists: input.playlists.length, directRows: input.pageFormats.length });
    // Direct playback can be quicker, but an empty buffer must not discard
    // the desktop's permalink for the selected post.
    if (requestTracks && tracksFirst) {
      if (retryBuffer) current.bufferRetry = msg;
      return askTracks(current, msg, canExtract ? input : null, catalog);
    }
    if (msg.bufferOnly && !input.pageFormats.length) {
      current.failure = 'no-tracks';
      return send(current, 'error', { text: 'No formats found for this player.' });
    }
    return present(current, input, requestTracks ? msg : null);
  }
  function askTracks(current, msg, fallback, catalog = false) {
    current.awaitingTracks = { msg, fallback, catalog, since: Date.now(), attempt: 0 };
    if (current.trace) current.trace.phase = 'tracks';
    trace(current, 'waiting-tracks');
    send(current, 'request-tracks', { canExtract: !!fallback, catalog });
  }
  async function present(current, input, retry) {
    const native = !!current.anchor && current.prefs.qualityPanel === true;
    current.page = input.extractUrl;
    current.title = input.cardTitle;
    current.duration = input.duration;
    const load = async preferPanel => {
      if (current.trace) Object.assign(current.trace, { phase: 'formats', preferPanel,
        attempt: (current.trace.attempt || 0) + 1 });
      const start = Date.now();
      const result = await call('/capture/formats', { ...input, preferPanel, qualityTrace: traceData(current) }, 48000);
      if (current.trace) current.trace.formatsMs = Date.now() - start;
      return result;
    };
    const answer = await load(native);
    if (job !== current) return;
    if ([401, 403, 404, 410].includes(answer.directStatus) && !answer.panelId && !answer.menu?.choices?.length) {
      current.failure = 'no-formats';
      return send(current, 'error', { text: 'File unavailable (' + answer.directStatus +
        '). Start playback and reopen the menu, or choose another source.' });
    }
    if (!answer.panelId && !answer.menu?.choices?.length && (retry || current.bufferRetry)) {
      const original = retry || { ...current.bufferRetry, bufferOnly: true };
      current.bufferRetry = null;
      return askTracks(current, original);
    }
    current.bufferRetry = null;
    // An optional public title must never hold up the quality picker.
    if (answer.lookupTitle && (answer.panelId || answer.menu?.choices?.length)) {
      current.pendingTitle = call('/capture/title', { url: input.extractUrl }, 3500).then(reply => {
        if (job !== current || typeof reply.title !== 'string' || !reply.title.trim()) return;
        current.lateTitle = current.title = reply.title.trim().slice(0, 300);
        if (current.trace) Object.assign(current.trace, { titleSource: 'desktop', titleLength: current.title.length });
        if (current.menu) notify(port, { type: 'title', id: current.id, title: current.title });
        else if (current.panelOpen && current.panelId) return panel(current, 'title');
      }).catch(() => {});
    }
    if (!answer.panelId) return browserMenu(current, input, answer);
    current.panelId = answer.panelId;
    const opening = Date.now();
    if (current.trace) current.trace.phase = 'panel';
    await current.anchorReady;
    if (job !== current) return;
    let reply;
    try {
      reply = await panel(current, 'open');
      if (current.trace) current.trace.panelMs = Date.now() - opening;
      if (job !== current) {
        if (reply.state === 'open') await panel(current, 'cancel');
        return;
      }
      if (reply.state === 'open') {
        current.panelOpen = true;
        send(current, 'opened');
        if (current.lateTitle) panel(current, 'title').catch(() => {});
      }
      while (job === current && reply.state === 'open') reply = await panel(current, 'wait');
    } catch {
      await panel(current, 'cancel').catch(() => {});
      reply = { state: 'unavailable' };
    }
    if (job !== current) return;
    current.panelId = null;
    if (reply.state === 'unavailable') {
      trace(current, 'panel-fallback');
      return browserMenu(current, input, await load(false));
    }
    if (reply.state !== 'selected') return send(current, 'closed');
    current.selection = reply;
    send(current, 'validate');
  }
  function browserMenu(current, input, answer) {
    if (job !== current) return;
    const menu = answer.menu;
    if (!menu?.choices?.length) {
      current.failure = 'no-formats';
      return send(current, 'error', { text: 'No formats found for this player.' });
    }
    current.menu = menu;
    current.title = current.lateTitle || answer.title || current.title || (menu.video?.length ? 'Video' : 'Audio');
    if (current.trace) Object.assign(current.trace, { phase: 'browser', choicesCount: menu.choices.length,
      audioCount: menu.audio.length, titleLength: current.title.length,
      titleSource: answer.title ? 'desktop' : current.trace.titleSource });
    current.transcript = answer.transcript || input.pageTranscript;
    send(current, 'menu', { rows: menuRows(menu.choices), tracks: menuRows(menu.audio),
      title: current.title, video: !!menu.video?.length, transcript: !!current.transcript?.url,
      trace: !!current.trace, simple: input.qualityMode === 'simple' });
  }
  port.onMessage.addListener(async msg => {
    if (msg?.type === 'prepare') {
      if (!clients.get(port) || Date.now() - lastPrepare < 15000) return;
      lastPrepare = Date.now();
      // Start only the idle executable. Never pass a URL or a card here.
      return call('/capture/prepare', {}).catch(() => {});
    }
    if (!msg?.id || msg.id.length > 100) return;
    if (msg.type === 'open') {
      if (!webUrl(msg.pageUrl) || new URL(msg.pageUrl).origin !== new URL(sender.url).origin) return;
      close();
      job = { scope, frameId, id: msg.id, anchor: msg.anchor, sequence: 0, started: Date.now() };
      const current = job;
      try { await show(current, msg); }
      catch { send(current, 'error', { text: 'Could not reach Zetta Download Manager.' }); }
    } else if (job && msg.id === job.id) {
      const current = job;
      if (msg.type === 'close') return close();
      if (msg.type === 'shown' && current.menu && !current.shown) {
        current.shown = true;
        return trace(current, 'browser-shown');
      }
      if (msg.type === 'tracks' && current.awaitingTracks) {
        const pending = current.awaitingTracks;
        if (pending.busy || pending.attempt !== msg.attempt) return;
        pending.busy = true;
        try {
          if (pending.fallback && (!msg.reading || !Object.keys(msg.reading).length)) {
            current.awaitingTracks = null;
            return await present(current, pending.fallback);
          }
          const reading = { data: msg.reading || {}, bridge: !!msg.reading, ready: !!msg.ready,
            attempt: pending.attempt, catalog: pending.catalog, canExtract: !!pending.fallback };
          await show(current, { ...pending.msg, reading }, pending);
        }
        catch { send(current, 'error', { text: 'Could not reach Zetta Download Manager.' }); }
        return;
      }
      if (msg.type !== 'confirm' || current.sending) return;
      const selected = current.selection || (current.menu && fromMenu(current, msg));
      if (!selected) return;
      current.sending = true;
      trace(current, 'selected', { phase: 'selection', index: msg.index, audioIndex: msg.audio });
      try {
        if (current.pendingTitle && !current.lateTitle) await current.pendingTitle;
        if (job !== current) return;
        if (current.lateTitle) selected.title = current.lateTitle;
        await handoff(current, selected, () => current === job);
        send(current, 'added');
      } catch { send(current, 'error', { text: 'Could not add the selected download.' }); }
    }
  });
  port.onDisconnect.addListener(() => { close(); clients.delete(port); });
  settings().then(prefs => updateClient(port, prefs)).catch(() => {});
}
chrome.runtime.onConnect.addListener(connect);
setInterval(refresh, 15000);

function style(value) {
  const prefix = 'icons/icon-' + (value === 'circle' ? 'circle' : 'square') + '-';
  chrome.action.setIcon({ path: { 16: prefix + '16.png', 48: prefix + '48.png', 128: prefix + '128.png' } });
}
function contextMenu() {
  chrome.storage.local.get({ contextMenu: true }, ({ contextMenu }) => {
    chrome.contextMenus.removeAll(() => {
      if (contextMenu) chrome.contextMenus.create({ id: 'send', title: 'Download with ZDM',
        contexts: ['link', 'image', 'video', 'audio'] });
    });
  });
}
chrome.runtime.onInstalled.addListener(contextMenu);
chrome.storage.onChanged.addListener(data => {
  if (data.contextMenu) contextMenu();
  if (data.buttonStyle) style(data.buttonStyle.newValue);
});
chrome.storage.local.get({ buttonStyle: 'square' }, prefs => style(prefs.buttonStyle));
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.type === 'settings-changed') refresh();
  if (msg.type === 'button-style-changed') style(msg.style);
  reply({ ok: true });
});
chrome.contextMenus.onClicked.addListener(async info => {
  const url = webUrl(info.linkUrl || info.srcUrl);
  if (!url || info.menuItemId !== 'send') return;
  const pageUrl = webUrl(info.frameUrl || info.pageUrl);
  try {
    const gate = await call('/browser/gate', { source: 'context', url, pageUrl, referrer: pageUrl });
    if (gate.take) await call('/', { type: 'new-download', url, fileName: gate.name,
      sourcePage: pageUrl, referrer: pageUrl, confirm: true }, 185000);
  } catch { /* The browser remains available if the app is closed. */ }
});

// Let the browser finish if the desktop app declines or cannot start the job.
chrome.downloads.onCreated.addListener(async item => {
  const url = webUrl(item.finalUrl || item.url);
  if (!url || item.state !== 'in_progress' || item.paused || item.byExtensionId) return;
  const pageUrl = webUrl(item.referrer);
  let held = false;
  try {
    const lookup = async () => {
      const [now] = await chrome.downloads.search({ id: item.id });
      if (!now || now.paused || now.state !== 'in_progress' || webUrl(now.finalUrl || now.url) !== url) return null;
      return now;
    };
    const decide = file => call('/browser/gate', { source: 'browser', url, pageUrl, referrer: pageUrl,
      filename: file.filename, size: Math.max(0, file.fileSize || 0, file.totalBytes || 0), nameReady: !!file.filename });
    let gate = await decide(item);
    // Some browsers assign the filename after onCreated. Leave the download running while waiting.
    for (let i = 0; gate.wait && i < 5; i++) {
      const file = await lookup();
      if (!file) return;
      if (file.filename) { gate = await decide(file); break; }
      await new Promise(done => setTimeout(done, 100));
    }
    if (!gate.take || gate.wait || !gate.name) return;
    const now = await lookup();
    if (!now) return;
    const size = Math.max(0, now.fileSize || 0, now.totalBytes || 0);
    await chrome.downloads.pause(item.id);
    held = true;
    const result = await call('/', { type: 'new-download', url, fileName: gate.name, size,
      referrer: pageUrl, sourcePage: pageUrl, immediate: true }, 185000);
    if (result.status === 'started') {
      await chrome.downloads.cancel(item.id);
      held = false;
    }
  } catch { /* Fall through to browser download. */ }
  finally { if (held) await chrome.downloads.resume(item.id).catch(() => {}); }
});
