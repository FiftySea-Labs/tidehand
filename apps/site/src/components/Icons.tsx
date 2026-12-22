import type { JSX } from 'solid-js';

export interface IconProps {
  size?: number;
  class?: string;
}

const base = (size = 16): JSX.SvgSVGAttributes<SVGSVGElement> => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': 1.6,
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true',
});

export function DownloadIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <path d="M12 3v12m0 0l-4-4m4 4l4-4" />
      <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
    </svg>
  );
}

export function PlayIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <polygon points="7 4 20 12 7 20 7 4" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function CheckIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <path d="M5 13l4 4L19 7" />
    </svg>
  );
}

export function UndoIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <path d="M9 14L4 9l5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
    </svg>
  );
}

export function SparkleIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <path d="M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6L4.5 10.5l5.6-1.9L12 3z" />
    </svg>
  );
}

export function ShieldIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <path d="M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z" />
      <path d="M9.5 12l1.8 1.8L15 10" />
    </svg>
  );
}

export function LockIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <rect x="5" y="11" width="14" height="10" rx="2.5" />
      <path d="M8 11V7.5a4 4 0 0 1 8 0V11" />
    </svg>
  );
}

export function SearchIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-3.8-3.8" />
    </svg>
  );
}

export function FlowIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <rect x="3" y="4" width="6" height="6" rx="1.5" />
      <rect x="15" y="4" width="6" height="6" rx="1.5" />
      <rect x="15" y="14" width="6" height="6" rx="1.5" />
      <path d="M9 7h6M12 7v10h3" />
    </svg>
  );
}

export function FolderIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <path d="M3 7a2 2 0 0 1 2-2h4.2l2 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
    </svg>
  );
}

export function GlobeIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <circle cx="12" cy="12" r="9" />
      <path d="M3.6 9h16.8M3.6 15h16.8" />
      <path d="M12 3a13.5 13.5 0 0 0 0 18M12 3a13.5 13.5 0 0 1 0 18" />
    </svg>
  );
}

export function TerminalIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M7.5 9.5l3 2.5-3 2.5M12.5 15h4" />
    </svg>
  );
}

export function InboxIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <path d="M4 13V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v7" />
      <path d="M4 13h4.5l1.5 2.5h4l1.5-2.5H20v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-5z" />
    </svg>
  );
}

export function UsersIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M3 19a6 6 0 0 1 12 0" />
      <circle cx="17" cy="9" r="2.5" />
      <path d="M16.5 14.2a4.8 4.8 0 0 1 4.5 4.8" />
    </svg>
  );
}

export function CopyIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

export function ArrowUpIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <path d="M12 19V5m0 0l-5 5m5-5l5 5" />
    </svg>
  );
}

export function ChevronDownIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

export function ExternalIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <path d="M14 4h6v6" />
      <path d="M10 14L20 4" />
      <path d="M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" />
    </svg>
  );
}

export function ArrowRightIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <path d="M5 12h14m0 0l-5-5m5 5l-5 5" />
    </svg>
  );
}

export function ArrowLeftIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <path d="M19 12H5m0 0l5-5m-5 5l5 5" />
    </svg>
  );
}

export function BookOpenIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <path d="M2.5 5.5A2.5 2.5 0 0 1 5 3h5.5a2 2 0 0 1 1.5.7A2 2 0 0 1 13.5 3H19a2.5 2.5 0 0 1 2.5 2.5v12.5a1 1 0 0 1-1 1h-6.5a2 2 0 0 0-2 2 2 2 0 0 0-2-2H3.5a1 1 0 0 1-1-1V5.5z" />
      <path d="M12 4.5V19" />
    </svg>
  );
}

export function PenToolIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <path d="M12 19l7-7 3 3-7 7-3-3z" />
      <path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z" />
      <path d="M2 2l7.5 7.5" />
      <circle cx="11" cy="11" r="1.5" />
    </svg>
  );
}

export function CpuIcon(p: IconProps) {
  return (
    <svg {...base(p.size)} class={p.class}>
      <rect x="6" y="6" width="12" height="12" rx="2" />
      <rect x="9.5" y="9.5" width="5" height="5" rx="0.8" />
      <path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" />
    </svg>
  );
}
