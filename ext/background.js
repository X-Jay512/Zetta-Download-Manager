'use strict';
importScripts('native.js');

// Only the local application interprets player metadata or constructs quality lists.
const clients = new Map();

function webUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 16384) return '';
  try {
    const url = new URL(raw);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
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
  const { tab, frameId } = port.sender;
  const prepare = value && !frameId && !tab.incognito && prefs.qualityPanel === true && prefs.captureSchema === 8;
  clients.set(port, prepare);
  // Static public field names only. Never pass the desktop's site rules to a tab.
  notify(port, { type: 'enabled', value, prepare, fields: value ? prefs.rules?.playerFields : undefined });
}
let missedRefreshes = 0;
async function refresh() {
  if (!clients.size) return;
  const prefs = await settings().catch(() => null);
  // One slow or missed answer is not the app going away, and reporting it as such
  // closes an open quality menu. Wait for a second one.
  if (prefs) missedRefreshes = 0;
  else if (++missedRefreshes < 2) return;
  for (const port of clients.keys()) updateClient(port, prefs);
}

// Schema 8. Only the native app resolves the observed player and owns its menu.
function panel(job, action) {
  const {scope, id:openId, panelId} = job;
  return call('/capture/panel', {scope, openId, panelId, action,
    ...(action === 'open' ? {anchor:job.anchor} : {})}, action === 'wait' ? 14000 : 3000);
}
function traceData(job) {
  if (job.trace) return {...job.trace, sequence:++job.sequence,
    elapsedMs:Date.now() - job.started + job.trace.scanMs};
}
function trace(job, stage) {
  if (job?.trace) call('/capture/quality-log', {...traceData(job),stage},2000).catch(()=>{});
}
async function frameTitle(tabId) {
  try { return (await chrome.tabs.sendMessage(tabId,{type:'page-title'},{frameId:0}))?.titles; }
  catch { return undefined; }
}
function connect(port) {
  const sender=port.sender;
  if (port.name !== 'quality' || !sender?.tab || !webUrl(sender.url)) return;
  const frameId=sender.frameId || 0;
  const scope=JSON.stringify([sender.tab.id,frameId,sender.documentId || '',crypto.randomUUID()]);
  clients.set(port,false);
  let job, lastPrepare=0;
  const send=(current,type,fields) => {
    if (current !== job) return;
    if (type === 'opened') trace(current,'native-shown');
    if (type === 'closed') trace(current,'closed');
    if (type === 'error') trace(current,current.failure || 'failed');
    notify(port,{type,id:current.id,...fields});
  };
  const continuation=(current,step) => ({captureScope:scope,openId:current.id,
    ticket:step.ticket,attempt:step.attempt});
  function discard(current,step) {
    if (step?.ticket) call('/capture/quality',{...continuation(current,step),cancel:true}).catch(()=>{});
    if (current.panelId) panel(current,'cancel').catch(()=>{});
  }
  function close() {
    const old=job;
    job=null;
    if (!old) return;
    if (!old.sending) trace(old,'cancelled');
    discard(old,old.read);
  }
  async function lookup(current,payload) {
    const started=Date.now();
    if (current.trace) Object.assign(current.trace,{phase:'formats',preferPanel:true,
      attempt:(current.trace.attempt||0)+1});
    const answer=await call('/capture/quality',{...payload,qualityTrace:traceData(current)},55000);
    if (answer.panelId) current.panelId=answer.panelId;
    if (job !== current) return discard(current,answer);
    if (current.trace) current.trace.formatsMs=Date.now()-started;
    if (answer.state === 'tracks') {
      current.read={ticket:answer.ticket,attempt:answer.attempt,since:Date.now()};
      if (current.trace) current.trace.phase='tracks';
      trace(current,'waiting-tracks');
      const {catalog,attempt,retryMs,scanInline,trackFields}=answer;
      return send(current,'request-tracks',{catalog,attempt,retryMs,scanInline,trackFields});
    }
    if (answer.state === 'closed') return send(current,'closed');
    if (answer.state === 'unavailable')
      return send(current,'error',{text:'Restart ZettaDM and check browser integration.'});
    if (!current.panelId) {
      current.failure=answer.state === 'no-tracks'?'no-tracks':'no-formats';
      const text=answer.directStatus ? 'File unavailable ('+answer.directStatus+'). Start playback and reopen the menu, or choose another source.'
        : 'No formats found for this player.';
      return send(current,'error',{text});
    }
    const opening=Date.now();
    if (current.trace) current.trace.phase='panel';
    await current.anchorReady;
    if (job !== current) return;
    let reply;
    try {
      if (current.anchor) reply=await panel(current,'open').catch(()=>null);
      if (job !== current) return;
      if (!reply || reply.state === 'unavailable') {
        trace(current,'panel-fallback');
        reply=await panel(current,'fallback');
      }
      if (job !== current) return;
      if (current.trace) current.trace.panelMs=Date.now()-opening;
      if (reply.state === 'open') {
        send(current,'opened');
        if (answer.lookupTitle) current.pendingTitle=call('/capture/title',
          {scope,openId:current.id,panelId:current.panelId},3500).catch(()=>{});
      }
      while (job===current && reply.state==='open') reply=await panel(current,'wait');
    } catch { reply={state:'unavailable'}; }
    if (job !== current) return;
    if (reply.state==='unavailable') {
      discard(current);
      return send(current,'error',{text:'Could not open the desktop quality menu.'});
    }
    if (reply.state!=='selected') return send(current,'closed');
    current.selected=true;
    send(current,'validate');
  }
  async function start(current,msg) {
    const top=frameId ? frameTitle(sender.tab.id) : null;
    const prefs=await settings(true);
    if (job!==current || !enabled(prefs)) return send(current,'closed');
    if (prefs.captureSchema!==8 || !prefs.qualityPanel)
      return send(current,'error',{text:'Update ZettaDM to 0.7.10 or later and restart it.'});
    if (prefs.qualityLog) {
      current.trace={id:crypto.randomUUID(),phase:'settings',scanMs:msg.scanMs||0,
        settingsMs:Date.now()-current.started,players:msg.playerCount,sources:msg.sources.length,
        cards:msg.card?.links?.length||0,objectSource:!!msg.objectSource,embedded:!!frameId,
        width:msg.width,height:msg.height,hasTranscript:!!msg.transcript};
      trace(current,'start');
    }
    current.anchorReady=panel(current,'anchor').catch(()=>null);
    const parentTitles=await top;
    if (job!==current) return;
    const {card,titles,audio,width,height,playerCount,objectSource,detachedSource,duration,observation,transcript}=msg;
    return lookup(current,{captureScope:scope,openId:current.id,frameId,
      facts:{pageUrl:webUrl(msg.pageUrl),src:webUrl(msg.src),currentSrc:webUrl(msg.currentSrc),
        card,titles,parentTitles,audio,width,height,playerCount,objectSource,detachedSource,duration,
        observation,transcript,sources:msg.sources.slice(0,128)}});
  }
  port.onMessage.addListener(async msg=>{
    if (msg?.type==='prepare') {
      if (!clients.get(port) || Date.now()-lastPrepare<15000) return;
      lastPrepare=Date.now();
      // The origin comes from the browser, never from a page event.
      const response=await call('/capture/prepare',{origin:new URL(sender.url).origin}).catch(()=>null);
      if (response?.eligible===false) lastPrepare=Infinity;
      return;
    }
    if (typeof msg?.id!=='string' || !msg.id || msg.id.length>100) return;
    if (msg.type==='open') {
      if (!webUrl(msg.pageUrl) || new URL(msg.pageUrl).origin!==new URL(sender.url).origin || !Array.isArray(msg.sources)) return;
      close();
      const current=job={scope,id:msg.id,anchor:msg.anchor,sequence:0,started:Date.now()};
      try { await start(current,msg); }
      catch { send(current,'error',{text:'Could not reach Zetta Download Manager.'}); }
      return;
    }
    const current=job;
    if (!current || current.id!==msg.id) return;
    if (msg.type==='close') return close();
    if (msg.type==='tracks') {
      const step=current.read;
      if (!step || step.attempt!==msg.attempt) return;
      current.read=null;
      if (current.trace) current.trace.tracksMs=Date.now()-step.since;
      try { await lookup(current,{...continuation(current,step),reading:msg.reading||{},ready:!!msg.ready}); }
      catch { send(current,'error',{text:'Could not reach Zetta Download Manager.'}); }
      return;
    }
    if (msg.type!=='confirm' || !current.selected || current.sending) return;
    current.sending=true;
    trace(current,'selected');
    try {
      await current.pendingTitle;
      if (current!==job) return;
      if ((await panel(current,'commit')).state!=='accepted') throw Error('Expired');
      current.panelId=null;
      send(current,'added');
    } catch { send(current,'error',{text:'Could not add the selected download.'}); }
  });
  port.onDisconnect.addListener(()=>{ close(); clients.delete(port); });
  settings().then(p=>updateClient(port,p)).catch(()=>{});
}
chrome.runtime.onConnect.addListener(connect);

