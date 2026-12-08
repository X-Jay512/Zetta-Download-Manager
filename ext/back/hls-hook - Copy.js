(function () {
  if (window.__fdmHlsHook) return;
  window.__fdmHlsHook = true;

  const playlistSeen = new Map();

  const _bufSrcMap = new WeakMap();
  const _sbToMs = new WeakMap();
  const _msToBlob = new WeakMap();
  const _urlKind = new Map();
  const _isThreads = () => /threads\.com/i.test(location.hostname);
  const _isMseSite = () => /threads\.com|instagram\.com/i.test(location.hostname);

  const _sniffKind = (buf) => {
    try {
      const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
      const limit = Math.min(bytes.length, 262144);
      for (let i = 0; i + 20 < limit; i++) {
        if (bytes[i] !== 0x68 || bytes[i + 1] !== 0x64 || bytes[i + 2] !== 0x6c || bytes[i + 3] !== 0x72) continue;
        const handler = String.fromCharCode(bytes[i + 12], bytes[i + 13], bytes[i + 14], bytes[i + 15]);
        if (handler === 'soun') return 'audio';
        if (handler === 'vide') return 'video';
      }
    } catch { /* a short buffer has no handler box */ }
    return '';
  };

  const _typeKind = (type) => {
    const text = String(type || '');
    if (/audio/i.test(text) || /mp4a|opus|ac-3/i.test(text)) return 'audio';
    if (/avc1|vp09|hev1|av01/i.test(text)) return 'video';
    return '';
  };

  const _kindFor = (url, buf, type) => {
    const base = String(url || '').split('?')[0];
    const known = base && _urlKind.get(base);
    if (known) return known;
    const kind = _sniffKind(buf) || _typeKind(type);
    if (base && kind) _urlKind.set(base, kind);
    return kind || '';
  };

  try {
    const _origCreateObjUrl = URL.createObjectURL;
    URL.createObjectURL = function(obj) {
      const url = _origCreateObjUrl.apply(URL, arguments);
      try { if (typeof MediaSource !== 'undefined' && obj instanceof MediaSource) _msToBlob.set(obj, url); } catch {}
      return url;
    };
  } catch {}

  try {
    const _origAddSB = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function() {
      const sb = _origAddSB.apply(this, arguments);
      try { _sbToMs.set(sb, this); } catch {}
      return sb;
    };
  } catch {}

  try {
    const _origAppend = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function(data) {
      try {
        if (_isMseSite()) {
          const buf = data instanceof ArrayBuffer ? data : (data && data.buffer);
          const mapped = buf && _bufSrcMap.get(buf);
          const srcUrl = mapped && typeof mapped === 'object' ? mapped.url : (mapped || '');
          const kind = (mapped && mapped.kind) || (srcUrl && _urlKind.get(String(srcUrl).split('?')[0])) || '';
          if (srcUrl) {
            const ms = _sbToMs.get(this);
            const blobUrl = ms && _msToBlob.get(ms);
            if (blobUrl) {
              window.postMessage({ source: 'fdm-threads-mp4', blobUrl: blobUrl, videoUrl: srcUrl, kind: kind }, '*');
            }
          }
        }
      } catch {}
      return _origAppend.apply(this, arguments);
    };
  } catch {}

  try {
    const _origAB = Response.prototype.arrayBuffer;
    Response.prototype.arrayBuffer = function() {
      const rUrl = this.url || '';
      const rType = this.headers ? (this.headers.get('content-type') || '') : '';
      return _origAB.call(this).then(buf => {
        try {
          if (_isMseSite() && /fbcdn\.net|cdninstagram\.com/i.test(rUrl) && /(video|audio)/i.test(rType)) {
            _bufSrcMap.set(buf, { url: rUrl, kind: _kindFor(rUrl, buf, rType) });
          }
        } catch {}
        return buf;
      });
    };
  } catch {}

  const longId = (value) => (String(value || '').match(/\d{10,}/) || [])[0] || '';

  const playerBox = (video) => {
    let best = video;
    let node = video && video.parentElement;
    for (let i = 0; i < 8 && node && node !== document.body; i++) {
      if (node.querySelectorAll && node.querySelectorAll('video').length > 1) break;
      best = node;
      node = node.parentElement;
    }
    return best;
  };

  const playerTokens = (video) => {
    const bag = [];
    const add = (value) => {
      const id = longId(value);
      if (id && bag.indexOf(id) === -1) bag.push(id);
    };
    if (!video) return bag;
    add(video.currentSrc || '');
    add(video.src || '');
    add(video.poster || '');
    const box = playerBox(video);
    if (box && box.querySelectorAll) {
      const nodes = box.querySelectorAll('img[src], source[src], video[poster], [style]');
      for (let i = 0; i < nodes.length && i < 16; i++) {
        add(nodes[i].getAttribute('src') || '');
        add(nodes[i].getAttribute('poster') || '');
        add(nodes[i].getAttribute('style') || '');
      }
    }
    return bag;
  };

  const playingVideos = () => {
    const found = [];
    for (const video of document.querySelectorAll('video')) {
      if (!video.paused && video.readyState >= 1) found.push(video);
    }
    return found;
  };

  const rememberList = (video, url) => {
    if (!video || !url) return;
    const id = longId(url);
    const prev = String(video.getAttribute('data-fdm-lists') || '').split('\n').filter(Boolean);
    const prevId = longId(prev[prev.length - 1] || '');
    const next = prevId && id && prevId !== id ? [] : prev.slice();
    if (next.indexOf(url) === -1) next.push(url);
    video.setAttribute('data-fdm-lists', next.slice(-8).join('\n'));
  };

  const claimPlaylist = (url) => {
    if (!url) return;
    const id = longId(url);
    playlistSeen.set(url, id);
    const videos = [...document.querySelectorAll('video')];
    const owners = id ? videos.filter((video) => playerTokens(video).indexOf(id) !== -1) : [];
    const targets = owners.length ? owners : (playingVideos().length === 1 ? playingVideos() : (videos.length === 1 ? videos : []));
    for (const video of targets) rememberList(video, url);
  };

  const post = (url, text) => {
    if (!url || !text || text.length > 1500000) return;
    if (!/#EXTM3U/i.test(text) && !/<MPD[\s>]/i.test(text)) return;
    claimPlaylist(String(url));
    try {
      window.postMessage({ source: 'fdm-hls', url: String(url), text: String(text) }, '*');
    } catch { /* the page can ignore the message */ }
  };

  document.addEventListener('play', (event) => {
    const video = event.target;
    if (!video || video.tagName !== 'VIDEO') return;
    const tokens = playerTokens(video);
    for (const [url, id] of playlistSeen) {
      if (id && tokens.indexOf(id) !== -1) rememberList(video, url);
    }
  }, true);

  const looksPlaylist = (url, type) => /\.(m3u8|mpd)(\?|#|$)/i.test(url || '') || /mpegurl|dash\+xml/i.test(type || '');

  const looksDocument = (type) => /json|xml|text\/plain|dash|mpegurl|javascript|x-component/i.test(type || '');

  const clipDash = (text) => {
    const src = String(text || '');
    if (!/video_dash_manifest|<MPD[\s>]|video_versions/i.test(src)) return [];
    if (src.length <= 400000) return [src];
    const re = /video_dash_manifest|<MPD[\s>]|video_versions/gi;
    const pieces = [];
    let match;
    let coveredUntil = -1;
    while ((match = re.exec(src))) {
      const at = match.index;
      if (at < coveredUntil) continue;
      let end = Math.min(src.length, at + 24000);
      const windowText = src.slice(at, Math.min(src.length, at + 280000));
      const plain = windowText.indexOf('</MPD>');
      const lower = windowText.toLowerCase();
      const escaped = lower.indexOf('\\u003c/mpd');
      const named = lower.indexOf('&lt;/mpd');
      const cuts = [plain, escaped, named].filter((n) => n >= 0);
      if (cuts.length) end = Math.min(src.length, at + Math.min.apply(null, cuts) + 12);
      else end = Math.min(src.length, at + 180000);
      const start = Math.max(0, at - 100000);
      coveredUntil = end;
      pieces.push(src.slice(start, end));
      if (pieces.length >= 16) break;
    }
    return pieces;
  };

  const postDash = (url, text) => {
    for (const clipped of clipDash(text)) {
      if (!clipped) continue;
      try {
        window.postMessage({ source: 'fdm-dash', url: String(url || ''), text: clipped }, '*');
      } catch { /* the page can ignore the message */ }
    }
  };

  const postPlayer = (url, text) => {
    if (!text || !/bitrateInfo|"bitRate"|playAddr|play_addr/i.test(text)) return;
    const body = String(text);
    if (body.length > 1500000) return;
    try {
      window.postMessage({ source: 'fdm-player', url: String(url || ''), text: body }, '*');
    } catch { /* the page can ignore the message */ }
  };

  const takeBody = (url, type, text) => {
    if (!text) return;
    if (looksPlaylist(url, type) || /#EXTM3U/i.test(text)) post(url, text);
    else {
      postDash(url, text);
      postPlayer(url, text);
    }
  };

  let origFetch = typeof window.fetch === 'function' ? window.fetch : null;
  let pullNonce = '';
  const pullControls = new Map();

  if (origFetch) {
    window.fetch = function (input, init) {
      return origFetch.apply(this, arguments).then((res) => {
        try {
          const url = (res && res.url) || (typeof input === 'string' ? input : (input && input.url)) || '';
          const type = res && res.headers && res.headers.get ? (res.headers.get('content-type') || '') : '';
          const length = Number(res && res.headers && res.headers.get ? (res.headers.get('content-length') || 0) : 0);
          const isThreadsHost = /threads\.com/i.test(location.hostname);
          if ((looksPlaylist(url, type) || looksDocument(type) || (isThreadsHost && /api\//i.test(url))) && (!length || length <= 8000000)) {
            res.clone().text().then((text) => {
              if (isThreadsHost && text && text.length > 500) {
                const hasVV = /video_versions/i.test(text);
                const hasDash = /video_dash_manifest/i.test(text);
                if (hasVV || hasDash) {
                  try { window.postMessage({ source: 'fdm-dash-debug', msg: 'HAS VIDEO DATA: ' + url.slice(0,80) + ' len=' + text.length }, '*'); } catch {}
                }
              }
              takeBody(url, type, text);
            }).catch(() => {});
          }
        } catch { /* leave the original response untouched */ }
        return res;
      });
    };
  }

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__fdmUrl = url;
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    this.addEventListener('load', function () {
      try {
        const url = this.responseURL || this.__fdmUrl || '';
        const type = (this.getResponseHeader && this.getResponseHeader('content-type')) || '';
        const responseType = this.responseType || '';
        let text = '';
        if (responseType === 'json') {
          if (!this.response) return;
          try { text = JSON.stringify(this.response); } catch { return; }
        } else if (responseType === 'arraybuffer') {
          if (!(this.response && (looksPlaylist(url, type) || looksDocument(type)))) return;
          text = new TextDecoder().decode(this.response);
        } else if (responseType && responseType !== 'text') {
          return;
        } else if (typeof this.responseText === 'string' && this.responseText) {
          text = this.responseText;
        } else return;
        if (!text || text.length > 8000000) return;
        if (_isThreads() && url && !/\.(js|css|png|jpg|woff)/i.test(url)) {
          const hasVid = text.indexOf('video_versions') !== -1 || text.indexOf('video_dash_manifest') !== -1;
          if (hasVid) try { window.postMessage({ source: 'fdm-dash-debug', msg: 'xhr-HAS-VIDEO: type=' + type.slice(0,30) + ' url=' + url.slice(0,80) }, '*'); } catch {}
        }
        if (!looksPlaylist(url, type) && !looksDocument(type) && text.indexOf('video_dash_manifest') === -1 && text.indexOf('video_versions') === -1 && text.indexOf('<MPD') === -1 && text.indexOf('#EXTM3U') === -1 && text.indexOf('bitrateInfo') === -1 && text.indexOf('playAddr') === -1) return;
        takeBody(url, type, text);
      } catch { /* ignore a playlist we could not read */ }
    });
    return origSend.apply(this, arguments);
  };

  const publishUrl = (url) => {
    if (!url || !/^https?:/i.test(String(url))) return;
    if (!/\.(m3u8|mpd)(\?|#|$)/i.test(String(url))) return;
    claimPlaylist(String(url));
    try { window.postMessage({ source: 'fdm-hls-url', url: String(url) }, '*'); } catch { /* the page can ignore the message */ }
  };

  const pullSetup = (config) => {
    if (!config) return;
    publishUrl(config.file);
    const sources = config.sources;
    const list = Array.isArray(sources) ? sources : (sources ? [sources] : []);
    for (const item of list) {
      if (!item) continue;
      publishUrl(typeof item === 'string' ? item : (item.file || item.src));
    }
  };

  const wrapJw = (fn) => {
    if (typeof fn !== 'function' || fn.__fdmWrapped) return fn;
    const wrapped = function () {
      const api = fn.apply(this, arguments);
      if (api && typeof api.setup === 'function' && !api.__fdmSetup) {
        const orig = api.setup.bind(api);
        api.setup = function (config) {
          try { pullSetup(config); } catch { /* leave the player setup alone */ }
          return orig(config);
        };
        api.__fdmSetup = true;
      }
      return api;
    };
    wrapped.__fdmWrapped = true;
    return new Proxy(wrapped, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        const value = fn[prop];
        return typeof value === 'function' ? value.bind(fn) : value;
      },
      set(_target, prop, value) {
        fn[prop] = value;
        return true;
      },
    });
  };

  const armJw = () => {
    try {
      const desc = Object.getOwnPropertyDescriptor(window, 'jwplayer');
      if (desc && desc.get && desc.get.__fdm) return;
      let current = window.jwplayer;
      const getter = function () { return current; };
      getter.__fdm = true;
      Object.defineProperty(window, 'jwplayer', {
        configurable: true,
        enumerable: true,
        get: getter,
        set(value) { current = wrapJw(value); },
      });
      if (typeof current === 'function') current = wrapJw(current);
    } catch { /* the page locked jwplayer */ }
  };

  const mediaUrl = (url) => /^https:\/\//i.test(url || '') && /\.(m3u8|mpd|ts|m4s|mp4|key)(\?|#|$)/i.test(url || '');

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (event.source !== window || !data || data.source !== 'fdm-pull') return;
    if (data.action === 'bind' && typeof data.nonce === 'string' && data.nonce) {
      pullNonce = data.nonce;
      return;
    }
    if (data.action === 'abort' && pullNonce && data.nonce === pullNonce) {
      const target = data.id ? [pullControls.get(data.id)] : [...pullControls.values()];
      for (const ctl of target) {
        try { if (ctl) ctl.abort(); } catch { /* already finished */ }
      }
      return;
    }
    if (data.action !== 'fetch' || !pullNonce || data.nonce !== pullNonce || !origFetch) return;
    const id = data.id;
    const url = String(data.url || '');
    const control = new AbortController();
    pullControls.set(id, control);
    let settled = false;
    const reply = (payload, transfer) => {
      if (settled) return;
      settled = true;
      pullControls.delete(id);
      try { window.postMessage(Object.assign({ source: 'fdm-pull-result', id }, payload), '*', transfer || []); } catch { /* the page can ignore the message */ }
    };
    if (!mediaUrl(url)) {
      reply({ error: 'unsupported' });
      return;
    }
    const read = (credentials) => {
      const init = { credentials, cache: 'no-store', signal: control.signal };
      if (data.range) init.headers = { Range: String(data.range) };
      return origFetch(url, init);
    };
    const preferred = data.credentials === 'omit' || data.credentials === 'include' ? data.credentials : '';
    const first = preferred
      ? read(preferred).then((res) => ({ res, credentials: preferred }))
      : read('include').then((res) => {
          if (res && res.ok) return { res, credentials: 'include' };
          return read('omit').then((again) => ({ res: again, credentials: 'omit' }));
        }).catch(() => read('omit').then((again) => ({ res: again, credentials: 'omit' })));
    first.then(async ({ res, credentials }) => {
      if (!res) {
        reply({ error: 'failed' });
        return;
      }
      const status = res.status || 0;
      if (!res.ok) {
        reply({ status, error: 'HTTP ' + status, credentials });
        return;
      }
      const contentRange = res.headers && res.headers.get ? (res.headers.get('content-range') || '') : '';
      let loaded = 0;
      let lastNote = 0;
      const note = (force) => {
        if (!data.track) return;
        const now = Date.now();
        if (!force && now - lastNote < 32) return;
        lastNote = now;
        try { window.postMessage({ source: 'fdm-pull-progress', id, loaded }, '*'); } catch { /* the page can ignore the message */ }
      };
      let bytes;
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        while (true) {
          const step = await reader.read();
          if (step.done) break;
          if (!step.value || !step.value.byteLength) continue;
          chunks.push(step.value);
          loaded += step.value.byteLength;
          note(false);
        }
        note(true);
        const out = new Uint8Array(loaded);
        let offset = 0;
        for (const chunk of chunks) {
          out.set(chunk, offset);
          offset += chunk.byteLength;
        }
        bytes = out.buffer;
      } else {
        bytes = await res.arrayBuffer();
        loaded = bytes.byteLength;
        note(true);
      }
      reply({ status, bytes, credentials, contentRange }, [bytes]);
    }).catch((err) => {
      const aborted = !!(control.signal && control.signal.aborted) || (err && err.name === 'AbortError');
      reply(aborted ? { aborted: true, error: 'aborted' } : { error: String((err && err.message) || err || 'failed') });
    });
  });

  let audioSeq = 1;
  let lastPointer = null;

  function lightNode(node) {
    let current = node && node.nodeType === 1 ? node : null;
    const seen = new Set();
    while (current && !seen.has(current)) {
      seen.add(current);
      const root = current.getRootNode ? current.getRootNode() : null;
      if (root && root.host) {
        current = root.host;
        continue;
      }
      return current;
    }
    return null;
  }

  function pickAudioBox(start) {
    let node = lightNode(start);
    let best = null;
    const viewW = window.innerWidth || 1;
    for (let i = 0; i < 10 && node && node !== document.body && node !== document.documentElement; i++) {
      const rect = node.getBoundingClientRect();
      if (rect.width >= 48 && rect.height >= 18 && rect.height <= 220 && rect.width <= viewW * 0.98) best = node;
      if (rect.height > 320 && rect.width > viewW * 0.9) break;
      node = node.parentElement;
    }
    return best;
  }

  function reportAudio(media) {
    try {
      if (!media || media.tagName !== 'AUDIO') return;
      const anchor = pickAudioBox(media.isConnected ? media : lastPointer);
      if (!anchor) return;
      let id = anchor.getAttribute('data-fdm-audio');
      if (!id) {
        id = String(audioSeq++);
        anchor.setAttribute('data-fdm-audio', id);
      }
      const url = media.currentSrc || media.src || '';
      window.postMessage({ source: 'fdm-audio', id, url: String(url || '') }, '*');
    } catch { /* leave playback alone */ }
  }

  document.addEventListener('pointerdown', (event) => {
    lastPointer = event.target || null;
  }, true);

  const origMediaPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    try { reportAudio(this); } catch { /* keep the native play */ }
    return origMediaPlay.apply(this, arguments);
  };

  document.addEventListener('play', (event) => {
    reportAudio(event.target);
  }, true);

  armJw();
  let armTries = 0;
  const armTimer = setInterval(() => {
    armTries += 1;
    armJw();
    if (armTries > 20) clearInterval(armTimer);
  }, 500);
})();
