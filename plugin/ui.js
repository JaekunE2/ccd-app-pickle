// Pickle plugin UI: a chat with the Pickle phone agent. Each task is a thread (like a session): write in the box,
// Pickle's replies appear in the thread as they arrive, and a hub session can be told about every reply.
'use strict';
const PK_STATUS = { open: '대기', doing: '진행 중', done: '완료', blocked: '확인 필요', dropped: '취소' };
let pkFilter = 'active';
let pkSel = null;        // selected task id, or null = new task
let pkTimer = null;
let pkSeen = {};         // id -> number of messages seen (unread dots)
try { pkSeen = JSON.parse(localStorage.getItem('pickle.seen') || '{}'); } catch {}
(() => {
  const st = document.createElement('style');
  st.textContent = '#pickleChat{display:flex;gap:10px;height:calc(100vh - 120px);min-height:380px}'
    + '#pickleChat .pk-list{width:260px;flex:none;overflow:auto;border-right:1px solid var(--line);padding-right:8px}'
    + '#pickleChat .pk-item{padding:7px 8px;border-radius:6px;cursor:pointer;margin-bottom:2px}'
    + '#pickleChat .pk-item:hover{background:var(--hover,rgba(127,127,127,.12))}#pickleChat .pk-item.sel{background:var(--sel,rgba(9,105,218,.15))}'
    + '#pickleChat .pk-item .pk-t{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:block}'
    + '#pickleChat .pk-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--accent,#0969da);margin-left:4px}'
    + '#pickleChat .pk-main{flex:1;display:flex;flex-direction:column;min-width:0}'
    + '#pickleChat .pk-head{padding:4px 0 8px;border-bottom:1px solid var(--line);display:flex;gap:6px;align-items:center;flex-wrap:wrap}'
    + '#pickleChat .pk-thread{flex:1;overflow:auto;padding:10px 4px}'
    + '#pickleChat .pk-b{max-width:78%;padding:8px 12px;border-radius:12px;margin:6px 0;white-space:pre-wrap;word-break:break-word}'
    + '#pickleChat .pk-b.pk-me{margin-left:auto;background:var(--accent,#0969da);color:#fff;border-bottom-right-radius:4px}'
    + '#pickleChat .pk-b.pk-pickle{background:var(--panel2,rgba(127,127,127,.15));border-bottom-left-radius:4px}'
    + '#pickleChat .pk-meta{font-size:11px;opacity:.7;margin-bottom:2px}'
    + '#pickleChat .pk-sys{text-align:center;font-size:12px;opacity:.65;margin:6px 0}'
    + '#pickleChat .pk-comp{border-top:1px solid var(--line);padding-top:8px;display:flex;gap:6px;align-items:flex-end}'
    + '#pickleChat .pk-comp textarea{flex:1;resize:vertical;min-height:44px;max-height:240px}';
  document.head.appendChild(st);
})();
const PK_GUIDE_INTRO = '아래 주소는 관제에 적어 둔 내 작업 요청함이야. 1시간마다 이 주소를 열어서 처리할 작업이 있으면 맡아서 해 줘. 시작하면 doing, 끝나면 결과와 출처를 적고 done, 내 확인이 필요하면 blocked 로 답장해 줘. 결제·송금·계정 삭제처럼 되돌리기 어려운 일은 하지 말고 blocked 로 물어봐.';

function pkMarkSeen(x) {
  pkSeen[x.id] = (x.messages || []).length;
  try { localStorage.setItem('pickle.seen', JSON.stringify(pkSeen)); } catch {}
}
const pkUnread = (x) => (x.messages || []).slice(pkSeen[x.id] ?? 0).some((m) => m.from === 'pickle');

