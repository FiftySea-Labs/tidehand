import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { PixelRatio, Platform, StyleSheet, View } from 'react-native';
import Svg, { Circle, ClipPath, Defs, G, Image as SvgImage, Line, Path, Rect, Text as SvgText } from 'react-native-svg';
import {
  buildConversationShareSvgLayout,
  type BuildConversationShareSvgLayoutOptions,
  type ConversationShareSvgLayout,
} from '@tidehand/composer-kit';
import { computeSvgMountedDimensions } from '../../features/bots/nativeShareSnapshot';
import type { ConversationShareExportResult } from './ConversationShareWebView';

export interface ConversationShareSvgHandle {
  exportPng: (options: BuildConversationShareSvgLayoutOptions) => Promise<ConversationShareExportResult>;
  cancel: () => void;
}

export interface ConversationShareSvgProps {
  /** Optional test identifier for accessibility queries. */
  testID?: string;
}

const SVG_EXPORT_TIMEOUT_MS = 18_000;
const IMAGE_READY_TIMEOUT_MS = 2_000;

interface SvgWithDataUrl {
  toDataURL?: (callback: (base64: string) => void) => void;
}

interface PendingSvgJob {
  key: number;
  layout: ConversationShareSvgLayout;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: ConversationShareExportResult) => void;
  reject: (err: Error) => void;
}

const SANS_FONT = Platform.select({ ios: 'System', android: 'sans-serif', default: 'System' });
const MONO_FONT = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' });

/**
 * Pure `react-native-svg` (`svg.toDataURL()`) long-image PNG renderer.
 *
 * Mounted on-screen at `opacity: 0.01` with `pointerEvents="none"` only while an export is
 * active so UIKit/Android View never suspends its native layer, sized in logical pt/dp via
 * `PixelRatio.get()` so native `toDataURL()` produces exact bounded target pixels (<= 12M px)
 * across 1x/2x/3x displays, then unmounted immediately after capture.
 */
