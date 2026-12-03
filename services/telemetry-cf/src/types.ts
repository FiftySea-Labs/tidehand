export interface Env {
  TIDEHAND_METRICS?: AnalyticsEngineDataset;
  RL_TELEMETRY_IP?: RateLimit;
  TELEMETRY_ENV?: string;
}

export interface TelemetryAnalyticsPoint {
  indexes: [string];
  blobs: string[];
  doubles: number[];
}
