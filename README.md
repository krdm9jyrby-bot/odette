# odette

极简聊天网页，以 Claude Code CLI 为后端，使用本机已登录的订阅认证。

## 运行

需要 Node.js 18+，并已安装且登录 Claude Code（终端里执行过 `claude` 并完成 `/login`）。

```bash
node server.js
```

打开 <http://127.0.0.1:3000>。可用环境变量 `PORT`、`HOST`、`CLAUDE_BIN` 调整。

## 说明

- 多轮对话：每轮调用 `claude -p --resume <会话ID>`，刷新页面即开始新对话。
- 头像：点击任意一方头像即可上传或更换，图片保存在 `data/` 目录，重启后仍在。
- 纯聊天：CLI 的工具全部关闭，不会读写本机文件。
- 服务默认只监听本机；没有登录保护，请勿直接暴露到公网。
