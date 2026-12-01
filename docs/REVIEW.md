<p align="right">
  <strong>English</strong> · <a href="REVIEW.zh.md">简体中文</a>
</p>

# Code Review Rubric & AI CR Guide

This document defines how pull requests in TideHand are reviewed — by maintainers, human reviewers, and pre-submit AI code reviewers.

## 1. Severity Levels

| Level               | Meaning                                                                                                                                                                     | Merge Decision        |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| **P0 (Blocker)**    | Security vulnerability, secret/data leak, crash, data corruption, broken upgrade/migration path, E2EE or permission boundary bypass, broken cross-platform/signing contract | Must fix before merge |
| **P1 (Required)**   | Clear functional bug, unhandled error/edge case, missing test for changed behavior, violation of `AGENTS.md` design/token rules, broken backwards compatibility             | Must fix in this PR   |
| **P2 (Suggestion)** | Optional readability, naming, or minor refactor preference                                                                                                                  | Non-blocking          |

## 2. Do Not Duplicate Automated CI Gates

The following checks are enforced deterministically by `.github/workflows/ci.yml` and `pnpm check` — reviewers should focus on design, correctness, and safety rather than repeating them:

- Biome formatting, unused imports, and static lint rules (`pnpm lint`)
- TypeScript compilation (`pnpm typecheck`)
- Semantic CSS token compliance (`pnpm check:theme`)
- Brand asset manifest hashes & media directory guards (`pnpm check:assets`)
- Unit tests across Desktop, Packages, Mobile, and Workers

## 3. High-Priority Review Checklist

1. **Security & Privacy**: No hardcoded tokens/keys/personal paths; SSRF, sandbox, shell-guard, approval, and diagnostic redaction invariants remain intact.
2. **Data & Migrations**: SQLite schema changes are idempotent, transactional, and backwards-compatible with existing user workspaces.
3. **Protocol & Multi-Client Parity**: Remote E2EE protocol and RPC changes remain compatible across Desktop host, Mobile client, and Relay (`packages/remote-protocol`).
4. **UI & Design Discipline**: Follows `AGENTS.md` (semantic CSS tokens only, 4px spacing grid, minimalist hierarchy, EN/ZH parity, no visual obstruction).
5. **Test Value**: Behavior changes and bug fixes include focused, deterministic tests covering failure modes rather than brittle implementation mocks.

## 4. Running a Pre-Submit AI Code Review (For External Contributors)

Before opening a non-trivial PR, we strongly recommend running an independent AI review (ideally in a fresh session or with a different model than the one used to write the code) and summarizing the result in the PR template's **AI Code Review (AI CR)** section.

Minimal reusable review prompt:

```text
Read AGENTS.md and docs/REVIEW.md first.
Review the diff between origin/main and HEAD (`git diff origin/main...HEAD`).
Focus on P0 and P1 findings across security/privacy, data persistence/migrations,
remote protocol compatibility, error handling, AGENTS.md UI discipline, and test coverage.
Do not repeat checks already covered by `pnpm check`.
Output:
1. Reviewed scope (files/commits)
2. Findings grouped by P0 / P1 / P2 with exact file:line, concrete impact, and fix
3. Overall verdict (Ready / Fix before PR)
```

Then record in your PR description:

- **Model & Tool** used
- **CR Scope** reviewed
- **CR Process** (fresh session / cross-model / re-verified after fixes)
- **Findings & Resolution** (every P0/P1 resolved or justified; never paste raw transcripts with private paths or secrets)
