<p align="right">
  <a href="SECURITY.md">English</a> · <strong>简体中文</strong>
</p>

# 安全漏洞报告规范

## 如何报告安全漏洞

**请勿在公开的 GitHub Issue、Pull Request 或 Discussions 中披露安全漏洞。**

请通过 GitHub 私密安全通告通道（Private Security Advisories）私下提交：

- **私密提交入口**：[https://github.com/FiftySea-Labs/tidehand/security/advisories/new](https://github.com/FiftySea-Labs/tidehand/security/advisories/new)

提交时请尽量提供：

- 受影响的组件与版本号（桌面端、移动端、远程协议、自建中继或 Cloudflare Workers）。
- 可复现的步骤或最小验证用例（PoC）。
- 潜在安全影响与修复建议（如有）。
- 仅附脱敏后的日志，切勿包含真实的 API Key、OAuth Token 或个人凭据。

我们会在 72 小时内确认收到报告，并在修复发布前与你协商披露节奏。

## 安全架构与完整性保障

- **本地优先凭据保护**：模型 API Key 与 OAuth 令牌仅保存在本机系统受保护存储中（macOS 钥匙串 / iOS Keychain / Android Keystore）。
- **端到端加密远程通信**：桌面与移动端、多桌面之间全程使用 X25519 + Ed25519 + AES-256-GCM 端到端加密；中继节点仅转发密文，不持有解密密钥。
- **安装包与热更新验签**：官方 macOS 安装包经过 Apple Developer ID 签名与公证；移动端热更新强制使用内置公钥执行离线 RSA-SHA256 验签。
- **诊断导出脱敏**：内置诊断包导出采用默认拒绝的白名单机制，并自动脱敏密钥、令牌、邮箱与用户主目录路径。
