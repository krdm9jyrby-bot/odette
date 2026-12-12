// 聊天服务：以 Claude Code CLI 为后端，零依赖。
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const CLAUDE = process.env.CLAUDE_BIN || 'claude';
const APP_NAME = process.env.APP_NAME || 'Claude';
const PERMISSION_MODE = process.env.PERMISSION_MODE || 'bypassPermissions';
const MODELS = (process.env.MODELS || 'default,fable,opus,sonnet,haiku').split(',').map((s) => s.trim()).filter(Boolean);
const PUBLIC = path.join(__dirname, 'public');
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const CHATS = path.join(DATA, 'chats');
// Claude 的工具在这个目录里工作；CLI 的会话也按它归档，改动后旧对话无法续聊。
const WORKDIR = path.resolve(process.env.WORKDIR || path.join(DATA, 'workspace'));
fs.mkdirSync(CHATS, { recursive: true });
fs.mkdirSync(WORKDIR, { recursive: true });

const WHO = ['user', 'claude'];
const ICON_SIZES = ['180', '192', '512'];
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const MIME = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));
const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8',
};
const MAX_IMAGE = 5 * 1024 * 1024;
const MAX_MESSAGE = 1024 * 1024;
const MAX_TOOL_TEXT = 4000;
const CSP = "default-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
const clip = (s, n = MAX_TOOL_TEXT) => (s.length > n ? s.slice(0, n) + `\n…（已截断，共 ${s.length} 字符）` : s);
const writeAtomic = (file, data, mode) => {
  fs.writeFileSync(file + '.tmp', data, mode ? { mode } : undefined);
  fs.renameSync(file + '.tmp', file);
};
const mtime = (file) => { try { return Math.floor(fs.statSync(file).mtimeMs); } catch { return null; } };