// Site access is optional on Chromium, so the page scripts are registered for
// whatever the user has granted. Firefox declares them in its manifest.
async function grantedSites() {
  const { origins = [] } = await chrome.permissions.getAll();
  return origins.filter(o => /^(https?|\*):/.test(o));
}
async function registerScripts() {
  const sites = await grantedSites();
  const old = await chrome.scripting.getRegisteredContentScripts();
  if (old.length) await chrome.scripting.unregisterContentScripts();
  chrome.action.setBadgeText({ text: sites.length ? '' : '!' });
  if (!sites.length) return;
  const scripts = [{ id: 'zdm-content', matches: sites, allFrames: true,
    js: ['content.js'], css: ['overlay.css'], runAt: 'document_idle' }];
  const secure = [...new Set(sites.map(o => o.replace(/^\*:/, 'https:')).filter(o => o.startsWith('https:')))];
  if (secure.length) scripts.push({ id: 'zdm-media', matches: secure, allFrames: true,
    js: ['media-source.js'], world: 'MAIN', runAt: 'document_start' });
  await chrome.scripting.registerContentScripts(scripts);
}
let syncing = Promise.resolve();

// A page that was open before the extension was installed, updated or allowed has no
// working content script. Refresh it once, and only when the person comes to that tab.
// The list lives for one extension session, so a restarted worker does not reload again.
const refreshed = Promise.resolve(chrome.storage.session?.get({ refreshed: [] }))
  .then(data => new Set(data?.refreshed)).catch(() => new Set());
