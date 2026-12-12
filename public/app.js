'use strict';
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const log = $('log'), list = $('list'), input = $('input'), file = $('file'), modelSel = $('model');
const LABEL = { user: '我', claude: 'C' };
const touch = matchMedia('(pointer: coarse)').matches;

let state = { chats: [], models: [], avatars: { user: null, claude: null } };
let cur = null;        // 当前对话（含 messages）；null 表示尚未创建的新对话
let streamCtl = null;  // 当前事件流的 AbortController
let pick = null;       // 文件选择框的用途

async function api(path, { method = 'GET', body } = {}) {
  const r = await fetch(path, {
    method,
    headers: body && !(body instanceof Blob) ? { 'Content-Type': 'application/json' } : body ? { 'Content-Type': body.type } : {},
    body: body && !(body instanceof Blob) ? JSON.stringify(body) : body,
  });
  if (r.status === 401) { location.href = '/login'; throw new Error('未登录'); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || `请求失败（${r.status}）`), { status: r.status });
  return data;
}

// ---------- Markdown ----------
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') { node.setAttribute('target', '_blank'); node.setAttribute('rel', 'noopener noreferrer'); }
});
const md = (text) => DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true }), {
  FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select'], FORBID_ATTR: ['style'],
});

// ---------- 头像与 App 图标 ----------
function paint(a) {
  const who = a.dataset.who, v = state.avatars[who];
  a.style.backgroundImage = v ? `url(/avatar/${who}?v=${v})` : '';
  a.classList.toggle('set', !!v);
}
const paintAll = () => document.querySelectorAll('.avatar').forEach(paint);
function makeAvatar(who) {
  const b = el('button', 'avatar', LABEL[who]);
  b.type = 'button';
  b.dataset.who = who;
  b.title = who === 'user' ? '点击更换我的头像' : '点击更换 Claude 头像';
  paint(b);
  return b;
}
// 在浏览器里居中裁剪并缩放成正方形 PNG，手机照片再大也能传。
async function square(f, size) {
  const bmp = await createImageBitmap(f);
  const s = Math.min(bmp.width, bmp.height);
  const c = el('canvas');
  c.width = c.height = size;
  c.getContext('2d').drawImage(bmp, (bmp.width - s) / 2, (bmp.height - s) / 2, s, s, 0, 0, size, size);
  return new Promise((resolve) => c.toBlob(resolve, 'image/png'));
}
function choose(p) { pick = p; file.value = ''; file.click(); }
function setIconVersion(v) {
  $('iconImg').src = `/icons/icon-192.png?v=${v}`;
  document.querySelector('link[rel=icon]').href = `/icons/icon-192.png?v=${v}`;
  document.querySelector('link[rel=apple-touch-icon]').href = `/icons/icon-180.png?v=${v}`;
  document.querySelector('link[rel=manifest]').href = `/manifest.webmanifest?v=${v}`;
}
document.addEventListener('click', (e) => {
  const a = e.target.closest('.avatar');
  if (a) choose({ kind: 'avatar', who: a.dataset.who });
});
$('iconBtn').addEventListener('click', () => choose({ kind: 'icon' }));
file.addEventListener('change', async () => {
  const f = file.files[0];
  if (!f) return;
  try {
    if (pick.kind === 'avatar') {
      const { version } = await api(`/api/avatar/${pick.who}`, { method: 'PUT', body: await square(f, 256) });
      state.avatars[pick.who] = version;
      paintAll();
    } else {
      let version;
      for (const size of [180, 192, 512]) ({ version } = await api(`/api/icon/${size}`, { method: 'PUT', body: await square(f, size) }));
      setIconVersion(version);
      alert('App 图标已更新。已添加到主屏幕的图标需要删除后重新添加才会变化。');
    }
  } catch (err) {
    alert('上传失败：' + err.message);
  }
});

