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
