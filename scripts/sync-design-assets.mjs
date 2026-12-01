#!/usr/bin/env node
/**
 * Single-source-of-truth design asset derivation and drift verification script.
 *
 * Reads master artwork from `design/` (`design/manifest.json`) and generates all
 * Desktop (macOS/Windows/Linux), Web, and Mobile (iOS/Android) icon, tray,
 * installer, splash, and store artifacts.
 *
 * Usage:
 *   node scripts/sync-design-assets.mjs           # Regenerate all derived assets
 *   node scripts/sync-design-assets.mjs --check   # Verify SHA-256 hashes (CI-safe, no browser)
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = 'design/manifest.json';
const RECORD_PATH = 'design/generated.json';

const TEXT_EXTENSIONS = new Set(['.json', '.svg', '.storyboard', '.md', '.txt']);

function sha256File(relPath) {
  const fullPath = path.join(repoRoot, relPath);
  const raw = fs.readFileSync(fullPath);
  const ext = path.extname(relPath).toLowerCase();
  const payload = TEXT_EXTENSIONS.has(ext)
    ? Buffer.from(raw.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')
    : raw;
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function readManifest() {
  const fullPath = path.join(repoRoot, MANIFEST_PATH);
  const manifest = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  if (!Array.isArray(manifest.sources) || !Array.isArray(manifest.outputs)) {
    throw new Error(`${MANIFEST_PATH}: expected "sources" and "outputs" arrays`);
  }
  return manifest;
}

function writeFileEnsuringDir(relPath, content) {
  const fullPath = path.join(repoRoot, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
}

// ---------------------------------------------------------------------------
// Minimal CRC32 + ColorType-2 opaque RGB PNG encoder (for App Store AppIcon)
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeOpaqueRgbPng(rgbaPixels, width, height) {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // PNG filter type 0 (None)
    for (let x = 0; x < width; x += 1) {
      const src = (y * width + x) * 4;
      const dst = rowStart + 1 + x * 3;
      raw[dst] = rgbaPixels[src];
      raw[dst + 1] = rgbaPixels[src + 1];
      raw[dst + 2] = rgbaPixels[src + 2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type 2 = Truecolour RGB (no alpha)
  ihdr[10] = 0; // deflate compression
  ihdr[11] = 0; // standard filter method
  ihdr[12] = 0; // non-interlaced

  const idat = zlib.deflateSync(raw, { level: 9 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Zero-dependency Windows multi-size PNG-in-ICO packer
// ---------------------------------------------------------------------------
function packIco(frames) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(frames.length, 4);

  const dirEntries = [];
  let offset = 6 + frames.length * 16;
  for (const frame of frames) {
    const entry = Buffer.alloc(16);
    entry[0] = frame.size >= 256 ? 0 : frame.size;
    entry[1] = frame.size >= 256 ? 0 : frame.size;
    entry[2] = 0; // color palette
    entry[3] = 0; // reserved
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(frame.png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += frame.png.length;
  }
  return Buffer.concat([header, ...dirEntries, ...frames.map((f) => f.png)]);
}

// ---------------------------------------------------------------------------
// Resolve Playwright & Geist font cleanly across main repo and git worktrees
// ---------------------------------------------------------------------------
function loadPlaywright() {
  const candidates = [
    path.join(repoRoot, 'package.json'),
    path.resolve(repoRoot, '..', '..', 'package.json'),
  ];
  for (const pkgPath of candidates) {
    if (!fs.existsSync(pkgPath)) continue;
    try {
      const req = createRequire(pkgPath);
      return req('playwright');
    } catch {
      // Try next candidate
    }
  }
  throw new Error('Could not resolve playwright. Run `pnpm install` before syncing design assets.');
}

function loadGeistFontFaceCss() {
  const candidates = [
    path.join(repoRoot, 'node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2'),
    path.resolve(repoRoot, '../../node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2'),
  ];
  for (const fontFile of candidates) {
    if (!fs.existsSync(fontFile)) continue;
    const b64 = fs.readFileSync(fontFile).toString('base64');
    return `@font-face { font-family: 'Geist Variable'; src: url(data:font/woff2;base64,${b64}) format('woff2'); font-weight: 100 900; font-style: normal; }`;
  }
  return '';
}

function readSvg(relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
}

function buildMacOsGridSvg(masterSvg, { lightEdge = false } = {}) {
  // Apple Big Sur+ macOS icon grid: 824x824 rounded squircle (rx=185.4) centered on 1024x1024
  const inner = masterSvg
    .replace(/^[\s\S]*?<svg[^>]*>/i, '')
    .replace(/<\/svg>\s*$/i, '');
  const rimStroke = lightEdge ? 'rgba(24,24,24,0.12)' : 'rgba(255,255,255,0.12)';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
    <defs>
      <clipPath id="mac-squircle">
        <rect x="100" y="100" width="824" height="824" rx="185.4" ry="185.4" />
      </clipPath>
      <filter id="mac-shadow" x="40" y="40" width="944" height="944" filterUnits="userSpaceOnUse">
        <feDropShadow dx="0" dy="14" stdDeviation="16" flood-color="#000000" flood-opacity="0.26" />
      </filter>
    </defs>
    <g filter="url(#mac-shadow)">
      <g clip-path="url(#mac-squircle)">
        <g transform="translate(100 100) scale(0.8046875)">${inner}</g>
      </g>
      <rect x="101" y="101" width="822" height="822" rx="184.4" ry="184.4" fill="none" stroke="${rimStroke}" stroke-width="2" />
    </g>
  </svg>`;
}

function buildSquircleIconSvg(masterSvg, { inset = 52, radius = 208, lightEdge = false } = {}) {
  const size = 1024 - inset * 2;
  const scale = size / 1024;
  const inner = masterSvg
    .replace(/^[\s\S]*?<svg[^>]*>/i, '')
    .replace(/<\/svg>\s*$/i, '');
  const rimStroke = lightEdge ? 'rgba(24,24,24,0.12)' : 'rgba(255,255,255,0.10)';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
    <defs>
      <clipPath id="sq-clip">
        <rect x="${inset}" y="${inset}" width="${size}" height="${size}" rx="${radius}" ry="${radius}" />
      </clipPath>
    </defs>
    <g clip-path="url(#sq-clip)">
      <g transform="translate(${inset} ${inset}) scale(${scale})">${inner}</g>
    </g>
    <rect x="${inset + 1}" y="${inset + 1}" width="${size - 2}" height="${size - 2}" rx="${radius - 1}" ry="${radius - 1}" fill="none" stroke="${rimStroke}" stroke-width="2" />
  </svg>`;
}

function buildAdaptiveForegroundFromMasterSvg(masterSvg) {
  // Strip full-bleed background elements marked with data-bg="true" and scale foreground
  // to 0.90 so the Clasp Tide arms stay strictly inside Android's 66/108 circular safe zone.
  const inner = masterSvg
    .replace(/^[\s\S]*?<svg[^>]*>/i, '')
    .replace(/<\/svg>\s*$/i, '');
  const defsMatch = inner.match(/<defs>[\s\S]*?<\/defs>/i);
  const defsBlock = defsMatch ? defsMatch[0] : '';
  const body = inner
    .replace(/<title>[\s\S]*?<\/title>/gi, '')
    .replace(/<defs>[\s\S]*?<\/defs>/gi, '')
    .replace(/<g\b[^>]*\bdata-bg="true"[^>]*>[\s\S]*?<\/g>/gi, '')
    .replace(/<(?:rect|path|circle)\b[^>]*\bdata-bg="true"[^>]*\/>/gi, '');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
    ${defsBlock}
    <g transform="translate(512 512) scale(0.90) translate(-512 -512)">${body}</g>
  </svg>`;
}

function buildAdaptiveSafeSvg(color1, color2) {
  // Android Adaptive Icon: 66/108 circular safe zone -> scale 0.90 keeps 564px mark strictly within 625px circle
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
    <g transform="translate(512 512) scale(0.90) translate(-512 -512)" fill="none" stroke-width="84" stroke-linecap="round" stroke-linejoin="round">
      <path d="M 272 592 L 272 432 A 160 160 0 0 1 592 432 L 592 592" stroke="${color1}" />
      <path d="M 752 432 L 752 592 A 160 160 0 0 1 432 592 L 432 432" stroke="${color2}" />
    </g>
  </svg>`;
}

async function renderSvgToPng(page, svg, { width, height, opaque = false, fontCss = '' }) {
  await page.setViewportSize({ width, height });
  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
  ${fontCss}
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { width: ${width}px; height: ${height}px; overflow: hidden; background: transparent; }
  svg { width: ${width}px; height: ${height}px; display: block; }
</style></head>
<body>${svg}</body>
</html>`;
  await page.setContent(html, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);

  if (!opaque) {
    return await page.screenshot({ omitBackground: true, type: 'png' });
  }

  // Extract raw RGBA pixels via Canvas (chunked base64 transfer) and encode guaranteed ColorType-2 opaque RGB PNG
  const rawPng = await page.screenshot({ omitBackground: false, type: 'png' });
  const b64 = rawPng.toString('base64');
  const rgbaBase64 = await page.evaluate(
    async ({ dataUrl, w, h }) => {
      const img = new Image();
      img.src = dataUrl;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      const bytes = ctx.getImageData(0, 0, w, h).data;
      let binary = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      return btoa(binary);
    },
    { dataUrl: `data:image/png;base64,${b64}`, w: width, h: height },
  );
  return encodeOpaqueRgbPng(Buffer.from(rgbaBase64, 'base64'), width, height);
}

async function generateAll() {
  const manifest = readManifest();
  const { chromium } = loadPlaywright();
  const fontCss = loadGeistFontFaceCss();

  const masterIconSvg = readSvg('design/brand/tidehand-icon-master.svg');
  const darkIconSvg = readSvg('design/brand/tidehand-icon-dark.svg');
  const tintedIconSvg = readSvg('design/brand/tidehand-icon-tinted.svg');
  const trayTemplateSvg = readSvg('design/brand/tidehand-tray-template.svg');
  const trayColorSvg = readSvg('design/brand/tidehand-tray-color.svg');
  const notificationSvg = readSvg('design/brand/tidehand-notification.svg');
  const splashLightSvg = readSvg('design/splash/splash-mark-light.svg');
  const splashDarkSvg = readSvg('design/splash/splash-mark-dark.svg');
  const dmgBgSvg = readSvg('design/installer/dmg-background.svg');
  const socialPreviewSvg = readSvg('design/store/social-preview.svg');

  const macGridSvg = buildMacOsGridSvg(masterIconSvg);
  const squircleIconSvg = buildSquircleIconSvg(masterIconSvg);
  const adaptiveFgSvg = buildAdaptiveSafeSvg('#E35A42', '#FAF9F7');
  const adaptiveMonoSvg = buildAdaptiveSafeSvg('#FFFFFF', '#FFFFFF');

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ deviceScaleFactor: 1 });

    // 1. Design reference rasters
    const masterOpaque1024 = await renderSvgToPng(page, masterIconSvg, { width: 1024, height: 1024, opaque: true });
    const darkOpaque1024 = await renderSvgToPng(page, darkIconSvg, { width: 1024, height: 1024, opaque: true });
    const tintedOpaque1024 = await renderSvgToPng(page, tintedIconSvg, { width: 1024, height: 1024, opaque: true });
    writeFileEnsuringDir('design/brand/tidehand-icon-master.png', masterOpaque1024);

    const socialPng = await renderSvgToPng(page, socialPreviewSvg, {
      width: 1280,
      height: 640,
      opaque: true,
      fontCss,
    });
    writeFileEnsuringDir('design/store/social-preview.png', socialPng);

    // 2. Desktop macOS .icns (Apple Big Sur+ 824/1024 safe-area grid, 10 renditions)
    if (process.platform === 'darwin') {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidehand-icns-'));
      try {
        const iconsetDir = path.join(tmpDir, 'tidehand.iconset');
        fs.mkdirSync(iconsetDir, { recursive: true });
        for (const base of [16, 32, 128, 256, 512]) {
          for (const scale of [1, 2]) {
            const px = base * scale;
            const name = scale === 1 ? `icon_${base}x${base}.png` : `icon_${base}x${base}@2x.png`;
            const buf = await renderSvgToPng(page, macGridSvg, { width: px, height: px, opaque: false });
            fs.writeFileSync(path.join(iconsetDir, name), buf);
          }
        }
        const icnsFull = path.join(repoRoot, 'build/icons/icon.icns');
        fs.mkdirSync(path.dirname(icnsFull), { recursive: true });
        execFileSync('iconutil', ['--convert', 'icns', '--output', icnsFull, iconsetDir]);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    } else if (!fs.existsSync(path.join(repoRoot, 'build/icons/icon.icns'))) {
      throw new Error('Cannot build build/icons/icon.icns on non-macOS host (iconutil required).');
    }

    // 3. Desktop Windows .ico (multi-size 16..256 PNG-in-ICO) & Linux 1024px .png
    const icoFrames = [];
    for (const size of [16, 24, 32, 48, 64, 128, 256]) {
      const png = await renderSvgToPng(page, squircleIconSvg, { width: size, height: size, opaque: false });
      icoFrames.push({ size, png });
    }
    writeFileEnsuringDir('build/icons/icon.ico', packIco(icoFrames));

    const linuxPng = await renderSvgToPng(page, squircleIconSvg, { width: 1024, height: 1024, opaque: false });
    writeFileEnsuringDir('build/icons/icon.png', linuxPng);

    // 4. Desktop Tray icons (macOS monochrome Template @1x/@2x + Win/Linux color)
    writeFileEnsuringDir(
      'build/icons/tray/trayTemplate.png',
      await renderSvgToPng(page, trayTemplateSvg, { width: 18, height: 18, opaque: false }),
    );
    writeFileEnsuringDir(
      'build/icons/tray/trayTemplate@2x.png',
      await renderSvgToPng(page, trayTemplateSvg, { width: 36, height: 36, opaque: false }),
    );
    writeFileEnsuringDir(
      'build/icons/tray/tray.png',
      await renderSvgToPng(page, trayColorSvg, { width: 32, height: 32, opaque: false }),
    );

    // 5. macOS DMG installer backgrounds (@1x 580x360, @2x 1160x720)
    writeFileEnsuringDir(
      'build/dmg-background.png',
      await renderSvgToPng(page, dmgBgSvg, { width: 580, height: 360, opaque: true }),
    );
    writeFileEnsuringDir(
      'build/dmg-background@2x.png',
      await renderSvgToPng(page, dmgBgSvg, { width: 1160, height: 720, opaque: true }),
    );

    // 6. Web favicon
    writeFileEnsuringDir('public/favicon.svg', `${squircleIconSvg.trim()}\n`);
    writeFileEnsuringDir(
      'public/tidehand.png',
      await renderSvgToPng(page, squircleIconSvg, { width: 512, height: 512, opaque: false }),
    );

    // 7. Mobile icons (Expo + Android Adaptive + Notification)
    writeFileEnsuringDir('apps/mobile/assets/icons/app-icon.png', masterOpaque1024);
    writeFileEnsuringDir('apps/mobile/assets/icons/app-icon-dark.png', darkOpaque1024);
    writeFileEnsuringDir('apps/mobile/assets/icons/app-icon-tinted.png', tintedOpaque1024);
    writeFileEnsuringDir(
      'apps/mobile/assets/icons/android-adaptive-foreground.png',
      await renderSvgToPng(page, adaptiveFgSvg, { width: 1024, height: 1024, opaque: false }),
    );
    writeFileEnsuringDir(
      'apps/mobile/assets/icons/android-adaptive-monochrome.png',
      await renderSvgToPng(page, adaptiveMonoSvg, { width: 1024, height: 1024, opaque: false }),
    );
    writeFileEnsuringDir(
      'apps/mobile/assets/icons/notification-icon.png',
      await renderSvgToPng(page, notificationSvg, { width: 96, height: 96, opaque: false }),
    );

    // 8. Mobile Splash marks (Stone Light #F5F3F0 & Stone Dark #1C1B1A)
    writeFileEnsuringDir(
      'apps/mobile/assets/splash/splash-light.png',
      await renderSvgToPng(page, splashLightSvg, { width: 512, height: 512, opaque: false }),
    );
    writeFileEnsuringDir(
      'apps/mobile/assets/splash/splash-dark.png',
      await renderSvgToPng(page, splashDarkSvg, { width: 512, height: 512, opaque: false }),
    );

    // 8b. Selectable App Icon variants (Desktop Dock/Window + Renderer UI + Mobile iOS/Android)
    const appIcons = Array.isArray(manifest.appIcons) ? manifest.appIcons : [];
    for (const entry of appIcons) {
      const variantSvg = readSvg(entry.source);
      const lightEdge = Boolean(entry.lightEdge);
      const variantMacGridSvg = buildMacOsGridSvg(variantSvg, { lightEdge });
      const variantSquircleSvg = buildSquircleIconSvg(variantSvg, { lightEdge });

      writeFileEnsuringDir(
        `build/icons/app-icons/${entry.id}-dock.png`,
        await renderSvgToPng(page, variantMacGridSvg, { width: 512, height: 512, opaque: false }),
      );
      writeFileEnsuringDir(
        `build/icons/app-icons/${entry.id}-square.png`,
        await renderSvgToPng(page, variantSquircleSvg, { width: 256, height: 256, opaque: false }),
      );
      writeFileEnsuringDir(
        `src/renderer/assets/app-icons/${entry.id}.png`,
        await renderSvgToPng(page, variantSquircleSvg, { width: 128, height: 128, opaque: false }),
      );
      writeFileEnsuringDir(
        `apps/mobile/assets/icons/alternates/${entry.id}-preview.png`,
        await renderSvgToPng(page, variantSvg, { width: 180, height: 180, opaque: true }),
      );

      if (!entry.isDefault) {
        writeFileEnsuringDir(
          `apps/mobile/assets/icons/alternates/${entry.id}.png`,
          await renderSvgToPng(page, variantSvg, { width: 1024, height: 1024, opaque: true }),
        );
        const variantAdaptiveFgSvg = buildAdaptiveForegroundFromMasterSvg(variantSvg);
        writeFileEnsuringDir(
          `apps/mobile/assets/icons/alternates/${entry.id}-adaptive-fg.png`,
          await renderSvgToPng(page, variantAdaptiveFgSvg, { width: 1024, height: 1024, opaque: false }),
        );
      }
    }

    // 9. Refresh local gitignored iOS Images.xcassets if prebuild directory exists
    // (Clean Expo CNG builds also apply these automatically via apps/mobile/plugins/with-brand-assets.js)
    const iosAppDir = path.join(repoRoot, 'apps/mobile/ios/TideHand');
    if (fs.existsSync(iosAppDir)) {
      const iosAssets = 'apps/mobile/ios/TideHand/Images.xcassets';
      writeFileEnsuringDir(`${iosAssets}/AppIcon.appiconset/App-Icon-1024x1024@1x.png`, masterOpaque1024);
      writeFileEnsuringDir(`${iosAssets}/AppIcon.appiconset/App-Icon-Dark-1024x1024@1x.png`, darkOpaque1024);
      writeFileEnsuringDir(`${iosAssets}/AppIcon.appiconset/App-Icon-Tinted-1024x1024@1x.png`, tintedOpaque1024);
      writeFileEnsuringDir(
        `${iosAssets}/AppIcon.appiconset/Contents.json`,
        `${JSON.stringify(
          {
            images: [
              {
                filename: 'App-Icon-1024x1024@1x.png',
                idiom: 'universal',
                platform: 'ios',
                size: '1024x1024',
              },
              {
                appearances: [{ appearance: 'luminosity', value: 'dark' }],
                filename: 'App-Icon-Dark-1024x1024@1x.png',
                idiom: 'universal',
                platform: 'ios',
                size: '1024x1024',
              },
              {
                appearances: [{ appearance: 'luminosity', value: 'tinted' }],
                filename: 'App-Icon-Tinted-1024x1024@1x.png',
                idiom: 'universal',
                platform: 'ios',
                size: '1024x1024',
              },
            ],
            info: { version: 1, author: 'tidehand-sync-design-assets' },
          },
          null,
          2,
        )}\n`,
      );

      writeFileEnsuringDir(
        `${iosAssets}/SplashScreenBackground.colorset/Contents.json`,
        `${JSON.stringify(
          {
            colors: [
              {
                color: {
                  'color-space': 'srgb',
                  components: { alpha: '1.000', red: '0.9608', green: '0.9529', blue: '0.9412' },
                },
                idiom: 'universal',
              },
              {
                appearances: [{ appearance: 'luminosity', value: 'dark' }],
                color: {
                  'color-space': 'srgb',
                  components: { alpha: '1.000', red: '0.1098', green: '0.1059', blue: '0.1020' },
                },
                idiom: 'universal',
              },
            ],
            info: { version: 1, author: 'tidehand-sync-design-assets' },
          },
          null,
          2,
        )}\n`,
      );

      for (const { suffix, px } of [
        { suffix: '', px: 128 },
        { suffix: '@2x', px: 256 },
        { suffix: '@3x', px: 384 },
      ]) {
        writeFileEnsuringDir(
          `${iosAssets}/SplashScreenLogo.imageset/image${suffix}.png`,
          await renderSvgToPng(page, splashLightSvg, { width: px, height: px, opaque: false }),
        );
        writeFileEnsuringDir(
          `${iosAssets}/SplashScreenLogo.imageset/image-dark${suffix}.png`,
          await renderSvgToPng(page, splashDarkSvg, { width: px, height: px, opaque: false }),
        );
      }
      writeFileEnsuringDir(
        `${iosAssets}/SplashScreenLogo.imageset/Contents.json`,
        `${JSON.stringify(
          {
            images: [
              { idiom: 'universal', filename: 'image.png', scale: '1x' },
              { idiom: 'universal', filename: 'image@2x.png', scale: '2x' },
              { idiom: 'universal', filename: 'image@3x.png', scale: '3x' },
              {
                idiom: 'universal',
                appearances: [{ appearance: 'luminosity', value: 'dark' }],
                filename: 'image-dark.png',
                scale: '1x',
              },
              {
                idiom: 'universal',
                appearances: [{ appearance: 'luminosity', value: 'dark' }],
                filename: 'image-dark@2x.png',
                scale: '2x',
              },
              {
                idiom: 'universal',
                appearances: [{ appearance: 'luminosity', value: 'dark' }],
                filename: 'image-dark@3x.png',
                scale: '3x',
              },
            ],
            info: { version: 1, author: 'tidehand-sync-design-assets' },
          },
          null,
          2,
        )}\n`,
      );
    }
  } finally {
    await browser.close();
  }

  // Record deterministic SHA-256 digests for `--check`
  const record = {
    generator: 'scripts/sync-design-assets.mjs',
    sources: Object.fromEntries(manifest.sources.map((p) => [p, sha256File(p)])),
    outputs: Object.fromEntries(manifest.outputs.map((p) => [p, sha256File(p)])),
  };
  writeFileEnsuringDir(RECORD_PATH, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`Synced ${manifest.outputs.length} design assets from ${manifest.sources.length} master files.`);
}

function checkAll() {
  const manifest = readManifest();
  const recordFull = path.join(repoRoot, RECORD_PATH);
  if (!fs.existsSync(recordFull)) {
    console.error(`Missing ${RECORD_PATH}. Run \`pnpm sync:assets\` first.`);
    process.exit(1);
  }
  const record = JSON.parse(fs.readFileSync(recordFull, 'utf8'));
  const failures = [];

  for (const src of manifest.sources) {
    if (!fs.existsSync(path.join(repoRoot, src))) {
      failures.push(`Missing source file: ${src}`);
      continue;
    }
    const actual = sha256File(src);
    if (record.sources?.[src] !== actual) {
      failures.push(`Source changed since last sync: ${src}`);
    }
  }
  for (const out of manifest.outputs) {
    if (!fs.existsSync(path.join(repoRoot, out))) {
      failures.push(`Missing derived output: ${out}`);
      continue;
    }
    const actual = sha256File(out);
    if (record.outputs?.[out] !== actual) {
      failures.push(`Derived output drifted from design/ master: ${out}`);
    }
  }

  const extraSources = Object.keys(record.sources ?? {}).filter((k) => !manifest.sources.includes(k));
  const extraOutputs = Object.keys(record.outputs ?? {}).filter((k) => !manifest.outputs.includes(k));
  for (const extra of [...extraSources, ...extraOutputs]) {
    failures.push(`Stale entry in ${RECORD_PATH}: ${extra}`);
  }

  if (failures.length > 0) {
    console.error('Design asset drift detected:\n' + failures.map((f) => `  - ${f}`).join('\n'));
    console.error('Run `pnpm sync:assets` to regenerate derived assets.');
    process.exit(1);
  }
  console.log(
    `OK design assets: ${manifest.sources.length} masters and ${manifest.outputs.length} derived files match ${RECORD_PATH}.`,
  );
}

const isCheck = process.argv.includes('--check');
if (isCheck) {
  checkAll();
} else {
  await generateAll();
}
