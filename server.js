// 极简聊天服务：以 Claude Code CLI 为后端，零依赖。
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const CLAUDE = process.env.CLAUDE_BIN || 'claude';
const DATA = path.join(__dirname, 'data');
// CLI 的会话按工作目录归档，固定用一个空目录，避免读到本项目的文件。
const WORKDIR = path.join(DATA, 'workspace');
fs.mkdirSync(WORKDIR, { recursive: true });

const WHO = ['user', 'claude'];
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const MIME = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));
const MAX_AVATAR = 5 * 1024 * 1024;
const MAX_MESSAGE = 1024 * 1024;

function findAvatar(who) {
  for (const ext of Object.keys(MIME)) {
    const file = path.join(DATA, `avatar-${who}.${ext}`);
    if (fs.existsSync(file)) return { file, ext };
  }
  return null;
}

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

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function chat(req, res) {
  const { message, sessionId } = JSON.parse(await readBody(req, MAX_MESSAGE));
  if (typeof message !== 'string' || !message.trim()) return json(res, 400, { error: '消息为空' });
  if (sessionId != null && !/^[0-9a-f-]{36}$/i.test(sessionId)) return json(res, 400, { error: '会话 ID 无效' });

  const args = [
    '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--tools', '', '--strict-mcp-config', // 纯聊天：不启用任何工具
  ];
  if (sessionId) args.push('--resume', sessionId);

  // 去掉 API Key 类变量，确保 CLI 走本机已登录的订阅认证。
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;

  const child = spawn(CLAUDE, args, { cwd: WORKDIR, env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.end(message);

  // 向浏览器逐行输出 NDJSON：{text} 增量、{done, sessionId}、{error}
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache' });
  const send = (obj) => res.write(JSON.stringify(obj) + '\n');

  let buf = '', stderr = '', finished = false;
  const handle = (line) => {
    if (!line.trim()) return;
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.type === 'stream_event' && ev.event?.delta?.type === 'text_delta') {
      send({ text: ev.event.delta.text });
    } else if (ev.type === 'result') {
      finished = true;
      if (ev.is_error) send({ error: ev.result || '请求失败', sessionId: ev.session_id });
      else send({ done: true, sessionId: ev.session_id });
    }
  };
  child.stdout.on('data', (d) => {
    buf += d;
    const lines = buf.split('\n');
    buf = lines.pop();
    lines.forEach(handle);
  });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('error', (e) => { send({ error: `无法启动 Claude CLI：${e.message}` }); res.end(); });
  child.on('close', (code) => {
    handle(buf);
    if (!finished) send({ error: stderr.trim() || `Claude CLI 异常退出（${code}）` });
    res.end();
  });
  res.on('close', () => { if (child.exitCode === null) child.kill(); });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const m = url.pathname.match(/^\/(api\/)?avatar\/(\w+)$/);

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
    }
    if (req.method === 'POST' && url.pathname === '/api/chat') return await chat(req, res);

    if (req.method === 'GET' && url.pathname === '/api/avatars') {
      // 返回各头像的版本号（修改时间），没有则为 null
      const out = {};
      for (const who of WHO) {
        const a = findAvatar(who);
        out[who] = a ? Math.floor(fs.statSync(a.file).mtimeMs) : null;
      }
      return json(res, 200, out);
    }
    if (m && WHO.includes(m[2])) {
      const who = m[2];
      if (req.method === 'GET' && !m[1]) {
        const a = findAvatar(who);
        if (!a) return json(res, 404, { error: '未设置头像' });
        res.writeHead(200, { 'Content-Type': MIME[a.ext], 'Cache-Control': 'public, max-age=31536000, immutable' });
        return fs.createReadStream(a.file).pipe(res);
      }
      if (req.method === 'PUT' && m[1]) {
        const ext = EXT[(req.headers['content-type'] || '').split(';')[0].trim()];
        if (!ext) return json(res, 415, { error: '仅支持 PNG / JPEG / GIF / WebP 图片' });
        const body = await readBody(req, MAX_AVATAR);
        if (!body.length) return json(res, 400, { error: '图片为空' });
        const old = findAvatar(who);
        const file = path.join(DATA, `avatar-${who}.${ext}`);
        fs.writeFileSync(file + '.tmp', body);
        if (old && old.file !== file) fs.unlinkSync(old.file);
        fs.renameSync(file + '.tmp', file);
        return json(res, 200, { version: Math.floor(fs.statSync(file).mtimeMs) });
      }
    }
    json(res, 404, { error: 'Not found' });
  } catch (e) {
    if (res.headersSent) res.end();
    else json(res, e.status || (e instanceof SyntaxError ? 400 : 500), { error: e.message });
  }
});

server.listen(PORT, HOST, () => console.log(`聊天页面：http://${HOST}:${PORT}`));
