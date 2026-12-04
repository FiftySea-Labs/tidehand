<p align="right">
  <a href="CONTRIBUTING.md">English</a> · <strong>简体中文</strong>
</p>

# 参与 TideHand 贡献指南

感谢你参与改进 TideHand！范围清晰、验证充分、评审记录透明的 Pull Request 最容易被快速审阅并合入。

## 哪些改动可以直接提 PR

### 无需先开 Issue，可直接提交 PR

- 带复现测试或清晰手工验证的 Bug 修复。
- 不改变既有产品行为的细节体验优化与代码清理。
- 文档完善与中英双语翻译。
- 新增模型供应商预设、MCP 预设或自托管部署指南。

### 请先开 Feature Request Issue（获维护者打上 `approved` 标签后再开发）

- 大型新特性或明显的界面/交互重构。
- SQLite 表结构/迁移、端到端加密远程协议契约、安全与权限边界改动。
- 新增重型依赖、移动端原生模块，或修改 CI / 发布工作流。

提交前请先搜索已有的 [Issues](https://github.com/FiftySea-Labs/tidehand/issues) 和 [Discussions](https://github.com/FiftySea-Labs/tidehand/discussions)。如发现安全漏洞，**切勿**公开发布 Issue，请按 [SECURITY.zh.md](SECURITY.zh.md) 私下报告。

## 本地开发环境与校验

环境要求：**Node.js 24+** 与 **pnpm 10**（版本锁定在 `package.json` 的 `packageManager` 中）。

```sh
git clone https://github.com/FiftySea-Labs/tidehand.git
cd tidehand
pnpm install --frozen-lockfile
pnpm check
```

TideHand 使用 **Biome**（`biome.json`）作为唯一的格式化与静态检查工具，请勿引入 Prettier 或 ESLint。

常用校验命令：

| 命令                          | 作用                                                                               |
| ----------------------------- | ---------------------------------------------------------------------------------- |
| `pnpm lint`                   | 运行 `biome check .`（格式、Lint 与循环依赖检查）                                  |
| `pnpm format`                 | 使用 Biome 格式化代码（`biome format --write .`）                                  |
| `pnpm typecheck`              | 运行 TypeScript 类型检查（`tsc --noEmit`）                                         |
| `pnpm check:theme`            | 校验语义化 CSS 主题令牌（禁止业务样式硬编码色值）                                  |
| `pnpm check:assets`           | 校验 `design/` 品牌母版哈希与受控图片目录                                          |
| `pnpm test`                   | 运行桌面端、共享层与子包单元测试                                                   |
| `pnpm check`                  | 一键执行全部标准检查（`lint`、`typecheck`、`check:theme`、`check:assets`、`test`） |
| `pnpm --dir apps/mobile test` | 运行移动端单元测试（改动 `apps/mobile/**` 或 `packages/remote-*` 时必跑）          |

若改动 `services/push-cf` 或 `services/relay-cf`，请同步运行 `pnpm --dir services/<name> typecheck && pnpm --dir services/<name> test`。

## Pull Request 规范

1. **从最新 `main` 拉出短生命周期分支**，每个 PR 聚焦解决一个明确问题。
2. **PR 标题（Conventional Commits）**：格式为 `<type>(<scope>): <简短描述>`（scope 可选），允许类型：`feat`、`fix`、`refactor`、`perf`、`docs`、`test`、`build`、`ci`、`chore`、`revert`。仓库采用 **Squash and merge**，PR 标题即为合入 `main` 的最终提交说明。
3. **认真填写 PR 模板**：说明改动摘要、关联 Issue（`Closes #123`）、实际执行的验证命令与结果、风险与兼容性勾选；涉及界面改动请附 Light / Dark 截图。
4. **严禁提交敏感信息**：禁止提交密钥、Token、`.env`、个人本机路径、`out/`/`dist/` 构建产物或真实用户数据库。
5. **同步更新公开文档**：行为或配置变化时，如涉及双语文档，请同步更新对应英文版与中文版（`*.md` 与 `*.zh.md`）。

## 提交前 AI 代码评审（AI CR）—— 强烈推荐

对于外部 PR（特别是中大型改动或由 AI 辅助编写的代码），强烈建议在提交 PR 前先对照 [REVIEW.zh.md](REVIEW.zh.md) 与 [AGENTS.md](../AGENTS.md) 执行一次独立的 **AI Code Review**，并在 PR 模板的 **AI Code Review (AI CR)** 栏如实附上结构化结果：

- **Model & Tool（使用模型与工具）**：写明具体模型与运行方式（如 `Claude Opus 4.6 (Claude Code)`、`GPT-5.4 (Codex CLI)`、`Gemini` 或 `N/A（纯人工审阅）`）。
- **CR Scope（评审范围）**：写明审阅的 diff/commit 范围及重点检查模块。
- **CR Process（评审流程）**：说明执行方式（如是否读取 `docs/REVIEW.md` 与 `AGENTS.md`、是否换独立会话或跨模型交叉审阅、修改后是否复审）。
- **Findings & Resolution（评审结论与处理）**：汇总 P0/P1/P2 发现项及修复状态或未采纳理由；严禁粘贴含密钥或私人路径的原始会话日志。

> **说明**：前置 AI CR 用于提升初次提交质量与评审效率，**不能替代**自动化 CI 门禁与维护者人工审阅。纯错字或极小文档改动填写 `N/A` 即可。

## 发布频道与版本标签规范

TideHand 对三类交付物采用语义化版本（SemVer）：

- **桌面端**：`vX.Y.Z`（`stable` 稳定版）与 `vX.Y.Z-beta.N`（`beta` 预发布版），附带签名公证产物与 `SHA256SUMS`。
- **移动端**：`mobile-vX.Y.Z` 用于原生冷更新；JS 热更新强制离线 RSA-SHA256 签名验证。
- **自建中继**：`relay-vX.Y.Z`，推送多架构 Docker 镜像（`tidehand/tidehand-relay`）。

GitHub Release Notes 由 `.github/release.yml` 按 PR 标签自动分类生成。完整的人工触发发布步骤与各端 GitHub Release 产物清单见[发布与版本维护手册](RELEASING.zh.md)。

## 贡献授权说明

TideHand 采用 [Apache License 2.0](../LICENSE) 开源协议（署名声明见 [NOTICE](../NOTICE)）。依据 Apache-2.0 第 5 条，你主动提交至本仓库的任何贡献均默认按 Apache-2.0 协议授权，**无需额外签署 CLA**。

参与社区讨论与协作时请遵守 [社区行为准则](CODE_OF_CONDUCT.zh.md)。
