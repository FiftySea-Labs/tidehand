<p align="center">
  <a href="https://tidehand.app/zh/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="../design/brand/tidehand-lockup-zh-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="../design/brand/tidehand-lockup-zh-light.svg" />
      <img src="../design/brand/tidehand-lockup-zh-light.svg" width="220" alt="搭把手 TideHand" />
    </picture>
  </a>
</p>

<h3 align="center">与 BOT 对话，在文件夹项目中沉淀，用可视化 Flow 自动化。<br />一切尽在你的本机。</h3>

<p align="center">
  <a href="../README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-E35A42?style=flat-square" alt="Apache-2.0 协议" /></a>
  <a href="https://github.com/FiftySea-Labs/tidehand/releases/latest"><img src="https://img.shields.io/github/v/release/FiftySea-Labs/tidehand?style=flat-square&color=2E6F40&label=release" alt="最新版本" /></a>
  <img src="https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux%20%C2%B7%20iOS%20%C2%B7%20Android-1C1B1A?style=flat-square" alt="支持平台" />
  <a href="https://tidehand.app/zh/"><img src="https://img.shields.io/badge/website-tidehand.app-57534E?style=flat-square" alt="官方网站" /></a>
</p>

<p align="center">
  <strong><a href="https://tidehand.app/zh/#download">下载安装</a></strong> &nbsp;·&nbsp;
  <a href="https://github.com/FiftySea-Labs/tidehand/releases/latest">GitHub Releases</a> &nbsp;·&nbsp;
  <a href="https://testflight.apple.com/join/YjJfxQmq">iOS / iPadOS TestFlight</a> &nbsp;·&nbsp;
  <a href="self-hosted-relay.md">自建零知识中继</a> &nbsp;·&nbsp;
  <a href="CONTRIBUTING.zh.md">参与贡献</a>
</p>

<br />

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../design/readme/zh-hero-desktop-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="../design/readme/zh-hero-desktop-light.webp" />
    <img src="../design/readme/zh-hero-desktop-light.webp" width="100%" alt="搭把手（TideHand）桌面端 BOT 工作区：编辑式长文排版、可折叠执行步骤、Markdown 表格、本地 KaTeX 公式、记忆引用回执与悬浮命令坞" />
  </picture>
</p>

**搭把手（TideHand）** 是一款沉静、**本地优先、全栈开源（Apache-2.0）** 的 AI 工作台，覆盖 macOS、Windows、Linux、iOS、iPadOS 与 Android。所有对话、本地文件夹项目、记忆与加密凭据都保存在你自己的设备上，并直接连接你自行选择的 AI 模型与订阅服务。

- **三种工作方式，合一而平静。** 与常驻 **BOT** 对话（或按需派生临时**动态子代理**），将任意本地目录绑定为零侵入**文件夹项目（Projects）**，并把稳定做法沉淀为可审计的**可视化 DAG Flow** 与定时巡检。
- **模型自由，拒绝静默超额扣费。** 直接接入 ChatGPT/Codex、Claude Code、DeepSeek、本机 Ollama/LM Studio 或任意 OpenAI/Anthropic/ACP 运行时；内置**配额保留水位（Reserve Floor）**、瞬时 5xx 原地重试、**Pi 步级接力故障转移**与单会话 `/model` 临时切换。
- **跨端协同与聊天软件直连，零云端账号。** 通过 **mDNS 局域网直连**、Tailscale/EasyTier 或 **X25519 + AES-256-GCM 端到端加密中继**连接手机、平板与多台电脑；支持 **iOS 灵动岛与 Android 实时更新**、一台电脑家庭共享（宿主 4 层 ACL），以及**个人微信、飞书、企业微信、钉钉、Telegram、Slack、Discord** 7 大全双工通道。

---

## 核心能力一览