// ---------- 访问认证 ----------
// 密码取自环境变量 PASSWORD；未设置时首次启动自动生成并只打印一次，哈希存于 data/auth.json。
const AUTH_FILE = path.join(DATA, 'auth.json');
const auth = (() => {
  let a = {};
  try { a = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8')); } catch {}
  let changed = false, generated = null;
  if (!a.secret) { a.secret = crypto.randomBytes(32).toString('hex'); changed = true; }
  if (!process.env.PASSWORD && !a.hash) {
    generated = crypto.randomBytes(12).toString('base64url');
    a.salt = crypto.randomBytes(16).toString('hex');
    a.hash = crypto.scryptSync(generated, a.salt, 32).toString('hex');
    changed = true;
  }
  if (changed) writeAtomic(AUTH_FILE, JSON.stringify(a), 0o600);
  return { ...a, generated };
})();
// 签名密钥绑定当前密码：改密码后旧登录全部失效。
const SIGN_KEY = sha256(auth.secret + (process.env.PASSWORD ? sha256(process.env.PASSWORD).toString('hex') : auth.hash));
const SESSION_DAYS = 30;

function checkPassword(pw) {
  if (process.env.PASSWORD) return crypto.timingSafeEqual(sha256(pw), sha256(process.env.PASSWORD));
  return crypto.timingSafeEqual(crypto.scryptSync(pw, auth.salt, 32), Buffer.from(auth.hash, 'hex'));
}
const sign = (exp) => crypto.createHmac('sha256', SIGN_KEY).update(String(exp)).digest('base64url');
function isAuthed(req) {
  const m = /(?:^|;\s*)sid=(\d+)\.([\w-]+)/.exec(req.headers.cookie || '');
  if (!m || Number(m[1]) < Date.now()) return false;
  const a = Buffer.from(m[2]), b = Buffer.from(sign(m[1]));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const isHttps = (req) => !!req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
function sessionCookie(req, clear) {
  const exp = Date.now() + SESSION_DAYS * 864e5;
  const value = clear ? '' : `${exp}.${sign(exp)}`;
  return `sid=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${clear ? 0 : SESSION_DAYS * 86400}${isHttps(req) ? '; Secure' : ''}`;
}
// 登录限速：同一来源连续输错 5 次后锁定 5 分钟。
const fails = new Map();
const LOCK_MS = 5 * 60 * 1000;
function locked(ip) {
  const f = fails.get(ip);
  if (f && Date.now() - f.at > LOCK_MS) fails.delete(ip);
  return (fails.get(ip)?.n || 0) >= 5;
}

const loginPage = (error) => `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#faf9f7" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#1c1b19" media="(prefers-color-scheme: dark)">
<title>登录 · ${APP_NAME.replace(/[<&]/g, '')}</title>
<link rel="stylesheet" href="/style.css"><link rel="apple-touch-icon" href="/icons/icon-180.png">
</head><body class="login">
<form method="post" action="/login">
  <img src="/icons/icon-192.png" alt="" width="72" height="72">
  <input type="password" name="password" placeholder="访问密码" autocomplete="current-password" autofocus required>
  <button>登录</button>
  ${error ? `<p class="error">${error}</p>` : ''}
</form></body></html>`;

// ---------- 对话存储 ----------
const chats = new Map(); // id -> { id, title, model, sessionId, forkAt, createdAt, updatedAt, messages }
const runs = new Map();  // chatId -> { child, listeners, msg, stopped }
for (const f of fs.readdirSync(CHATS)) {
  if (!f.endsWith('.json')) continue;
  try {
    const c = JSON.parse(fs.readFileSync(path.join(CHATS, f), 'utf8'));
    for (const m of c.messages) if (m.pending) { delete m.pending; m.stopped = true; } // 上次运行中途退出
    chats.set(c.id, c);
  } catch (e) { console.error(`忽略损坏的对话文件 ${f}：${e.message}`); }
}
const saveChat = (c) => writeAtomic(path.join(CHATS, c.id + '.json'), JSON.stringify(c));
const meta = (c) => ({ id: c.id, title: c.title, model: c.model, updatedAt: c.updatedAt, running: runs.has(c.id) });
const newId = () => crypto.randomUUID();

// 把一条流事件合并进助手消息；前端有同样的逻辑。
function applyEvent(msg, ev) {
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

function startRun(chat, text) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', PERMISSION_MODE];
  if (chat.model && chat.model !== 'default') args.push('--model', chat.model);
  if (chat.sessionId) {
    args.push('--resume', chat.sessionId);
    // 编辑历史消息后：从指定的助手消息处分叉出新会话，其后的上下文被丢弃。
    if (chat.forkAt) args.push('--resume-session-at', chat.forkAt, '--fork-session');
  }

  // 去掉 API Key 类变量，确保 CLI 走本机已登录的订阅认证。
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.PASSWORD;

  const msg = { id: newId(), role: 'assistant', blocks: [], pending: true };
  chat.messages.push({ id: newId(), role: 'user', text }, msg);
  if (!chat.title) chat.title = text.trim().replace(/\s+/g, ' ').slice(0, 40);
  chat.updatedAt = Date.now();
  saveChat(chat);

  // detached：让 CLI 自成进程组，停止时连同它启动的子进程一起结束。
  const child = spawn(CLAUDE, args, { cwd: WORKDIR, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  const run = { child, listeners: new Set(), msg, stopped: false };
  runs.set(chat.id, run);
  child.stdin.on('error', () => {});
  child.stdin.end(text);

  const emit = (ev) => {
    applyEvent(msg, ev);
    const line = JSON.stringify(ev) + '\n';
    for (const res of run.listeners) res.write(line);
  };
  let buf = '', stderr = '', finished = false, sid = null;
  const commitSession = () => {
    if (sid && (chat.sessionId !== sid || chat.forkAt)) { chat.sessionId = sid; delete chat.forkAt; }
  };
  const handle = (line) => {
    if (!line.trim()) return;
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.type === 'system' && ev.subtype === 'init') sid = ev.session_id;
    if (ev.type === 'result') {
      finished = true;
      sid = ev.session_id || sid;
      commitSession();
      if (ev.is_error) msg.error = (typeof ev.result === 'string' && ev.result) || ev.subtype || '请求失败';
      return;
    }
    if (ev.parent_tool_use_id) return; // 子代理内部的消息不展示
    if (ev.type === 'stream_event' && ev.event?.delta?.type === 'text_delta') {
      emit({ t: 'text', text: ev.event.delta.text });
    } else if (ev.type === 'assistant') {
      commitSession(); // 此时会话记录已落盘，可以安全续聊
      msg.uuid = ev.uuid;
      for (const c of ev.message?.content || []) {
        if (c.type !== 'tool_use') continue;
        const input = JSON.stringify(c.input ?? {}, null, 2);
        emit({ t: 'tool', id: c.id, name: c.name, input: input.length > MAX_TOOL_TEXT ? clip(input) : c.input });
      }
    } else if (ev.type === 'user') {
      for (const c of Array.isArray(ev.message?.content) ? ev.message.content : []) {
        if (c.type !== 'tool_result') continue;
        const content = typeof c.content === 'string' ? c.content
          : (c.content || []).map((x) => (x.type === 'text' ? x.text : `[${x.type}]`)).join('\n');
        emit({ t: 'result', id: c.tool_use_id, content: clip(content), isError: !!c.is_error });
      }
    }
  };
  child.stdout.on('data', (d) => {
    buf += d;
    const lines = buf.split('\n');
    buf = lines.pop();
    lines.forEach(handle);
  });
  child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
  let closed = false;
  const finish = (err) => {
    if (closed) return;
    closed = true;
    handle(buf);
    delete msg.pending;
    if (run.stopped) msg.stopped = true;
    else if (err) msg.error = err;
    else if (!finished && !msg.error) msg.error = stderr.trim() || 'Claude CLI 异常退出';
    runs.delete(chat.id);
    chat.updatedAt = Date.now();
    if (chats.has(chat.id)) saveChat(chat);
    const line = JSON.stringify({ t: 'end', message: msg, chat: meta(chat) }) + '\n';
    for (const res of run.listeners) res.end(line);
  };
  child.on('error', (e) => finish(`无法启动 Claude CLI：${e.message}`));
  child.on('close', () => finish());
}

function stopRun(id) {
  const run = runs.get(id);
  if (!run || run.stopped) return;
  run.stopped = true;
  const kill = (sig) => { try { process.kill(-run.child.pid, sig); } catch { try { run.child.kill(sig); } catch {} } };
  kill('SIGTERM');
  setTimeout(() => { if (runs.get(id) === run) kill('SIGKILL'); }, 3000).unref();
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { for (const id of runs.keys()) stopRun(id); process.exit(0); });

// ---------- HTTP ----------
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('内容过大'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const readJson = async (req) => {
  const body = JSON.parse((await readBody(req, MAX_MESSAGE)).toString() || '{}');
  if (!body || typeof body !== 'object') throw new SyntaxError('请求格式错误');
  return body;
};
function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function redirect(res, to, cookie) {
  res.writeHead(303, { Location: to, ...(cookie ? { 'Set-Cookie': cookie } : {}) });
  res.end();
}
function sendFile(res, file, type, cache = 'no-cache') {
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache });
  fs.createReadStream(file).pipe(res);
}

function findAvatar(who) {
  for (const ext of Object.keys(MIME)) {
    const file = path.join(DATA, `avatar-${who}.${ext}`);
    if (fs.existsSync(file)) return { file, ext };
  }
  return null;
}
const customIcon = (size) => path.join(DATA, `icon-${size}.png`);
const iconVersion = () => Math.max(0, ...ICON_SIZES.map((s) => mtime(customIcon(s)) || 0));

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const { method } = req;
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin'); // 用 no-referrer 的话表单提交会带 Origin: null，过不了下面的跨站检查

  // 拒绝跨站发起的写请求
  if (method !== 'GET' && method !== 'HEAD' && req.headers.origin) {
    let origin = null;
    try { origin = new URL(req.headers.origin).host; } catch {}
    if (origin !== req.headers.host && origin !== req.headers['x-forwarded-host']) return json(res, 403, { error: '跨站请求被拒绝' });
  }

  // --- 无需登录：登录页、PWA 清单、图标、静态资源 ---
  if (p === '/login') {
    const ip = req.socket.remoteAddress;
    if (method === 'GET') {
      if (isAuthed(req)) return redirect(res, '/');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(loginPage(url.searchParams.has('locked') ? '尝试次数过多，请 5 分钟后再试' : url.searchParams.has('e') ? '密码不正确' : ''));
    }
    if (method === 'POST') {
      if (locked(ip)) return redirect(res, '/login?locked');
      const pw = new URLSearchParams((await readBody(req, 4096)).toString()).get('password') || '';
      if (checkPassword(pw)) {
        fails.delete(ip);
        return redirect(res, '/', sessionCookie(req));
      }
      fails.set(ip, { n: (fails.get(ip)?.n || 0) + 1, at: Date.now() });
      return redirect(res, '/login?e');
    }
  }
  if (method === 'POST' && p === '/logout') return redirect(res, '/login', sessionCookie(req, true));

  if (method === 'GET' && p === '/manifest.webmanifest') {
    const v = iconVersion();
    res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(JSON.stringify({
      name: APP_NAME, short_name: APP_NAME, id: '/', start_url: '/', scope: '/', display: 'standalone',
      background_color: '#faf9f7', theme_color: '#faf9f7',
      icons: ['192', '512'].map((s) => ({ src: `/icons/icon-${s}.png?v=${v}`, sizes: `${s}x${s}`, type: 'image/png', purpose: 'any' })),
    }));
  }
  const icon = /^\/icons\/icon-(\d+)\.png$/.exec(p);
  if (method === 'GET' && icon && ICON_SIZES.includes(icon[1])) {
    const custom = customIcon(icon[1]);
    return sendFile(res, fs.existsSync(custom) ? custom : path.join(PUBLIC, 'icons', `icon-${icon[1]}.png`), 'image/png');
  }

  const authed = isAuthed(req);
  if (method === 'GET' && p === '/') {
    if (!authed) return redirect(res, '/login');
    return sendFile(res, path.join(PUBLIC, 'index.html'), STATIC_MIME['.html']);
  }
  if (method === 'GET' && !p.startsWith('/api/') && !p.startsWith('/avatar/')) {
    const file = path.join(PUBLIC, path.normalize(p));
    const type = STATIC_MIME[path.extname(file)];
    if (file.startsWith(PUBLIC + path.sep) && type && fs.existsSync(file) && fs.statSync(file).isFile()) return sendFile(res, file, type);
    return json(res, 404, { error: 'Not found' });
  }

  // --- 以下均需登录 ---
  if (!authed) return json(res, 401, { error: '未登录' });

  if (method === 'GET' && p === '/api/state') {
    const avatars = {};
    for (const who of WHO) avatars[who] = mtime(findAvatar(who)?.file);
    return json(res, 200, {
      appName: APP_NAME, models: MODELS, avatars, iconVersion: iconVersion(),
      chats: [...chats.values()].map(meta).sort((a, b) => b.updatedAt - a.updatedAt),
    });
  }

  // 头像
  const av = /^\/(api\/)?avatar\/(\w+)$/.exec(p);
  if (av && WHO.includes(av[2])) {
    const who = av[2];
    if (method === 'GET' && !av[1]) {
      const a = findAvatar(who);
      if (!a) return json(res, 404, { error: '未设置头像' });
      return sendFile(res, a.file, MIME[a.ext], 'private, max-age=31536000, immutable');
    }
    if (method === 'PUT' && av[1]) {
      const ext = EXT[(req.headers['content-type'] || '').split(';')[0].trim()];
      if (!ext) return json(res, 415, { error: '仅支持 PNG / JPEG / GIF / WebP 图片' });
      const body = await readBody(req, MAX_IMAGE);
      if (!body.length) return json(res, 400, { error: '图片为空' });
      const old = findAvatar(who);
      const file = path.join(DATA, `avatar-${who}.${ext}`);
      writeAtomic(file, body);
      if (old && old.file !== file) fs.unlinkSync(old.file);
      return json(res, 200, { version: mtime(file) });
    }
  }

  // 自定义 App 图标（浏览器端已缩放成各尺寸的 PNG）
  const ic = /^\/api\/icon\/(\d+)$/.exec(p);
  if (method === 'PUT' && ic && ICON_SIZES.includes(ic[1])) {
    const body = await readBody(req, MAX_IMAGE);
    if (body.length < 8 || body.readUInt32BE(0) !== 0x89504e47) return json(res, 415, { error: '图标必须是 PNG' });
    writeAtomic(customIcon(ic[1]), body);
    return json(res, 200, { version: iconVersion() });
  }

  // 对话
  if (method === 'POST' && p === '/api/chats') {
    const { model } = await readJson(req);
    const now = Date.now();
    const chat = { id: newId(), title: '', model: MODELS.includes(model) ? model : MODELS[0], sessionId: null, createdAt: now, updatedAt: now, messages: [] };
    chats.set(chat.id, chat);
    saveChat(chat);
    return json(res, 200, meta(chat));
  }
  const cm = /^\/api\/chats\/([0-9a-f-]{36})(?:\/(stream|messages|stop))?$/.exec(p);
  const chat = cm && chats.get(cm[1]);
  if (cm && !chat) return json(res, 404, { error: '对话不存在' });
  if (chat) {
    const action = cm[2];
    if (method === 'GET' && action === 'stream') {
      // 先发完整快照，再跟随增量；没有在生成则立即结束。断线后重新订阅即可续上。
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      const run = runs.get(chat.id);
      const snapshot = JSON.stringify({ t: 'sync', chat: { ...meta(chat), messages: chat.messages } }) + '\n';
      if (!run) return res.end(snapshot);
      res.write(snapshot);
      run.listeners.add(res);
      const beat = setInterval(() => res.write('\n'), 20000);
      res.on('close', () => { clearInterval(beat); run.listeners.delete(res); });
      return;
    }
    if (method === 'POST' && action === 'messages') {
      const { text, editOf } = await readJson(req);
      if (typeof text !== 'string' || !text.trim()) return json(res, 400, { error: '消息为空' });
      if (runs.has(chat.id)) return json(res, 409, { error: '正在生成中' });
      if (editOf != null) {
        const i = chat.messages.findIndex((m) => m.id === editOf && m.role === 'user');
        if (i < 0) return json(res, 404, { error: '消息不存在' });
        // 回滚：丢弃该消息及之后的内容，上下文退回到它之前最后一条助手消息。
        chat.messages = chat.messages.slice(0, i);
        const anchor = [...chat.messages].reverse().find((m) => m.role === 'assistant' && m.uuid);
        if (anchor && chat.sessionId) chat.forkAt = anchor.uuid;
        else { chat.sessionId = null; delete chat.forkAt; }
      }
      startRun(chat, text);
      return json(res, 200, meta(chat));
    }
    if (method === 'POST' && action === 'stop') {
      stopRun(chat.id);
      return json(res, 200, { ok: true });
    }
    if (method === 'PATCH' && !action) {
      const { model } = await readJson(req);
      if (!MODELS.includes(model)) return json(res, 400, { error: '未知模型' });
      chat.model = model;
      saveChat(chat);
      return json(res, 200, meta(chat));
    }
    if (method === 'DELETE' && !action) {
      chats.delete(chat.id);
      stopRun(chat.id);
      fs.rmSync(path.join(CHATS, chat.id + '.json'), { force: true });
      return json(res, 200, { ok: true });
    }
  }
  json(res, 404, { error: 'Not found' });
}

const listener = (req, res) => handle(req, res).catch((e) => {
  if (res.headersSent) res.end();
  else json(res, e.status || (e instanceof SyntaxError || e instanceof TypeError ? 400 : 500), { error: e.message });
});
// 提供 TLS_CERT / TLS_KEY（PEM 文件路径）时直接以 HTTPS 提供服务。
const tls = process.env.TLS_CERT && process.env.TLS_KEY
  ? { cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY) } : null;
const server = tls ? https.createServer(tls, listener) : http.createServer(listener);
server.listen(PORT, HOST, () => {
  console.log(`${APP_NAME}：${tls ? 'https' : 'http'}://${HOST}:${PORT}`);
  console.log(`工作目录：${WORKDIR}（权限模式 ${PERMISSION_MODE}）`);
  if (auth.generated) console.log(`\n已生成访问密码（只显示这一次）：${auth.generated}\n忘记后删除 ${AUTH_FILE} 并重启即可重新生成，或用环境变量 PASSWORD 指定。\n`);
});
