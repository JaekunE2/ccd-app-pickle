'use strict';
// /android/… on the Pickle server: a logged-in reverse proxy to one or more android-bridge instances (each an
// Android device — a Redroid emulator or a real phone over adb — with the android-bridge container next to it).
// Pickle drives the device like a web page: the control page for its browser, the JSON API for its scripts.
//
// Config (override.json or config.json "pickle" → "android"):
//   Single device (back-compat):   { "target": "127.0.0.1:18096", "socks": "127.0.0.1:2082" }
//   Multiple selectable devices:   { "devices": [
//                                      { "id": "phone", "label": "실제 폰",     "target": "127.0.0.1:18097", "socks": "127.0.0.1:2082" },
//                                      { "id": "emu",   "label": "에뮬레이터", "target": "127.0.0.1:18096", "socks": "127.0.0.1:2082" }
//                                    ], "default": "phone" }
//   target = the bridge as seen from the far end; socks = optional SOCKS5 (CONNECT, no auth) that reaches it,
//   e.g. the homelink "socks" service of the server. Without "android" the route answers 404.
//
// URLs:  /android/                 → device picker (auto-redirects when there is only one device)
//        /android/<id>/            → that device's control page       /android/<id>/api/…  that device's JSON API
//        /android/api/…            → the default device (back-compat for existing scripts)
const http = require('http');
const net = require('net');

function socksConnect(socks, host, port, cb) {
  const [sh, sp] = String(socks).split(':');
  const s = net.connect(Number(sp), sh || '127.0.0.1');
  let stage = 0, buf = Buffer.alloc(0), done = false;
  const fail = (e) => { if (done) return; done = true; s.destroy(); cb(e); };
  s.setTimeout(15000, () => fail(new Error('socks timeout')));
  s.on('error', fail);
  s.on('connect', () => s.write(Buffer.from([5, 1, 0])));
  s.on('data', function onData(d) {
    buf = Buffer.concat([buf, d]);
    if (stage === 0) {
      if (buf.length < 2) return;
      if (buf[0] !== 5 || buf[1] !== 0) return fail(new Error('socks: no acceptable auth'));
      buf = buf.subarray(2); stage = 1;
      const h = Buffer.from(host);
      const p = Buffer.alloc(2); p.writeUInt16BE(Number(port));
      s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, p]));
    }
    if (stage === 1) {
      if (buf.length < 10) return;
      if (buf[1] !== 0) return fail(new Error(`socks: connect failed (${buf[1]})`));
      s.removeListener('data', onData); s.setTimeout(0); done = true;
      cb(null, s);
    }
  });
}

class SocksAgent extends http.Agent {
  constructor(socks) { super({ keepAlive: false }); this.socks = socks; }
  createConnection(opts, cb) { socksConnect(this.socks, opts.host, opts.port, cb); }
}

// Normalise either config shape into { devices: [{id,label,target,socks}], defaultId } or null.
function normalize(c) {
  if (!c) return null;
  let devices = [];
  if (Array.isArray(c.devices)) {
    devices = c.devices.filter((d) => d && d.target).map((d, i) => ({
      id: String(d.id || `d${i + 1}`).replace(/[^a-zA-Z0-9_-]/g, '') || `d${i + 1}`,
      label: String(d.label || d.id || `기기 ${i + 1}`),
      target: String(d.target), socks: d.socks ? String(d.socks) : '',
    }));
  } else if (c.target) {
    devices = [{ id: 'device', label: String(c.label || '기기'), target: String(c.target), socks: c.socks ? String(c.socks) : '' }];
  }
  if (!devices.length) return null;
  const defaultId = devices.find((d) => d.id === c.default)?.id || devices[0].id;
  return { devices, defaultId };
}

