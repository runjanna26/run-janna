/* Serves view/ by decrypting the blobs in d/. Without a signed-in key it can
   read nothing, and sends page visits back to the sign-in page. */
'use strict';

const BASE = self.registration.scope, VIEW = BASE + 'view/', TAG = 16;
let manifest = null;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

/** The signed-in session, read every time so that signing out takes effect at once. */
function session() {
  return new Promise((ok, no) => {
    const o = indexedDB.open('dave-private', 1);
    o.onupgradeneeded = () => o.result.createObjectStore('session');
    o.onerror = () => no(o.error);
    o.onsuccess = () => {
      const db = o.result, r = db.transaction('session').objectStore('session').get('now');
      r.onsuccess = () => { db.close(); ok(r.result && r.result.expires > Date.now() ? r.result.key : null); };
      r.onerror = () => { db.close(); no(r.error); };
    };
  });
}

const gcm = (iv, aad) => ({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) });

async function files(key, again) {
  if (manifest && !again) return manifest;
  const r = await fetch(BASE + 'manifest.bin', { cache: 'no-cache' });
  if (!r.ok) throw new Error('manifest ' + r.status);
  const b = new Uint8Array(await r.arrayBuffer());
  const text = await crypto.subtle.decrypt(gcm(b.subarray(0, 12), 'dave-manifest'), key, b.subarray(12));
  manifest = JSON.parse(new TextDecoder().decode(text));
  return manifest;
}

function decrypt(key, f, i, data) {
  const iv = new Uint8Array(12);
  for (let k = 0; k < 8; k++) iv[k] = parseInt(f.id.substr(2 * k, 2), 16);
  new DataView(iv.buffer).setUint32(8, i);
  return crypto.subtle.decrypt(gcm(iv, `${f.id}|${i}|${f.size}`), key, data);
}

/** Bytes start..end (inclusive) of a file, decrypted as they arrive. */
async function body(key, f, chunk, start, end) {
  const first = Math.floor(start / chunk), last = Math.max(first, Math.floor(end / chunk));
  const step = chunk + TAG, total = f.size + TAG * Math.max(1, Math.ceil(f.size / chunk));
  const from = first * step, to = Math.min(total, (last + 1) * step) - 1;
  const whole = from === 0 && to === total - 1;
  const r = await fetch(`${BASE}d/${f.id}.bin`, whole ? {} : { headers: { Range: `bytes=${from}-${to}` } });
  if (r.status !== 200 && r.status !== 206) throw new Error('blob ' + r.status);
  let skip = r.status === 200 ? from : 0;            // a host that ignores Range sends it all
  const reader = r.body.getReader();
  let held = [], have = 0, i = first;
  const take = (n) => {
    const out = new Uint8Array(n); let at = 0;
    while (at < n) {
      const p = held[0], m = Math.min(p.length, n - at);
      out.set(p.subarray(0, m), at); at += m;
      if (m === p.length) held.shift(); else held[0] = p.subarray(m);
    }
    have -= n;
    return out;
  };
  return new ReadableStream({
    async pull(c) {
      const need = Math.min(step, total - i * step);
      while (have < need) {
        const { done, value } = await reader.read();
        if (done) throw new Error('blob cut short');
        const v = skip ? value.subarray(Math.min(skip, value.length)) : value;
        skip -= value.length - v.length;
        if (v.length) { held.push(v); have += v.length; }
      }
      const plain = new Uint8Array(await decrypt(key, f, i, take(need)));
      const a = Math.max(0, start - i * chunk), b = Math.min(plain.length, end + 1 - i * chunk);
      if (b > a) c.enqueue(plain.subarray(a, b));
      if (i++ >= last) { c.close(); reader.cancel().catch(() => {}); }
    },
    cancel(why) { return reader.cancel(why); },
  });
}

const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' };
const plain = (status, text) => new Response(text, { status, headers: { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' } });

async function serve(req, url) {
  const path = decodeURIComponent(url.pathname.slice(new URL(VIEW).pathname.length));
  const page = req.mode === 'navigate';
  const login = () => Response.redirect(BASE + '?next=' + encodeURIComponent(path + url.search + url.hash), 302);
  const key = await session();
  if (!key) { manifest = null; return page ? login() : plain(401, 'Signed out'); }

  let m;
  try { m = await files(key); }
  catch (e) {
    // the key no longer opens the site (the password was changed): sign in again
    if (e.name === 'OperationError') return page ? Response.redirect(BASE + '?signout', 302) : plain(401, 'Signed out');
    throw e;
  }
  const find = () => {
    const name = path === '' || path.endsWith('/') ? path + 'index.html' : path;
    return Object.prototype.hasOwnProperty.call(m.files, name) ? m.files[name] : null;
  };
  let f = find();
  if (!f && Object.prototype.hasOwnProperty.call(m.files, path + '/index.html')) return Response.redirect(VIEW + path + '/' + url.search, 302);

  const answer = async () => {
    if (!f) return plain(404, 'Not found');
    const headers = { ...HEADERS, 'Content-Type': f.type, 'Accept-Ranges': 'bytes' };
    let start = 0, end = f.size - 1, status = 200;
    const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('Range') || '');
    if (r && (r[1] || r[2])) {
      if (r[1]) { start = +r[1]; if (r[2]) end = Math.min(end, +r[2]); } else start = Math.max(0, f.size - +r[2]);
      if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${f.size}` } });
      status = 206; headers['Content-Range'] = `bytes ${start}-${end}/${f.size}`;
    }
    headers['Content-Length'] = String(end - start + 1);
    if (req.method === 'HEAD') return new Response(null, { status, headers });
    return new Response(await body(key, f, m.chunk, start, end), { status, headers });
  };
  try {
    if (f) return await answer();
  } catch (e) { /* a newer version may have replaced this blob: look again below */ }
  m = await files(key, true); f = find();
  return answer();
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (!url.href.startsWith(VIEW) || (e.request.method !== 'GET' && e.request.method !== 'HEAD')) return;
  e.respondWith(serve(e.request, url).catch(() => plain(503, 'Could not load this file. Check your connection and reload.')));
});