// ---------- 侧栏 ----------
const closeDrawer = () => document.body.classList.remove('drawer');
function renderSide() {
  const nav = $('chats');
  nav.textContent = '';
  for (const c of state.chats) {
    const row = el('div', 'chat' + (c.id === cur?.id ? ' active' : '') + (c.running ? ' running' : ''));
    const open = el('button', 'open', c.title || '新对话');
    open.addEventListener('click', () => { closeDrawer(); if (c.id !== cur?.id) openChat(c.id); });
    const del = el('button', 'del', '×');
    del.title = '删除对话';
    del.addEventListener('click', () => deleteChat(c));
    row.append(open, del);
    nav.append(row);
  }
}
function updateMeta(m) {
  const i = state.chats.findIndex((c) => c.id === m.id);
  if (i >= 0) state.chats.splice(i, 1);
  state.chats.push(m);
  state.chats.sort((a, b) => b.updatedAt - a.updatedAt);
  if (cur?.id === m.id) Object.assign(cur, m);
  renderSide();
  renderHead();
}
function renderHead() {
  $('title').textContent = cur?.title || '新对话';
  modelSel.value = cur?.model || localStorage.model || state.models[0];
  if (!modelSel.value) modelSel.value = state.models[0];
}
async function refreshState() {
  const s = await api('/api/state');
  Object.assign(state, s);
  renderSide();
}
async function deleteChat(c) {
  if (!confirm(`删除对话“${c.title || '新对话'}”？`)) return;
  try { await api(`/api/chats/${c.id}`, { method: 'DELETE' }); } catch (err) { if (err.status !== 404) return alert(err.message); }
  state.chats = state.chats.filter((x) => x.id !== c.id);
  if (cur?.id === c.id) newChat(); else renderSide();
}
function newChat() {
  streamCtl?.abort();
  streamCtl = null;
  cur = null;
  localStorage.removeItem('chat');
  setRunning(false);
  renderSide(); renderHead(); renderChat();
  closeDrawer();
  if (!touch) input.focus();
}
function openChat(id) {
  cur = { ...(state.chats.find((c) => c.id === id) || { id }), messages: [] };
  localStorage.chat = id;
  setRunning(false);
  renderSide(); renderHead(); renderChat();
  attach(id);
}
$('new').addEventListener('click', newChat);
$('menu').addEventListener('click', () => { document.body.classList.add('drawer'); refreshState().catch(() => {}); });
$('scrim').addEventListener('click', closeDrawer);
modelSel.addEventListener('change', async () => {
  localStorage.model = modelSel.value;
  if (!cur) return;
  try { updateMeta(await api(`/api/chats/${cur.id}`, { method: 'PATCH', body: { model: modelSel.value } })); }
  catch (err) { alert(err.message); renderHead(); }
});

// ---------- 消息渲染 ----------
const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 80;
const toBottom = () => { log.scrollTop = log.scrollHeight; };

function toolHint(input) {
  if (!input || typeof input !== 'object') return '';
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt ?? '';
  return String(v).replace(/\s+/g, ' ').slice(0, 120);
}
// 让气泡里的块元素与 msg.blocks 保持一致：只新增或更新变化的块，已展开的工具详情不会被重置。
function syncBlocks(row, msg) {
  const bubble = row._bubble, els = row._els;
  msg.blocks.forEach((b, i) => {
    let e = els[i];
    if (b.type === 'text') {
      if (!e) bubble.append(e = els[i] = el('div', 'md'));
      if (e._src !== b.text) { e._src = b.text; e.innerHTML = md(b.text); }
    } else {
      if (!e) {
        e = els[i] = el('details', 'tool');
        const sum = el('summary');
        sum.append(el('b', '', b.name), ' ' + toolHint(b.input));
        e.append(sum, el('pre', '', typeof b.input === 'string' ? b.input : JSON.stringify(b.input, null, 2)));
        bubble.append(e);
      }
      if (b.result !== undefined && !e._done) {
        e._done = true;
        e.classList.add('done');
        e.classList.toggle('error', !!b.isError);
        e.append(el('pre', '', b.result || '（无输出）'));
      }
    }
  });
  bubble.classList.toggle('pending', !!msg.pending);
  // 生成中断后，没等到结果的工具不再显示“进行中”
  if (!msg.pending) els.forEach((e) => e.classList.contains('tool') && e.classList.add('done'));
  row._notes.textContent = '';
  if (msg.stopped) row._notes.append(el('div', 'note', '已停止'));
  if (msg.error) row._notes.append(el('div', 'note error', '出错了：' + msg.error));
}

function renderMessage(m) {
  const who = m.role === 'user' ? 'user' : 'claude';
  const row = el('div', 'msg ' + who);
  const body = el('div', 'body');
  const bubble = row._bubble = el('div', 'bubble');
  const actions = row._actions = el('div', 'actions');
  row._msg = m;
  if (m.role === 'user') {
    bubble.textContent = m.text;
    const edit = el('button', '', '编辑');
    edit.addEventListener('click', () => startEdit(row, m));
    actions.append(edit);
    body.append(bubble, actions);
  } else {
    row._els = [];
    row._notes = el('div');
    body.append(bubble, row._notes, actions);
    syncBlocks(row, m);
  }
  row.append(makeAvatar(who), body);
  return row;
}
// “重新生成”只出现在最后一条助手消息上
function refreshActions() {
  list.querySelectorAll('.regen').forEach((b) => b.remove());
  const last = list.lastElementChild;
  const m = last?._msg;
  if (!m || m.role !== 'assistant' || m.pending) return;
  const b = el('button', 'regen', '重新生成');
  b.addEventListener('click', () => {
    const i = cur.messages.indexOf(m);
    const prev = cur.messages[i - 1];
    if (prev?.role === 'user') sendMessage(prev.text, prev.id);
  });
  last._actions.append(b);
}
function renderChat() {
  list.textContent = '';
  if (!cur || !cur.messages.length) {
    const empty = el('div');
    empty.id = 'empty';
    const pair = el('div');
    pair.append(makeAvatar('claude'), makeAvatar('user'));
    empty.append(pair, cur ? '' : '点击头像可上传或更换');
    list.append(empty);
    return;
  }
  for (const m of cur.messages) list.append(renderMessage(m));
  refreshActions();
  toBottom();
}
function startEdit(row, m) {
  if (cur.running) return;
  row.classList.add('editing');
  const body = row.querySelector('.body');
  const box = el('div', 'edit');
  const ta = el('textarea');
  ta.value = m.text;
  const btns = el('div');
  const cancel = el('button', '', '取消');
  const ok = el('button', 'primary', '发送');
  cancel.addEventListener('click', renderChat);
  ok.addEventListener('click', () => { if (ta.value.trim()) sendMessage(ta.value.trim(), m.id); });
  btns.append(cancel, ok);
  box.append(ta, btns);
  body.replaceChildren(box);
  ta.focus();
}

