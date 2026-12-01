// Install WebCrypto (getRandomValues / randomUUID) and UTF-8 TextEncoder/TextDecoder
// polyfills synchronously BEFORE expo-router evaluates any route modules under Hermes.
// Otherwise `@noble/hashes/crypto` can evaluate during eager sync route loading and
// permanently snapshot `exports.crypto = undefined`.
require('./src/transport/polyfills');
require('expo-router/entry');
