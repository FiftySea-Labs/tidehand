# TideHand 中继节点构建、发布与运维标准操作手册（Relay Ops SOP）

> **适用范围**：TideHand 两套 100% 线协议同构的中继节点——  
> 1. **官方公网中继（Cloudflare Workers + Durable Objects 休眠版）**：`services/relay-cf` + 密封推送网关 `services/push-cf`
> 2. **自建多架构 Docker 镜像中继（Docker Hub 分发）**：`packages/remote-relay`（`linux/amd64` + `linux/arm64`）  
> **关联文档**：[自建中继指南](self-hosted-relay.md) · [自建无头服务指南](self-hosted-server.md)

---

## 1. 两套中继路径总览

| 维度           | 路径 A：官方公网中继（Cloudflare）                                     | 路径 B：自建 Docker 中继（Docker Hub）                                                  |
| -------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| **源码目录**   | `services/push-cf` + `services/relay-cf`                               | `packages/remote-relay`（依赖 `packages/remote-protocol`）                              |
| **运行形态**   | Cloudflare Workers + Durable Objects（SQLite + WebSocket Hibernation） | 单进程 Node.js 24 Alpine 容器（非 root `node:1000`，默认端口 `8443`，持久化卷 `/data`） |
| **分发通道**   | `wrangler deploy` / `.github/workflows/deploy-remote-workers.yml`      | **仅推送至 Docker Hub**（`.github/workflows/publish-relay-docker.yml`）                 |
| **适用场景**   | 官方全球托管（`relay.tidehand.app` / `relay-staging.tidehand.app`）    | 个人或企业 VPS（如香港/国内低延迟节点）、家庭 NAS、私有网络                             |
| **外部数据库** | 无（DO 内置 SQLite）                                                   | 无（`/data/config.json` 与 `/data/peers.json`）                                         |
| **协议兼容性** | 100% 同构（`protocolVersion: 1`），桌面端与移动端可随时切换            | 100% 同构（`protocolVersion: 1`），无需重新开发客户端                                   |

---

## 2. 路径 A：官方中继（Cloudflare Workers：`push-cf` + `relay-cf`）SOP

> **关键部署顺序约束**：`services/relay-cf/wrangler.jsonc` 通过 Service Binding（`PUSH_GATEWAY`）强绑定 `tidehand-push-cf`（staging 对应 `tidehand-push-cf-staging`）。**全新账号或环境首次发布时，必须先部署 `push-cf`，再部署 `relay-cf`。**

### 2.1 前置准备（一次性）

1. **Cloudflare 账号与域名**：
   - 开通 **Workers Paid**（Durable Objects 依赖 Paid 套餐）。
   - 将中继域名（默认 `tidehand.app`）托管在同账号 Cloudflare DNS 下；如需自用域名，先修改 `services/relay-cf/wrangler.jsonc` 和 `services/push-cf/wrangler.jsonc` 中的 `routes`。
2. **GitHub Actions 环境配置**（用于 `.github/workflows/deploy-remote-workers.yml`）：
   - 在仓库 **Settings → Environments** 中建立 `deploy-cloudflare-staging` 与 `deploy-cloudflare-production`；
   - 配置 Secret：`CLOUDFLARE_API_TOKEN`（需具备 Workers Scripts Edit、Workers Routes Edit 与 Durable Objects 权限）；
   - 配置 Variable：`CLOUDFLARE_ACCOUNT_ID`。
3. **推送网关 Secrets（`push-cf`，绝不提交入仓）**：

   ```sh
   cd services/push-cf

   # Staging 环境
   pnpm exec wrangler secret put APNS_KEY_P8 --env staging < /path/to/AuthKey_XXXXXXXXXX.p8
   pnpm exec wrangler secret put APNS_KEY_ID --env staging
   pnpm exec wrangler secret put APNS_TEAM_ID --env staging
   # 可选（Android FCM）
   pnpm exec wrangler secret put FCM_SERVICE_ACCOUNT_JSON --env staging < /path/to/firebase-sa.json

   # Production 环境（将 --env staging 替换为 --env=''）
   pnpm exec wrangler secret put APNS_KEY_P8 --env='' < /path/to/AuthKey_XXXXXXXXXX.p8
   pnpm exec wrangler secret put APNS_KEY_ID --env=''
   pnpm exec wrangler secret put APNS_TEAM_ID --env=''
   ```

