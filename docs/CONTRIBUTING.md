<p align="right">
  <strong>English</strong> · <a href="CONTRIBUTING.zh.md">简体中文</a>
</p>

# Contributing to TideHand

Thank you for helping improve TideHand. Pull requests with focused scope, clear verification, and transparent review notes are the easiest to review and merge.

## What You Can Send

### Open a PR directly (no prior issue required)

- Bug fixes with a reproducible test or clear manual verification.
- Small UX/UI refinements and cleanups that preserve existing behavior.
- Documentation improvements and translations.
- New model provider presets, MCP presets, or self-hosted deployment guides.

### Open a Feature Request issue first (wait for maintainer `approved` label)

- Major new features or significant workflow/UI redesigns.
- Changes to SQLite schemas, storage migrations, E2EE remote protocol contracts, or security/permission boundaries.
- Adding heavy dependencies, native mobile modules, or modifying CI/release workflows.

Please search existing [Issues](https://github.com/FiftySea-Labs/tidehand/issues) and [Discussions](https://github.com/FiftySea-Labs/tidehand/discussions) before opening a new topic. For security vulnerabilities, **never** open a public issue — follow [SECURITY.md](SECURITY.md).

## Development Setup & Local Checks

Requirements: **Node.js 24+** and **pnpm 10** (pinned via `packageManager` in `package.json`).

```sh
git clone https://github.com/FiftySea-Labs/tidehand.git
cd tidehand
pnpm install --frozen-lockfile
pnpm check
```

TideHand uses **Biome** (`biome.json`) as the single linter and formatter — do not introduce Prettier or ESLint alongside it.

Key commands:

| Command                       | Purpose                                                                                |
| ----------------------------- | -------------------------------------------------------------------------------------- |
| `pnpm lint`                   | Run `biome check .` (formatting, lint, and import-cycle checks)                        |
| `pnpm format`                 | Format modified files with Biome (`biome format --write .`)                            |
| `pnpm typecheck`              | Run TypeScript type checking (`tsc --noEmit`)                                          |
| `pnpm check:theme`            | Verify semantic CSS theme token discipline (zero raw color literals)                   |
| `pnpm check:assets`           | Verify `design/` brand master hashes and sanctioned media paths                        |
| `pnpm test`                   | Run desktop, shared, and package unit tests                                            |
| `pnpm check`                  | Run all standard checks (`lint`, `typecheck`, `check:theme`, `check:assets`, `test`)   |
| `pnpm --dir apps/mobile test` | Run mobile unit tests (required when touching `apps/mobile/**` or `packages/remote-*`) |

If you edit `services/push-cf` or `services/relay-cf`, run `pnpm --dir services/<name> typecheck && pnpm --dir services/<name> test`.

## Pull Request Standards

1. **Branch from `main`** and keep each PR focused on one clear goal.
2. **PR Title (Conventional Commits)**: Use `<type>(<scope>): <short description>` (optional scope). Allowed types: `feat`, `fix`, `refactor`, `perf`, `docs`, `test`, `build`, `ci`, `chore`, `revert`. TideHand uses **Squash and merge**, so the PR title becomes the commit message on `main`.
3. **Complete the PR template**: Fill in summary, linked issue (`Closes #123`), exact verification commands and outcomes, risk/compatibility checklist, and Light/Dark screenshots for visual changes.
4. **Never commit sensitive data**: Do not commit credentials, tokens, `.env` files, personal file paths, generated `out/`/`dist/`, or real user databases.
5. **Sync public docs**: When behavior or configuration changes, update both English and Chinese public docs (`*.md` and `*.zh.md`) where applicable.

## Pre-Submit AI Code Review (AI CR) — Strongly Recommended

For external PRs (especially non-trivial changes or AI-assisted code), we strongly recommend running an independent **AI Code Review** against [REVIEW.md](REVIEW.md) and [AGENTS.md](../AGENTS.md) before opening the PR, and attaching a brief structured summary in the PR template's **AI Code Review (AI CR)** section:

- **Model & Tool**: State the exact model and runner used (e.g., `Claude Opus 4.6 (Claude Code)`, `GPT-5.4 (Codex CLI)`, `Gemini`, or `N/A (human-only review)`).
- **CR Scope**: State which diff/commits and subsystems were reviewed.
- **CR Process**: Note how the review was conducted (e.g., fresh session or cross-model review against `docs/REVIEW.md` and `AGENTS.md`, and whether fixes were re-reviewed).
- **Findings & Resolution**: Summarize P0/P1/P2 findings and how each was fixed or why it was declined. Never paste raw transcripts containing secrets or local paths.

> **Note**: Pre-submit AI CR is a high-signal quality check — it does **not** replace automated CI gates or maintainer review. Pure typo or small documentation PRs may enter `N/A`.

## Release Channels & Tagging

TideHand follows Semantic Versioning across its three release streams:

- **Desktop**: `vX.Y.Z` (`stable`) and `vX.Y.Z-beta.N` (`beta`), with signed/notarized macOS installers and `SHA256SUMS`.
- **Mobile**: `mobile-vX.Y.Z` for native cold builds; OTA JS updates are offline RSA-SHA256 signed.
- **Self-hosted Relay**: `relay-vX.Y.Z`, published as multi-arch Docker images (`tidehand/tidehand-relay`).

Release notes are generated automatically from categorized PR labels via `.github/release.yml`. See the [Release & Versioning Guide](RELEASING.md) for full human-triggered release workflows and GitHub Release artifacts.

## Licensing of Contributions

TideHand is licensed under the [Apache License 2.0](../LICENSE) (with attribution notices in [NOTICE](../NOTICE)). Under Section 5 of the Apache License 2.0, any contribution you intentionally submit for inclusion in TideHand is accepted under the Apache-2.0 license terms — no separate CLA is required.

Please follow the [Code of Conduct](CODE_OF_CONDUCT.md) in all community interactions.
