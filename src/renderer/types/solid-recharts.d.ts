import type { JSX } from '@solidjs/web';

export interface TooltipPayloadItem {
  dataKey?: string | number;
  name?: string | number;
  value?: number | string | null;
  color?: string;
  payload?: Record<string, unknown>;
}

export interface TooltipContentProps {
  active?: boolean;
  label?: string | number;
  payload?: readonly TooltipPayloadItem[];
}

export interface ResponsiveContainerProps {
  width?: string | number;
  height?: string | number;
  minWidth?: string | number;
  minHeight?: string | number;
  initialDimension?: { width: number; height: number };
  children: JSX.Element;
}

export interface BarChartClickState {
  activeLabel?: string | number;
  activeTooltipIndex?: number | string;
}

export interface BarChartProps {
  data?: readonly Record<string, unknown>[];
  margin?: { top?: number; right?: number; bottom?: number; left?: number };
  barCategoryGap?: string | number;
  onClick?: (state: BarChartClickState) => void;
  children?: JSX.Element;
}

export interface CartesianGridProps {
  vertical?: boolean;
  horizontal?: boolean;
  stroke?: string;
  strokeDasharray?: string;
}

export interface XAxisProps {
  dataKey?: string;
  tickLine?: boolean;
  axisLine?: boolean;
  minTickGap?: number;
  tickMargin?: number;
  stroke?: string;
  tickFormatter?: (value: unknown, index: number) => string;
}

export interface YAxisProps {
  tickLine?: boolean;
  axisLine?: boolean;
  width?: number | 'auto';
  tickCount?: number;
  stroke?: string;
  tickFormatter?: (value: unknown, index: number) => string;
}

export interface TooltipProps {
  cursor?: boolean | Record<string, unknown>;
  content?: JSX.Element | ((props: TooltipContentProps) => JSX.Element);
}

export interface BarStackProps {
  stackId?: string | number;
  radius?: number | [number, number, number, number];
  children?: JSX.Element;
}

export interface BarProps {
  dataKey: string;
  name?: string;
  fill?: string;
  stackId?: string | number;
  maxBarSize?: number;
  radius?: number | [number, number, number, number];
  isAnimationActive?: boolean;
}

export function ResponsiveContainer(props: ResponsiveContainerProps): JSX.Element;
export function BarChart(props: BarChartProps): JSX.Element;
export function CartesianGrid(props: CartesianGridProps): JSX.Element;
export function XAxis(props: XAxisProps): JSX.Element;
export function YAxis(props: YAxisProps): JSX.Element;
export function Tooltip(props: TooltipProps): JSX.Element;
export function BarStack(props: BarStackProps): JSX.Element;
export function Bar(props: BarProps): JSX.Element;