const keepRefreshed = done => chrome.storage.session?.set({ refreshed: [...done] });
const reloadable = tab => !!tab?.active && !tab.discarded && tab.status !== 'loading' && !!webUrl(tab.url);
async function refreshTab(tabId) {
  try {
    await syncing;
    if (!reloadable(await chrome.tabs.get(tabId))) return;
    if (await chrome.tabs.sendMessage(tabId, { type: 'zdm-ping' }, { frameId: 0 }).catch(() => null)) return;
    const done = await refreshed;
    if (done.has(tabId) || !reloadable(await chrome.tabs.get(tabId))) return;
    done.add(tabId);
    keepRefreshed(done);
    await chrome.tabs.reload(tabId);
  } catch { /* The tab closed meanwhile. */ }
}
chrome.tabs.onActivated.addListener(({ tabId }) => refreshTab(tabId));
chrome.tabs.onRemoved.addListener(async tabId => {
  const done = await refreshed;
  if (done.delete(tabId)) keepRefreshed(done);
});

if (chrome.scripting) {
  const sync = () => syncing = syncing.then(registerScripts).catch(() => {});
  chrome.runtime.onInstalled.addListener(sync);
  // Ask on a page of our own: the permission prompt needs the user's click.
  chrome.runtime.onInstalled.addListener(async details => {
    if (/^(install|update)$/.test(details?.reason) && !(await grantedSites()).length)
      chrome.tabs.create({ url: 'welcome.html' });
  });
  // The tab in front when access is granted gets no activation event of its own.
  chrome.permissions.onAdded.addListener(async () => {
    await sync();
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab) refreshTab(tab.id);
  });
  chrome.permissions.onRemoved.addListener(sync);
  sync();
}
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
  reply({ ok: true });
});
chrome.contextMenus.onClicked.addListener(async info => {
  const url = webUrl(info.linkUrl || info.srcUrl);
  if (!url || info.menuItemId !== 'send') return;
  const pageUrl = webUrl(info.frameUrl || info.pageUrl);
  try {
    await call('/browser/transfer', { source: 'context', url, pageUrl, referrer: pageUrl }, 185000);
  } catch { /* The browser remains available if the app is closed. */ }
});

