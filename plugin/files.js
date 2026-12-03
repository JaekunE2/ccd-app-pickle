'use strict';
// Files between the hub and Pickle, like session uploads: either side uploads a file, gets an id (F3) and mentions it
// as @F3 in a message. Images show inline in the hub, audio (call recordings) is transcribed on this PC in the
// background (faster-whisper through the GPU queue), and @F3 in what Pickle types into a hub session becomes the
// file's local path, so the session can open it.
const fs = require('fs');
const path = require('path');

const MAX_FILE = 50 * 1024 * 1024;
const IMAGE = /\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i;
const AUDIO = /\.(m4a|mp3|wav|ogg|oga|aac|amr|3gp|flac|opus)$/i;
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', heic: 'image/heic', heif: 'image/heif',
  m4a: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', aac: 'audio/aac', amr: 'audio/amr', '3gp': 'audio/3gpp', flac: 'audio/flac', opus: 'audio/ogg',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', csv: 'text/plain; charset=utf-8', json: 'application/json',
};
const MENTION = /@F(\d+)\b/g;
const httpErr = (code, msg) => Object.assign(new Error(msg), { code });
const now = () => new Date().toISOString();
const pad = (x) => String(x).padStart(2, '0');
const safeName = (n) => (String(n || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/^\.+/, '').trim().slice(-120) || 'file');
const kindOf = (name) => (IMAGE.test(name) ? 'image' : AUDIO.test(name) ? 'audio' : 'file');
const ext = (name) => (/\.([a-z0-9]+)$/i.exec(name)?.[1] || '').toLowerCase();

