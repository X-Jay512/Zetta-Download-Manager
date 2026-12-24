'use strict';

const browserName = /Firefox\//.test(navigator.userAgent) ? 'firefox'
  : /Edg\//.test(navigator.userAgent) ? 'edge' : /OPR\//.test(navigator.userAgent) ? 'opera'
  : /Vivaldi\//.test(navigator.userAgent) ? 'vivaldi' : navigator.brave ? 'brave' : 'chrome';
// Keep the port alive for concurrent requests. Never replay a download or
// a commit after disconnect. The next independent request can reconnect.
let nativePort, nativeSeq = 0;
const nativePending = new Map();
function nativeConnection() {
  if (nativePort) return nativePort;
  const port = chrome.runtime.connectNative('com.xjay5.zdm_native');
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (port !== nativePort) return;
    nativePort = null;
    for (const job of nativePending.values()) job.fail();
  });
  port.onMessage.addListener(reply => {
    if (port !== nativePort) return;
    const job = nativePending.get(reply?.id);
    if (!job) return;
    if (reply.status < 200 || reply.status >= 300) return job.fail();
    if (typeof reply.piece === 'string') {
      job.buffer += reply.piece;
      if (job.buffer.length > 16000000) return job.fail();
      if (reply.more) return;
      try { return job.done(JSON.parse(job.buffer)); } catch { return job.fail(); }
    }
    job.done(reply.value);
  });
  return nativePort = port;
}
async function call(path, body, timeout = 4000) {
  const port = nativeConnection();
  if (nativePending.size >= 96) throw Error('Native host busy');
  const id = nativeSeq = nativeSeq % 2147483647 + 1;
  return new Promise((resolve, reject) => {
    const finish = () => { clearTimeout(timer); nativePending.delete(id); };
    const fail = () => { finish(); reject(Error('ZettaDM unavailable')); };
    const timer = setTimeout(() => {
      finish();
      reject(Object.assign(Error('Native host timed out'), {name:'TimeoutError'}));
    }, timeout);
    nativePending.set(id, { buffer: '', fail, done(value) { finish(); resolve(value); } });
    const message = { id, path, browser: browserName };
    if (body !== undefined) message.body = body;
    try { port.postMessage(message); } catch { fail(); }
  });
}