// ---------- 事件流 ----------
function applyEvent(msg, ev) { // 与服务端的同名函数保持一致
  if (ev.t === 'text') {
    const last = msg.blocks[msg.blocks.length - 1];
    if (last?.type === 'text') last.text += ev.text;
    else msg.blocks.push({ type: 'text', text: ev.text });
  } else if (ev.t === 'tool') {
    msg.blocks.push({ type: 'tool', id: ev.id, name: ev.name, input: ev.input });
  } else if (ev.t === 'result') {
    const b = msg.blocks.find((x) => x.type === 'tool' && x.id === ev.id);
    if (b) { b.result = ev.content; b.isError = ev.isError; }
  }
}
let frame = 0;
function scheduleLive() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    const row = list.lastElementChild, m = cur?.messages[cur.messages.length - 1];
    if (!row || !m || row._msg !== m || m.role !== 'assistant') return;
    const stick = nearBottom();
    syncBlocks(row, m);
    if (stick) toBottom();
  });
}
function setRunning(on) {
  if (cur) cur.running = on;
  document.body.classList.toggle('running', on);
  $('send').hidden = on;
  $('stop').hidden = !on;
}
function onEvent(ev) {
  if (ev.t === 'sync') {
    const { messages, ...info } = ev.chat;
    cur = ev.chat;
    updateMeta(info);
    setRunning(ev.chat.running);
    renderChat();
    return !ev.chat.running;
  }
  const i = cur.messages.length - 1;
  if (ev.t === 'end') {
    cur.messages[i] = ev.message;
    const row = list.lastElementChild;
    const stick = nearBottom();
    row._msg = ev.message;
    syncBlocks(row, ev.message);
    setRunning(false);
    updateMeta(ev.chat);
    refreshActions();
    if (stick) toBottom();
    return true;
  }
  applyEvent(cur.messages[i], ev);
  scheduleLive();
  return false;
}
// 订阅对话：服务端先发完整快照再发增量。生成与本连接无关，断线（如手机锁屏）后重连即可续上。
async function attach(id) {
  streamCtl?.abort();
  const ctl = streamCtl = new AbortController();
  let ended = false;
  try {
    const r = await fetch(`/api/chats/${id}/stream`, { signal: ctl.signal });
    if (r.status === 401) return void (location.href = '/login');
    if (r.status === 404) {
      state.chats = state.chats.filter((c) => c.id !== id);
      return newChat();
    }
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) if (line && onEvent(JSON.parse(line))) ended = true;
    }
  } catch (err) {
    if (ctl.signal.aborted) return;
  }
  if (streamCtl !== ctl) return;
  streamCtl = null;
  if (!ended) setTimeout(() => { if (cur?.id === id && !streamCtl) attach(id); }, 1500);
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && cur && !streamCtl) attach(cur.id);
});

// ---------- 发送 / 停止 ----------
async function sendMessage(text, editOf) {
  if (cur?.running) return;
  try {
    if (!cur) {
      const c = await api('/api/chats', { method: 'POST', body: { model: modelSel.value } });
      cur = { ...c, messages: [] };
      localStorage.chat = c.id;
    }
    setRunning(true);
    updateMeta(await api(`/api/chats/${cur.id}/messages`, { method: 'POST', body: { text, editOf } }));
    attach(cur.id);
    return true;
  } catch (err) {
    setRunning(false);
    alert('发送失败：' + err.message);
    return false;
  }
}
async function submit() {
  const text = input.value.trim();
  if (!text || cur?.running) return;
  input.value = '';
  input.style.height = 'auto';
  if (!(await sendMessage(text))) input.value = text;
}
$('form').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
$('stop').addEventListener('click', () => { if (cur) api(`/api/chats/${cur.id}/stop`, { method: 'POST' }).catch((err) => alert(err.message)); });
input.placeholder = touch ? '输入消息' : '输入消息，Enter 发送，Shift+Enter 换行';
input.addEventListener('keydown', (e) => {
  // 触屏键盘的回车用于换行，发送走按钮
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touch) { e.preventDefault(); submit(); }
});
input.addEventListener('input', () => {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight + 2, 200) + 'px';
});

// ---------- 启动 ----------
(async () => {
  await refreshState();
  document.title = state.appName;
  for (const m of state.models) modelSel.append(new Option(m === 'default' ? '默认模型' : m, m));
  if (state.iconVersion) setIconVersion(state.iconVersion);
  const saved = localStorage.chat;
  if (saved && state.chats.some((c) => c.id === saved)) openChat(saved);
  else newChat();
  paintAll();
})();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
