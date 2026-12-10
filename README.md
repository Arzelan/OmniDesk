# OmniDesk 3.0 · 本地优先个人全能 AI 工作台

**OmniDesk** 是一款 **Local-First（本地优先）**、隐私可控、集 **多模态 AI Agent 工作台、本地个人 AI Gateway、MCP Apps & Generative UI、个人第二大脑、声明式工作流引擎、飞书长连接机器人以及个人数字/实物资产管理** 于一体的一站式个人桌面系统。

所有个人认知数据、会话、随手记与资产账单均保存在本地 `data/` 目录（默认已被 `.gitignore` 忽略），基于 **Node.js 22+ 原生 `node:sqlite` (WAL + FTS5)** 与原子 JSON 双轨持久化。

---

## 核心能力全景

### 一、AI Agent 工作台（3.0 核心）
- **多 Agent 编排与像素办公室**：支持自定义小助手灵魂（`SOUL.md` / `USER.md` / `MEMORY.md` 确定性分层装配）、多 Agent 委派（内置环路检测与最大深度拦截）、Detached Run 后台解耦与断线补帧、实时事件驱动的 **像素办公室** 可视化协作。
- **声明式工作流引擎与 Flowchart Studio**：支持 `tool / llm / agent / condition / http / template / notify` 7 种积木、内置 5 位 Cron 定时调度器以及 AI 自然语言对话生成工作流。
- **MCP Host + MCP Apps & Generative UI**：
  - 基于官方 `@modelcontextprotocol/sdk`，原生支持 `stdio` / `Streamable HTTP` / `SSE` 三种传输协议，可一键导入 Claude Desktop / Cursor 格式配置；
  - 支持标准 **MCP Apps (`text/html` / `text/html+mcp` resource)** 与内置 **`render_interactive_widget`** Generative UI 工具（及 Markdown ```` ```omnidesk-ui ```` 代码块），所有交互组件严格运行在 **零同源权限沙盒 `<iframe sandbox="allow-scripts">`** 中。
- **本地代码工作区与三级人工审批网关（Human-in-the-Loop）**：
  - 提供 `ws_list / ws_read / ws_grep / ws_write / ws_edit / ws_exec` 原语，修改前自动快照支持一键回滚；
  - `L0` 只读放行、`L1` 写文件 Diff 审批、`L2` 高危命令与脚本强制人工审批（支持网页端与飞书手机卡片双端审批）。
- **记忆与 Skill 渐进式披露**：双轨记忆（人类可读 Markdown + SQLite FTS5 / 向量语义混合检索 + Rerank），支持自动反思草案与防重融合。

### 二、本地个人 AI Gateway（`/v1/*`）
- 复用 `3456` 端口对外暴露标准 OpenAI 兼容网关：`GET /v1/models`、`POST /v1/chat/completions`（流式 SSE & 非流式）、`POST /v1/embeddings`；
- 自动生成独立本地 Bearer API Key（`sk-omni-...`），支持一键轮换，供 **Cursor / Claude Code / Python SDK / cURL** 直接接入；
- 内置 `auto` / `fast` / `smart` / `coding` 虚拟模型路由 + 主模型 `429/5xx/超时` **自动容错降级链**；
- 实时旁路采集 **TTFT、Token 用量、Prompt Caching 命中与省钱估算、费用账单**，落盘 SQLite `gateway_logs` 并在「🛰️ AI 网关」看板可视化回放 Trace。

### 三、个人第二大脑闭环（Local RAG + Zettelkasten 双链 + Chrome 剪藏）
- 全站知识统一索引：将随手记、网页剪藏与长期记忆/会话纳入 SQLite 混合检索，Agent 可直接调用内置 `brain_search` 工具跨库检索；
- **Zettelkasten 自动双链推荐**：剪藏或记录新笔记时，自动计算中英文关键词与 `#标签` 相关性，实时推荐最相关的历史旧笔记；
- 内置 Manifest V3 **Chrome 浏览器剪藏扩展**（见 [chrome-extension/README.md](chrome-extension/README.md)），一键剪藏网页标题、URL 与选中正文到本地随手记。

### 四、全渠道 IM 网关（飞书长连接机器人）
- 支持飞书官方 WebSocket 长连接（免公网 IP / 免内网穿透）；
- 远程指令：`/memo 内容`（或 `记一下 ...`）存随手记并推荐关联旧笔记、`/search 关键词` 查第二大脑、直接发自然语言由本地 AI 回答；
- **飞书交互式卡片审批**：本地 Agent 触发高危操作审批时自动推送飞书卡片，手机端点击「✅ 同意放行 / ❌ 拒绝执行」实时驱动本地 `approvalGateway`。

### 五、个人数字与实物资产底座（1.0/2.0 全套能力）
- **AI 模型管理与全模态测速工坊**：支持对话、视觉、Embedding、Rerank、生图、TTS、STT、Tools 与统一思考策略控制，内置 API 协议检视器与调用示例库；
- **邮箱联动（IMAP/SMTP）**：支持 163 / QQ / Gmail 等邮箱拉取、AI 摘要、来信转随手记与审批发信；
- **VPN 订阅管理**：Clash YAML / Base64 自动解码与流量余额解析；
- **软件订阅 & 物品高清展台**：周期续费预警、物品折价与日均成本计算、专属待办；
- **随手记（类 Memos）+ 日程提醒 + WebDAV 云端同步 + 陪伴小宠与摸鱼回血角**。

---

## 生产级安全与稳定性设计

- **跨站与本地防线**（[src/core/security.js](src/core/security.js)）：HTTP 入口强制 `Host` 白名单（防 DNS Rebinding）、浏览器写请求同源 `Origin`/`Sec-Fetch-Site`/`Referer` + `Content-Type: application/json` 校验（防 CSRF / 简单 POST RCE）；
- **统一 SSRF 守卫**：搜图、VPN 订阅（含 30x 重定向）、自定义 HTTP 工具、工作流 HTTP 节点严格拦截私网/回环/云元数据 IP；模型代理与 WebDAV 兼容本机 Ollama / 局域网 NAS，但仍死锁拦截云元数据与自身端口；
- **附件 XSS 隔离**：随手记附件与 AI 媒体仅对安全静态预览白名单（PNG/JPEG/WebP/GIF/PDF/音视频）允许 `inline`，HTML/SVG/JS 一律强制 `attachment` + `X-Content-Type-Options: nosniff`；
- **敏感字段加密金库（`scrypt` + `AES-256-GCM`）**：覆盖模型 Key、VPN、软件授权、邮箱密码与 WebDAV 密码；锁定态后端不下发明文；日志支持嵌套对象与 URL/Bearer/API Key 深度脱敏；
- **数据防丢与优雅停机**：JSON 原子写（随机后缀 + Windows `EPERM/EBUSY` 重试 + 损坏自动 `.corrupt` 备份隔离）、SQLite WAL + `busy_timeout = 5000`、`SIGINT`/`SIGTERM` 统一清理 MCP 子进程、定时器、SSE 与 SQLite。

---

## 快速启动

### 环境要求
- **Node.js 22.0+**（使用内置 `node:sqlite` 与原生 `fetch`）

### 安装依赖与启动

```bash
# 1. 安装核心依赖（MCP SDK 与邮件协议库）
npm install

# 2. 可选：如需启用飞书免公网 IP 长连接机器人
npm install @larksuiteoapi/node-sdk

# 3. 启动服务（默认 http://127.0.0.1:3456）
npm start
```

- **Windows 快捷脚本**：双击 `start.bat`（后台静默启动）、`restart.bat`（一键平滑重启）、`stop.bat`（安全停止）、`autostart.bat`（开机静默自启管理）。
- **macOS / Linux**：`./start.sh`、`./restart.sh`、`./stop.sh`、`./autostart.sh`。
- **自定义端口**：`set PORT=8080 && start.bat`（Windows）或 `PORT=8080 ./start.sh`（macOS / Linux）。

---

## 运行自动化测试

```bash
npm test
```

当前测试套件覆盖：多 Agent 编排与 Detached Run、统一思考策略、时间线块渲染、提醒前后台感知、像素办公室仿真、**P0 安全与原子写防丢回归**、**本地 AI Gateway 鉴权/降级/流式记账**、**MCP Apps & Generative UI**、**第二大脑与剪藏双链**、**飞书指令路由与卡片审批**。

---

## 项目目录概览

```text
OmniDesk/
├── server.js                  # HTTP 主服务入口、加密金库与 1.0/2.0/3.0 路由总控
├── src/
│   ├── core/                  # SQLite(db.js)、安全守卫(security.js)、原子持久化(paths.js)、审批网关、事件总线
│   ├── agent/                 # Agent Loop、多 Agent 编排(orchestrator)、Detached Run
│   ├── gateway/               # 本地个人 AI Gateway（/v1/* 路由、容错降级、费用账单）
│   ├── knowledge/             # 个人第二大脑（全站 Local RAG、Zettelkasten 双链、剪藏）
│   ├── channels/              # 全渠道 IM 网关（统一指令路由 + 飞书长连接机器人）
│   ├── mcp/                   # MCP Host & MCP Apps UI 资源解析
│   ├── workflows/             # 3.0 声明式工作流引擎与 Cron 调度
│   ├── memory/ & skills/      # 双轨记忆混合检索 & Skill 渐进式披露
│   ├── tools/                 # 统一工具总线 & 本地工作区沙箱
│   ├── services/              # 抽离的独立领域服务（vpn.js / lifecycle.js）
│   └── routes/                # AI 主路由(ai-router.js)与 3.0 扩展子路由(gateway-brain-channels.js)
├── public/                    # 主工作台(index.html)与 AI 工作台(ai.html + public/ai/*)
├── chrome-extension/          # Manifest V3 Chrome 第二大脑剪藏扩展
├── tests/                     # Node 原生 node:test 自动化回归测试套件
└── data/ & logs/              # 本地隐私数据与滚动脱敏日志（均在 .gitignore 中）
```
