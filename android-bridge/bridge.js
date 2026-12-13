#!/usr/bin/env node
// android-bridge: lets Pickle (and anyone with the pickle login, via the pickle hub plugin) drive the Redroid
// Android container on the GX10 the way it drives a web page. Plain HTTP on 127.0.0.1 only; the pickle plugin on
// the PC reaches it through the homelink "socks" service and adds the login check. No npm deps.
//
//   GET  /                     control page: live screen, click = tap, drag = swipe, keys, text, apps, UI list
//   GET  /api/info             size, android version, foreground app
//   GET  /api/screen.png       screenshot (PNG)          ?w=360 → scaled JPEG is not available; PNG is ~0.3-0.8 MB
//   GET  /api/ui               on-screen elements [{i,text,desc,id,cls,clickable,bounds:[x1,y1,x2,y2],x,y}]
//   POST /api/tap              {x,y} | {i} (index from the last /api/ui) | {text} (first element whose text/desc contains it)
//   POST /api/longpress        {x,y,ms}
//   POST /api/swipe            {x1,y1,x2,y2,ms}  or {dir:"up"|"down"|"left"|"right"}
//   POST /api/text             {text}   (ASCII via `input text`; other text via the clipboard + paste)
//   POST /api/key              {key: "back"|"home"|"recents"|"enter"|"del"|"tab"|"menu"|"power"|<KEYCODE_*>|<number>}
//   GET  /api/apps             installed third-party packages (?all=1 for all)
//   POST /api/launch           {pkg}
//   POST /api/open             {url}    (opens a URL / intent in the default handler)
//   POST /api/install          body = APK bytes (Content-Type: application/vnd.android.package-archive)
//   POST /api/uninstall        {pkg}
//   POST /api/shell            {cmd}    (adb shell, 30 s limit) — only when BRIDGE_SHELL=1
//   --- web (browser via Chrome DevTools; no screenshots, reads the whole page at once) ---
//   GET  /api/web              {url,title,text,truncated}  (?links=1 adds a clickable list, ?max=N caps text, ?match=urlpart picks a tab)
//   GET  /api/web/tabs         open browser tabs [{title,url}]
//   POST /api/web/eval         {js}                 run JS in the page, return its (JSON) value
//   POST /api/web/click        {selector} | {text}  click an element (by CSS selector or visible text)
//   POST /api/web/fill         {selector,value}     set an input/textarea value (fires input+change)
//   POST /api/web/goto         {url}                navigate the current tab
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

const PORT = Number(process.env.BRIDGE_PORT || 18096);
const HOST = process.env.BRIDGE_HOST || '127.0.0.1';
const DEV = process.env.ADB_DEVICE || '127.0.0.1:5555';
const ALLOW_SHELL = process.env.BRIDGE_SHELL === '1';

const adb = (args, { input, binary, timeout = 30000 } = {}) => new Promise((ok, bad) => {
  const p = spawn('adb', ['-s', DEV, ...args]);
  const out = []; let err = '';
  const t = setTimeout(() => { p.kill('SIGKILL'); bad(new Error(`adb ${args[0]} timed out`)); }, timeout);
  p.stdout.on('data', (d) => out.push(d));
  p.stderr.on('data', (d) => (err += d));
  p.on('error', (e) => { clearTimeout(t); bad(e); });
  p.on('close', (code) => {
    clearTimeout(t);
    const buf = Buffer.concat(out);
    if (code !== 0) return bad(new Error((err || buf.toString()).trim() || `adb exit ${code}`));
    ok(binary ? buf : buf.toString());
  });
  if (input) p.stdin.end(input); else p.stdin.end();
});
const sh = (cmd, o) => adb(['shell', cmd], o);
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

let connecting = null;
async function ensure() {
  try { const s = await new Promise((ok) => execFile('adb', ['devices'], (e, o) => ok(o || ''))); if (s.includes(`${DEV}\tdevice`)) return; } catch {}
  if (!connecting) connecting = new Promise((ok) => execFile('adb', ['connect', DEV], () => { connecting = null; ok(); }));
  await connecting;
}

