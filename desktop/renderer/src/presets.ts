import type { CustomChartConfig, PresetDef } from './types';

export const PRESET_STORAGE_KEY = 'px4_fr_enabled_presets_v3';
export const CUSTOM_CHARTS_STORAGE_KEY = 'px4_fr_custom_charts_v1';
export const CHART_TITLE_SIDE_KEY = 'px4_fr_chart_title_side_v1';

export type ChartTitleSide = 'left' | 'right';

export function loadChartTitleSide(): ChartTitleSide {
  try {
    const v = localStorage.getItem(CHART_TITLE_SIDE_KEY);
    if (v === 'right' || v === 'left') return v;
  } catch {
    // ignore
  }
  return 'left';
}

export function saveChartTitleSide(side: ChartTitleSide): void {
  try {
    localStorage.setItem(CHART_TITLE_SIDE_KEY, side);
  } catch {
    // ignore
  }
}

export const PRESETS: PresetDef[] = [
  { id: 'roll_angle', label: 'Roll 角度跟踪', group: '姿态与角速度', defaultEnabled: true, core: true },
  { id: 'pitch_angle', label: 'Pitch 角度跟踪', group: '姿态与角速度', defaultEnabled: true, core: true },
  { id: 'yaw_angle', label: 'Yaw 角度跟踪', group: '姿态与角速度', defaultEnabled: true, core: true },
  { id: 'roll_rate', label: 'Roll 角速度跟踪', group: '姿态与角速度', defaultEnabled: true, core: true },
  { id: 'pitch_rate', label: 'Pitch 角速度跟踪', group: '姿态与角速度', defaultEnabled: true, core: true },
  { id: 'yaw_rate', label: 'Yaw 角速度跟踪', group: '姿态与角速度', defaultEnabled: true, core: true },
  { id: 'motors_mix', label: '电机 / 混控输出', group: '执行器与控制', defaultEnabled: true, core: true },
  { id: 'rc_input', label: '遥控输入 (RC)', group: '执行器与控制', defaultEnabled: false },
  { id: 'raw_accel', label: '原始加速度 (IMU)', group: '传感器与振动', defaultEnabled: true, core: true },
  { id: 'raw_gyro', label: '原始角速度 (IMU)', group: '传感器与振动', defaultEnabled: true, core: true },
  { id: 'vibration_metrics', label: '震动指标 (Vibration)', group: '传感器与振动', defaultEnabled: true, core: true },
  { id: 'spec_accel', label: '加速度震动频谱图 (2D)', group: '传感器与振动', defaultEnabled: true, core: true },
  { id: 'spec_gyro', label: '角速度震动频谱图 (2D)', group: '传感器与振动', defaultEnabled: true, core: true },
  { id: 'imu_clip', label: 'IMU 削波事件条', group: '传感器与振动', defaultEnabled: true, core: true },
  { id: 'altitude', label: '相对高度与垂直速度', group: '位置与估计', defaultEnabled: true },
  { id: 'local_xy', label: '水平位置与速度 (NE)', group: '位置与估计', defaultEnabled: false },
  { id: 'ekf_innov', label: 'EKF2 检验比 (新息)', group: '位置与估计', defaultEnabled: false },
  { id: 'battery', label: '电池电压与电流', group: '电源', defaultEnabled: true },
];

export const PALETTE = [
  '#38bdf8',
  '#22c55e',
  '#f59e0b',
  '#ef4444',
  '#a78bfa',
  '#fb7185',
  '#2dd4bf',
  '#e8891c',
  '#93c5fd',
  '#facc15',
];

export function loadEnabledPresets(): Set<string> {
  try {
    const raw = localStorage.getItem(PRESET_STORAGE_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        return new Set(arr.filter((x) => typeof x === 'string'));
      }
    }
  } catch {
    // ignore
  }
  return new Set(PRESETS.filter((p) => p.defaultEnabled).map((p) => p.id));
}

export function saveEnabledPresets(set: Set<string>): void {
  try {
    localStorage.setItem(PRESET_STORAGE_KEY, JSON.stringify([...set]));
  } catch {
    // ignore
  }
}

export function loadCustomCharts(): CustomChartConfig[] {
  try {
    const raw = localStorage.getItem(CUSTOM_CHARTS_STORAGE_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        return arr;
      }
    }
  } catch {
    // ignore
  }
  return [];
}

export function saveCustomCharts(charts: CustomChartConfig[]): void {
  try {
    localStorage.setItem(CUSTOM_CHARTS_STORAGE_KEY, JSON.stringify(charts));
  } catch {
    // ignore
  }
}