// stt: () => ({ mode: 'auto'|'off'|'command', python, lang, model, command: [...] }); run(argv, timeoutMs) -> { code, out }
function createFiles({ dir, stt = () => ({ mode: 'off' }), run = null, log = () => {}, onChange = () => {}, onTranscript = () => {} }) {
  const ROOT = path.join(dir, 'files');
  const FILE = path.join(dir, 'files.json');
  const load = () => { try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); return { seq: j.seq || 0, items: j.items || [] }; } catch { return { seq: 0, items: [] }; } };
  const save = (d) => { fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(d, null, 1)); fs.renameSync(`${FILE}.tmp`, FILE); onChange(); };
  const norm = (id) => { const m = /^@?F?(\d+)$/i.exec(String(id || '').trim()); return m ? `F${m[1]}` : ''; };
  const find = (id) => load().items.find((x) => x.id === norm(id));
  const need = (id) => { const f = find(id); if (!f) throw httpErr(404, `no file ${id}`); return f; };
  const update = (id, patch) => { const d = load(); const f = d.items.find((x) => x.id === id); if (f) { Object.assign(f, patch); save(d); } return f; };

  function place(name) {
    const d = new Date();
    const folder = path.join(ROOT, `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`);
    fs.mkdirSync(folder, { recursive: true });
    let file = path.join(folder, `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}_${safeName(name)}`);
    for (let i = 2; fs.existsSync(file); i++) file = file.replace(/(_\d+)?(\.[^.\\/]*)?$/, `_${i}$2`);
    return file;
  }
  function register(file, { name, by, task, note }) {
    const d = load();
    const size = fs.statSync(file).size;
    const n = safeName(name);
    const f = { id: `F${++d.seq}`, name: n, kind: kindOf(n), size, path: file, at: now(), by: by || 'hub', ...(task ? { task } : {}), ...(note ? { note: String(note).slice(0, 500) } : {}) };
    d.items = d.items.concat(f).slice(-2000);
    save(d);
    if (f.kind === 'audio') queueStt(f.id);
    return f;
  }
  // a request stream, or a Buffer
  async function save_(src, meta) {
    const name = safeName(meta.name);
    const file = place(name);
    if (Buffer.isBuffer(src)) {
      if (!src.length) throw httpErr(400, 'empty file');
      if (src.length > MAX_FILE) throw httpErr(413, 'file over 50 MB');
      fs.writeFileSync(file, src);
    } else {
      await new Promise((ok, bad) => {
        const out = fs.createWriteStream(file);
        let n = 0, failed = false;
        const fail = (e) => { if (failed) return; failed = true; out.destroy(); try { fs.unlinkSync(file); } catch {} bad(e); };
        src.on('data', (c) => { n += c.length; if (n > MAX_FILE) { fail(httpErr(413, 'file over 50 MB')); src.destroy(); } });
        src.on('error', fail); out.on('error', fail);
        out.on('finish', () => { if (!failed) (n ? ok() : fail(httpErr(400, 'empty file'))); });
        src.pipe(out);
      });
    }
    return register(file, { ...meta, name });
  }
  // a file already on this PC (ccd pickle attach <path>)
  function copyIn(src, meta) {
    const st = fs.statSync(src);
    if (!st.isFile()) throw httpErr(400, 'not a file');
    if (st.size > MAX_FILE) throw httpErr(413, 'file over 50 MB');
    const name = safeName(meta.name || path.basename(src));
    const file = place(name);
    fs.copyFileSync(src, file);
    return register(file, { ...meta, name });
  }

  // ---------- transcription of audio, one at a time ----------
  const queue = [];
  let busy = false;
  const trFile = (f) => path.join(dir, 'stt', f.id, 'out', `${path.basename(f.path)}.txt`);
  function queueStt(id) {
    const s = stt();
    if (!run || s.mode === 'off') return;
    update(id, { transcript: { status: 'queued', at: now() } });
    queue.push(id); pump();
  }
  async function pump() {
    if (busy || !queue.length) return;
    busy = true;
    const id = queue.shift();
    try {
      const f = find(id); if (!f) return;
      const s = stt();
      const work = path.join(dir, 'stt', f.id), inDir = path.join(work, 'in'), outDir = path.join(work, 'out');
      fs.mkdirSync(inDir, { recursive: true }); fs.mkdirSync(outDir, { recursive: true });
      const audio = path.join(inDir, path.basename(f.path));
      if (!fs.existsSync(audio)) { try { fs.linkSync(f.path, audio); } catch { fs.copyFileSync(f.path, audio); } }
      update(id, { transcript: { status: 'running', at: now() } });
      const fill = (x) => String(x).replace('{in}', inDir).replace('{out}', outDir).replace('{file}', f.path);
      const argv = s.mode === 'command' && Array.isArray(s.command) && s.command.length ? s.command.map(fill)
        : [s.python || 'python', '-X', 'utf8', path.join(__dirname, 'stt_faster_whisper.py'), inDir, outDir, '--model', s.model || 'large-v3', '--device', 'auto', ...(s.lang ? ['--language', s.lang] : ['--language', ''])];
      const r = await run(argv, s.mode === 'command' ? s.command : null);
      const out = trFile(f);
      if (fs.existsSync(out)) {
        const text = fs.readFileSync(out, 'utf8');
        const g = update(id, { transcript: { status: 'done', at: now(), chars: text.length, path: out } });
        onTranscript(g);
      } else {
        update(id, { transcript: { status: 'failed', at: now(), error: `exit ${r.code}: ${String(r.out || '').split('\n').filter(Boolean).pop() || 'no transcript written'}`.slice(0, 300) } });
        log(`[pickle] transcription of ${id} failed (exit ${r.code})`);
      }
    } catch (e) {
      update(id, { transcript: { status: 'failed', at: now(), error: e.message.slice(0, 300) } });
    } finally { busy = false; setImmediate(pump); }
  }
  // after a restart: anything left queued or running starts again
  for (const f of load().items) if (f.transcript && ['queued', 'running'].includes(f.transcript.status)) { queue.push(f.id); }
  setImmediate(pump);

  const transcript = (id) => {
    const f = need(id);
    if (f.transcript?.status !== 'done') throw httpErr(409, `${f.id} has no transcript yet (${f.transcript?.status || 'not audio'})`);
    return fs.readFileSync(f.transcript.path || trFile(f), 'utf8');
  };
  // what a client may see (no local path)
  const pub = (f, base = '') => ({
    id: f.id, mention: `@${f.id}`, name: f.name, kind: f.kind, size: f.size, at: f.at, from: f.by === 'pickle' ? 'pickle' : 'user', ...(f.task ? { task: f.task } : {}), ...(f.note ? { note: f.note } : {}),
    ...(base ? { url: `${base}/f/${f.id}` } : {}),
    ...(f.transcript ? { transcript: f.transcript.status, ...(f.transcript.status === 'done' && base ? { transcript_url: `${base}/f/${f.id}/transcript` } : {}), ...(f.transcript.error ? { transcript_error: f.transcript.error } : {}) } : {}),
  });
  const ids = (text) => [...new Set([...String(text || '').matchAll(MENTION)].map((m) => `F${m[1]}`))];
  return {
    MAX_FILE, find, need, save: save_, copyIn, transcript, pub, ids,
    list: () => load().items,
    mentioned(texts) { const want = new Set(texts.flatMap(ids)); return load().items.filter((f) => want.has(f.id)); },
    // @F3 → "@F3 (C:\…\file.png)" for a hub session; transcripts are named too
    expand(text) {
      const all = load().items;
      return String(text || '').replace(MENTION, (m, n) => {
        const f = all.find((x) => x.id === `F${n}`);
        if (!f) return m;
        const tr = f.transcript?.status === 'done' ? `, transcript ${f.transcript.path || trFile(f)}` : '';
        return `${m} (${f.path}${tr})`;
      });
    },
    send(res, id, { transcriptOnly = false, extraHeaders = {} } = {}) {
      const f = need(id);
      const safe = { 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox", 'cache-control': 'private, max-age=3600', ...extraHeaders };
      if (transcriptOnly) {
        const t = transcript(id);
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', ...safe }); return res.end(t);
      }
      const e = ext(f.name);
      const inline = f.kind === 'image' || f.kind === 'audio' || e === 'pdf' || /^text\//.test(MIME[e] || '');
      const type = MIME[e] || 'application/octet-stream';
      res.writeHead(200, { 'content-type': type, 'content-length': fs.statSync(f.path).size,
        'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`, ...safe });
      fs.createReadStream(f.path).pipe(res);
    },
  };
}

// one file field out of a multipart/form-data body (HTML upload form), plus the plain fields
function parseMultipart(buf, type) {
  const b = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(type || '');
  if (!b) throw httpErr(400, 'multipart boundary missing');
  const sep = Buffer.from(`--${b[1] || b[2]}`);
  const fields = {}; let file = null;
  let at = buf.indexOf(sep);
  while (at >= 0) {
    const start = at + sep.length;
    if (buf.slice(start, start + 2).toString() === '--') break;
    const next = buf.indexOf(sep, start);
    if (next < 0) break;
    const part = buf.slice(start + 2, next - 2);   // skip CRLF after the boundary and before the next one
    const h = part.indexOf('\r\n\r\n');
    if (h >= 0) {
      const head = part.slice(0, h).toString('utf8'), body = part.slice(h + 4);
      const name = /name="([^"]*)"/i.exec(head)?.[1];
      const fn = /filename\*?=(?:UTF-8'')?"?([^";\r\n]*)"?/i.exec(head)?.[1];
      if (fn !== undefined && name) { if (!file && body.length) file = { field: name, name: (() => { try { return decodeURIComponent(fn); } catch { return fn; } })(), data: body }; }
      else if (name) fields[name] = body.toString('utf8');
    }
    at = next;
  }
  return { fields, file };
}

module.exports = { createFiles, parseMultipart, MAX_FILE, kindOf };
