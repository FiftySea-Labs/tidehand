<p align="right">
  <strong>English</strong> · <a href="SECURITY.zh.md">简体中文</a>
</p>

# Security Policy

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, pull requests, or discussions.**

Report vulnerabilities privately via GitHub Private Security Advisories:

- **Submit an advisory**: [https://github.com/FiftySea-Labs/tidehand/security/advisories/new](https://github.com/FiftySea-Labs/tidehand/security/advisories/new)

Please include:

- Affected component and version (Desktop, Mobile, Remote Protocol, Relay, or Workers).
- Clear reproduction steps or proof-of-concept.
- Potential impact and any suggested remediation.
- Redacted logs only — never include live API keys, OAuth tokens, or personal credentials.

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.

## Security Architecture & Verification Guarantees

- **Local-first credentials**: Model API keys and OAuth tokens stay on the user's device using OS-protected storage (macOS Keychain / iOS Keychain / Android Keystore).
- **End-to-end encrypted remote transport**: Desktop-to-mobile and desktop-to-desktop connections use X25519 + Ed25519 + AES-256-GCM encryption. Relays forward ciphertext only and hold no decryption keys.
- **Binary & OTA integrity**: Official macOS releases are signed with Apple Developer ID and notarized; official Mobile OTA bundles enforce offline RSA-SHA256 signature verification against the embedded public certificate.
- **Diagnostic privacy**: Built-in diagnostic bundle export applies deny-by-default scope allowlists and automatic redaction for tokens, keys, emails, and user home directory paths.
