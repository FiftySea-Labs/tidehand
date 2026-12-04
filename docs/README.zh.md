<p align="right">
  <a href="../README.md">English</a> · <strong>简体中文</strong>
</p>

# 搭把手（TideHand）

一个本地优先的 macOS 工作区，用于 BOT 对话、可复用 Flow 编排与定时调度，并提供配对移动端与端到端加密远程中继能力。所有工作区数据保存在你的 Mac 本机，并直接连接你自行选择的 AI 模型与供应商。

## 本地运行

需要 Node.js 24 及以上版本和 pnpm 10。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

在 **设置 → 模型与供应商** 中选择模型服务，通过本机已有 Codex 登录态、浏览器 OAuth 登录、API Key 或兼容的本地模型服务接入。macOS 安装包内置 Codex 与 Pi 运行时；对于 API 或本地服务可自动拉取模型列表或手工添加模型 ID，并在智能路由中配置默认模型与回退策略。API Key 统一保存在 macOS 受保护钥匙串中。

常用开发与校验命令：

- `pnpm dev:web`：启动浏览器设计预览
- `pnpm check`：一键运行全部本地门禁（`lint`、`typecheck`、`check:theme`、`check:assets`、`test`）
- `pnpm package`：在 `dist/` 生成本地签名桌面包
- 品牌图标、启动图与安装包母版统一维护在 [design/](../design/README.md)（修改后运行 `pnpm sync:assets` 同步派生资产）

桌面端冒烟测试会基于打包产物与全新隔离数据目录运行：

```sh
node tests/desktop-smoke.mjs
node tests/provider-desktop-smoke.mjs
```

## 开源与自建中继边界

TideHand 全部代码（桌面宿主、移动端应用、端到端加密远程协议与中继服务）基于 [Apache-2.0 协议](../LICENSE) 完整开源（依据第 4(d) 条的署名声明详见 [NOTICE](../NOTICE)）：

- **自建零知识中继**：可通过 Docker（`packages/remote-relay`）或 Cloudflare Workers（`services/relay-cf`）自行部署中继，并直接接入官方桌面端与移动端。详见[自建中继指南](self-hosted-relay.md)。
- **官方构建完整性**：官方桌面与移动安装包强制系统代码签名与离线 RSA-SHA256 热更新验签；自建中继仅转发端到端加密密文，无法下发未签名更新。
- **零官方流量模式**：在 **设置 → 远程与移动端** 中选择 **自定义中继** 且关闭加密盲推送（或选择 **仅局域网**），即可保证零请求发往 `*.tidehand.app`。

## 社区与参与贡献

- [贡献指南](CONTRIBUTING.zh.md)（[English](CONTRIBUTING.md)）
- [发布与版本维护手册](RELEASING.zh.md)（[English](RELEASING.md)）
- [代码评审标准与 AI CR 指引](REVIEW.zh.md)（[English](REVIEW.md)）
- [安全漏洞报告规范](SECURITY.zh.md)（[English](SECURITY.md)）
- [社区行为准则](CODE_OF_CONDUCT.zh.md)（[English](CODE_OF_CONDUCT.md)）
