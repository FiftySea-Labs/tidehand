import {
  ALL_FORMATS,
  BufferSource,
  BufferTarget,
  CanvasSink,
  Conversion,
  Input,
  Mp4OutputFormat,
  Output,
} from 'mediabunny';

type PosterJob = {
  jobId: string;
  kind: 'poster';
  bytes: Uint8Array;
  maxEdge: number;
  quality: number;
};

type TranscodeJob = {
  jobId: string;
  kind: 'transcode';
  bytes: Uint8Array;
  maxLongEdge: number;
  maxShortEdge: number;
  videoBitrate: number;
  audioBitrate: number;
};

type VideoWorkerJob = PosterJob | TranscodeJob;

type VideoWorkerBridge = {
  notifyReady: () => void;
  onJob: (handler: (job: VideoWorkerJob) => void) => void;
  sendResult: (payload: Record<string, unknown>) => void;
};

declare global {
  interface Window {
    tidehandVideoWorker?: VideoWorkerBridge;
  }
}

function computeEvenBoundedSize(
  sourceWidth: number,
  sourceHeight: number,
  maxLongEdge: number,
  maxShortEdge: number,
): { width: number; height: number } {
  const w = Math.max(2, Math.floor(sourceWidth));
  const h = Math.max(2, Math.floor(sourceHeight));
  const longEdge = Math.max(w, h);
  const shortEdge = Math.min(w, h);
  const scale = Math.min(1, maxLongEdge / longEdge, maxShortEdge / shortEdge);
  const scaledW = Math.max(2, Math.round(w * scale));
  const scaledH = Math.max(2, Math.round(h * scale));
  return {
    width: scaledW - (scaledW % 2) || 2,
    height: scaledH - (scaledH % 2) || 2,
  };
}

async function canvasToJpegBytes(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  quality: number,
): Promise<Uint8Array | null> {
  const q = Math.min(0.95, Math.max(0.4, quality));
  if (typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas) {
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: q });
    return new Uint8Array(await blob.arrayBuffer());
  }
  const htmlCanvas = canvas as HTMLCanvasElement;
  const blob = await new Promise<Blob | null>((resolve) => {
    htmlCanvas.toBlob((b) => resolve(b), 'image/jpeg', q);
  });
  if (!blob) return null;
  return new Uint8Array(await blob.arrayBuffer());
}

async function runPosterJob(job: PosterJob): Promise<Record<string, unknown>> {
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BufferSource(job.bytes),
  });
  try {
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) {
      return { jobId: job.jobId, ok: false, error: 'NO_VIDEO_TRACK' };
    }
    const decodable = await videoTrack.canDecode().catch(() => true);
    if (!decodable) {
      return { jobId: job.jobId, ok: false, error: 'VIDEO_UNDECODABLE' };
    }

    const durationSec = await input.computeDuration().catch(() => 0);
    const firstTs = await videoTrack.getFirstTimestamp().catch(() => 0);
    const srcW = Math.max(2, videoTrack.displayWidth || videoTrack.codedWidth || job.maxEdge);
    const srcH = Math.max(2, videoTrack.displayHeight || videoTrack.codedHeight || job.maxEdge);
    const scale = Math.min(1, job.maxEdge / Math.max(srcW, srcH));
    const targetW = Math.max(2, Math.round(srcW * scale));
    const targetH = Math.max(2, Math.round(srcH * scale));

    const sink = new CanvasSink(videoTrack, {
      width: targetW,
      height: targetH,
      fit: 'contain',
    });

    const preferredTs =
      Number.isFinite(durationSec) && durationSec > 0
        ? Math.max(firstTs, Math.min(firstTs + 0.5, firstTs + durationSec * 0.1))
        : firstTs;
    let wrapped = await sink.getCanvas(preferredTs).catch(() => null);
    if (!wrapped && preferredTs !== firstTs) {
      wrapped = await sink.getCanvas(firstTs).catch(() => null);
    }
    if (!wrapped) {
      return { jobId: job.jobId, ok: false, error: 'POSTER_FRAME_UNAVAILABLE' };
    }

    const jpegBytes = await canvasToJpegBytes(wrapped.canvas, job.quality);
    if (!jpegBytes || jpegBytes.byteLength === 0) {
      return { jobId: job.jobId, ok: false, error: 'POSTER_ENCODE_FAILED' };
    }

    return {
      jobId: job.jobId,
      ok: true,
      bytes: jpegBytes,
      width: wrapped.canvas.width || targetW,
      height: wrapped.canvas.height || targetH,
      ...(Number.isFinite(durationSec) && durationSec > 0 ? { durationMs: Math.round(durationSec * 1000) } : {}),
    };
  } finally {
    input.dispose();
  }
}

async function runTranscodeJob(job: TranscodeJob): Promise<Record<string, unknown>> {
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BufferSource(job.bytes),
  });
  try {
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) {
      return { jobId: job.jobId, ok: false, error: 'NO_VIDEO_TRACK' };
    }
    const durationSec = await input.computeDuration().catch(() => 0);
    const srcW = Math.max(2, videoTrack.displayWidth || videoTrack.codedWidth || 1280);
    const srcH = Math.max(2, videoTrack.displayHeight || videoTrack.codedHeight || 720);
    const targetSize = computeEvenBoundedSize(srcW, srcH, job.maxLongEdge, job.maxShortEdge);

    const buildOutput = () =>
      new Output({
        format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
        target: new BufferTarget(),
      });

    const videoOptions = {
      codec: 'avc' as const,
      width: targetSize.width,
      height: targetSize.height,
      fit: 'contain' as const,
      bitrate: job.videoBitrate,
      frameRate: 30,
      keyFrameInterval: 2,
      hardwareAcceleration: 'no-preference' as const,
      forceTranscode: true,
    };

    let output = buildOutput();
    let conversion = await Conversion.init({
      input,
      output,
      tracks: 'primary',
      showWarnings: false,
      video: videoOptions,
      audio: {
        codec: 'aac',
        bitrate: job.audioBitrate,
        sampleRate: 48_000,
      },
    });

    if (!conversion.isValid) {
      // Retry without audio if the source carries an audio codec unsupported by the platform encoder.
      output = buildOutput();
      conversion = await Conversion.init({
        input,
        output,
        tracks: 'primary',
        showWarnings: false,
        video: videoOptions,
        audio: { discard: true },
      });
    }

    if (!conversion.isValid) {
      return { jobId: job.jobId, ok: false, error: 'CONVERSION_INVALID' };
    }

    await conversion.execute();
    const outBuffer = output.target.buffer;
    if (!outBuffer || outBuffer.byteLength === 0) {
      return { jobId: job.jobId, ok: false, error: 'EMPTY_TRANSCODE_OUTPUT' };
    }

    return {
      jobId: job.jobId,
      ok: true,
      bytes: new Uint8Array(outBuffer),
      width: targetSize.width,
      height: targetSize.height,
      ...(Number.isFinite(durationSec) && durationSec > 0 ? { durationMs: Math.round(durationSec * 1000) } : {}),
    };
  } finally {
    input.dispose();
  }
}

const bridge = window.tidehandVideoWorker;
if (bridge) {
  bridge.onJob((job) => {
    const task = job.kind === 'poster' ? runPosterJob(job) : runTranscodeJob(job);
    void task
      .then((res) => bridge.sendResult(res))
      .catch((err) =>
        bridge.sendResult({
          jobId: job.jobId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
  });
  bridge.notifyReady();
}