async function viewPickle(keepScroll = false) {
  const gen = viewGen;
  clearTimeout(pkTimer);
  const r = await api('/api/plugins/pickle').catch((e) => ({ error: e.message }));
  if (gen !== viewGen) return;
  const v = $('#view');
  if (r.error) { v.innerHTML = `<div class="err" style="padding:16px">${esc(r.error)}</div>`; return; }
  const day = (s) => (s ? new Date(s).toLocaleString() : '-');
  const items = r.items.filter((x) => pkFilter === 'all' || (pkFilter === 'done' ? ['done', 'dropped'].includes(x.status) : !['done', 'dropped'].includes(x.status)));
  if (pkSel && !r.items.some((x) => x.id === pkSel)) pkSel = null;
  const cur = pkSel ? r.items.find((x) => x.id === pkSel) : null;
  if (cur) pkMarkSeen(cur);
  const visit = r.visits?.last ? `피클 마지막 확인 ${esc(day(r.visits.last))}` : '피클이 아직 주소를 열어 보지 않았습니다';
  setBar(`<h2>🥒 피클</h2><span class="empty" style="padding:0 10px;font-size:12px">${visit}${r.listening ? '' : ` · <span class="err">수신 꺼짐${r.listenError ? `: ${esc(r.listenError)}` : ''}</span>`}</span><span class="sp"></span>`
    + `<select id="pkFilter" class="btn-sm">${[['active', '처리할 것'], ['done', '끝난 것'], ['all', '전체']].map(([k, l]) => `<option value="${k}"${k === pkFilter ? ' selected' : ''}>${l}</option>`).join('')}</select>`
    + '<button class="btn-sm" id="pkConnBtn">피클 연결</button>');

  const terms = (state.terms || []).filter((t) => t.exited === null && t.agent);
  const termName = (id) => { const t = terms.find((x) => `t:${x.id}` === id); return t ? `${id} ${t.title || ''}`.trim() : id; };
  const bubble = (m) => {
    if (!m.text) return m.status ? `<div class="pk-sys">${esc(m.from === 'pickle' ? '피클' : '나')} → ${esc(PK_STATUS[m.status] || m.status)} · ${esc(day(m.at))}</div>` : '';
    const who = m.from === 'pickle' ? 'pickle' : 'me';
    return `<div class="pk-b pk-${who}"><div class="pk-meta">${who === 'pickle' ? '피클' : '나'} · ${esc(day(m.at))}${m.status ? ` · ${esc(PK_STATUS[m.status] || m.status)}` : ''}</div>${esc(m.text)}</div>`;
  };
  const list = items.map((x) => `<div class="pk-item${x.id === pkSel ? ' sel' : ''}" data-pk="${esc(x.id)}">
      <span class="pk-t"><b>${esc(x.title)}</b>${pkUnread(x) && x.id !== pkSel ? '<span class="pk-dot"></span>' : ''}</span>
      <span class="empty" style="padding:0;font-size:11px">${esc(x.id)} · ${esc(PK_STATUS[x.status] || x.status)} · ${esc(day(x.updatedAt))}</span></div>`).join('');
  const watchSel = cur ? `<select id="pkWatch" class="btn-sm" title="피클이 답장하면 이 세션에 알림을 입력합니다">
      <option value="">답장 알림 받을 세션 추가…</option>${terms.filter((t) => !(cur.watch || []).includes(`t:${t.id}`)).map((t) => `<option value="t:${t.id}">t:${t.id} ${esc((t.title || '').slice(0, 40))}</option>`).join('')}</select>
      ${(cur.watch || []).map((w) => `<span class="badge">🔔 ${esc(termName(w))} <a href="#" data-unwatch="${esc(w)}" title="알림 끄기">✕</a></span>`).join('')}` : '';
  const head = cur
    ? `<span class="badge">${esc(cur.id)}</span><span class="badge">${esc(PK_STATUS[cur.status] || cur.status)}</span><b>${esc(cur.title)}</b><span class="sp" style="flex:1"></span>
       ${['done', 'dropped'].includes(cur.status) ? '<button class="btn-sm" data-act="open">다시 열기</button>' : '<button class="btn-sm" data-act="done">완료</button><button class="btn-sm" data-act="dropped">취소</button>'}
       <div style="flex-basis:100%;display:flex;gap:6px;flex-wrap:wrap;align-items:center">${watchSel}</div>`
    : '<b>새 작업</b><span class="empty" style="padding:0 8px;font-size:12px">검색·조사·회원가입·웹 양식 작성처럼 웹에서 할 일을 적으면 피클이 다음 확인 때 가져가 처리하고 여기에 답장합니다.</span>';
  const thread = cur
    ? `<div class="pk-b pk-me"><div class="pk-meta">나 · ${esc(day(cur.createdAt))}${cur.by && cur.by !== 'web' ? ` · ${esc(cur.by)}` : ''}</div>${esc(cur.text)}</div>${(cur.messages || []).map(bubble).join('')}
       ${['open', 'doing'].includes(cur.status) && !(cur.messages || []).some((m) => m.from === 'pickle') ? '<div class="pk-sys">피클이 다음에 확인할 때 가져갑니다</div>' : ''}`
    : `<div class="empty" style="padding:16px">왼쪽에서 작업을 고르거나, 아래에 새로 맡길 일을 적으세요.<br>세션에서는 <code>ccd pickle add "할 일"</code> 로 맡기면 그 세션이 답장 알림을 받습니다.</div>`;
  const prevThread = $('#pickleChat .pk-thread');
  const atBottom = !prevThread || prevThread.scrollHeight - prevThread.scrollTop - prevThread.clientHeight < 40;
  const draft = $('#pkText')?.value || '';
  const connOpen = $('#pkConn') && $('#pkConn').style.display !== 'none';
  v.innerHTML = `<div id="pkConn" style="display:none"></div><div id="pickleChat">
    <div class="pk-list"><button class="btn-sm primary" id="pkNew" style="width:100%;margin-bottom:6px">＋ 새 작업</button>${list || '<div class="empty" style="padding:10px">작업이 없습니다</div>'}</div>
    <div class="pk-main">
      <div class="pk-head">${head}</div>
      <div class="pk-thread">${thread}</div>
      <div class="pk-comp">
        ${cur ? '' : '<input id="pkTitle" placeholder="제목 (비우면 첫 줄)" style="width:160px">'}
        <textarea id="pkText" rows="2" placeholder="${cur ? (cur.status === 'dropped' ? '취소된 작업입니다. 다시 열기 후 보낼 수 있습니다' : '피클에게 덧붙일 말 (Enter 보내기, Shift+Enter 줄바꿈). 보내면 피클이 다시 가져갑니다') : '무엇을 해 주면 되는지, 기준(기간·가격·지역), 결과를 어떤 형태로 받을지'}"></textarea>
        <button class="btn-sm primary" id="pkSend">${cur ? '보내기' : '맡기기'}</button>
      </div>
    </div></div>`;
  if (connOpen) pkConnection(r);
  $('#pkText').value = draft;
  const th = $('#pickleChat .pk-thread');
  if (!keepScroll || atBottom) th.scrollTop = th.scrollHeight;
  else if (prevThread) th.scrollTop = prevThread.scrollTop;

  const post = (p, b) => api(p, { method: 'POST', body: b }).catch((e) => ({ error: e.message }));
  $('#pkFilter').onchange = (e) => { pkFilter = e.target.value; viewPickle(); };
  $('#pkNew').onclick = () => { pkSel = null; viewPickle(); setTimeout(() => $('#pkText')?.focus(), 0); };
  $('#pickleChat .pk-list').onclick = (e) => { const it = e.target.closest('[data-pk]'); if (!it) return; pkSel = it.dataset.pk; $('#pkText').value = ''; viewPickle(); };
  const sendNow = async () => {
    const text = $('#pkText').value.trim();
    if (!text) return;
    $('#pkSend').disabled = true;
    const x = cur ? await post('/api/plugins/pickle/say', { id: cur.id, text, by: 'web' })
      : await post('/api/plugins/pickle/add', { text, title: $('#pkTitle').value, by: 'web' });
    $('#pkSend').disabled = false;
    if (x.error) return toast(x.error, 4000);
    $('#pkText').value = '';
    if (!cur) { pkSel = x.item.id; toast(`${x.item.id} 맡겼습니다. 피클이 다음에 확인할 때 가져갑니다`, 4000); }
    viewPickle();
  };
  $('#pkSend').onclick = sendNow;
  $('#pkText').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendNow(); } };
  $('#pickleChat .pk-head').onclick = async (e) => {
    const un = e.target.closest('[data-unwatch]');
    if (un) { e.preventDefault(); const x = await post('/api/plugins/pickle/watch', { id: cur.id, term: un.dataset.unwatch, on: false }); if (x.error) toast(x.error, 3000); return viewPickle(true); }
    const b = e.target.closest('[data-act]'); if (!b || !cur) return;
    const x = await post('/api/plugins/pickle/status', { id: cur.id, status: b.dataset.act });
    if (x.error) toast(x.error, 3000);
    viewPickle(true);
  };
  if ($('#pkWatch')) $('#pkWatch').onchange = async (e) => {
    if (!e.target.value) return;
    const x = await post('/api/plugins/pickle/watch', { id: cur.id, term: e.target.value, on: true });
    toast(x.error || `${e.target.value} 이(가) 피클 답장 알림을 받습니다`, 3000);
    viewPickle(true);
  };
  $('#pkConnBtn').onclick = () => pkConnection(r);
  // replies arrive while the view is open
  pkTimer = setTimeout(() => { if (gen === viewGen && state.sel?.kind === 'pickle' && $('#pkConn')?.style.display === 'none') viewPickle(true); }, 15000);
}