### 2.2 本地构建与测试门禁

> 注意：`services/*` 不在根 `pnpm-workspace.yaml` 中，必须使用 `--ignore-workspace` 在子目录独立安装依赖。

```sh
# 1. 安装根工作区依赖（提供 @tidehand/remote-protocol 源码链接）
pnpm install --frozen-lockfile

# 2. 校验 push-cf
pnpm --dir services/push-cf install --frozen-lockfile --ignore-workspace
pnpm --dir services/push-cf typecheck
pnpm --dir services/push-cf test

# 3. 校验 relay-cf
pnpm --dir services/relay-cf install --frozen-lockfile --ignore-workspace
pnpm --dir services/relay-cf typecheck
pnpm --dir services/relay-cf test
```

### 2.3 发布流程（先 Staging，后 Production 灰度）

#### 方式 1：GitHub Actions 一键发布（推荐）

1. 打开仓库 **Actions → Deploy Remote Cloudflare Workers**（`.github/workflows/deploy-remote-workers.yml`）。
2. 先选择 `service: all`、`environment: staging` 运行，等待 `push-cf` 与 `relay-cf` 单测及部署全部通过。
3. 执行第 2.5 节的 Staging 验收确认无误后，再次运行选择 `service: all`、`environment: production`。

#### 方式 2：本机 CLI 发布与 10% → 100% 渐进灰度

```sh
# 1. 登录 Wrangler（首次）
pnpm --dir services/relay-cf exec wrangler login

# 2. 部署 Staging（先 push-cf 后 relay-cf）
pnpm --dir services/push-cf run deploy:staging
pnpm --dir services/relay-cf run deploy:staging

# 3. 验证 Staging 正常后，发布 Production push-cf
pnpm --dir services/push-cf run deploy:prod

# 4. Production relay-cf 渐进放量（10% -> 100%）
cd services/relay-cf
pnpm run versions:upload
# 查看当前版本与刚上传的新版本 ID
pnpm exec wrangler deployments list
# 先切 10% 流量观察错误率与延迟
pnpm exec wrangler versions deploy <OLD_VERSION_ID>@90 <NEW_VERSION_ID>@10 --yes
# 观察稳定后推至 100%
pnpm run deploy:prod
```

### 2.4 紧急回滚与维护开关

- **秒级回滚至上一个 Worker 版本**：

  ```sh
  pnpm --dir services/relay-cf run rollback
  # 如 push-cf 异常同步回滚
  pnpm --dir services/push-cf run rollback
  ```
- **维护模式止血**：如需紧急暂停新配对/新注册，将 `services/relay-cf/wrangler.jsonc` 中对应环境的 `RELAY_MAINTENANCE_MODE` 设为 `"true"` 并部署（排查恢复后改回 `"false"`）。

### 2.5 Cloudflare 路径验收检查

```sh
# 1. Staging / Production 协议与健康探活
curl -fsS https://relay-staging.tidehand.app/v1/info
curl -fsS https://relay.tidehand.app/v1/info
curl -fsS https://push.tidehand.app/v1/health

# 2. 确认 relay /v1/info 返回 ok: true, protocolVersion: 1 及完整 capabilities
# 3. 确认桌面端（测试包连 Staging / 正式包连 Production）可完成注册、亮码、手机异网扫码与双向收发
```

---

## 3. 路径 B：自建多架构 Docker Hub 镜像（`packages/remote-relay`）SOP

### 3.1 一次性配置：Docker Hub Access Token 与 GitHub Secrets

> **迁移友好约定**：工作流 `.github/workflows/publish-relay-docker.yml` 不硬编码任何个人账号或固定 GitHub 组织名。后续将仓库迁移到独立 GitHub 组织时，只需在新组织仓库里按以下 4 步配置 Secrets/Variables，**无需改动工作流代码**。

