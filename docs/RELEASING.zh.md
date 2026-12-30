<p align="right">
  <a href="RELEASING.md">English</a> · <strong>简体中文</strong>
</p>

# 发布与版本维护手册

TideHand 全部发布与线上部署均采用**人工点击触发**机制（在 GitHub Actions 点击 **Run workflow** 或显式推送发布 Tag）。向 `main` 合并 PR 仅运行 CI 校验，**绝不会**静默发布安装包、移动端构建、OTA、Docker 镜像或 Cloudflare Workers。

## 1. 各端版本号唯一真相源

| 交付物                 | 版本文件                                                                                                       | Tag 约定                              | 是否设为 GitHub `Latest`        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------- |
| **桌面端**             | `package.json`（`version`）                                                                                    | `vX.Y.Z` / `vX.Y.Z-beta.N`            | 仅桌面稳定版 `vX.Y.Z` 为 `true` |
| **移动端**             | `apps/mobile/package.json`、`apps/mobile/app.config.ts`（`version`、`ios.buildNumber`、`android.versionCode`） | `mobile-vX.Y.Z`                       | `false`                         |
| **移动端 OTA**         | 读取 `apps/mobile/package.json` 和原生运行时指纹                                                               | `mobile-ota-<channel>-vX.Y.Z-<短SHA>` | `false`                         |
| **自建中继**           | `packages/remote-relay/package.json`（`version`）                                                              | `relay-vX.Y.Z`                        | `false`                         |
| **Cloudflare Workers** | 从 `main` 直接按环境部署（`relay-cf`、`push-cf`、`mobile-updates-worker`）                                     | 无                                    | 无                              |

## 2. 第一步：一键备版（不触发发布）

准备发版前，在 GitHub Actions 运行 **Prepare Release**（`.github/workflows/prepare-release.yml`），也可在本地执行 `node scripts/prepare-release.mjs`：

1. 打开 **Actions → Prepare Release → Run workflow**。
2. 选择 `target`（`desktop` / `mobile` / `relay` / `all`）与 `bump`（`patch` / `minor` / `major` / `beta` / `custom`）。
3. 工作流会自动更新对应版本文件（包含 `mobile` 时自动将 `ios.buildNumber` 与 `android.versionCode` 各 +1），运行 `lint` / `typecheck` / `check:assets`，并自动创建一个 `chore(release): prepare <target> v<version>` PR 到 `main`。
4. 待 `CI` 全绿后审批并 Squash 合入该 PR；**合并本身不会自动触发任何发布**。

## 3. 第二步：手动点击发布并上传 GitHub Release

所有手动点击触发的 Release 默认开启 **`draft: true`**，会先生成草稿 Release 供维护者核对产物清单与自动分类日志（`.github/release.yml`），确认无误后再点 **Publish release**。

### 桌面端（`Desktop Release` — `.github/workflows/release.yml`）

- **触发方式**：在 **Actions → Desktop Release → Run workflow** 手动启动（默认 `draft: true`；勾选 `dry_run: true` 可仅做构建与 Gate F 校验），或推送 `vX.Y.Z` / `vX.Y.Z-beta.N` Tag。
- **上传至 GitHub Release 的产物**：
  - macOS（`arm64` + `x64`）：`.dmg`、`.zip`、`.zip.blockmap`、合并后的双架构 `latest-mac.yml`（预发布为 `beta-mac.yml`）
  - Windows（`x64`）：`.exe`、`.exe.blockmap`、`latest.yml`
  - Linux（`x64` + `arm64`）：`.AppImage`、`latest-linux.yml`、`latest-linux-arm64.yml`
  - 校验和：`SHA256SUMS.txt`

### 移动端冷包（`Mobile Release (Android & iOS)` — `.github/workflows/release-mobile.yml`）

- **触发方式**：在 **Actions → Mobile Release (Android & iOS) → Run workflow** 选择 `platform`（`both` / `android` / `ios`）一键触发。
- **Android 上传至 `mobile-vX.Y.Z` 的产物**：
  - `preview`：已签名 `tidehand-mobile-<version>-android-preview.apk` + `.sha256`（启用 v1 + v2 + v3 全签名并经 `scripts/android-apk-release.ts` 校验，连接 staging OTA/Telemetry，含应用内 APK 自更新权限）
  - `production-apk`：已签名 `tidehand-mobile-<version>-android-production-apk.apk` + `.sha256`（仅限 Android 端对外直装的线上正式 APK，启用 v1 + v2 + v3 全签名并经校验，连接线上 production OTA/Telemetry 并保留应用内自更新权限；不可用于 iOS 或 Google Play 提交）
  - `production`：`tidehand-mobile-<version>-android-production.aab` + `.sha256`（Google Play 正式 App Bundle，不含 `REQUEST_INSTALL_PACKAGES` 权限；勾选 `submit_stores: true` 可同步提交 Google Play 内测轨道）
  - **应用内更新发现（`/policy.json`）**：在 GitHub Releases 发布非草稿 `mobile-vX.Y.Z` 并附带 `.apk`（及可选 `.apk.sha256`）后，`mobile-updates-worker`（`ota.tidehand.app/policy.json` 与 `ota-staging.tidehand.app/policy.json`）会在 5 分钟边缘缓存窗口内自动同步最新 Android 版本号与校验摘要；如需设置 `minimumVersion` 强更、锁版本或补充 `storeUrl` / `notes`，可在 R2 中上传静态 `policy.json` 进行覆写。
