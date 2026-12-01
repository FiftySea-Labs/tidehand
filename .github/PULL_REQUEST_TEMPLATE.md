<!--
PR Title format (Conventional Commits): <type>(<scope>): <short description>
Allowed types: feat / fix / refactor / perf / docs / test / build / ci / chore / revert
Example: fix(remote): handle relay reconnect backoff cleanly
-->

## Summary / 变更摘要

<!-- Explain what changed, why it is needed, and link any related issue (e.g. Closes #123). -->

- Related issue / 关联 Issue:

## Type of Change / 变更类型

- [ ] `feat` — New feature / 新功能 (major features require an `approved` issue first)
- [ ] `fix` — Bug fix / 缺陷修复
- [ ] `refactor` / `perf` — Refactoring or performance / 重构或性能优化
- [ ] `docs` / `test` / `chore` / `ci` — Documentation, tests, or engineering maintenance / 文档、测试或工程维护

## Verification / 验证记录

<!-- List the exact commands you ran and their outcomes (e.g., `pnpm check`, `pnpm --dir apps/mobile test`). -->

```text
pnpm check
Result:
```

- Manual verification / 手工验证:
- Screenshots (Light & Dark, if UI changed) / 界面截图（涉及 UI 时附浅/深色截图，不涉及写 N/A）:

## AI Code Review (AI CR) / AI 代码评审（外部 PR 强烈推荐）

<!--
For non-trivial or AI-assisted PRs, we strongly recommend running an independent AI Code Review
against docs/REVIEW.md and AGENTS.md before submitting (see docs/REVIEW.md §4 / docs/REVIEW.zh.md §4).
Small doc/typo PRs may write N/A. Never paste raw transcripts containing secrets or local paths.
-->

- **Model & Tool / 使用模型与工具**: <!-- e.g. Claude Opus 4.6 (Claude Code) / GPT-5.4 (Codex CLI) / N/A (human-only) -->
- **CR Scope / 评审范围**: <!-- e.g. git diff origin/main...HEAD covering src/main/remote/* -->
- **CR Process / 评审流程**: <!-- e.g. Independent session against AGENTS.md & docs/REVIEW.md; re-reviewed after fixes -->
- **Findings & Resolution / 评审结论与处理**: <!-- Summarize P0/P1/P2 findings & fixes, or "No P0/P1 findings" -->

## Risk & Compatibility / 风险与兼容性

- [ ] No known risk / 无已知风险
- [ ] SQLite schema / migration / 数据库结构或迁移
- [ ] Remote E2EE protocol / RPC contract / 远程协议或 RPC 契约
- [ ] Security, permissions, sandbox, or redaction / 安全、权限、沙箱或脱敏边界
- [ ] Mobile native module / fingerprint / OTA / 移动端原生模块或热更新边界
- [ ] Cross-platform / packaging / signing / 跨平台或打包签名

- Impact & rollback plan (required if any risk box above is checked) / 影响范围与回滚方案:

## Pre-Submit Checklist / 提交前自检

- [ ] Reviewed full diff and verified no credentials, tokens, `.env`, or personal paths are included / 已通读完整 diff，无密钥或隐私信息
- [ ] Local `pnpm check` passes with zero errors / 本地 `pnpm check` 通过
- [ ] Updated relevant public docs (`*.md` and `*.zh.md` where applicable) / 已同步更新受影响的公开文档
- [ ] Contribution is submitted under Apache-2.0 (see [docs/CONTRIBUTING.md](../docs/CONTRIBUTING.md)) / 确认按 Apache-2.0 协议提交贡献
