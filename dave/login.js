/* Turns the password into the key, checks it, and hands it to the service
   worker through IndexedDB as a CryptoKey that cannot be exported. The
   password itself is never stored or sent anywhere. */
(async function () {
'use strict';

const HOURS = 12;                                    // how long a sign-in lasts
const $ = (id) => document.getElementById(id);
const say = (text, bad) => { $('msg').textContent = text; $('msg').className = bad ? 'bad' : ''; };
const VIEW = new URL('view/', location.href.split(/[?#]/)[0]).href;

/** Where to go after signing in: only ever a page inside view/. */
function target() {
  try {
    const u = new URL(new URLSearchParams(location.search).get('next') || '', VIEW);
    if (u.href.startsWith(VIEW)) return u.href;
  } catch (e) { /* fall through */ }
  return VIEW;
}

function store(mode, run) {
  return new Promise((ok, no) => {
    const o = indexedDB.open('dave-private', 1);
    o.onupgradeneeded = () => o.result.createObjectStore('session');
    o.onerror = () => no(o.error);
    o.onsuccess = () => {
      const tx = o.result.transaction('session', mode), r = run(tx.objectStore('session'));
      tx.oncomplete = () => { o.result.close(); ok(r.result); };
      tx.onerror = tx.onabort = () => { o.result.close(); no(tx.error); };
    };
  });
}

async function enter() {
  await navigator.serviceWorker.register('sw.js', { scope: './', updateViaCache: 'none' });
  const reg = await navigator.serviceWorker.ready;
  if (reg.active.state !== 'activated') {
    await new Promise((ok) => reg.active.addEventListener('statechange', function f() { if (this.state === 'activated') { this.removeEventListener('statechange', f); ok(); } }));
  }
  location.replace(target());
}

$('show').addEventListener('change', () => { $('pw').type = $('show').checked ? 'text' : 'password'; });

if (!window.isSecureContext || !window.crypto || !crypto.subtle || !('serviceWorker' in navigator) || !window.indexedDB) {
  $('go').disabled = true;
  say('This browser cannot open the project. Try an up-to-date browser, outside private browsing.', true);
  return;
}

const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const gcm = (iv, aad) => ({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) });

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('go').disabled = true; say('Checking…');
  try {
    const res = await fetch('keys.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('network');
    const k = await res.json();
    const pw = new TextEncoder().encode($('pw').value.trim().normalize('NFKC'));
    const base = await crypto.subtle.importKey('raw', pw, 'PBKDF2', false, ['deriveKey']);
    const kek = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: b64(k.salt), iterations: k.iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    let raw;
    try { raw = await crypto.subtle.decrypt(gcm(b64(k.iv), 'dave-master'), kek, b64(k.wrapped)); }
    catch (err) { $('go').disabled = false; say('That password is not right.', true); $('pw').select(); return; }
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    new Uint8Array(raw).fill(0);
    await store('readwrite', (s) => s.put({ key, expires: Date.now() + HOURS * 3600e3 }, 'now'));
    $('pw').value = '';
    say('Opening…');
    await enter();
  } catch (err) {
    $('go').disabled = false;
    say('Could not open the project. Check your connection, or leave private browsing, and try again.', true);
  }
});

try {
  if (new URLSearchParams(location.search).has('signout')) {
    await store('readwrite', (s) => s.delete('now'));
    history.replaceState(null, '', location.pathname);
    say('You are signed out.');
  } else {
    const s = await store('readonly', (o) => o.get('now'));
    if (s && s.expires > Date.now()) { say('Opening…'); await enter(); }
  }
} catch (e) { say(''); }
})();
