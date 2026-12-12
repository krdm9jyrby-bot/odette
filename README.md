# odette

自用的聊天网页：以 Claude Code CLI 为后端，使用本机已登录的订阅认证。零依赖，只需要 Node.js。

## 运行

需要 Node.js 18+，并已安装且登录 Claude Code（终端里执行过 `claude` 并完成 `/login`）。

```bash
node server.js
```

首次启动会在终端打印一个自动生成的访问密码（只显示一次），用它在 <http://127.0.0.1:3000> 登录。
也可以用 `PASSWORD=你的密码 node server.js` 自己指定。

## 功能

- **原生工具**：Claude 可以使用 Claude Code 的全部工具（读写文件、执行命令、联网等），工具调用在消息里可展开查看。
- **会话**：聊天记录保存在服务器上，可新建、切换、删除；手机和电脑看到的是同一份。
- **模型**：右上角切换，每个对话各自记住。
- **停止生成**、**编辑历史消息**（之后的上下文被丢弃并重新生成）、**重新生成**最后一条回复。
- **断线续上**：生成在服务器端进行，手机锁屏或刷新页面后会自动接回。
- **头像**：点击任意一方头像上传或更换。
- **PWA**：可添加到主屏幕；侧栏底部可上传自定义 App 图标。

## 手机远程访问

服务默认只监听本机。要从手机访问，推荐用带 HTTPS 的方式，PWA 安装（尤其 Android）和密码安全都依赖它：

- **Tailscale**（推荐）：电脑和手机装好 Tailscale 后，在电脑上运行 `tailscale serve 3000`，手机打开它给出的 `https://…ts.net` 地址。
- **Cloudflare Tunnel 等反向代理**：把域名指到 `http://127.0.0.1:3000`。
- **自带证书**：`HOST=0.0.0.0 TLS_CERT=cert.pem TLS_KEY=key.pem node server.js`。
- **仅局域网、不加密**：`HOST=0.0.0.0 node server.js`，手机访问 `http://电脑IP:3000`。密码会明文传输，只适合可信网络。

打开后用浏览器的“添加到主屏幕”安装。更换 App 图标后，需要删除主屏幕上的旧图标重新添加。

## 配置（环境变量）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | 监听地址 |
| `PASSWORD` | 自动生成 | 访问密码；修改后所有已登录设备需重新登录 |
| `WORKDIR` | `data/workspace` | Claude 的工具所在的工作目录。改动后旧对话无法续聊 |
| `PERMISSION_MODE` | `bypassPermissions` | 传给 CLI 的权限模式，见下方安全说明 |
| `MODELS` | `default,fable,opus,sonnet,haiku` | 模型下拉框的选项，逗号分隔，可填别名或完整模型名 |
| `APP_NAME` | `Claude` | 页面标题和主屏幕上的名称 |
| `TLS_CERT` / `TLS_KEY` | 无 | PEM 证书和私钥路径，提供后以 HTTPS 服务 |
| `DATA_DIR` | `data` | 聊天记录、头像、图标、密码哈希的存放目录 |
| `CLAUDE_BIN` | `claude` | CLI 路径 |

## 安全说明

- 网页上没有逐条批准工具调用的界面，所以默认权限模式是 `bypassPermissions`：**Claude 执行命令、改文件都不会询问**。
  能登录这个页面的人，等于能以运行服务的系统用户身份操作这台机器。请使用强密码，并优先走 HTTPS。
- 想收紧可设 `PERMISSION_MODE=acceptEdits`（只自动允许改文件，执行命令等会被拒绝）或 `plan`（只读）。
- 以 root 运行时 CLI 可能会拒绝 `bypassPermissions`，建议用普通用户运行。
- 登录连续输错 5 次会锁定该来源 5 分钟。
- 编辑历史消息只回滚对话上下文，不会撤销 Claude 之前对文件做过的修改。
- 删除对话只删除本应用里的记录，CLI 自己的会话文件（`~/.claude/projects/`）不会被删除。

## 结构

- `server.js`：HTTP 服务、认证、对话存储、调用 CLI（每轮 `claude -p --resume`，编辑时用 `--resume-session-at` 分叉）。
- `public/`：前端。`vendor/` 里内置了 marked 和 DOMPurify 用于 Markdown 渲染。
- `data/`：运行时数据，不进版本库。
