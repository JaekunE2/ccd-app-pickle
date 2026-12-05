'use strict';
// Pickle → hub sessions. Pickle may ask the hub to open an agent session (Claude) and then type into it and read
// what it answers, like a person at the hub. Guard rails:
//   mode "off"  : nothing (the default for configs that do not say otherwise)
//   mode "ask"  : every new session needs the user's OK (🥒 view, or the control bot's [승인]/[거절] buttons)
//   mode "on"   : sessions open at once
// Pickle only ever reaches terminals it opened through an approved request or that the user shared with it in the
// 🥒 view; never any other terminal, file or hub route. Everything Pickle types is prefixed with "[Pickle]" and also
// logged in a 🥒 thread, so the user can see exactly what the outside agent asked.
const fs = require('fs');
const path = require('path');

const MAX_PROMPT = 8000;
const TERM = /^t:\d+$/;
const clean = (s, n) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, n);
const httpErr = (code, msg) => Object.assign(new Error(msg), { code });
const now = () => new Date().toISOString();

function createSessions({ dir, approvalsDir, ccd, store, tell, log = () => {}, getMode, getCwd, getShareAll = () => false, onChange = () => {}, expand = (s) => s }) {
  const FILE = path.join(dir, 'sessions.json');
  const load = () => { try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); return { seq: j.seq || 0, reqs: j.reqs || [], grants: j.grants || [] }; } catch { return { seq: 0, reqs: [], grants: [] }; } };
  const save = (d) => { fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(d, null, 1)); fs.renameSync(`${FILE}.tmp`, FILE); onChange(); };
  const apFile = (id) => path.join(approvalsDir, `pickle-${id}.json`);
  const readAp = (id) => { try { return JSON.parse(fs.readFileSync(apFile(id), 'utf8')); } catch { return null; } };
  const writeAp = (id, a) => { try { fs.mkdirSync(approvalsDir, { recursive: true }); fs.writeFileSync(`${apFile(id)}.tmp`, JSON.stringify(a, null, 1)); fs.renameSync(`${apFile(id)}.tmp`, apFile(id)); } catch (e) { log(`[pickle] approval file: ${e.message}`); } };
  const TTL = 24 * 3600e3;

  let termsCache = { at: 0, list: [] };
  async function terms() {
    if (Date.now() - termsCache.at < 3000) return termsCache.list;
    const r = await ccd(['ls', '--json'], 20000);
    let list = [];
    try { list = JSON.parse(r.out).terms || []; } catch {}
    termsCache = { at: Date.now(), list };
    return list;
  }
  const stateOf = (t) => (!t || t.exited !== null ? 'exited' : t.needsInput ? 'needs-input' : t.status === 'busy' ? 'working' : 'idle');
  const granted = (term) => load().grants.find((g) => g.term === term);
  const live = (x) => !!x && x.exited === null && !!x.agent;   // a running Claude / Codex / … session (not a plain shell)
  // a session Pickle may use: one it opened, one the user shared, or (share-all on) any running agent session
  const need = async (term) => {
    const t = String(term || '').trim().replace(/^(\d+)$/, 't:$1');
    if (!TERM.test(t)) throw httpErr(400, 'session must look like t:12');
    const g = granted(t);
    if (g) return { t, g };
    if (getShareAll() && live((await terms()).find((x) => `t:${x.id}` === t))) return { t, g: { term: t, by: 'user-all' } };
    throw httpErr(403, `${t} is not open to Pickle: open your own session (POST /sessions/new) or ask the user to share one`);
  };
  const note = (taskId, text, from = 'hub') => { try { if (taskId) store.log(taskId, from, text); } catch {} };

  async function open(req) {
    const d = load(), r = d.reqs.find((x) => x.id === req.id);
    if (!r || r.status !== 'approved') return;
    r.status = 'opening'; save(d);
    const cwd = getCwd();
    try { fs.mkdirSync(cwd, { recursive: true }); } catch {}
    const n = await ccd(['new', 'claude', '--cwd', cwd, '--title', `🥒 ${r.title}`.slice(0, 60), '--account', 'auto'], 180000);
    const m = /^t:(\d+)/m.exec(n.out);
    const d2 = load(), r2 = d2.reqs.find((x) => x.id === req.id);
    if (!m) { r2.status = 'failed'; r2.error = n.out.split('\n').pop().slice(0, 300); save(d2); note(r2.task, `세션을 열지 못했습니다: ${r2.error}`); return; }
    const term = `t:${m[1]}`;
    r2.term = term; r2.status = 'open'; r2.openedAt = now();
    d2.grants = d2.grants.filter((g) => g.term !== term).concat({ term, by: 'pickle', req: r2.id, task: r2.task, at: now() });
    save(d2);
    note(r2.task, `${term} 을 열었습니다 (${cwd})`);
    if (/READY-BLOCKED/.test(n.out)) { note(r2.task, `${term} 에 확인 창이 떠 있어 첫 프롬프트를 보내지 않았습니다. 관제에서 확인해 주세요`); return; }
    const s = await ccd(['send', term, `[Pickle · 사용자 승인 ${r2.id}] ${expand(r2.prompt)}`, '--clear-draft', '--resend']);
    if (s.code !== 0) note(r2.task, `${term} 에 첫 프롬프트를 보내지 못했습니다: ${s.out.split('\n').pop()}`);
  }

  // approvals decided on the control bot are picked up here
  let polling = false;
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      const d = load();
      let dirty = false;
      for (const r of d.reqs.filter((x) => x.status === 'pending')) {
        const a = readAp(r.id);
        if (Date.now() - new Date(r.createdAt).getTime() > TTL || a?.status === 'expired') { r.status = 'expired'; dirty = true; note(r.task, `${r.id} 승인 대기가 만료됐습니다`); continue; }
        if (a?.status === 'approved' || a?.status === 'denied') { r.status = a.status; r.decidedAt = now(); r.decidedBy = 'telegram'; dirty = true; note(r.task, `${r.id} ${a.status === 'approved' ? '승인' : '거절'} (관제봇)`); }
      }
      if (dirty) save(d);
      for (const r of load().reqs.filter((x) => x.status === 'approved')) await open(r);
    } finally { polling = false; }
  }

  return {
    mode: getMode,
    poll,
    data: () => load(),
    async list() {
      const d = load(), ts = await terms();
      const all = getShareAll() ? ts.filter((x) => live(x) && !d.grants.some((g) => g.term === `t:${x.id}`)).map((x) => ({ term: `t:${x.id}`, title: x.title || '', state: stateOf(x), opened_by: 'user', task: null })) : [];
      return {
        mode: getMode(),
        share_all: !!getShareAll(),
        sessions: d.grants.map((g) => { const t = ts.find((x) => `t:${x.id}` === g.term); return { term: g.term, title: t?.title || '', state: stateOf(t), opened_by: g.by === 'pickle' ? 'pickle' : 'user', task: g.task || null }; }).concat(all),
        requests: d.reqs.slice(-20).map((r) => ({ id: r.id, title: r.title, status: r.status, term: r.term || null, task: r.task || null, created: r.createdAt, ...(r.error ? { error: r.error } : {}) })),
      };
    },
    // Pickle asks for a new session
    async request({ prompt, title, task }) {
      const mode = getMode();
      if (mode === 'off') throw httpErr(403, 'opening hub sessions is turned off on this hub (ask the user to set it to ask or on)');
      const body = clean(prompt, MAX_PROMPT);
      if (!body) throw httpErr(400, 'prompt required: what the session should do');
      const d = load();
      if (d.reqs.filter((r) => r.status === 'pending').length >= 5) throw httpErr(429, 'five requests are already waiting for the user');
      const ttl = clean(title, 60) || body.split('\n')[0].slice(0, 50);
      let tid = task && store.find(task)?.id;
      if (!tid) tid = store.add({ text: `피클이 관제 세션을 열어 하려는 일:\n${body}`, title: `🖥 ${ttl}`, by: 'pickle', origin: 'pickle', status: mode === 'ask' ? 'blocked' : 'doing' }).id;
      const r = { id: `S${++d.seq}`, title: ttl, prompt: body, task: tid, status: mode === 'on' ? 'approved' : 'pending', createdAt: now() };
      d.reqs = d.reqs.concat(r).slice(-100);
      save(d);
      note(tid, mode === 'on' ? `${r.id} 세션 열기 (자동 허용)` : `${r.id} 세션 열기 요청 — 관제 🥒 또는 관제봇에서 허용해 주세요`);
      if (mode === 'ask') {
        writeAp(r.id, { status: 'pending', type: 'pickle-session', title: `🥒 피클이 세션을 열려고 합니다 · ${ttl}`, detail: body.slice(0, 900), requester: 'pickle', createdAt: now(), ttlMs: TTL });
        tell(`🥒 피클 세션 요청 ${r.id}: ${ttl}`);
      } else setImmediate(() => poll());
      return { id: r.id, status: r.status, task: tid, hint: 'check GET /sessions until status is open, then use /s/<term>' };
    },
    async decide(id, ok) {
      const d = load(), r = d.reqs.find((x) => x.id === id);
      if (!r) throw httpErr(404, `no request ${id}`);
      if (r.status !== 'pending') throw httpErr(409, `${id} is already ${r.status}`);
      r.status = ok ? 'approved' : 'denied'; r.decidedAt = now(); r.decidedBy = 'hub';
      save(d);
      const a = readAp(id); if (a && a.status === 'pending') writeAp(id, { ...a, status: r.status, decidedAt: now(), decidedBy: 'hub' });
      note(r.task, `${id} ${ok ? '허용' : '거절'} (관제)`);
      if (ok) await poll();
      return load().reqs.find((x) => x.id === id);
    },
    share(term, on = true) {
      const t = String(term || '').trim();
      if (!TERM.test(t)) throw httpErr(400, 'session must look like t:12');
      const d = load();
      d.grants = d.grants.filter((g) => g.term !== t);
      if (on) d.grants.push({ term: t, by: 'user', at: now() });
      save(d);
      return d.grants;
    },
    async read(term, { screen = false, n = 6 } = {}) {
      const { t, g } = await need(term);
      const ts = await terms(), info = ts.find((x) => `t:${x.id}` === t);
      const out = { term: t, title: info?.title || '', state: stateOf(info) };
      if (info?.sessionId) {
        const r = await ccd(['log', info.sessionId, '-n', String(Math.min(20, Math.max(1, n))), '--json'], 30000);
        try { out.messages = (JSON.parse(r.out).messages || []).map((m) => ({ role: m.role, at: m.ts, text: String(m.text || '').slice(0, 6000) })); } catch {}
      }
      if (screen || !out.messages) {
        const r = await ccd(['read', t, '-n', '60', '--json'], 30000);
        try { out.screen = (JSON.parse(r.out).lines || []).join('\n').replace(/\s+$/g, '').slice(-12000); } catch { out.screen = ''; }
      }
      if (g.task) out.task = g.task;
      return out;
    },
    async send(term, text) {
      const { t, g } = await need(term);
      const body = clean(text, MAX_PROMPT);
      if (!body) throw httpErr(400, 'text required');
      const info = (await terms()).find((x) => `t:${x.id}` === t);
      if (!info || info.exited !== null) throw httpErr(410, `${t} has ended`);
      if (info.needsInput) throw httpErr(409, `${t} is showing a question to the user; wait until the user answers it`);
      const r = await ccd(['send', t, `[Pickle] ${expand(body)}`, '--clear-draft', '--resend']);
      if (r.code !== 0) throw httpErr(502, `could not type into ${t}: ${r.out.split('\n').pop()}`);
      termsCache.at = 0;
      note(g.task, `→ ${t}: ${body}`, 'pickle');
      return { ok: true, term: t, state: 'working' };
    },
    async stop(term) {
      const { t, g } = await need(term);
      const r = await ccd(['keys', t, 'esc']);
      note(g.task, `${t} 작업 멈춤 (Esc)`);
      return { ok: r.code === 0, term: t };
    },
    async close(term) {
      const { t, g } = await need(term);
      if (g.by !== 'pickle') throw httpErr(403, `${t} belongs to the user: Pickle can only close sessions it opened`);
      await ccd(['close', t]);
      const d = load(); d.grants = d.grants.filter((x) => x.term !== t); save(d);
      note(g.task, `${t} 를 닫았습니다`);
      return { ok: true, term: t };
    },
  };
}

module.exports = { createSessions };