let lastUi = [];
function parseUi(xml) {
  const els = [];
  const re = /<node ([^>]*?)\/?>/g; let m;
  const attr = (s, k) => { const r = new RegExp(`\\b${k}="([^"]*)"`).exec(s); return r ? r[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'") : ''; };
  while ((m = re.exec(xml))) {
    const a = m[1];
    const b = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(attr(a, 'bounds'));
    if (!b) continue;
    const [x1, y1, x2, y2] = b.slice(1).map(Number);
    if (x2 <= x1 || y2 <= y1) continue;
    const text = attr(a, 'text'), desc = attr(a, 'content-desc'), id = attr(a, 'resource-id');
    const clickable = attr(a, 'clickable') === 'true' || attr(a, 'long-clickable') === 'true' || attr(a, 'checkable') === 'true';
    const editable = attr(a, 'class').includes('EditText');
    if (!text && !desc && !clickable && !editable) continue;
    els.push({ i: els.length, text, desc, id: id.replace(/^.*:id\//, ''), cls: attr(a, 'class').replace(/^.*\./, ''), clickable, editable, checked: attr(a, 'checked') === 'true', focused: attr(a, 'focused') === 'true', bounds: [x1, y1, x2, y2], x: (x1 + x2) >> 1, y: (y1 + y2) >> 1 });
  }
  return els;
}
async function dumpUi() {
  const xml = await sh('uiautomator dump /sdcard/.ui.xml >/dev/null && cat /sdcard/.ui.xml', { timeout: 20000 });
  lastUi = parseUi(xml);
  return lastUi;
}

const KEYS = { back: 4, home: 3, recents: 187, app_switch: 187, enter: 66, del: 67, backspace: 67, tab: 61, menu: 82, power: 26, up: 19, down: 20, left: 21, right: 22, space: 62, escape: 111, search: 84, volume_up: 24, volume_down: 25 };

async function size() {
  const o = await sh('wm size');
  const m = /Override size: (\d+)x(\d+)/.exec(o) || /Physical size: (\d+)x(\d+)/.exec(o);
  return m ? { w: +m[1], h: +m[2] } : { w: 720, h: 1440 };
}

async function typeText(text) {
  text = String(text);
  if (/^[\x20-\x7e]*$/.test(text)) {
    // `input text` treats %s as space; escape shell specials
    const t = text.replace(/ /g, '%s').replace(/([\\'"`$&|;<>()*?!~#{}\[\]])/g, '\\$1');
    if (t) await sh(`input text ${t}`);
    return { via: 'input' };
  }
  // non-ASCII (Korean …): put it on the clipboard and paste (Android 13+: `cmd clipboard` is not public, so use
  // the bundled helper broadcast if the ADBKeyBoard IME is installed, else fall back to service call)
  const ime = await sh('ime list -a -s').catch(() => '');
  if (ime.includes('com.android.adbkeyboard/.AdbIME')) {
    const cur = (await sh('settings get secure default_input_method')).trim();
    if (cur !== 'com.android.adbkeyboard/.AdbIME') { await sh('ime enable com.android.adbkeyboard/.AdbIME; ime set com.android.adbkeyboard/.AdbIME'); await new Promise((r) => setTimeout(r, 400)); }
    const b64 = Buffer.from(text, 'utf8').toString('base64');
    await sh(`am broadcast -a ADB_INPUT_B64 --es msg ${b64}`);
    return { via: 'adbkeyboard' };
  }
  throw new Error('non-ASCII text needs the ADBKeyBoard IME (POST /api/install it once); ASCII works without it');
}

function body(req, max = 300 * 2 ** 20) {
  return new Promise((ok, bad) => {
    const parts = []; let n = 0;
    req.on('data', (d) => { n += d.length; if (n > max) { bad(new Error('body too large')); req.destroy(); } else parts.push(d); });
    req.on('end', () => ok(Buffer.concat(parts)));
    req.on('error', bad);
  });
}
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };

const PAGE = fs.readFileSync(path.join(__dirname, 'page.html'));

// Optional standalone mode (a guest instance published on its own port, not behind the pickle login):
//   BRIDGE_TOKEN_FILE = file with the access token; then every request needs it as
//     Authorization: Bearer <token>  |  HTTP Basic (any user, password = token)  |  ?token=<token> (sets a cookie)
//   BRIDGE_TLS_CERT / BRIDGE_TLS_KEY = serve HTTPS (re-read every 6 h so a renewed certificate is picked up)
const crypto = require('crypto');
const TOKEN_FILE = process.env.BRIDGE_TOKEN_FILE || '';
const token = () => { try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch { return ''; } };
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y); };
const fails = new Map(); // ip -> [count, since]
function authorized(req, res, u) {
  if (!TOKEN_FILE) return true;
  const t = token();
  if (t.length < 24) { json(res, 503, { error: 'token not set' }); return false; }
  const ip = req.socket.remoteAddress || '';
  const f = fails.get(ip);
  if (f && f[0] >= 20 && Date.now() - f[1] < 15 * 60e3) { json(res, 429, { error: 'too many failed attempts, wait 15 minutes' }); return false; }
  const h = req.headers.authorization || '';
  const bearer = /^Bearer\s+(\S+)$/i.exec(h)?.[1];
  const basic = /^Basic\s+(\S+)$/i.exec(h)?.[1];
  const basicPass = basic ? Buffer.from(basic, 'base64').toString().replace(/^[^:]*:/, '') : '';
  const cookie = /(?:^|;\s*)ab_t=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  const q = u.searchParams.get('token');
  if ([bearer, basicPass, cookie && decodeURIComponent(cookie), q].some((v) => v && eq(v, t))) {
    fails.delete(ip);
    if (q && eq(q, t)) { // link with ?token= : keep it in a cookie and drop it from the address bar
      u.searchParams.delete('token');
      res.writeHead(303, { location: u.pathname + (u.search || ''), 'set-cookie': `ab_t=${encodeURIComponent(t)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${30 * 86400}`, 'cache-control': 'no-store' });
      res.end(); return false;
    }
    return true;
  }
  if (bearer || basic || cookie || q) fails.set(ip, [(f && Date.now() - f[1] < 15 * 60e3 ? f[0] : 0) + 1, f && Date.now() - f[1] < 15 * 60e3 ? f[1] : Date.now()]);
  res.writeHead(401, { 'www-authenticate': 'Basic realm="android", charset="UTF-8"', 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: 'token required (Bearer, Basic password, or ?token=)' }));
  return false;
}

// ---------- Chrome DevTools (CDP) web access ------------------------------------------------------
// Read a whole web page's text, click by selector/text, run JS, navigate — through the browser's
// devtools remote socket. No screenshots, no scrolling: a big token + latency win over screencap + /api/ui.
// Works for pages open in Chrome (and any in-app WebView that enabled web debugging). No npm deps.
const net = require('net');
const CDP_PORT = Number(process.env.CDP_PORT || (9222 + (PORT % 100)));
let cdpSocketName = '';
async function cdpDetectSocket() {
  const o = await sh('cat /proc/net/unix').catch(() => '');
  const names = [...o.matchAll(/@([A-Za-z0-9_]*devtools_remote[A-Za-z0-9_]*)/g)].map((m) => m[1]);
  return names.find((n) => n === 'chrome_devtools_remote') || names.find((n) => /sbrowser|samsung/i.test(n))
      || names.find((n) => /webview/i.test(n)) || names[0] || '';
}
async function cdpForward() {
  if (!cdpSocketName) cdpSocketName = await cdpDetectSocket();
  if (!cdpSocketName) throw new Error('no devtools socket — open a page in Chrome (web debugging must be on)');
  await adb(['forward', `tcp:${CDP_PORT}`, `localabstract:${cdpSocketName}`]);
  return CDP_PORT;
}
function httpJson(port, path_) {
  return new Promise((ok, bad) => {
    const r = http.get({ host: '127.0.0.1', port, path: path_, timeout: 8000 }, (resp) => {
      const c = []; resp.on('data', (d) => c.push(d));
      resp.on('end', () => { try { ok(JSON.parse(Buffer.concat(c).toString())); } catch (e) { bad(e); } });
    });
    r.on('error', bad); r.on('timeout', () => r.destroy(new Error('devtools /json timeout')));
  });
}
async function cdpPickTarget(port, match) {
  const tabs = await httpJson(port, '/json');
  const pages = tabs.filter((t) => t.type === 'page' && /^https?:/.test(t.url || ''));
  const pick = (match ? pages.find((t) => (t.url + ' ' + t.title).includes(match)) : null) || pages[0];
  if (!pick) throw new Error('no web page open in the browser');
  return pick;
}
function wsEncode(payload) {
  const len = payload.length, mask = crypto.randomBytes(4);
  let head;
  if (len < 126) head = Buffer.from([0x81, 0x80 | len]);
  else if (len < 0x10000) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 0xfe; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 0xff; head.writeBigUInt64BE(BigInt(len), 2); }
  const out = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([head, mask, out]);
}
function wsDecode(buf) {
  if (buf.length < 2) return null;
  const masked = (buf[1] & 0x80) !== 0; let len = buf[1] & 0x7f, off = 2;
  if (len === 126) { if (buf.length < 4) return null; len = buf.readUInt16BE(2); off = 4; }
  else if (len === 127) { if (buf.length < 10) return null; len = Number(buf.readBigUInt64BE(2)); off = 10; }
  if (masked) off += 4;
  if (buf.length < off + len) return null;
  let payload = buf.subarray(off, off + len);
  if (masked) { const m = buf.subarray(off - 4, off), c = Buffer.from(payload); for (let i = 0; i < c.length; i++) c[i] ^= m[i & 3]; payload = c; }
  return { fin: (buf[0] & 0x80) !== 0, opcode: buf[0] & 0x0f, payload, rest: buf.subarray(off + len) };
}
function cdpEval(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const u = new URL(wsUrl), key = crypto.randomBytes(16).toString('base64');
    const sock = net.connect(Number(u.port), u.hostname);
    let buf = Buffer.alloc(0), up = false, frag = [], done = false;
    const fail = (e) => { if (done) return; done = true; try { sock.destroy(); } catch {} reject(e instanceof Error ? e : new Error(String(e))); };
    const ok = (v) => { if (done) return; done = true; try { sock.end(); } catch {} resolve(v); };
    sock.setTimeout(20000, () => fail(new Error('cdp timeout')));
    sock.on('error', fail);
    sock.on('connect', () => sock.write(`GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!up) {
        const i = buf.indexOf('\r\n\r\n'); if (i < 0) return;
        if (!(buf.subarray(0, i).toString() + ' ').includes(' 101 ')) return fail(new Error('ws handshake failed'));
        up = true; buf = buf.subarray(i + 4);
        sock.write(wsEncode(Buffer.from(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true, userGesture: true } }))));
      }
      for (;;) {
        const f = wsDecode(buf); if (!f) break; buf = f.rest;
        if (f.opcode === 0x8) return fail(new Error('cdp closed'));
        if (f.opcode !== 0x0 && f.opcode !== 0x1) continue;      // skip ping/pong/binary control frames
        frag.push(f.payload); if (!f.fin) continue;
        const msg = Buffer.concat(frag).toString(); frag = [];
        let j; try { j = JSON.parse(msg); } catch { continue; }
        if (j.id !== 1) continue;
        if (j.error) return fail(new Error(j.error.message || 'cdp error'));
        const r = j.result || {};
        if (r.exceptionDetails) return fail(new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text || 'page JS error'));
        return ok(r.result ? r.result.value : undefined);
      }
    });
  });
}
async function web(expression, match) {
  await ensure();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const port = await cdpForward();
      const target = await cdpPickTarget(port, match);
      return await cdpEval(target.webSocketDebuggerUrl, expression);
    } catch (e) {
      cdpSocketName = '';                 // force a fresh socket detect on the retry
      if (attempt) throw e;
    }
  }
}

const handler = async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname.replace(/\/+$/, '') || '/';
  if (TOKEN_FILE) { res.setHeader('x-robots-tag', 'noindex'); res.setHeader('referrer-policy', 'no-referrer'); res.setHeader('x-frame-options', 'DENY'); }
  if (!authorized(req, res, u)) return;
  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return res.end(PAGE); }
    if (!p.startsWith('/api/')) return json(res, 404, { error: 'not found' });
    await ensure();
    const B = req.method === 'POST' && !p.endsWith('/install') ? JSON.parse((await body(req, 2 ** 20)).toString() || '{}') : {};
    switch (`${req.method} ${p}`) {
      case 'GET /api/info': {
        const [sz, ver, top] = await Promise.all([size(), sh('getprop ro.build.version.release'), sh("dumpsys activity activities | grep -m1 -E 'topResumedActivity|mResumedActivity'").catch(() => '')]);
        const m = /\{[^ ]+ [^ ]+ ([^ }]+)/.exec(top);
        return json(res, 200, { device: DEV, android: ver.trim(), ...sz, foreground: m ? m[1] : '' });
      }
      case 'GET /api/screen.png': {
        const png = await adb(['exec-out', 'screencap', '-p'], { binary: true, timeout: 15000 });
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store', 'content-length': png.length });
        return res.end(png);
      }
      case 'GET /api/ui': return json(res, 200, { elements: await dumpUi() });
      case 'POST /api/tap': {
        let { x, y } = B;
        if (B.i != null || B.text != null) {
          const els = B.text != null || !lastUi.length ? await dumpUi() : lastUi;
          const e = B.i != null ? els[B.i] : els.find((e) => (e.text + ' ' + e.desc).toLowerCase().includes(String(B.text).toLowerCase()));
          if (!e) return json(res, 404, { error: 'no such element' });
          ({ x, y } = e);
        }
        await sh(`input tap ${Math.round(x)} ${Math.round(y)}`);
        return json(res, 200, { ok: true, x, y });
      }
      case 'POST /api/longpress': await sh(`input swipe ${B.x} ${B.y} ${B.x} ${B.y} ${B.ms || 800}`); return json(res, 200, { ok: true });
      case 'POST /api/swipe': {
        let { x1, y1, x2, y2 } = B;
        if (B.dir) { const { w, h } = await size(); const cx = w >> 1, cy = h >> 1, dx = w * 0.35, dy = h * 0.3;
          ({ x1, y1, x2, y2 } = { up: { x1: cx, y1: cy + dy, x2: cx, y2: cy - dy }, down: { x1: cx, y1: cy - dy, x2: cx, y2: cy + dy }, left: { x1: cx + dx, y1: cy, x2: cx - dx, y2: cy }, right: { x1: cx - dx, y1: cy, x2: cx + dx, y2: cy } }[B.dir] || {}); }
        if (x1 == null) return json(res, 400, { error: 'need x1,y1,x2,y2 or dir' });
        await sh(`input swipe ${Math.round(x1)} ${Math.round(y1)} ${Math.round(x2)} ${Math.round(y2)} ${B.ms || 300}`);
        return json(res, 200, { ok: true });
      }
      case 'POST /api/text': return json(res, 200, { ok: true, ...(await typeText(B.text ?? '')) });
      case 'POST /api/key': {
        const k = String(B.key ?? '').toLowerCase();
        const code = KEYS[k] ?? (/^\d+$/.test(k) ? k : /^keycode_\w+$/i.test(B.key) ? String(B.key).toUpperCase() : null);
        if (code == null) return json(res, 400, { error: `unknown key; use ${Object.keys(KEYS).join(', ')}, KEYCODE_* or a number` });
        await sh(`input keyevent ${code}`);
        return json(res, 200, { ok: true });
      }
      case 'GET /api/apps': {
        const o = await sh(`pm list packages ${u.searchParams.get('all') ? '' : '-3'}`);
        return json(res, 200, { packages: o.split('\n').map((l) => l.replace(/^package:/, '').trim()).filter(Boolean).sort() });
      }
      case 'POST /api/launch': {
        if (!/^[\w.]+$/.test(B.pkg || '')) return json(res, 400, { error: 'need pkg' });
        // resolve the launcher activity (monkey exits non-zero on Redroid)
        const r = (await sh(`cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${B.pkg} | tail -n 1`)).trim();
        if (r.includes('/')) await sh(`am start -n ${r}`);
        else {
          const r2 = (await sh(`cmd package resolve-activity --brief -a android.intent.action.MAIN ${B.pkg} | tail -n 1`)).trim();
          if (!r2.includes('/')) return json(res, 404, { error: `no launchable activity in ${B.pkg}` });
          await sh(`am start -n ${r2}`);
        }
        return json(res, 200, { ok: true });
      }
      case 'POST /api/open': {
        if (!B.url) return json(res, 400, { error: 'need url' });
        await sh(`am start -a android.intent.action.VIEW -d ${q(B.url)}`);
        return json(res, 200, { ok: true });
      }
      case 'POST /api/install': {
        const apk = await body(req);
        if (apk.length < 100 || apk.subarray(0, 2).toString() !== 'PK') return json(res, 400, { error: 'body must be an APK file' });
        const tmp = `/tmp/bridge-${Date.now()}.apk`;
        fs.writeFileSync(tmp, apk);
        try { const o = await adb(['install', '-r', '-g', tmp], { timeout: 180000 }); return json(res, 200, { ok: /Success/.test(o), out: o.trim() }); }
        finally { fs.rmSync(tmp, { force: true }); }
      }
      case 'POST /api/uninstall': {
        if (!/^[\w.]+$/.test(B.pkg || '')) return json(res, 400, { error: 'need pkg' });
        return json(res, 200, { out: (await adb(['uninstall', B.pkg])).trim() });
      }
      case 'POST /api/shell': {
        if (!ALLOW_SHELL) return json(res, 403, { error: 'shell disabled (BRIDGE_SHELL=1)' });
        return json(res, 200, { out: await sh(String(B.cmd || '')) });
      }
      case 'GET /api/web': {
        const max = Math.min(Number(u.searchParams.get('max')) || 20000, 400000);
        const links = u.searchParams.get('links') != null;
        const match = u.searchParams.get('match') || '';
        const expr = `(()=>{const p=document.querySelector('main,article')||document.body;let t=((p&&p.innerText)||'').replace(/[ \\t]+\\n/g,'\\n').replace(/\\n{3,}/g,'\\n\\n').trim();const L=${max};const truncated=t.length>L;if(truncated)t=t.slice(0,L);const o={url:location.href,title:document.title,len:t.length,truncated,text:t};if(${links}){o.links=[...document.querySelectorAll('a[href],button,[role=button],input:not([type=hidden]),textarea,select')].slice(0,250).map((e,i)=>({i,tag:e.tagName.toLowerCase(),type:e.getAttribute('type')||'',text:(((e.innerText||e.value||e.getAttribute('aria-label')||e.getAttribute('placeholder')||e.name||'')+'')).trim().slice(0,80),href:e.href||''})).filter(e=>e.text||e.href);}return o;})()`;
        return json(res, 200, await web(expr, match));
      }
      case 'GET /api/web/tabs': {
        await ensure(); const port = await cdpForward();
        const tabs = (await httpJson(port, '/json')).filter((t) => t.type === 'page').map((t) => ({ title: t.title, url: t.url }));
        return json(res, 200, { tabs });
      }
      case 'POST /api/web/eval': {
        if (typeof B.js !== 'string' || !B.js) return json(res, 400, { error: 'need js (a snippet that returns a JSON value)' });
        const expr = `(async()=>{const v=await (async()=>{${B.js}})();try{JSON.parse(JSON.stringify(v));return v;}catch(_){return v===undefined?null:String(v);}})()`;
        return json(res, 200, { value: await web(expr, B.match || '') });
      }
      case 'POST /api/web/click': {
        if (!B.selector && !B.text) return json(res, 400, { error: 'need selector or text' });
        const expr = B.selector
          ? `(()=>{const el=document.querySelector(${JSON.stringify(B.selector)});if(!el)return{ok:false,error:'no match'};el.scrollIntoView({block:'center'});el.click();return{ok:true,clicked:((el.innerText||el.value||'')+'').trim().slice(0,80),url:location.href};})()`
          : `(()=>{const T=${JSON.stringify(String(B.text).toLowerCase())};const el=[...document.querySelectorAll('a,button,[role=button],input[type=submit],input[type=button],label,[onclick]')].find(e=>((e.innerText||e.value||e.getAttribute('aria-label')||'')+'').toLowerCase().includes(T));if(!el)return{ok:false,error:'no match'};el.scrollIntoView({block:'center'});el.click();return{ok:true,clicked:((el.innerText||el.value||'')+'').trim().slice(0,80),url:location.href};})()`;
        return json(res, 200, await web(expr, B.match || ''));
      }
      case 'POST /api/web/fill': {
        if (!B.selector) return json(res, 400, { error: 'need selector' });
        const v = JSON.stringify(String(B.value == null ? '' : B.value));
        const expr = `(()=>{const el=document.querySelector(${JSON.stringify(B.selector)});if(!el)return{ok:false,error:'no match'};el.focus();const d=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value');try{d&&d.set?d.set.call(el,${v}):el.value=${v};}catch(_){el.value=${v};}el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));return{ok:true};})()`;
        return json(res, 200, await web(expr, B.match || ''));
      }
      case 'POST /api/web/goto': {
        if (!B.url) return json(res, 400, { error: 'need url' });
        const expr = `(()=>{location.href=${JSON.stringify(String(B.url))};return{ok:true,navigating:${JSON.stringify(String(B.url))}};})()`;
        return json(res, 200, await web(expr, B.match || ''));
      }
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) {
    return json(res, 500, { error: String(e.message || e) });
  }
};
let server;
if (process.env.BRIDGE_TLS_CERT) {
  const tlsOpts = () => ({ cert: fs.readFileSync(process.env.BRIDGE_TLS_CERT), key: fs.readFileSync(process.env.BRIDGE_TLS_KEY) });
  server = require('https').createServer(tlsOpts(), handler);
  setInterval(() => { try { server.setSecureContext(tlsOpts()); } catch (e) { console.error('tls reload:', e.message); } }, 6 * 3600e3).unref();
} else server = http.createServer(handler);
server.listen(PORT, HOST, () => console.log(`android-bridge on ${HOST}:${PORT} → ${DEV}${TOKEN_FILE ? ' (token)' : ''}${process.env.BRIDGE_TLS_CERT ? ' (https)' : ''}`));