- **iOS 上传至 `mobile-vX.Y.Z` 的产物**：
  - 始终上传纯净**未签名 IPA**（`tidehand-mobile-<version>-ios-<profile>-unsigned.ipa` + `.sha256`），不含任何 Apple 证书或描述文件：
    - `ios_build_mode: unsigned-ipa`（默认）：直接通过 Xcode `CODE_SIGNING_ALLOWED=NO` 构建并打包，无需 Apple 签名证书（`preview` 与 `production` 均可用）。
    - `ios_build_mode: signed-eas`：执行 EAS 签名构建并自动剥离副本中的 `_CodeSignature` 与 `embedded.mobileprovision` 后上传至 GitHub Release。**发 TestFlight / App Store（`submit_stores: true`）必须选择 `profile: production`**（`preview` 对应 Apple Ad Hoc 设备直装分发，无法上传 TestFlight）。

### 移动端 OTA（`Mobile OTA Release` — `.github/workflows/mobile-ota.yml`）

- **触发方式**：在 **Actions → Mobile OTA Release → Run workflow** 选择 `action`（`publish` / `rollout` / `rollback` / `status`）。
- Android 生产通道的 `runtime_version` 留空时，工作流从同版本已公开的 `mobile-v<版本号>` 下载并校验正式包，读取包内指纹。`android_variant=all` 默认覆盖双包，也可单选 `production-apk` 或 `production-aab`。发布时最多等待所选包和校验文件 40 分钟，其他操作立即检查。
- 缺包或校验失败时自动流程停止。原生输入与发布标签存在差异时自动发布也会停止。请检查原生构建摘要，原生变更需重新发包。使用自定义原生标签或已人工核实兼容性的包时，可指定 `runtime_version`，用 `extra_runtime_versions` 追加已验证的指纹。iOS 和 Android 预览通道继续按源码计算默认指纹。
- 执行 `publish` 时，除签名发布至 Cloudflare R2 外，还会自动将 OTA 导出包与元数据打包为 `tidehand-mobile-ota-<channel>-<platform>-<指纹前12位>-<短SHA>.tar.gz` + `.sha256` 上传至 GitHub Release。

### 自建中继（`Publish Relay Docker Image` — `.github/workflows/publish-relay-docker.yml`）

- **触发方式**：在 **Actions → Publish Relay Docker Image → Run workflow** 手动启动，或推送 `relay-vX.Y.Z` / `vX.Y.Z` Tag（PR 仅跑单测与容器冒烟，不发布）。
- 通过单测与非 root 容器 `/healthz` 冒烟校验后：
  - `push: true` 时向 Docker Hub 推送 `linux/amd64` + `linux/arm64` 多架构镜像；
  - `publish_github_release: true` 时打包独立部署归档 `tidehand-relay-<version>-bundle.tar.gz`（含 `dist/relay.mjs`、`LICENSE`、`NOTICE`、`docker-compose.yml`、`.env.example`、`Caddyfile`、`README.md` 与 `self-hosted-relay.md`）+ `.sha256` 上传至 GitHub Release `relay-v<version>`。

### Cloudflare Workers（`Deploy Cloudflare Workers` — `.github/workflows/deploy-remote-workers.yml`）

- **触发方式**：在 Actions 手动运行 **Deploy Cloudflare Workers**（选择 `service: all | relay-cf | push-cf | mobile-updates-worker`，先 `staging` 后 `production`），支持 `dry_run: true` 先做预演。

## 4. 回滚与应急处理

- **桌面端**：草稿状态直接删除或修正重跑；已公开发布的版本建议通过补丁版本 `vX.Y.(Z+1)` 向前修复，保证 `electron-updater` 平滑升级。
- **移动端 OTA**：在 **Mobile OTA Release** 选择 `action: rollback` 立即下发带签名的 `rollBackToEmbedded` 回滚指令。
- **自建中继**：将容器镜像回退到上一个不可变版本标签（如 `:0.1.0` 或 `:sha-<commit>`）。
