export interface TopicStore {
  name: string;
  key: string;
  multiId: number;
  times: number[];
  fields: Record<string, number[]>;
}

export interface LogEntry {
  t: number;
  level: number;
  message: string;
}

export interface ParamRow {
  name: string;
  initial: number | string;
  changes: Array<{ t: number; value: number | string }>;
}

export interface ArmSegment {
  startT: number;
  endT: number;
  /** 0 = 未解锁(黑), 1 = 已解锁(绿), 2 = Kill(黄) */
  state: 0 | 1 | 2;
}

export interface ClipEvent {
  t: number;
  axis: string;
  source: string;
  severity: number;
}

export interface ParsedUlogPayload {
  ok: boolean;
  error?: string;
  info: Record<string, unknown>;
  durSec: number;
  skippedCount: number;
  topics: Record<string, TopicStore>;
  topicFields: Record<string, string[]>;
  params: ParamRow[];
  logs: LogEntry[];
  armSegments: ArmSegment[];
  clipEvents: ClipEvent[];
}

export interface PresetDef {
  id: string;
  label: string;
  group: string;
  defaultEnabled: boolean;
  core?: boolean;
}

export interface CustomSeriesConfig {
  id: string;
  topic: string;
  field: string;
  label: string;
  color: string;
  dash: boolean;
  scale: number;
}

export interface CustomChartConfig {
  id: string;
  title: string;
  unit: string;
  enabled: boolean;
  series: CustomSeriesConfig[];
}

export interface SeriesInput {
  label: string;
  times: number[];
  values: number[];
  color?: string;
  dash?: number[];
  width?: number;
}

export interface LogListItem {
  id: string;
  title: string;
  description: string;
  original_filename: string;
  display_name: string;
  date: string;
  import_ts?: number;
  log_num?: number | null;
  log_time?: string;
  log_time_ts?: number;
  rating: string;
  source: string;
  duration_s: number;
  mav_type: string;
  estimator: string;
  hardware: string;
  software: string;
  software_version: string;
  num_errors: number;
  num_warnings: number;
  start_time_utc: number;
  size_bytes: number;
  file_exists: boolean;
  status: 'ready' | 'parsing' | 'error' | 'missing' | 'unparsed';
  status_msg: string;
}

export interface PidAxisResult {
  axis: string;
  error?: string;
  time_ms?: number[];
  low_mean?: number[];
  low_std?: number[];
  high_mean?: number[];
  high_std?: number[];
  metrics_low?: { peak?: number; overshoot_pct?: number; rise_ms?: number | null; settled_ms?: number | null };
  metrics_high?: { peak?: number; overshoot_pct?: number; rise_ms?: number | null; settled_ms?: number | null };
}

export interface PsdResult {
  ok: boolean;
  error?: string;
  sample_rate_hz?: number;
  freqs_hz?: number[];
  channels?: Record<string, number[]>;
  peaks?: Array<{ channel: string; freq_hz: number; db: number }>;
}

export interface SpectrogramResult {
  ok: boolean;
  error?: string;
  title?: string;
  sample_rate_hz?: number;
  t_start?: number;
  t_end?: number;
  f_min?: number;
  f_max?: number;
  db_min?: number;
  db_max?: number;
  n_freq?: number;
  n_time?: number;
  data_b64?: string;
}

export interface AnalysisJson {
  ok: boolean;
  error?: string;
  pid?: { ok: boolean; error?: string; axes?: PidAxisResult[] };
  spectra?: { gyro?: PsdResult; accel?: PsdResult };
  spectrograms?: { accel?: SpectrogramResult; gyro?: SpectrogramResult; ang_accel?: SpectrogramResult };
  health?: { items?: Array<{ label: string; value: string; level: 'ok' | 'warn' | 'danger' }> };
}