export const ConversationShareSvg = forwardRef<ConversationShareSvgHandle, ConversationShareSvgProps>(
  function ConversationShareSvg(_props, ref) {
    const svgRef = useRef<SvgWithDataUrl | null>(null);
    const pendingRef = useRef<PendingSvgJob | null>(null);
    const seqRef = useRef(0);
    const [activeJob, setActiveJob] = useState<{ key: number; layout: ConversationShareSvgLayout } | null>(null);
    const [settledImagesCount, setSettledImagesCount] = useState(0);
    const capturedKeyRef = useRef<number>(0);

    const settlePending = useCallback(
      (outcome: { ok: true; value: ConversationShareExportResult } | { ok: false; error: Error }) => {
        const job = pendingRef.current;
        if (!job) return;
        pendingRef.current = null;
        clearTimeout(job.timer);
        setActiveJob(null);
        setSettledImagesCount(0);
        if (outcome.ok) {
          job.resolve(outcome.value);
        } else {
          job.reject(outcome.error);
        }
      },
      [],
    );

    useEffect(() => {
      return () => {
        const job = pendingRef.current;
        if (job) {
          pendingRef.current = null;
          clearTimeout(job.timer);
          job.reject(new Error('SHARE_EXPORT_UNMOUNTED'));
        }
      };
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        exportPng(options: BuildConversationShareSvgLayoutOptions): Promise<ConversationShareExportResult> {
          if (pendingRef.current) {
            settlePending({ ok: false, error: new Error('SHARE_EXPORT_SUPERSEDED') });
          }
          const layout = buildConversationShareSvgLayout(options);
          if (layout.sourceTooLarge) {
            return Promise.reject(new Error('SHARE_CONTENT_TOO_LARGE'));
          }
          seqRef.current += 1;
          const jobKey = seqRef.current;
          return new Promise<ConversationShareExportResult>((resolve, reject) => {
            const timer = setTimeout(() => {
              settlePending({ ok: false, error: new Error('SHARE_EXPORT_TIMEOUT') });
            }, SVG_EXPORT_TIMEOUT_MS);
            pendingRef.current = {
              key: jobKey,
              layout,
              timer,
              resolve,
              reject,
            };
            setSettledImagesCount(0);
            setActiveJob({ key: jobKey, layout });
          });
        },
        cancel() {
          if (pendingRef.current) {
            settlePending({ ok: false, error: new Error('SHARE_EXPORT_CANCELLED') });
          } else {
            setActiveJob(null);
          }
        },
      }),
      [settlePending],
    );

    const triggerCapture = useCallback(
      (jobKey: number, layout: ConversationShareSvgLayout) => {
        if (capturedKeyRef.current === jobKey) return;
        const job = pendingRef.current;
        if (!job || job.key !== jobKey) return;
        const svgNode = svgRef.current;
        if (!svgNode || typeof svgNode.toDataURL !== 'function') {
          settlePending({ ok: false, error: new Error('SHARE_SVG_TO_DATA_URL_UNAVAILABLE') });
          return;
        }
        capturedKeyRef.current = jobKey;
        try {
          svgNode.toDataURL((rawBase64: string) => {
            const current = pendingRef.current;
            if (!current || current.key !== jobKey) return;
            const stripped = (rawBase64 ?? '').replace(/^data:image\/png;base64,/i, '').replace(/\s+/g, '');
            if (!stripped) {
              settlePending({ ok: false, error: new Error('SHARE_SVG_EMPTY_OUTPUT') });
              return;
            }
            settlePending({
              ok: true,
              value: {
                base64: stripped,
                width: layout.renderWidth,
                height: layout.renderHeight,
              },
            });
          });
        } catch (err) {
          settlePending({
            ok: false,
            error: err instanceof Error ? err : new Error(String(err)),
          });
        }
      },
      [settlePending],
    );

    // Trigger immediately once all embedded images have loaded (or when there are no images).
    useEffect(() => {
      if (!activeJob) return;
      const { key, layout } = activeJob;
      if (layout.images.length > 0 && settledImagesCount < layout.images.length) return;

      let raf1 = 0;
      let raf2 = 0;
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          triggerCapture(key, layout);
        });
      });

      return () => {
        if (raf1) cancelAnimationFrame(raf1);
        if (raf2) cancelAnimationFrame(raf2);
      };
    }, [activeJob, settledImagesCount, triggerCapture]);

    // Fixed per-job deadline for embedded images so partial image loads never reset the timeout.
    useEffect(() => {
      if (!activeJob || activeJob.layout.images.length === 0) return;
      const { key, layout } = activeJob;
      const deadlineTimer = setTimeout(() => {
        triggerCapture(key, layout);
      }, IMAGE_READY_TIMEOUT_MS);
      return () => clearTimeout(deadlineTimer);
    }, [activeJob, triggerCapture]);

    const handleImageSettledForJob = useCallback((jobKey: number) => {
      if (pendingRef.current?.key !== jobKey) return;
      setSettledImagesCount((c) => c + 1);
    }, []);

    const brandTransform = useMemo(() => {
      if (!activeJob) return undefined;
      const bm = activeJob.layout.brandMark;
      const s = bm.size / 1024;
      return `translate(${bm.x}, ${bm.y}) scale(${s})`;
    }, [activeJob]);

    if (!activeJob) return null;

    const { key: jobKey, layout } = activeJob;
    const mounted = computeSvgMountedDimensions(layout.renderWidth, layout.renderHeight, PixelRatio.get());

    return (
      <View
        pointerEvents="none"
        collapsable={false}
        style={[styles.host, { width: mounted.width, height: mounted.height }]}
      >
        <Svg
          key={jobKey}
          ref={(node) => {
            svgRef.current = node as unknown as SvgWithDataUrl | null;
          }}
          width={mounted.width}
          height={mounted.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
        >
          <Defs>
            {layout.images.map((img, idx) => (
              <ClipPath key={`clip-${jobKey}-${idx}`} id={`sh-img-clip-${jobKey}-${idx}`}>
                <Rect x={img.x} y={img.y} width={img.width} height={img.height} rx={img.rx} ry={img.rx} />
              </ClipPath>
            ))}
          </Defs>

          <Rect x={0} y={0} width={layout.width} height={layout.height} fill={layout.background} />

          {layout.rects.map((r, idx) => (
            <Rect
              key={`r-${idx}`}
              x={r.x}
              y={r.y}
              width={r.width}
              height={r.height}
              rx={r.rx ?? 0}
              ry={r.rx ?? 0}
              fill={r.fill ?? 'none'}
              stroke={r.stroke}
              strokeWidth={r.strokeWidth}
              opacity={r.opacity}
            />
          ))}

          {layout.lines.map((l, idx) => (
            <Line
              key={`l-${idx}`}
              x1={l.x1}
              y1={l.y1}
              x2={l.x2}
              y2={l.y2}
              stroke={l.stroke}
              strokeWidth={l.strokeWidth ?? 1}
              opacity={l.opacity}
            />
          ))}

          {layout.circles.map((c, idx) => (
            <Circle key={`c-${idx}`} cx={c.cx} cy={c.cy} r={c.r} fill={c.fill} opacity={c.opacity} />
          ))}

          {layout.images.map((img, idx) => (
            <G key={`img-${jobKey}-${idx}`}>
              <SvgImage
                x={img.x}
                y={img.y}
                width={img.width}
                height={img.height}
                href={{ uri: img.href }}
                preserveAspectRatio="xMidYMid meet"
                clipPath={`url(#sh-img-clip-${jobKey}-${idx})`}
                onLoad={() => handleImageSettledForJob(jobKey)}
              />
              <Rect
                x={img.x}
                y={img.y}
                width={img.width}
                height={img.height}
                rx={img.rx}
                ry={img.rx}
                fill="none"
                stroke={img.borderColor}
                strokeWidth={1}
              />
            </G>
          ))}

          {layout.texts.map((t, idx) => (
            <SvgText
              key={`t-${idx}`}
              x={t.x}
              y={t.y}
              fill={t.fill}
              fontSize={t.fontSize}
              fontWeight={t.fontWeight ?? '400'}
              fontFamily={t.fontFamily === 'mono' ? MONO_FONT : SANS_FONT}
              textAnchor={t.textAnchor ?? 'start'}
              opacity={t.opacity}
            >
              {t.text}
            </SvgText>
          ))}

          {brandTransform ? (
            <G transform={brandTransform} fill="none" strokeWidth={88} strokeLinecap="round" strokeLinejoin="round">
              <Path d="M 272 592 L 272 432 A 160 160 0 0 1 592 432 L 592 592" stroke={layout.brandMark.accentColor} />
              <Path d="M 752 432 L 752 592 A 160 160 0 0 1 432 592 L 432 432" stroke={layout.brandMark.neutralColor} />
            </G>
          ) : null}
        </Svg>
      </View>
    );
  },
);

const styles = StyleSheet.create({
  host: {
    position: 'absolute',
    left: 0,
    top: 0,
    opacity: 0.01,
    overflow: 'hidden',
  },
});