function esc(s) { return String(s).replace(/[<>&"]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[ch])); }

function pickerPage(base, devices) {
  const cards = devices.map((d) => `<a class="dev" href="${base}/android/${encodeURIComponent(d.id)}/">
    <span class="nm">${esc(d.label)}</span><span class="id">${esc(d.id)}</span></a>`).join('\n');
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Android 기기 선택</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:640px;margin:32px auto;padding:0 16px;background:#111;color:#eee}
h1{font-size:18px}.dev{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:16px 18px;margin:10px 0;
border:1px solid #333;border-radius:12px;text-decoration:none;color:#eee;background:#1b1b1b}
.dev:hover{background:#262626;border-color:#4a9}.nm{font-weight:600}.id{color:#888;font-size:13px}</style>
<h1>조작할 Android 기기를 선택하세요</h1>${cards}`;
}

function createAndroid(getCfg) {
  let agent = null, agentFor = '';
  const cfg = () => normalize(getCfg());
  return {
    enabled: () => !!cfg(),
    // rest = path parts after /android
    handle(req, res, rest, query) {
      const c = cfg();
      if (!c) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('android is not set up on this hub'); }
      const basePath = req.url.split('?')[0].replace(/\/android(\/.*)?$/, '');
      const sendHtml = (html) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'same-origin', 'x-robots-tag': 'noindex' }); res.end(html); };

      // /android or /android/  → picker (one device: straight to it)
      if (!rest.length) {
        if (!req.url.split('?')[0].endsWith('/')) { res.writeHead(301, { location: `${req.url.split('?')[0]}/` }); return res.end(); }
        if (c.devices.length === 1) { res.writeHead(302, { location: `${basePath}/android/${c.devices[0].id}/` }); return res.end(); }
        return sendHtml(pickerPage(basePath, c.devices));
      }

      // Resolve device + the path to forward to its bridge.
      let dev, fwd;
      const byId = c.devices.find((d) => d.id === rest[0]);
      if (byId) {
        dev = byId; fwd = rest.slice(1);
        if (!fwd.length && !req.url.split('?')[0].endsWith('/')) { res.writeHead(301, { location: `${req.url.split('?')[0]}/` }); return res.end(); }
      } else {
        dev = c.devices.find((d) => d.id === c.defaultId); fwd = rest; // back-compat: /android/api/… → default device
      }

      const [host, port] = String(dev.target).split(':');
      if (dev.socks && agentFor !== dev.socks) { agent = new SocksAgent(dev.socks); agentFor = dev.socks; }
      const up = http.request({ host, port: Number(port), method: req.method, path: `/${fwd.map(encodeURIComponent).join('/')}${query || ''}`,
        headers: { 'content-type': req.headers['content-type'] || 'application/octet-stream', ...(req.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {}) },
        agent: dev.socks ? agent : undefined, timeout: 200000 }, (r) => {
        const h = { 'cache-control': 'no-store', 'referrer-policy': 'same-origin', 'x-robots-tag': 'noindex' };
        for (const k of ['content-type', 'content-length']) if (r.headers[k]) h[k] = r.headers[k];
        res.writeHead(r.statusCode || 502, h);
        r.pipe(res);
      });
      up.on('timeout', () => up.destroy(new Error('android bridge timed out')));
      up.on('error', (e) => { if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error: `android bridge unreachable: ${e.message}` })); } else res.destroy(); });
      req.pipe(up);
    },
    guide: (base) => {
      const c = cfg();
      const devs = c ? c.devices : [];
      const multi = devs.length > 1;
      const defId = c ? c.defaultId : 'device';
      const list = devs.map((d) => `  - ${d.label}: ${base}/android/${d.id}/  (API: ${base}/android/${d.id}/api/…)${d.id === defId ? '  ← 기본' : ''}`).join('\n');
      const P = multi ? `${base}/android/${defId}` : `${base}/android`;
      return `
## 안드로이드 기기 조작 / Android (${base}/android/)
웹 페이지처럼 보고 누르고 입력하는 안드로이드 기기입니다.${multi ? ' 여러 기기를 선택할 수 있습니다:' : ''}
${multi ? list + '\n' : ''}- 브라우저: ${base}/android/  (기기 선택 후) 화면 클릭=탭, 끌기=스와이프, 길게=롱프레스, 아래 버튼으로 뒤로·홈·입력·앱 실행
- 스크립트(JSON, 같은 로그인/비밀 주소)${multi ? ` — 기기별로 ${base}/android/<기기id>/api/… , 기본 기기는 ${base}/android/api/… 도 됩니다` : ''}:
  GET  ${P}/api/info            화면 크기, 현재 앱
  GET  ${P}/api/screen.png      화면 캡처(PNG)
  GET  ${P}/api/ui              화면 요소 목록 [{i,text,desc,id,clickable,editable,x,y}]
  POST ${P}/api/tap             {"x":..,"y":..} | {"i":요소번호} | {"text":"글자 포함"}
  POST ${P}/api/swipe           {"dir":"up|down|left|right"} | {"x1","y1","x2","y2","ms"}
  POST ${P}/api/longpress       {"x","y","ms"}
  POST ${P}/api/text            {"text":"..."}   (입력칸을 먼저 탭; 한글은 ADBKeyBoard 설치 후)
  POST ${P}/api/key             {"key":"back|home|recents|enter|del|tab"}
  GET  ${P}/api/apps            설치된 앱     POST ${P}/api/launch {"pkg":"com..."}
  POST ${P}/api/open            {"url":"https://..."}  (브라우저/딥링크)
  POST ${P}/api/install         본문 = APK 파일    POST ${P}/api/uninstall {"pkg"}
  --- 웹페이지(브라우저)는 CDP로 한 번에 — 스크린샷·스크롤 없이, 토큰·속도 절약 ---
  GET  ${P}/api/web             현재 탭 전체 텍스트 {url,title,text}  (?links=1 클릭가능 목록도, ?max=N 길이제한, ?match=주소일부 탭선택)
  GET  ${P}/api/web/tabs        열린 탭 목록 [{title,url}]
  POST ${P}/api/web/eval        {"js":"... return 값"}   페이지에서 JS 실행해 값 받기
  POST ${P}/api/web/click       {"selector":"CSS"} | {"text":"보이는 글자"}   요소 클릭(화면 밖이어도 됨)
  POST ${P}/api/web/fill        {"selector":"CSS","value":"..."}   입력칸 값 채우기
  POST ${P}/api/web/goto        {"url":"https://..."}   현재 탭 이동
순서(앱): ui로 요소 확인 → tap/text → screen.png로 결과 확인.
순서(웹): 브라우저에 떠 있는 페이지는 screen.png 말고 /api/web(필요하면 ?links=1)으로 본문을 한 번에 읽고, click/fill/eval로 조작하세요 — 스크롤·캡처 없이 전체가 들어와 토큰이 훨씬 적습니다. 결제·송금·본인인증·계정 비밀번호 입력은 사용자에게 먼저 물어보세요.
`;
    },
  };
}

module.exports = { createAndroid, normalize };