| 能力维度                       | 搭把手已上线能力                                                                                                                                                                                                                                             |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **BOT 与动态子代理**           | 无气泡编辑式阅读排版、可折叠思考/工具步骤轨、宽表格、零外联本地 KaTeX 数学公式与 Mermaid 图表、本机/云端语音朗读、2× 长图分享、平等协作多 BOT 群聊，以及按需派生 1–6 路最小权限临时子代理。                                                                  |
| **文件夹项目（Projects）**     | 零侵入绑定任意本地目录（`.tidehand/` 存轻量清单与单写者共享记忆，活跃 SQLite FTS5 严守宿主机 `dataRoot`）；支持 Obsidian 风格 Markdown 实时预览、YAML 属性编辑、PDF.js 伴读与 `[p.N]` 双向跳转、`immutableDirs` 原件防改写、多场景包与手机/iPad 远程轻编辑。 |
| **可视化 DAG Flow 与定时任务** | 全画布可视化 DAG，支持并行分支、回环迭代、零 Token `conditionExpr` 门禁、人工审批节点、**AI Flow Builder** 侧抽屉（步骤 Diff 与一键版本回滚），以及无更新时零 Token 跳过的 `checkScript` 预检守卫。                                                          |
| **统一收件箱与冷静桌面壳**     | 统一待处理队列（`⌘⇧I`）按紧急度聚合「等你决定 / 需要修复 / 建议与技能自学习 / 未读回复」，支持批量处理与 5 秒 `⌘Z` 撤销；配套顶部暖玻璃状态岛、`⌘⇧Space` 悬浮迷你坞与中英/拼音 `⌘K` 全局检索。                                                               |
| **一体化本地工作台**           | 主窗口右侧**分屏内置浏览器**（持久化 Chromium 配置文件、无缝弹出不断会话、一键接管登录）、独立用户 **PTY 终端**（`⌘\``）、后台开发服务状态胶囊、**A2UI** 交互表单、**MCP Apps** 与可选 macOS **Computer Use**。                                              |
| **模型连接与智能路由**         | 内置 **Codex** 与 **Pi** 运行时，支持 OAuth / API Key / 本地服务自动发现、**最低配额保留水位**、跨源自动故障转移、500K 扩展上下文软上限与纯 SVG 用量配额分析。                                                                                               |
| **Outbound MCP Server**        | 通过本机回环 Streamable HTTP 或零依赖 `tidehand-mcp.mjs` stdio 垫片，将已授权的 BOT、记忆、项目与 Flow 安全暴露给 **Claude Code、Cursor、Codex、Antigravity** 等外部本地 Agent（默认关闭，零 Vault 暴露）。                                                  |
| **移动端、平板与家庭共享**     | 原生 iOS、iPadOS（双栏 + 键盘快捷键）与 Android 客户端：支持**锁屏实时活动**、50 MiB 分块加密图文/视频上传与按需 H.264 转码、**管理员从手机远程更新电脑宿主**、离线 Demo 模式，以及**一台电脑全家共享**（成员专属 BOT、私密会话与独立预算）。                |
| **7 大全双工 IM 通道**         | **个人微信**（设置页内嵌扫码 10 秒直连）、**飞书/Lark**、**企业微信 AI Bot**、**钉钉 Stream**、**Telegram**、**Slack Socket** 与 **Discord Gateway**——免公网 IP，支持双向文件图文与带停止按钮的流式进度卡片。                                                |
| **安全边界与零触碰 Vault**     | 按 BOT 分级设置权限（`询问` / `工作区自动`离线沙箱 / `完全访问`守住零底线保护）；**加密保险库（Vault）**零触碰录入密钥，全模型引擎流式 `[REDACTED]` 脱敏防泄密。                                                                                             |

---

## 产品界面预览

### 文件夹项目（Projects）—— 文件树、文档预览与分屏对话合一

直接绑定本地任意目录（投研资料库、代码仓库或 Obsidian 笔记库），文件不搬家、云盘同步无冲突。通过 `immutableDirs` 硬保护原始研报目录（AI 仅只读并生成旁路 `*.notes.md`），左侧浏览文件与 AI 变更时间线，中间编辑 YAML 属性与 Markdown，右侧直接分屏对话并点击 `[p.N]` 跳转 PDF 原页。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../design/readme/projects-desktop-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="../design/readme/projects-desktop-light.webp" />
    <img src="../design/readme/projects-desktop-light.webp" width="100%" alt="搭把手文件夹项目视图：左侧文件树与 immutableDirs 原件锁定、中间 YAML 属性与 Markdown 预览、右侧分屏对话与 PDF 页码引用" />
  </picture>
</p>

### 可视化 DAG Flow —— 带零 Token 门禁的可审计自动化