1. **创建 Docker Hub 组织与镜像仓库**：
   - 在 [Docker Hub](https://hub.docker.com/) 创建用于 TideHand 的组织命名空间（如 `<your-org>`，后续建议与 GitHub 组织名保持一致），并在其下创建 **Public** 仓库 `tidehand-relay`（完整地址 `<your-org>/tidehand-relay`）。
   - 如果仓库最初未手动创建、由首次推送自动建仓，推送后请到 Docker Hub 确认仓库可见性为 **Public**（工作流末尾的匿名 `docker manifest inspect` 也会自动兜底检查）。
2. **签发最小权限 Access Token**：
   - 登录 Docker Hub → **Account Settings → Personal access tokens**（或组织级的 **Organization access tokens**）→ **Generate new token**。
   - 描述填 `tidehand-relay-ci`，权限仅授予 **Read & Write**（切勿使用账号登录密码）。
   - 复制生成的 `dckr_pat_...` Token（仅显示一次）。
3. **在 GitHub 仓库配置 Secrets & Variables**：
   - 打开目标 GitHub 仓库 → **Settings → Secrets and variables → Actions**。
   - 在 **Secrets** 页签新增：
     | 名称                 | 必填 | 说明                                         |
     | -------------------- | ---- | -------------------------------------------- |
     | `DOCKERHUB_USERNAME` | 是   | 用于 `docker login` 的 Docker Hub 登录用户名 |
     | `DOCKERHUB_TOKEN`    | 是   | 上一步生成的 Read & Write Access Token       |
   - 在 **Variables** 页签按需新增（推荐在组织发布时配置）：
     | 名称                         | 必填 | 默认值                        | 说明                                                                                               |
     | ---------------------------- | ---- | ----------------------------- | -------------------------------------------------------------------------------------------------- |
     | `DOCKERHUB_NAMESPACE`        | 否   | 回落使用 `DOCKERHUB_USERNAME` | 目标 Docker Hub 组织/命名空间（如 `tidehand`）；当你用个人账号登录、但要推到组织命名空间时**必填** |
     | `DOCKERHUB_RELAY_REPOSITORY` | 否   | `tidehand-relay`              | Docker Hub 镜像仓库名                                                                              |
4. **首次演练（Dry-Run，无需推线上）**：
   - 进入 GitHub **Actions → Publish Relay Docker Image** → **Run workflow**，保持 `push: false` 执行一次，确认单测、`linux/amd64` 镜像构建与容器 `/v1/health` + `/v1/info` + `SIGTERM` 冒烟全部通过。

### 3.2 镜像触发策略与标签规范

工作流文件：`.github/workflows/publish-relay-docker.yml`（仅推送 Docker Hub，架构固定为 `linux/amd64` + `linux/arm64`）。

| 触发方式                                                                                                     | 行为                                                                                                 | 产出的 Docker Hub 标签                              | 是否更新 `latest`                   |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------- |
| **Pull Request**（改动 `packages/remote-relay/**`、`packages/remote-protocol/**`、工作流或 `.dockerignore`） | 跑单测 + 构建 `linux/amd64` + 容器冒烟验收（**不推送**）                                             | 无                                                  | 否                                  |
| **Push 到 `main`**（命中上述路径）                                                                           | 跑单测 + 容器冒烟；若已配 Docker Hub Secrets 则推送多架构镜像；若尚未配 Secrets 则跳过推送并输出提示 | `main`、`sha-<7位提交>`                             | **否**（防止未定版改动影响生产）    |
| **正式版本 Tag**（`relay-vX.Y.Z` 或 `vX.Y.Z`）                                                               | 跑单测 + 容器冒烟 + 强校验 Secrets + 推送多架构 + 匿名拉取校验                                       | `X.Y.Z`、`vX.Y.Z`、`X.Y`、`sha-<7位提交>`、`latest` | **是**                              |
| **预览版本 Tag**（`relay-vX.Y.Z-beta.N` 或 `vX.Y.Z-beta.N`）                                                 | 同上                                                                                                 | `X.Y.Z-beta.N`、`vX.Y.Z-beta.N`、`sha-<7位提交>`    | **否**                              |
| **手动 `workflow_dispatch`**                                                                                 | 可选 `push: false`（仅验证）或 `push: true`（发布）；支持自定义 `tag` 与 `publish_latest` 开关       | `sha-<7位提交>` + 可选自定义 `tag` + 可选 `latest`  | 仅当手动勾选 `publish_latest: true` |

### 3.3 发布一个新中继版本（维护者 SOP）

1. **本地前置检查**：

   ```sh
   pnpm install --frozen-lockfile
   pnpm --filter @tidehand/remote-relay test
   pnpm --filter @tidehand/remote-relay build
   node --import tsx --test packages/remote-protocol/src/*.test.ts packages/remote-protocol/src/crypto/*.test.ts
   ```
2. **更新版本号**（如需要独立中继版本，更新 `packages/remote-relay/package.json` 的 `version` 并提交到 `main`）。
3. **打中继专用 Tag 并推送**（不会触发桌面端安装包发版）：

   ```sh
   git tag -a relay-v0.1.0 -m "TideHand Relay v0.1.0"
   git push origin relay-v0.1.0
   ```

   > 若希望随双端大版本同步发布，直接推送 `vX.Y.Z` 也会自动触发本工作流；若是首次仅验证手动发包，可直接在 GitHub Actions 使用 `workflow_dispatch`（填 `push: true`、`tag: v0.1.0`、`publish_latest: true`）。
4. **验证发布结果**：
   - 在 GitHub Actions 确认 `test` → `smoke-test` → `publish` 三个 Job 全部为绿色；
   - 确认 `Verify anonymous multi-arch manifest` 步骤输出包含 `linux/amd64` 与 `linux/arm64`；
   - 可在任意机器执行只读核验：

     ```sh
     docker buildx imagetools inspect tidehand/tidehand-relay:v0.1.0
     ```

---

## 4. VPS 脱离源码部署、无感升级与回滚 SOP（运维侧）

### 4.1 全新 VPS 部署（直接拉取 Docker Hub 官方镜像，无需克隆源码）

在一台安装好 Docker Engine 与 Docker Compose 插件的 Linux VPS（`x86_64` 或 `arm64`，1 vCPU / 512 MB 即可）上执行：

1. **创建部署目录并放入 `docker-compose.yml`（可参照 [self-hosted-relay.md](self-hosted-relay.md) 直接复制，无需访问 GitHub）**：

   ```sh
   mkdir -p /opt/tidehand-relay && cd /opt/tidehand-relay
   ```
2. **编辑 `.env`**（官方镜像地址：`https://hub.docker.com/r/tidehand/tidehand-relay`）：

   ```dotenv
   # 生产建议锁定具体版本标签，例如 tidehand/tidehand-relay:v0.1.0（也可使用 :latest）
   TIDEHAND_RELAY_IMAGE=tidehand/tidehand-relay:v0.1.0
   # 若使用内置 Caddy 自动 HTTPS（--profile tls），填写已解析到本机公网 IP 的域名
   RELAY_DOMAIN=relay.example.com
   ```
3. **启动服务**：
   - **方案 A：内置 Caddy 自动 HTTPS（推荐，需放行公网 80/443 TCP）**：

     ```sh
     docker compose --profile tls pull
     docker compose --profile tls up -d
     ```
   - **方案 B：复用宿主机已有 Nginx / Caddy（默认仅监听 `127.0.0.1:8443`）**：

     ```sh
     docker compose pull
     docker compose up -d
     ```

     在宿主机反向代理中将 `https://relay.example.com` 转发到 `http://127.0.0.1:8443`（务必开启 WebSocket 升级头 `Upgrade` / `Connection`）。

### 4.2 无感升级（不丢配对、不重扫二维码）

中继节点的 `relayId` 与所有已授权设备的匿名 Token 哈希全部持久化在挂载卷 `relay-data`（容器内 `/data/config.json` 与 `/data/peers.json`）中，替换镜像不会影响已配对状态：

```sh
cd /opt/tidehand-relay

# 1. （推荐）若锁定了具体版本，先修改 .env 中的 TIDEHAND_RELAY_IMAGE 为目标新版本
#    例如：TIDEHAND_RELAY_IMAGE=tidehand/tidehand-relay:v0.1.1

# 2. （推荐）升级前顺手备份 /data 卷
docker run --rm \
  -v "$(docker compose config --volumes | head -n1)":/data:ro \
  -v "$(pwd)":/backup \
  alpine tar -czf "/backup/relay-data-backup-$(date +%Y%m%d-%H%M%S).tar.gz" -C /data .

# 3. 拉取新镜像并平滑重建容器（若启用了内置 Caddy 请附带 --profile tls）
docker compose pull
docker compose up -d

# 4. 验收健康状态与协议能力
docker compose ps
curl -fsS http://127.0.0.1:8443/v1/health
curl -fsS https://relay.example.com/v1/info
```

> **从旧版源码构建容器（root 运行）迁移到预构建非 root 镜像（UID 1000）提示**：  
> 预构建镜像默认以非 root 用户 `node`（`1000:1000`）运行。如果此前你在本地通过旧 Dockerfile 以 `root` 创建过 `relay-data` 卷，升级后若日志提示 `/data/config.json` 权限不足（`EACCES`），执行一次归属修正即可：
>
> ```sh
> docker compose stop tidehand-relay
> docker run --rm -v tidehand-relay_relay-data:/data alpine sh -c 'chown -R 1000:1000 /data && chmod 700 /data'
> docker compose up -d
> ```
> （请通过 `docker volume ls | grep relay-data` 确认实际卷名。）

### 4.3 快速回滚

发现新镜像异常时，1 分钟内切回上一稳定版本标签（或不可变 `sha-xxxxxxx` / `@sha256:...` 摘要）：

```sh
cd /opt/tidehand-relay
# 将 .env 中的 TIDEHAND_RELAY_IMAGE 改回上一版本，例如 tidehand/tidehand-relay:v0.1.0
docker compose pull
docker compose up -d
curl -fsS http://127.0.0.1:8443/v1/health
```

### 4.4 数据备份与恢复

- **数据内容**：`/data` 仅包含 `config.json`（`relayId` 与监听配置）和 `peers.json`（匿名 `hostId`/`deviceId` 与 Token SHA-256 哈希），**不含任何聊天明文或加密私钥**。
- **恢复命令**：

  ```sh
  docker compose stop tidehand-relay
  docker run --rm -v <your_relay_data_volume>:/data -v "$(pwd)":/backup alpine \
    sh -c 'rm -rf /data/* && tar -xzf /backup/<backup-file>.tar.gz -C /data && chown -R 1000:1000 /data && chmod 700 /data'
  docker compose up -d
  ```

---

## 5. 上线与升级验收清单

| 编号    | 检查项                 | 命令 / 操作                                                                                          | 预期结果                                                                |
| ------- | ---------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| **V-1** | 容器运行与非 root 检查 | `docker compose ps` + `docker inspect -f '{{.State.Health.Status}} {{.Config.User}}' tidehand-relay` | `healthy` 且用户为 `node`（UID 1000）                                   |
| **V-2** | 本机健康与协议探活     | `curl -fsS http://127.0.0.1:8443/v1/health` 与 `/v1/info`                                            | HTTP 200，`ok: true`，`product: "TideHand-Relay"`，`protocolVersion: 1` |
| **V-3** | 公网 HTTPS/WSS 校验    | `curl -fsS https://relay.example.com/v1/info`                                                        | TLS 证书有效，返回与 V-2 一致的 JSON                                    |
| **V-4** | 桌面端连通性校验       | **TideHand Desktop → Settings → Remote & Mobile → Custom relay** 填入 URL 点击 **Test connection**   | 显示连接成功与延迟，无 `404` / TLS 告警                                 |
| **V-5** | 异网配对与升级自愈     | 手机切 4G/5G 扫码配对发消息；随后执行 `docker compose restart tidehand-relay`                        | 重启后 Mac 与手机自动重连恢复收发，无需重新扫码                         |
