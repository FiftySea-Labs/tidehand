# TideHand Desktop Updates Mirror Worker

Stateless, read-only Cloudflare Worker serving TideHand Desktop release manifests, `.blockmap` differential maps, signed platform archives, and `releases-notes.json` from a private Cloudflare R2 bucket (`$0` egress).

## Endpoints

- `GET /healthz` — liveness probe (`200 ok`).
- `GET|HEAD /<artifact>` — serves strictly allowlisted desktop update manifests (`latest-mac.yml`, `beta-mac.yml`, `latest.yml`, `beta.yml`, `latest-linux.yml`, `latest-linux-arm64.yml`, `beta-linux.yml`, `beta-linux-arm64.yml`), metadata (`releases-notes.json`, `policy.json`, `SHA256SUMS.txt`), and versioned installers/blockmaps (`TideHand-<semver>-<os>-<arch>.(zip|zip.blockmap|dmg|exe|exe.blockmap|AppImage)`).

Full HTTP `Range` (`206 Partial Content`) is supported for `.blockmap` differential updates and resumable baseline pre-warming.

## Local Upload & Verification

```bash
node scripts/publish-desktop-mirror.mjs --dist-dir dist --bucket tidehand-desktop-updates --dry-run
pnpm --filter @tidehand/desktop-updates-worker test
```