把高频做法沉淀为参数化多步骤 DAG，支持并行分支、质量门禁（零 Token `conditionExpr`）、不达标自动补证据回环与发布前人工审批节点。点击右下角 **AI Edit** 可在画布旁用自然语言改流程、查看步骤 Diff 并一键回滚历史版本。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../design/readme/flow-desktop-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="../design/readme/flow-desktop-light.webp" />
    <img src="../design/readme/flow-desktop-light.webp" width="100%" alt="搭把手可视化 DAG Flow 画布：5 节点晨间情报简报，含零 Token 质量门禁、审批分支、回环补证据与右侧检查器" />
  </picture>
</p>

### 统一收件箱（Unified Inbox）—— 审批、技能建议与未读回复一站清零

所有需要你拍板的事项统一收拢到 `⌘⇧I`：高危动作保留逐条语义审批卡（展示完整命令与风险边界），非高危建议（如自动提炼的 Skill 优化）与定时任务未读回复可一键批处理并支持 5 秒 `⌘Z` 撤销。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../design/readme/inbox-desktop-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="../design/readme/inbox-desktop-light.webp" />
    <img src="../design/readme/inbox-desktop-light.webp" width="100%" alt="搭把手统一收件箱：命令行审批卡、自动提炼的技能改进建议与定时任务未读摘要" />
  </picture>
</p>

---

## 系统架构

搭把手将**你的电脑作为私有宿主**。手机、平板与另一台电脑在同一网络下优先通过局域网 `mDNS` 或虚拟局域网（Tailscale/EasyTier）直连；外出时自动无缝切换至端到端加密（`X25519 + Ed25519 + AES-256-GCM`）零知识中继（官方或自建）。

```mermaid
flowchart LR
  subgraph Clients["多端设备与外部入口"]
    D["桌面端 (macOS / Win / Linux)"]
    M["手机与平板 (iOS / iPadOS / Android)"]
    IM["7 大 IM 通道 (个人微信 / 飞书 / 企微 / 钉钉 / Telegram...)"]
    EXT["外部本地 Agent (Claude Code / Cursor / Codex)"]
  end

  subgraph Transport["加密传输层 (零云端账号)"]
    LAN["局域网 mDNS / Tailscale / IPv6 直连"]
    RELAY["零知识 E2EE 中继 (官方或自建)"]
    MCP["本机回环 Outbound MCP (127.0.0.1 + Bearer 鉴权)"]
  end

  subgraph Host["本地搭把手宿主 (你的电脑或 VPS)"]
    CORE["BOT · 动态子代理 · 文件夹项目 · DAG Flow"]
    WORK["分屏浏览器 · PTY 终端 · Skills · MCP Apps"]
    SEC["加密 Vault · 宿主 4 层 ACL · 本地 SQLite + FTS5"]
  end

  MODELS["你自选的模型服务 (Codex / Claude / DeepSeek / Ollama / ACP)"]

  D --> CORE
  M --> LAN --> CORE
  M --> RELAY --> CORE
  IM --> CORE
  EXT --> MCP --> CORE
  CORE --> WORK
  CORE --> SEC
  CORE -->|"直连模型 API / OAuth (零中转加价)"| MODELS
```

---

## 快速开始

### 1. 下载官方预编译包

桌面端内置**首次启动离线示例**，无需先配模型即可体验；移动端内置**离线 Demo 模式**，未配对电脑也可先试玩 BOT、Flow 与审批卡片。

