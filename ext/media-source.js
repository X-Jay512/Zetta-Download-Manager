// Document-local handles and bounded public values only. The desktop interprets
// configurations, joins responses to buffers and chooses playable sources.
(() => {
  'use strict';
  const files = new WeakMap(), sources = new WeakMap(), buffers = new WeakMap();
  const objects = new Map();
  const masters = new Map();
  const rendition = new WeakMap();
  const playlist = (url, type = '') => (/\.(?:m3u8|txt)(?:[?#]|$)/i.test(url) || /mpegurl/i.test(type)) &&
    !/thumb(nail)?s?|storyboards?|sprites?/i.test(url.split('?')[0]);
  // Keep only the public rendition list already read by the player. Never
  // retain a segment list, keys, or arbitrary text from the page.
  function rememberMaster(url, text) {
    if (masters.size) {
      const prefix = typeof text === 'string' ? text.slice(0, 2048) : '';
      if (/^#EXTM3U/.test(prefix) && prefix.includes('#EXTINF:')) {
        const videos = document.querySelectorAll('video');
        const video = videos.length === 1 ? videos[0] : null;
        if (!video || !video.currentSrc?.startsWith('blob:') || video.mediaKeys) return;
        if ([...masters.values()].some(m => m.page === location.href &&
            m.player?.deref() === video && m.src === video.currentSrc && m.children.has(url)))
          rendition.set(video, { page: location.href, src: video.currentSrc, url });
        return;
      }
    }
    if (typeof text !== 'string') {
      const bytes = view(text);
      if (!bytes || bytes.length > 128000 || bytes[0] !== 35) return;
      try { text = new TextDecoder().decode(bytes); } catch { return; }
    }
    if (typeof text !== 'string' || text.length > 128000 || !/^#EXTM3U/.test(text) ||
        !text.includes('#EXT-X-STREAM-INF:') || /#EXT-X-(?:SESSION-)?KEY:|#EXTINF:/.test(text)) return;
    const lines = ['#EXTM3U'];
    const children = new Set();
    let variant = false;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (/^#EXT-X-STREAM-INF:/.test(line)) { lines.push(line); variant = true; }
      else if (/^#EXT-X-MEDIA:.*\bTYPE=AUDIO\b/.test(line)) lines.push(line);
      else if (variant && line && !line.startsWith('#')) {
        try { children.add(new URL(line, url).href); } catch { return; }
        lines.push(line);
        variant = false;
      }
    }
    if (variant || lines.length < 3) return;
    const videos = document.querySelectorAll('video');
    const video = videos.length === 1 ? videos[0] : null;
    masters.set(url, { page: location.href, text: lines.join('\n'), children, url,
      player: video ? new WeakRef(video) : null, src: video?.currentSrc || video?.src });
    if (masters.size > 24) masters.delete(masters.keys().next().value);
  }
  function mediaUrl(url, type) {
    return url && url.length <= 16384 && url.startsWith('https://') &&
      (/^(video|audio)\//i.test(type) || /\.(mp4|m4a|webm)(?:[?#]|$)/i.test(url));
  }
  // A copied typed array has a new identity. Only associate it with a
  // complete, byte-identical range still held by the player. Never guess
  // by file size, URL order, or which players happen to be visible.
  const recent = [];
  const view = data => ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : data instanceof ArrayBuffer ? new Uint8Array(data) : null;
  function rememberBinary(value, url) {
    const bytes = view(value);
    if (!bytes || bytes.length < 12) return;
    const box = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (/^(ftyp|moof|styp|sidx)$/.test(box)) bind(value, url);
  }
  const binary = (url, type) => url?.startsWith('https://') && url.length <= 16384 &&
    (!type || /^application\/octet-stream\b/i.test(type));
  function bind(value, url) {
    if (!value || !url) return;
    files.set(value, url);
    const bytes = view(value);
    if (!bytes) return;
    if (bytes.byteLength === bytes.buffer.byteLength) files.set(bytes.buffer, url);
    if (bytes.length < 1024 || bytes.length > 4194304) return;
    recent.push({ ref: new WeakRef(bytes.buffer), offset: bytes.byteOffset, length: bytes.length,
      url, until: performance.now() + 10000 });
    if (recent.length > 48) recent.shift();
  }
  function matchingCopy(data) {
    const bytes = view(data);
    if (!bytes || bytes.length < 1024 || bytes.length > 4194304) return;
    const now = performance.now();
    const matches = new Set();
    for (const row of recent) {
      if (row.until < now || row.length !== bytes.length || matches.has(row.url)) continue;
      const buffer = row.ref.deref();
      if (!buffer || buffer.byteLength < row.offset + row.length) continue;
      const original = new Uint8Array(buffer, row.offset, row.length);
      let i = 0;
      while (i < bytes.length && bytes[i] === original[i]) ++i;
      if (i !== bytes.length) continue;
      matches.add(row.url);
    }
    // Never expose URLs from unrelated files with the same initialization.
    if (matches.size > 1) return { matchCount: matches.size, responses: [] };
    if (matches.size) return { responses: [...matches] };
  }
  // Preserve the original arguments, return value, exceptions and promise.
  function after(proto, key, observe) {
    const original = proto?.[key];
    if (typeof original !== 'function') return;
    try {
      proto[key] = function (...args) {
        const value = Reflect.apply(original, this, args);
        try { observe(this, value, args[0]); } catch { /* optional media information */ }
        return value;
      };
    } catch { /* read-only browser API */ }
  }
  for (const method of ['arrayBuffer', 'blob', 'bytes']) {
    after(globalThis.Response?.prototype, method, (response, promise) => {
      const url = response.url, type = response.headers.get('content-type') || '';
      if (response.ok && method !== 'blob' && playlist(url, type))
        promise.then(value => rememberMaster(url, value), () => {});
      else if (response.ok && mediaUrl(url, type)) promise.then(value => bind(value, url), () => {});
      else if (response.ok && method !== 'blob' && binary(url, type))
        promise.then(value => rememberBinary(value, url), () => {});
    });
  }
  // Streaming players use response.body.getReader() instead of arrayBuffer().
  // Observe only chunks the player has already requested, without teeing or
  // reading the stream ourselves.
  const body = globalThis.Response && Object.getOwnPropertyDescriptor(globalThis.Response.prototype, 'body');
  if (body?.configurable && body.get) {
    const streams = new WeakMap();
    try {
      Object.defineProperty(globalThis.Response.prototype, 'body', { ...body, get() {
        const stream = body.get.call(this);
        try {
          if (stream && this.ok) {
            const type = this.headers.get('content-type');
            if (mediaUrl(this.url, type)) streams.set(stream, { url: this.url, verified: true });
            else if (binary(this.url, type)) streams.set(stream, { url: this.url, verified: false });
          }
        } catch { /* Optional metadata must not affect the stream. */ }
        return stream;
      } });
    } catch { /* Read-only browser API. */ }
    after(globalThis.ReadableStream?.prototype, 'getReader', (stream, reader) => {
      if (streams.has(stream)) streams.set(reader, streams.get(stream));
    });
    after(globalThis.ReadableStreamDefaultReader?.prototype, 'read', (reader, promise) => {
      const source = streams.get(reader);
      if (source) promise.then(chunk => {
        if (chunk.done) return;
        if (source.verified) bind(chunk.value, source.url);
        else {
          rememberBinary(chunk.value, source.url);
          source.verified = files.has(chunk.value);
        }
      }, () => {});
    });
  }
  const xhr = globalThis.XMLHttpRequest?.prototype;
  after(globalThis.Response?.prototype, 'text', (res, promise) => {
    if (res.ok && playlist(res.url, res.headers.get('content-type') || '')) promise.then(text => rememberMaster(res.url, text), () => {});
  });
  after(xhr, 'send', request => {
    request.addEventListener('loadend', () => {
      if (request.status !== 200 || !playlist(request.responseURL, request.getResponseHeader('Content-Type') || '')) return;
      if (!request.responseType || request.responseType === 'text') rememberMaster(request.responseURL, request.responseText);
      else if (request.responseType === 'arraybuffer') rememberMaster(request.responseURL, request.response);
    }, { once: true });
  });
  const response = xhr && Object.getOwnPropertyDescriptor(xhr, 'response');
  if (response?.configurable && response.get) {
    try {
      Object.defineProperty(xhr, 'response', { ...response, get() {
        const value = response.get.call(this);
        try {
          if (value && (this.responseType === 'arraybuffer' || this.responseType === 'blob') &&
              this.status >= 200 && this.status < 300 && !files.has(value)) {
            const type = this.getResponseHeader('Content-Type');
            if (mediaUrl(this.responseURL, type)) bind(value, this.responseURL);
            else if (binary(this.responseURL, type)) rememberBinary(value, this.responseURL);
          }
        } catch { /* inaccessible media metadata */ }
        return value;
      } });
    } catch { /* no writable response descriptor */ }
  }
  after(ArrayBuffer.prototype, 'slice', (original, copy) => {
    if (files.has(original)) bind(copy, files.get(original));
  });
  after(Blob.prototype, 'slice', (original, copy) => {
    if (files.has(original)) files.set(copy, files.get(original));
  });
  for (const method of ['arrayBuffer', 'bytes']) {
    after(Blob.prototype, method, (blob, promise) => {
      if (files.has(blob)) promise.then(value => bind(value, files.get(blob)), () => {});
    });
  }
  let serial = 0;
  function handle(source) {
    if (!sources.has(source)) sources.set(source, { object: ++serial, buffers: [], writes: [], appends: 0 });
    return sources.get(source);
  }
  after(URL, 'createObjectURL', (_, url, source) => {
    const file = files.get(source);
    if (!file && !(globalThis.MediaSource && source instanceof globalThis.MediaSource) &&
        !(globalThis.ManagedMediaSource && source instanceof globalThis.ManagedMediaSource)) return;
    const graph = handle(source);
    if (file) graph.file = { owner: graph.object, url: file };
    // Revocation after attaching is normal. Keep a bounded handle until reuse.
    objects.set(url, { handle: ++serial, graph });
    if (objects.size > 96) objects.delete(objects.keys().next().value);
  });
  for (const proto of [globalThis.MediaSource?.prototype, globalThis.ManagedMediaSource?.prototype]) {
    if (!proto || !Object.hasOwn(proto, 'addSourceBuffer')) continue;
    after(proto, 'addSourceBuffer', (source, buffer, mime) => {
      const graph = handle(source);
      if (graph.buffers.length >= 64 || typeof mime !== 'string') return;
      const id = ++serial;
      graph.buffers.push({ id, owner: graph.object, mime: mime.split(';', 1)[0].slice(0, 64) });
      buffers.set(buffer, { graph, id });
    });
  }
  after(globalThis.SourceBuffer?.prototype, 'appendBuffer', (buffer, _, data) => {
    const target = buffers.get(buffer);
    if (!target) return;
    const { graph, id } = target;
    graph.appends++;
    const url = files.get(data) || files.get(data?.buffer);
    const event = url ? { responses: [url] } : matchingCopy(data);
    if (!event || graph.writes.some(w => w.buffer === id && w.responses[0] === event.responses[0])) return;
    graph.writes.push({ buffer: id, ...event });
    if (graph.writes.length > 96) graph.writes.shift();
  });
  function publicUrl(value, relative = false) {
    if (typeof value !== 'string' || !value.trim() || value.length > 16384 ||
        (!relative && !/^(?:https:)?\/\//i.test(value))) return;
    try {
      const u = new URL(value, document.baseURI || location.href);
      if (!u.username && !u.password && (u.protocol === 'https:' || relative && u.protocol === 'http:')) return u.href;
    } catch { /* A malformed URL is not a source. */ }
  }
  // Decode flat source lists without executing expressions from the page.
  function literalSources(raw) {
    try { return JSON.parse(raw); } catch { /* JavaScript object literals */ }
    const rows = [];
    for (const [object] of raw.matchAll(/\{[^{}]*\}/g)) {
      const row = {};
      const fields = /(?:^|[,{])\s*["']?(src|file|url|type|label|quality|res|size|height|drm)["']?\s*:\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|(\d+))\s*(?=[,}])/g;
      if (/\b(?:drm|encrypted)\b/i.test(object)) continue;
      for (const [, name, double, single, number] of object.matchAll(fields)) {
        try {
          row[name] = double != null ? JSON.parse('"' + double + '"') :
            single != null ? JSON.parse('"' + single.replace(/\\'/g, "'").replace(/"/g, '\\"') + '"') : number;
        } catch { /* Ignore an invalid field. */ }
      }
      if (row.src || row.file || row.url) rows.push(row);
      if (rows.length === 128) break;
    }
    return rows;
  }
  function sourceData(video, names) {
    const single = document.querySelectorAll('video').length === 1;
    const lists = [], urls = new Set(), data = { single, lists, masters: [], hasSources: !!video.querySelector('source[src]') };
    let remaining = 475000;
    function collect(provider, list, scope = {}) {
      if (!Array.isArray(list) || lists.length >= 32 || !remaining) return;
      const items = [];
      for (const value of list.slice(0, 128)) {
        if (!value || value.drm || value.encrypted) continue;
        const item = typeof value === 'string' ? { url: value } : value;
        const key = ['src', 'file', 'url'].find(k => item[k]);
        const url = key && publicUrl(item[key], true);
        if (!url) continue;
        const row = { [key]: url };
        for (const k of ['label','quality','res','size','height','type'])
          if (typeof item[k] === 'string' || typeof item[k] === 'number') row[k] = String(item[k]).slice(0, 256);
        items.push(row);
      }
      if (!items.length) return;
      const entry = { provider, ...scope, items }, size = JSON.stringify(entry).length;
      if (size > remaining) return;
      remaining -= size;
      lists.push(entry);
      for (const row of items) urls.add(row.src || row.file || row.url);
    }
    // Only fixed browser APIs may run in the page. Settings cannot supply
    // executable code, property paths, method names or selectors.
    try {
      const key = names?.bindings.playlist;
      const box = key && video.closest('.' + key);
      // Only an own, player-named factory. Do not invoke arbitrary window
      // functions, inherited properties or accessor getters from a field list.
      const factory = key && /^[a-z]{1,24}player$/.test(key) &&
        Object.getOwnPropertyDescriptor(globalThis, key)?.value;
      if (typeof factory === 'function' && (box?.id || single)) {
        const player = Reflect.apply(factory, globalThis, box?.id ? [box.id] : []);
        const container = player?.getContainer?.();
        if (container ? container.contains(video) : single) {
          const item = player?.getPlaylistItem?.();
          if (item?.drm || item?.encrypted) return { drm: true };
          const entries = Array.isArray(item?.sources) ? item.sources.slice(0, 128) : [];
          collect('playlist', [...entries, item], { bound: !!container, unscoped: !container,
            title: typeof item?.title === 'string' ? item.title.slice(0, 300) : '' });
        }
      }
    } catch { /* Player is starting. */ }
    try {
      const key = names?.bindings.current;
      const box = key && video.closest('.' + key.replaceAll('_', '-'));
      const registry = box?.id && Object.getOwnPropertyDescriptor(globalThis, names.bindings.registry)?.value;
      const player = registry?.getPlayer?.(box.id);
      if (player?.el?.()?.contains(video)) {
        collect('current', player.currentSources?.(), { bound: true });
        collect('options', player.options?.()?.sources, { bound: true });
      }
    } catch { /* Player is starting. */ }
    if (single && names) {
      for (const name of names.global) {
        if (!/^[a-z]{1,12}_?sources$/i.test(name)) continue;
        try {
          // A computed top-level let/const is not a window property.
          const property = Object.getOwnPropertyDescriptor(globalThis, name);
          if (property && !('value' in property)) continue;
          let value = property?.value;
          if (name === names.bindings.lexical && typeof video_sources !== 'undefined' && video_sources !== value)
            value = video_sources;
          collect('global', value, { name });
        } catch { /* Binding not initialized. */ }
      }
    }
    // The desktop only needs inline alternatives if there is no public list.
    if (single && names && urls.size < 2) {
      const current = publicUrl(video.currentSrc || video.src || video.querySelector('source[src]')?.src, true);
      let budget = 1000000;
      for (const script of document.querySelectorAll('script:not([src])')) {
        if (script.type && !/javascript|module|application\/json/i.test(script.type)) continue;
        const text = script.textContent || '';
        if (text.length > 524288) continue;
        if ((budget -= text.length) < 0 || lists.length >= 32) break;
        for (const match of text.matchAll(/\b([a-z_]{1,40})["']?\s*[:=]\s*\[/gi)) {
          const name = normalize(match[1]);
          if (!names.inline.includes(name)) continue;
          const start = match.index + match[0].length - 1, end = text.indexOf(']', start);
          if (end < start + 3 || end - start > 131073) continue;
          const items = literalSources(text.slice(start, end + 1));
          if (!Array.isArray(items) || items.length > 128) continue;
          if (current && !items.some(v => publicUrl(typeof v === 'string' ? v : v?.src || v?.file || v?.url, true) === current)) continue;
          collect('inline', items, { name, named: names.global.includes(match[1]) });
        }
      }
    }
    const src = video.currentSrc || video.src;
    const last = rendition.get(video);
    if (last?.page === location.href && last.src === src) data.rendition = last.url;
    for (const [url, m] of masters) {
      const bound = single && m.player?.deref() === video && m.src === src;
      if (m.page !== location.href || (!bound && !urls.has(url))) continue;
      const size = url.length + JSON.stringify(m.text).length;
      if (size > remaining) continue;
      data.masters.push({ url, text: m.text, bound });
      remaining -= size;
    }
    return data;
  }
  // Some component-based feeds render a video without a permalink. Restrict
  // the lookup to the clicked item's render props. Do not traverse siblings,
  // application state, or expose the underlying component or media object.
  function* playerProps(video, names) {
    try {
      let fiber;
      const read = (value, role) => {
        if (!value || typeof value !== 'object') return;
        const field = names.bindings[role];
        const key = Object.keys(value).find(k => normalize(k) === field);
        if (key) return Object.getOwnPropertyDescriptor(value, key)?.value;
      };
      // A library may insert the video inside a component-owned wrapper.
      for (let node = video, depth = 0; node && depth < 8; node = node.parentElement, ++depth) {
        if (node === document.body || (node !== video && node.querySelectorAll('video').length !== 1)) break;
        const keys = Object.keys(node).filter(k => /^__[a-z]+\$/i.test(k));
        const matches = (k, name) => k.slice(2, k.indexOf('$')).toLowerCase() === name;
        const key = keys.find(k => matches(k, names.bindings.fiber));
        if (key) {
          fiber = node[key];
          const suffix = key.slice(key.indexOf('$'));
          const props = keys.find(k => matches(k, names.bindings.props) && k.endsWith(suffix));
          const current = props && node[props];
          const alternate = current && read(fiber, 'alternate');
          if (current && read(alternate, 'state') === current) fiber = alternate;
          break;
        }
      }
      for (let i = 0; fiber && i < 32; ++i, fiber = read(fiber, 'parent')) {
        const el = read(fiber, 'owner');
        if (el instanceof Element && el !== video &&
            (!el.contains(video) || el === document.body || el.querySelectorAll('video').length !== 1)) break;
        const state = read(fiber, 'state');
        if (state) yield state;
      }
    } catch { /* The optional component may be unmounted during a swipe. */ }
  }
  // The desktop supplies the same public vocabulary for every origin. Only
  // match own fields on the selected element. No selectors, paths or code.
  const normalize = key => key.toLowerCase().replace(/[_-]/g, '');
  const fields = value => value && typeof value === 'object' ? Object.keys(value).slice(0, 250) : [];
  const lookup = (map, key) => map && Object.hasOwn(map, key) ? map[key] : undefined;
  function first(value, aliases) {
    if (!value || !aliases) return;
    const keys = fields(value);
    for (const alias of aliases) {
      const key = keys.find(k => normalize(k) === alias);
      if (key && value[key]) return value[key];
    }
  }
  let previous, vocabulary;
  function namesFor(e) {
    if (typeof e.detail !== 'string' || e.detail.length > 12000) return;
    const text = e.detail.slice(e.detail.indexOf('\n') + 1);
    if (previous === text) return vocabulary;
    try {
      const data = JSON.parse(text);
      const valid = k => typeof k === 'string' && /^[a-z][a-z_]{0,39}$/.test(k) &&
        !/prototype|constructor|password|token|credential|cookie|secret|session/.test(k);
      for (const key of ['item','author','handle','picture','child','inline','global','containers'])
        if (!Array.isArray(data[key]) || !data[key].every(valid)) return;
      if (data.caption && (!Array.isArray(data.caption) || !data.caption.every(valid))) return;
      for (const key of ['bindings','group','attributes','links','arrays','values']) {
        const map = data[key];
        if (!map || typeof map !== 'object' || Array.isArray(map) ||
            !Object.entries(map).every(([k, v]) => valid(k) && valid(v))) return;
      }
      previous = text;
      return vocabulary = data;
    } catch { return; }
  }
  function selectedItem(props, names) {
    const item = first(props, names.item);
    return item?.id && fields(item).some(k => lookup(names.group, normalize(k)) === 'picture' && item[k]) ? item : null;
  }
  function itemCaption(item, names) {
    const label = first(item, names.caption);
    return typeof label === 'string' && !/^\s*(?:https?:|data:|blob:)/i.test(label) ? label.slice(0, 300) : '';
  }
  document.addEventListener('zdm-query-player-identity', e => {
    const video = e.target;
    if (!(video instanceof HTMLVideoElement) || video.mediaKeys) return;
    const src = video.currentSrc || video.src;
    if (!src?.startsWith('blob:')) return;
    const names = namesFor(e);
    if (!names) return;
    for (const props of playerProps(video, names)) {
      const item = selectedItem(props, names);
      if (typeof item?.id !== 'string' || !/^\d{6,22}$/.test(item.id)) continue;
      const name = first(first(item, names.author), names.handle);
      const author = typeof name === 'string' && /^@?[\w.-]{1,64}$/.test(name) ? name : '';
      const identity = [{ id: item.id, author, caption: itemCaption(item, names) }];
      video.dispatchEvent(new CustomEvent('zdm-player-identity', { detail: JSON.stringify({ src, identity }) }));
      break;
    }
  }, true);
  // Never serialize a component, script, manifest XML or raw resource key.
  // Project only values permitted by the desktop's data-only vocabulary.
  function project(value, names, depth = 0) {
    if (typeof value === 'string') return publicUrl(value);
    if (!value || typeof value !== 'object' || depth > 1) return;
    if (value.drm || value.encrypted) return { drm: true };
    const row = Object.create(null);
    for (const key of fields(value)) {
      const k = normalize(key), attr = lookup(names.attributes, k), link = lookup(names.links, k);
      if (!attr && !link && k !== 'type' && k !== 'codecs') continue;
      const v = value[key];
      if (attr === 'list' && Array.isArray(v)) {
        // Preserve alternative count, never send the mirror addresses.
        row[k] = Array(Math.min(128, v.length)).fill('');
        if (v.length) row[k][0] = publicUrl(v[0]) || '';
      } else if (attr === 'label' && typeof v === 'string') {
        const label = v.slice(0, 160).match(/(?:^|_)([a-z0-9]{2,16}_\d{2,5}[pi]_\d{1,10})(?:_|$)/i);
        if (label) row[k] = label[1];
      } else if (attr && (typeof v === 'number' || typeof v === 'string') && Number.isFinite(+v) && +v > 0) row[k] = +v;
      else if (link && link !== 'object') row[k] = project(v, names, depth + 1);
      else if (typeof v === 'string' && (k === 'type' || k === 'codecs')) row[k] = v.slice(0, 128);
    }
    return row;
  }
  function representations(xml, names) {
    if (typeof xml !== 'string' || xml.length > 300000 || !xml.includes('<MPD')) return;
    if (/ContentProtection|<!DOCTYPE|<!ENTITY/i.test(xml)) throw Error('Protected player');
    if (/SegmentTemplate|SegmentList/i.test(xml)) return;
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.documentElement.localName !== 'MPD' || doc.documentElement.getAttribute('type') === 'dynamic') return;
    const values = [];
    for (const rep of doc.getElementsByTagNameNS('*', 'Representation')) {
      const attr = key => rep.getAttribute(key) || rep.parentElement?.getAttribute(key);
      values.push(project({ url: rep.getElementsByTagNameNS('*', 'BaseURL')[0]?.textContent.trim(),
        width: attr('width'), height: attr('height'), bandwidth: attr('bandwidth'),
        type: attr('mimeType') || attr('contentType'), codecs: attr('codecs') }, names));
      if (values.length === 32) break;
    }
    return values;
  }
  function projectRecord(value, names, id) {
    if (!value || value.drm || value.encrypted) return;
    const out = Object.create(null);
    if (id) {
      if (value.id !== id) return;
      out.id = id;
      out.caption = itemCaption(value, names);
      for (const key of fields(value)) {
        const k = normalize(key);
        if (!lookup(names.group, k)) continue;
        const obj = value[key];
        if (!obj || obj.drm || obj.encrypted) return;
        const group = out[k] = Object.create(null);
        for (const field of fields(obj)) {
          const f = normalize(field);
          if (!lookup(names.arrays, f) && !lookup(names.links, f) && !lookup(names.attributes, f)) continue;
          const v = obj[field];
          if (!v) continue;
          if (Array.isArray(v)) group[f] = v.slice(0, 33).map(entry => project(entry, names));
          else if (lookup(names.links, f)) group[f] = project(v, names) || null;
          else if (typeof v === 'number' && Number.isFinite(v)) group[f] = v;
        }
      }
      return out;
    }
    for (const key of fields(value)) {
      const k = normalize(key), type = lookup(names.values, k);
      if (!type) continue;
      const v = value[key];
      if (type === 'manifest') out[k] = representations(v, names);
      else if (Array.isArray(v)) out[k] = v.slice(0, 32).map(entry => project(entry, names));
      else if (typeof v === 'string') out[k] = publicUrl(v);
    }
    if (!Object.keys(out).some(k => out[k])) return;
    for (const key of fields(value)) {
      const k = normalize(key);
      if (lookup(names.attributes, k) && typeof value[key] === 'number') out[k] = value[key];
    }
    return out;
  }
  function componentData(video, data, names, id) {
    for (const props of playerProps(video, names)) {
      data.componentSeen = true;
      if (id) {
        const item = selectedItem(props, names);
        if (!item) continue;
        // Only a mismatch signal may cross the boundary for a recycled card.
        data.component.push(item.id === id ? projectRecord(item, names, id) : { stale: true });
        return;
      }
      const queue = [props], seen = new Set();
      for (let i = 0; i < queue.length && i < 16; ++i) {
        const value = queue[i];
        if (!value || typeof value !== 'object' || Array.isArray(value) || seen.has(value)) continue;
        seen.add(value);
        const row = projectRecord(value, names);
        if (row) data.component.push(row);
        if (data.component.length >= 32) return;
        for (const key of fields(value)) if (names.containers.includes(normalize(key))) queue.push(value[key]);
      }
    }
  }
  function inlineData(video, names, id, data) {
    const poster = publicUrl(video.poster);
    const marker = id || (poster && new URL(poster).pathname.split('/').pop());
    if (!marker) return [];
    function matches(value, depth = 0) {
      if (typeof value === 'string') return value === poster;
      if (!value || typeof value !== 'object' || depth >= 4) return false;
      if (Array.isArray(value)) return value.slice(0, 24).some(v => matches(v, depth + 1));
      return fields(value).some(k => (names.picture.some(prefix => normalize(k).startsWith(prefix)) ||
        (depth && names.child.includes(normalize(k)))) && matches(value[k], depth + 1));
    }
    let remaining = 4000000, nodes = 16000;
    const found = [];
    for (const script of document.querySelectorAll('script[type="application/json"],script[type="application/ld+json"]')) {
      const text = script.textContent || '';
      if (text.length > 2000000 || !text.includes(marker)) continue;
      if ((remaining -= text.length) < 0) return [];
      let stack;
      try { stack = [JSON.parse(text)]; } catch { continue; }
      while (stack.length) {
        if (--nodes < 0) return [];
        const record = stack.pop();
        if (!record || typeof record !== 'object') continue;
        if (!Array.isArray(record) && (id ? record.id === id : matches(record))) {
          const item = projectRecord(record, names, id);
          if (item && !found.length) found.push(item);
          else if (item && JSON.stringify(item) !== JSON.stringify(found[0])) {
            // Two different records share this marker. Neither may leave the tab.
            data.inlineConflict = true;
            return [];
          }
        }
        for (const child of Object.values(record)) if (child && typeof child === 'object') stack.push(child);
      }
    }
    return found;
  }
  function trackData(video, names, detail) {
    const selected = objects.get(video.currentSrc || video.src);
    let graph;
    if (selected) {
      // The same object may have several handles. Ship document-local IDs
      // for those handles only, never another player's buffers or blob URLs.
      const links = [];
      for (const entry of objects.values()) if (entry.graph === selected.graph)
        links.push({ handle: entry.handle, object: entry.graph.object });
      const { file, buffers, writes, appends } = selected.graph;
      graph = { selected: selected.handle, links, file, buffers, writes, appends };
    }
    const data = { graph, component: [], poster: !!video.poster };
    const id = /^\d{6,22}$/.test(detail) ? detail : '';
    if (detail === 'catalog') {
      const ids = value => {
        try { return new URL(value).pathname.split('/').filter(v => /^\d{10,24}$/.test(v)); }
        catch { return []; }
      };
      // Limit transport to the selected poster or object. Native code checks
      // ambiguity and verifies the master against the actual buffer writes.
      const scope = new Set([video.poster, graph?.file?.url, ...(graph?.writes || []).flatMap(w => w.responses)].flatMap(ids));
      data.masters = [];
      for (const [url, m] of masters) if (m.page === location.href && ids(url).some(key => scope.has(key)))
        data.masters.push({ url, text: m.text });
    }
    if (names) {
      componentData(video, data, names, id);
      if (detail !== 'catalog' && (id || detail === 'fallback'))
        data.inline = inlineData(video, names, id, data);
    }
    return data;
  }
  for (const field of ['sources', 'tracks']) {
    document.addEventListener('zdm-query-player-' + field, e => {
      const video = e.target;
      if (!(video instanceof HTMLVideoElement) || video.mediaKeys) return;
      const src = video.currentSrc || video.src;
      const detail = typeof e.detail === 'string' ? e.detail.split('\n', 1)[0] : '';
      if (field === 'tracks' && !src?.startsWith('blob:') && detail !== 'catalog' && !/^\d{6,22}$/.test(detail)) return;
      try {
        const names = namesFor(e);
        const data = field === 'sources' ? sourceData(video, names) : trackData(video, names, detail);
        const payload = JSON.stringify({ src, data });
        if (payload.length <= 550000 && !video.mediaKeys && src === (video.currentSrc || video.src))
          video.dispatchEvent(new CustomEvent('zdm-player-' + field, { detail: payload }));
      } catch { /* Player was replaced or protected. */ }
    }, true);
  }
})();
