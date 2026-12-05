'use strict';
// /android/… on the Pickle server: a logged-in reverse proxy to an android-bridge (Redroid in docker on a
// server, with the android-bridge container next to it). Pickle drives the Android phone like a web page: the control
// page for its browser, the JSON API for its scripts.
// Config (override.json or config.json "pickle"): "android": { "target": "127.0.0.1:18096", "socks": "127.0.0.1:2082" }
//   target = the bridge as seen from the far end; socks = optional SOCKS5 (CONNECT, no auth) that reaches it,
//   e.g. the homelink "socks" service of the GX10. Without "android" the route answers 404.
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

function createAndroid(getCfg) {
  let agent = null, agentFor = '';
  const cfg = () => { const c = getCfg(); return c && c.target ? c : null; };
  return {
    enabled: () => !!cfg(),
    // rest = path parts after /android
    handle(req, res, rest, query) {
      const c = cfg();
      if (!c) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('android is not set up on this hub'); }
      if (!rest.length && !req.url.split('?')[0].endsWith('/')) { res.writeHead(301, { location: `${req.url.split('?')[0]}/` }); return res.end(); }
      const [host, port] = String(c.target).split(':');
      if (c.socks && agentFor !== c.socks) { agent = new SocksAgent(c.socks); agentFor = c.socks; }
      const up = http.request({ host, port: Number(port), method: req.method, path: `/${rest.map(encodeURIComponent).join('/')}${query || ''}`,
        headers: { 'content-type': req.headers['content-type'] || 'application/octet-stream', ...(req.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {}) },
        agent: c.socks ? agent : undefined, timeout: 200000 }, (r) => {
        const h = { 'cache-control': 'no-store', 'referrer-policy': 'same-origin', 'x-robots-tag': 'noindex' };
        for (const k of ['content-type', 'content-length']) if (r.headers[k]) h[k] = r.headers[k];
        res.writeHead(r.statusCode || 502, h);
        r.pipe(res);
      });
      up.on('timeout', () => up.destroy(new Error('android bridge timed out')));
      up.on('error', (e) => { if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error: `android bridge unreachable: ${e.message}` })); } else res.destroy(); });
      req.pipe(up);
    },
    guide: (base) => `
## 안드로이드 폰 조작 / Android phone (${base}/android/)
웹 페이지처럼 쓰는 안드로이드 14 기기(서버의 Redroid 컨테이너, 720×1440)입니다. 구글 플레이는 없습니다(APK 설치).
- 브라우저: ${base}/android/  화면 클릭=탭, 끌기=스와이프, 길게 누르기=롱프레스, 아래 버튼으로 뒤로·홈·입력·앱 실행
- 스크립트(JSON, 같은 로그인/비밀 주소):
  GET  ${base}/android/api/info            화면 크기, 현재 앱
  GET  ${base}/android/api/screen.png      화면 캡처(PNG)
  GET  ${base}/android/api/ui              화면 요소 목록 [{i,text,desc,id,clickable,editable,x,y}]
  POST ${base}/android/api/tap             {"x":..,"y":..} | {"i":요소번호} | {"text":"글자 포함"}
  POST ${base}/android/api/swipe           {"dir":"up|down|left|right"} | {"x1","y1","x2","y2","ms"}
  POST ${base}/android/api/longpress       {"x","y","ms"}
  POST ${base}/android/api/text            {"text":"..."}   (입력칸을 먼저 탭; 한글은 ADBKeyBoard 설치 후)
  POST ${base}/android/api/key             {"key":"back|home|recents|enter|del|tab"}
  GET  ${base}/android/api/apps            설치된 앱     POST ${base}/android/api/launch {"pkg":"com..."}
  POST ${base}/android/api/open            {"url":"https://..."}  (브라우저/딥링크)
  POST ${base}/android/api/install         본문 = APK 파일    POST ${base}/android/api/uninstall {"pkg"}
순서: ui로 요소 확인 → tap/text → screen.png로 결과 확인. 결제·송금·본인인증·계정 비밀번호 입력은 사용자에게 먼저 물어보세요.
`,
  };
}

module.exports = { createAndroid };