| 平台                      | 下载地址                                                                     | 说明                               |
| ------------------------- | ---------------------------------------------------------------------------- | ---------------------------------- |
| **macOS (Apple Silicon)** | [下载 `.dmg`](https://tidehand.app/download/mac-arm64)                       | Apple 签名与公证（macOS 13+）      |
| **macOS (Intel)**         | [下载 `.dmg`](https://tidehand.app/download/mac-x64)                         | Apple 签名与公证（macOS 13+）      |
| **Windows (x64)**         | [下载 `.exe`](https://tidehand.app/download/win-x64)                         | NSIS 安装包（Windows 10+）         |
| **Linux (x64 / arm64)**   | [GitHub Releases](https://github.com/FiftySea-Labs/tidehand/releases/latest) | `.AppImage` 免安装运行包           |
| **iOS / iPadOS**          | [加入 TestFlight](https://testflight.apple.com/join/YjJfxQmq)                | 支持灵动岛实时活动与 iPad 双栏     |
| **Android**               | [下载 `.apk`](https://tidehand.app/download/android)                         | 官方签名包，支持实时更新（免 GMS） |
| **校验文件**              | [`SHA256SUMS.txt`](https://tidehand.app/download/sha256)                     | 核验安装包完整性                   |

### 2. 从源码运行

需要 **Node.js 24+** 和 **pnpm 10**。

```sh
git clone https://github.com/FiftySea-Labs/tidehand.git
cd tidehand
pnpm install --frozen-lockfile
pnpm dev
```

在 **设置 → 模型与供应商** 中接入本机已有 Codex/Claude 登录态、浏览器 OAuth、API Key 或本地模型服务（Ollama、LM Studio 等）。API Key 统一保存在系统受保护钥匙串中。

---

## 实用场景示例

<details open>
<summary><strong>示例 1：将搭把手的 BOT、项目与 Flow 暴露给 Claude Code / Cursor（Outbound MCP）</strong></summary>

在 **设置 → 远程访问 → Outbound MCP Server** 中开启服务（默认关闭，仅监听 `127.0.0.1`），创建最小权限授权并勾选希望开放的 BOT、项目或 Flow，随后配置到外部本地 Agent（零 Vault 暴露）：

```json
{
  "mcpServers": {
    "tidehand": {
      "command": "node",
      "args": ["/Applications/TideHand.app/Contents/Resources/cli/tidehand-mcp.mjs"],
      "env": {
        "TIDEHAND_MCP_TOKEN": "th_mcp_your_scoped_grant_token"
      }
    }
  }
}
```

授权后外部 Agent 可直接按范围调用 `list_bots`、`ask_bot`、`get_run_status`、`search_bot_memory`、`list_projects`、`search_project`、`list_flows` 与 `run_flow`。

</details>

<details>
<summary><strong>示例 2：编写工作区可复用技能（<code>SKILL.md</code>）</strong></summary>

在工作区 `.agents/skills/<skill-name>/SKILL.md` 放置技能说明（或直接在对话中让 BOT 创建）。搭把手会将其收录为轻量目录索引，仅在需要时通过 `read_skill` 渐进加载，不浪费上下文额度：

```text
---
name: release-audit
description: 发版前自动核验校验和、变更日志与全量回归测试。
---

# Release Audit Checklist

1. 运行 `pnpm check` 并确认 lint、类型检查与单测全部通过。
2. 核对 `dist/` 下的全部构建产物与 `SHA256SUMS.txt` 一致。
3. 输出简洁的中英文发布摘要与风险提示。
```

</details>

<details>
<summary><strong>示例 3：30 秒 Docker 自建零知识端到端加密中继</strong></summary>

`packages/remote-relay` 为单进程零数据库镜像（支持 `linux/amd64` 与 `linux/arm64`）。中继仅转发 `X25519 + AES-256-GCM` 密文，无法读取任何聊天内容或下发未签名更新：

```sh
docker run -d \
  --name tidehand-relay \
  --restart unless-stopped \
  --read-only \
  --security-opt no-new-privileges:true \
  -p 127.0.0.1:8443:8443 \
  -v tidehand-relay-data:/data \
  tidehand/tidehand-relay:latest
```

可配合 Caddy/Nginx 启用 HTTPS，或部署至 Cloudflare Workers（`services/relay-cf`），亦支持免域名裸 IP 自动 TLS（SPKI 固定）。详见 [自建中继指南](self-hosted-relay.md)。

</details>

<details>
<summary><strong>示例 4：在 Linux VPS 上 24/7 运行无头服务端（免 Electron / Xvfb）</strong></summary>

在云服务器或家庭 NAS 上以极低内存常驻运行搭把手引擎，官方手机端与桌面端直接 `wss://` 直连，无需中继：

```sh
cd deploy/server
TIDEHAND_DOMAIN=tidehand.example.com \
TIDEHAND_PUBLIC_URL=https://tidehand.example.com \
TIDEHAND_HOST_NAME="Home Server" \
docker compose --profile caddy up -d --build

# 在终端输出配对二维码并完成 6 位数字双向校验
docker compose exec -it tidehand-server tidehand-server pair
```

详见 [无头服务端自建指南](self-hosted-server.md)。

</details>

---

## 安全、隐私与开源边界

搭把手全部代码（桌面宿主、移动端应用、端到端加密远程协议与中继服务）基于 **[Apache-2.0 协议](../LICENSE)** 完整开源（依据第 4(d) 条的署名声明详见 [NOTICE](../NOTICE)）：

- **三级权限策略与零底线保护**：每个 BOT/Flow 可独立设为 `询问`、`工作区自动`（默认，内置离线沙箱 Shell）或 `完全访问`；即便开启完全访问，系统钥匙串、内部 SQLite 数据库、运行时 OAuth 令牌、项目 `immutableDirs` 原件以及家庭成员/群聊隔离依然受零底线强保护。
- **零触碰加密 Vault 与全引擎脱敏**：密码与 API Key 经专用卡片直接加密落盘、仅在内存注入，绝不在对话框明文流转；全模型引擎在流式输出与持久化阶段自动将已注册密钥、Bearer 令牌与私钥掩码为 `[REDACTED]`。
- **零官方流量模式**：在 **设置 → 远程与移动端** 中选择 **自定义中继** 且关闭加密盲推送（或选择 **仅局域网**），即可保证零请求发往 `*.tidehand.app`。官方安装包强制系统签名与离线 RSA-SHA256 热更新验签。
- **可审计遥测合约**：源码构建默认发送 **0 字节**；官方签名包默认关闭崩溃上报、边缘剥离客户端 IP，并可在设置页实时预览上报载荷。

完整文档：[隐私政策](../PRIVACY.md) · [遥测透明合约](../TELEMETRY.md) · [安全规范](SECURITY.zh.md)

---

## 仓库结构与本地开发

| 目录                       | 说明                                                                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/`                     | Electron 桌面宿主（`main/`）、SolidJS 渲染层（`renderer/`）、无头服务 CLI 与共享领域契约（`shared/`）。                                      |
| `apps/mobile/`             | Expo / React Native 手机与 iPad 客户端（灵动岛、Android 实时更新、原生划词与 E2EE 链路）。                                                   |
| `apps/site/`               | 官方中英文主页（`tidehand.app`，Astro 5 + SolidJS Islands + Cloudflare Workers 下载分发）。                                                  |
| `packages/*`               | 共享子包（`avatar-kit`、`composer-kit`、`i18n`、`remote-protocol`、`remote-client`、`remote-relay`、`telemetry`、`mobile-updates-worker`）。 |
| `services/*`               | Cloudflare Workers 服务（中继 `relay-cf`、盲推送 `push-cf`、边缘遥测 `telemetry-cf`）。                                                      |
| `design/`                  | 双潮搭手（Clasp Tide）品牌源文件、应用图标变体、启动图、安装包视觉与 README 展示图（[design/README.md](../design/README.md)）。              |
| `resources/system-skills/` | 内置系统技能与版本记录（由 `pnpm check:system-skills` 校验）。                                                                               |

### 常用开发与验证命令

```sh
pnpm dev                  # 启动 Electron 桌面端开发模式（带 HMR）
pnpm dev:web              # 启动浏览器渲染预览
pnpm check                # 一键运行 lint、类型检查、主题/资产/多语言/术语/技能门禁与单测
pnpm check:all            # 全仓验证（桌面、移动端、Workers 与生产构建）
pnpm package              # 在 dist/ 生成本地签名桌面包
pnpm sync:assets          # 从 design/ 重新同步全平台派生品牌资产
```

基于打包产物与隔离数据目录运行冒烟测试（支持 `TIDEHAND_PI_EXECUTABLE` 显式覆盖运行时）：

```sh
node tests/desktop-smoke.mjs
node tests/provider-desktop-smoke.mjs
```

---

## 社区与参与贡献

- [贡献指南](CONTRIBUTING.zh.md)（[English](CONTRIBUTING.md)）
- [发布与版本维护手册](RELEASING.zh.md)（[English](RELEASING.md)）
- [代码评审标准与 AI CR 指引](REVIEW.zh.md)（[English](REVIEW.md)）
- [安全漏洞报告规范](SECURITY.zh.md)（[English](SECURITY.md)）
- [社区行为准则](CODE_OF_CONDUCT.zh.md)（[English](CODE_OF_CONDUCT.md)）