// A file the app takes is removed from the browser straight away, so the browser never shows a
// second copy beside the app's own window. The browser only gets it back if the app is unreachable.
// Chromium opens its own Save As dialog while it works out the file name. The download is held at that
// step, so a file the app takes never shows the dialog. The browser carries on the moment it is released.
const held = new Map();
let lastDownload;
function letGo(id) {
  const suggest = held.get(id);
  held.delete(id);
  try { suggest?.(); } catch { /* The download already settled. */ }
}
async function intercept(item) {
  const url = webUrl(item.finalUrl || item.url);
  if (!url || item.state !== 'in_progress' || item.paused || item.byExtensionId) return;
  const pageUrl = webUrl(item.referrer);
  try {
    const lookup = async () => {
      const [now] = await chrome.downloads.search({ id: item.id });
      if (!now || now.paused || now.state !== 'in_progress' || webUrl(now.finalUrl || now.url) !== url) return null;
      return now;
    };
    const decide = file => call('/browser/gate', { desktopTransfer: true, source: 'browser', url, pageUrl, referrer: pageUrl,
      filename: file.filename, size: Math.max(0, file.fileSize || 0, file.totalBytes || 0), nameReady: !!file.filename });
    let gate = await decide(item);
    // Some browsers assign the filename after onCreated. Leave the download running while waiting.
    for (let i = 0; gate.wait && i < 5; i++) {
      const file = await lookup();
      if (!file) return;
      if (file.filename) { gate = await decide(file); break; }
      await new Promise(done => setTimeout(done, 100));
    }
    if (!gate.take || gate.wait || !gate.desktopTransfer) return;
    const now = await lookup();
    if (!now) return;
    const size = Math.max(0, now.fileSize || 0, now.totalBytes || 0);
    // Release the hold first: Chromium refuses it once the download is cancelled.
    letGo(item.id);
    await chrome.downloads.cancel(item.id);
    try { await chrome.downloads.erase({ id: item.id }); } catch { /* The entry is already gone. */ }
    let handled = true;
    try {
      const result = await call('/browser/transfer', { source: 'browser', url, pageUrl, size,
        filename: now.filename, nameReady: !!now.filename, referrer: pageUrl }, 185000);
      handled = typeof result?.status === 'string' && result.status !== 'error';
    } catch (error) {
      // Waiting too long for the app's window is not a failure: that window is still open.
      handled = error?.name === 'TimeoutError';
    }
    if (!handled) await chrome.downloads.download({ url });
  } catch { /* The browser keeps the download if it could not be handed over. */ }
}
// Only Chromium has this event. It is looked up by name so Firefox validators do not flag a missing API.
const filenameEvent = chrome.downloads['onDetermining' + 'Filename'];
if (filenameEvent) {
  filenameEvent.addListener((item, suggest) => {
    held.set(item.id, suggest);
    lastDownload = intercept(item).catch(() => {}).finally(() => letGo(item.id));
    return true;
  });
} else {
  chrome.downloads.onCreated.addListener(item => { lastDownload = intercept(item).catch(() => {}); });
}