function pkConnection(r) {
  const box = $('#pkConn');
  if (box.style.display !== 'none') { box.style.display = 'none'; return; }
  const addr = r.address || r.local;
  box.style.display = '';
  box.innerHTML = `<div class="rcard" style="margin-top:10px"><b>피클 연결</b>
    <div class="empty" style="padding:0;font-size:12px">피클 앱에 아래 안내를 한 번 보내 두세요. 주소나 계정을 아는 사람은 작업을 읽고 답장할 수 있으니 다른 곳에 공유하지 마세요.${r.publicUrl ? '' : ' 바깥 주소가 아직 없어 이 PC 안에서만 열립니다. 앱의 「바깥 주소 연결」 동작이나 <code>ccd pickle config --public-url https://…</code> 로 등록하세요.'}</div>
    <pre id="pkGuide" style="white-space:pre-wrap;margin:6px 0">${esc(r.loginUser
      ? `${PK_GUIDE_INTRO}\n로그인 주소: ${r.loginUrl}\n아이디: ${r.loginUser} (비밀번호는 따로 알려 줄게)\n(로그인 대신 이 주소를 바로 열어도 돼: ${addr}/ · MCP: ${addr}/mcp)`
      : `${PK_GUIDE_INTRO}\n${addr}/\n(MCP를 쓸 수 있으면: ${addr}/mcp)`)}</pre>
    <div class="row" style="gap:6px;flex-wrap:wrap"><button class="btn-sm primary" id="pkCopy">안내문 복사</button><button class="btn-sm" id="pkOpen">주소 열어 보기</button><button class="btn-sm" id="pkRotate">주소 바꾸기</button></div>
    <div class="empty" style="padding:0;margin-top:10px;font-size:12px"><b>로그인 계정</b> · ${r.loginUser ? `아이디 ${esc(r.loginUser)} · 로그인 주소 ${esc(r.loginUrl)}` : '아직 없음 (비밀 주소로만 열립니다)'}</div>
    <div class="row" style="gap:6px;flex-wrap:wrap;margin-top:4px"><input id="pkUser" placeholder="아이디" value="${esc(r.loginUser || '')}" autocomplete="off" style="width:140px">
      <input id="pkPass" type="password" placeholder="새 비밀번호 (10자 이상)" autocomplete="new-password" style="width:200px"><button class="btn-sm" id="pkSetLogin">${r.loginUser ? '비밀번호 바꾸기' : '계정 만들기'}</button></div>
    <div class="empty" style="padding:0;margin-top:10px;font-size:12px"><b>바깥 주소</b> · ${r.publicUrl ? esc(r.publicUrl) : '없음'} · 수신 ${esc(r.host)}:${esc(r.port)}</div>
    <div class="row" style="gap:6px;flex-wrap:wrap;margin-top:4px"><input id="pkPub" placeholder="https://… (인증서 정상인 공개 주소)" value="${esc(r.publicUrl || '')}" style="width:320px"><button class="btn-sm" id="pkSetPub">저장</button></div>
  </div>`;
  const post = (p, b) => api(p, { method: 'POST', body: b }).catch((e) => ({ error: e.message }));
  $('#pkCopy').onclick = () => navigator.clipboard.writeText($('#pkGuide').textContent).then(() => toast('복사했습니다', 2000), () => toast('복사하지 못했습니다', 3000));
  $('#pkOpen').onclick = () => window.open(`${addr}/`, '_blank', 'noopener');
  $('#pkSetLogin').onclick = async () => {
    const x = await post('/api/plugins/pickle/login', { user: $('#pkUser').value.trim(), password: $('#pkPass').value });
    toast(x.error || '로그인 계정을 저장했습니다. 이전 로그인은 모두 끊겼습니다', 4000);
    if (!x.error) { box.style.display = 'none'; pkConnection(x); }
  };
  $('#pkSetPub').onclick = async () => {
    const x = await post('/api/plugins/pickle/config', { publicUrl: $('#pkPub').value.trim() });
    toast(x.error || '바깥 주소를 저장했습니다. 안내문을 다시 복사해 피클에게 보내 주세요', 4000);
    if (!x.error) { box.style.display = 'none'; pkConnection(x); }
  };
  $('#pkRotate').onclick = async () => {
    if (!confirm('주소를 바꾸면 피클에게 알려 둔 예전 비밀 주소는 더 이상 열리지 않습니다. 바꿀까요?')) return;
    const x = await post('/api/plugins/pickle/rotate', {});
    toast(x.error || '새 주소를 만들었습니다. 안내문을 다시 복사해 피클에게 보내 주세요', 5000);
    if (!x.error) { box.style.display = 'none'; pkConnection(x); }
  };
}
HubPlugins.register({
  id: 'pickle',
  nav: () => (state.pickleInbox ? [{ key: 'pickle', icon: '🥒', label: state.pickleInbox.doing ? `피클 ${state.pickleInbox.doing}` : '피클' }] : []),
  views: { pickle: () => viewPickle() },
  open(param) { if (param !== 'pickle') return false; select({ kind: 'pickle' }); return true; },
});
