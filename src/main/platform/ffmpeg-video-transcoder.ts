import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { parseImageDimensions } from './image-dimensions';
import {
  registerVideoTranscoder,
  type VideoPosterInput,
  type VideoPosterResult,
  type VideoTranscodeInput,
  type VideoTranscodeResult,
  type VideoTranscoderAdapter,
} from './video-transcoder';

function execFileAsync(file: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

function probeSystemFfmpeg(): { bin: string; videoEncoder: string } | null {
  const candidates =
    process.platform === 'darwin' ? ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg'] : ['ffmpeg'];
  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ['-hide_banner', '-encoders'], {
        encoding: 'utf8',
        timeout: 2_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (process.platform === 'darwin' && out.includes('h264_videotoolbox')) {
        return { bin, videoEncoder: 'h264_videotoolbox' };
      }
      if (out.includes('libx264')) {
        return { bin, videoEncoder: 'libx264' };
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

function safeSourceExt(name: string, mimeType: string): string {
  const raw = extname(name)
    .toLowerCase()
    .replace(/[^a-z0-9.]/g, '');
  if (raw && raw.length <= 8) return raw;
  if (mimeType.toLowerCase().includes('webm')) return '.webm';
  if (mimeType.toLowerCase().includes('quicktime')) return '.mov';
  return '.mp4';
}

/**
 * Creates a headless CLI `ffmpeg`-backed `VideoTranscoderAdapter` for non-Electron
 * server hosts when a full H.264-capable `ffmpeg` binary is present on the machine.
 */
export function createFfmpegVideoTranscoder(): VideoTranscoderAdapter | null {
  const probed = probeSystemFfmpeg();
  if (!probed) return null;

  return {
    async extractPoster(input: VideoPosterInput): Promise<VideoPosterResult | null> {
      const workDir = mkdtempSync(join(tmpdir(), 'tidehand-ffposter-'));
      try {
        const srcPath = join(workDir, `in${safeSourceExt(input.name, input.mimeType)}`);
        const outPath = join(workDir, 'poster.jpg');
        writeFileSync(srcPath, input.bytes);
        const scaleFilter = `scale='min(${input.maxEdge},iw)':'min(${input.maxEdge},ih)':force_original_aspect_ratio=decrease`;
        try {
          await execFileAsync(
            probed.bin,
            ['-y', '-ss', '0.5', '-i', srcPath, '-frames:v', '1', '-vf', scaleFilter, '-q:v', '4', outPath],
            8_000,
          );
        } catch {
          await execFileAsync(
            probed.bin,
            ['-y', '-i', srcPath, '-frames:v', '1', '-vf', scaleFilter, '-q:v', '4', outPath],
            8_000,
          );
        }
        const outBytes = readFileSync(outPath);
        if (outBytes.byteLength === 0) return null;
        const dims = parseImageDimensions(outBytes);
        return {
          bytes: outBytes,
          mimeType: 'image/jpeg',
          width: dims?.width ?? input.maxEdge,
          height: dims?.height ?? input.maxEdge,
        };
      } catch {
        return null;
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },

    async transcodePlayableMp4(input: VideoTranscodeInput): Promise<VideoTranscodeResult | null> {
      const workDir = mkdtempSync(join(tmpdir(), 'tidehand-ffmp4-'));
      try {
        const srcPath = join(workDir, `in${safeSourceExt(input.name, input.mimeType)}`);
        const outPath = join(workDir, 'out.mp4');
        writeFileSync(srcPath, input.bytes);
        const maxLong = Math.max(128, Math.floor(input.maxLongEdge));
        const maxShort = Math.max(128, Math.floor(input.maxShortEdge));
        const scaleExpr = `scale='if(gte(iw,ih),min(${maxLong},iw),min(${maxShort},iw))':'if(gte(iw,ih),min(${maxShort},ih),min(${maxLong},ih))':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2`;
        const videoBitrateK = `${Math.max(300, Math.round(input.videoBitrate / 1000))}k`;
        const audioBitrateK = `${Math.max(48, Math.round((input.audioBitrate ?? 96_000) / 1000))}k`;
        const encoderArgs =
          probed.videoEncoder === 'h264_videotoolbox'
            ? ['-c:v', 'h264_videotoolbox', '-b:v', videoBitrateK, '-allow_sw', '1']
            : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-maxrate', videoBitrateK, '-bufsize', '3000k'];

        await execFileAsync(
          probed.bin,
          [
            '-y',
            '-i',
            srcPath,
            '-vf',
            scaleExpr,
            '-r',
            '30',
            '-pix_fmt',
            'yuv420p',
            ...encoderArgs,
            '-c:a',
            'aac',
            '-b:a',
            audioBitrateK,
            '-ac',
            '2',
            '-movflags',
            '+faststart',
            outPath,
          ],
          input.timeoutMs ?? 45_000,
        );
        const outBytes = readFileSync(outPath);
        if (outBytes.byteLength === 0) return null;
        return {
          bytes: outBytes,
          mimeType: 'video/mp4',
        };
      } catch {
        return null;
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
  };
}

/**
 * Registers the optional CLI `ffmpeg` transcoder when running in headless server mode.
 * Returns `true` if a compatible `ffmpeg` binary was discovered and registered.
 */
export function registerFfmpegVideoTranscoderIfAvailable(): boolean {
  const adapter = createFfmpegVideoTranscoder();
  if (!adapter) return false;
  registerVideoTranscoder(adapter);
  return true;
}
