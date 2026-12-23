import uPlot from 'uplot';
import { lowerBound, lttbIndices } from './lttb';
import { PALETTE } from './presets';
import type { SeriesInput } from './types';

export interface SyncedChartHandle {
  plot: uPlot;
  card: HTMLElement;
  resetY: () => void;
  zoomY: (factor: number) => void;
  setYAuto: (auto: boolean) => void;
  destroy: () => void;
}

export class ChartSyncBus {
  private handles: SyncedChartHandle[] = [];
  private listeners: Array<() => void> = [];
  private syncGroup = uPlot.sync('px4-fr-sync');
  private updatingRange = false;

  fullMinT = 0;
  fullMaxT = 1;
  viewMinT = 0;
  viewMaxT = 1;
  cursorT: number | null = null;

  onChange(fn: () => void): void {
    this.listeners.push(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  setFullRange(minT: number, maxT: number, initialViewMin?: number, initialViewMax?: number): void {
    this.fullMinT = Number.isFinite(minT) ? minT : 0;
    this.fullMaxT = Number.isFinite(maxT) && maxT > this.fullMinT ? maxT : this.fullMinT + 1;
    const vMin =
      initialViewMin !== undefined && Number.isFinite(initialViewMin)
        ? Math.max(this.fullMinT, Math.min(this.fullMaxT - 0.1, initialViewMin))
        : this.fullMinT;
    const vMax =
      initialViewMax !== undefined && Number.isFinite(initialViewMax)
        ? Math.max(vMin + 0.1, Math.min(this.fullMaxT, initialViewMax))
        : this.fullMaxT;
    this.viewMinT = vMin;
    this.viewMaxT = vMax;
    this.emit();
  }

  broadcastTimeRange(minT: number, maxT: number, source?: uPlot): void {
    if (this.updatingRange) return;
    let lo = Math.max(this.fullMinT, minT);
    let hi = Math.min(this.fullMaxT, maxT);
    const minSpan = Math.max(0.05, (this.fullMaxT - this.fullMinT) * 0.0005);
    if (hi - lo < minSpan) {
      const c = (lo + hi) * 0.5;
      lo = Math.max(this.fullMinT, c - minSpan * 0.5);
      hi = Math.min(this.fullMaxT, lo + minSpan);
    }
    this.viewMinT = lo;
    this.viewMaxT = hi;
    this.updatingRange = true;
    try {
      for (const h of this.handles) {
        if (h.plot !== source) {
          h.plot.setScale('x', { min: lo, max: hi });
        }
      }
    } finally {
      this.updatingRange = false;
    }
    this.emit();
  }

  zoomAround(centerT: number, factor: number): void {
    const span = this.viewMaxT - this.viewMinT;
    const ratio = span > 0 ? (centerT - this.viewMinT) / span : 0.5;
    const newSpan = Math.min(this.fullMaxT - this.fullMinT, Math.max(0.05, span * factor));
    const lo = centerT - newSpan * ratio;
    this.broadcastTimeRange(lo, lo + newSpan);
  }

  panByFraction(fraction: number): void {
    const span = this.viewMaxT - this.viewMinT;
    const shift = span * fraction;
    let lo = this.viewMinT + shift;
    let hi = this.viewMaxT + shift;
    if (lo < this.fullMinT) {
      lo = this.fullMinT;
      hi = Math.min(this.fullMaxT, lo + span);
    } else if (hi > this.fullMaxT) {
      hi = this.fullMaxT;
      lo = Math.max(this.fullMinT, hi - span);
    }
    this.broadcastTimeRange(lo, hi);
  }

  jumpToWindow(centerT: number, halfSpanSec = 4.0): void {
    const lo = Math.max(this.fullMinT, centerT - halfSpanSec);
    const hi = Math.min(this.fullMaxT, centerT + halfSpanSec);
    this.broadcastTimeRange(lo, hi);
  }

  resetAllZoom(): void {
    this.broadcastTimeRange(this.fullMinT, this.fullMaxT);
    for (const h of this.handles) h.resetY();
  }

  register(h: SyncedChartHandle): void {
    this.handles.push(h);
  }

  getSyncGroup() {
    return this.syncGroup;
  }

  destroyAll(): void {
    for (const h of this.handles) {
      try {
        this.syncGroup.unsub(h.plot);
        h.plot.destroy();
      } catch {
        // ignore
      }
    }
    this.handles = [];
  }
}

/** Merge multiple asynchronous time-series onto a unified time grid with LTTB downsampling */
function buildAlignedData(
  seriesList: SeriesInput[],
  maxPoints = 2200,
): { data: uPlot.AlignedData; minT: number; maxT: number } {
  const valid = seriesList.filter((s) => s.times.length > 0 && s.values.length > 0);
  if (valid.length === 0) {
    return { data: [[], []], minT: 0, maxT: 1 };
  }

  // Pick the densest series as base time axis and downsample with LTTB on its first channel
  let base = valid[0];
  for (let i = 1; i < valid.length; i++) {
    if (valid[i].times.length > base.times.length) base = valid[i];
  }

  let baseTimes: number[];
  if (base.times.length > maxPoints) {
    const idxs = lttbIndices(base.times, base.values, 0, base.times.length, maxPoints);
    baseTimes = idxs.map((idx) => base.times[idx]);
  } else {
    baseTimes = base.times.slice();
  }

  const alignedCols: Array<Array<number | null>> = valid.map((s) => {
    const out = new Array<number | null>(baseTimes.length);
    const st = s.times;
    const sv = s.values;
    for (let i = 0; i < baseTimes.length; i++) {
      const t = baseTimes[i];
      if (t < st[0] - 0.5 || t > st[st.length - 1] + 0.5) {
        out[i] = null;
        continue;
      }
      const pos = lowerBound(st, t);
      if (pos === 0) {
        const v = sv[0];
        out[i] = Number.isFinite(v) ? v : null;
      } else if (pos >= st.length) {
        const v = sv[sv.length - 1];
        out[i] = Number.isFinite(v) ? v : null;
      } else {
        const t0 = st[pos - 1];
        const t1 = st[pos];
        const v0 = sv[pos - 1];
        const v1 = sv[pos];
        if (!Number.isFinite(v0) || !Number.isFinite(v1)) {
          out[i] = Number.isFinite(v0) ? v0 : Number.isFinite(v1) ? v1 : null;
        } else if (t1 - t0 > 1e-9) {
          const frac = (t - t0) / (t1 - t0);
          out[i] = v0 + (v1 - v0) * frac;
        } else {
          out[i] = v0;
        }
      }
    }
    return out;
  });

  return {
    data: [baseTimes, ...alignedCols] as uPlot.AlignedData,
    minT: baseTimes[0],
    maxT: baseTimes[baseTimes.length - 1],
  };
}

/** Compute visible Y min/max within [minT, maxT] across all series in AlignedData */
function computeVisibleYBounds(data: uPlot.AlignedData, minT: number, maxT: number): [number, number] | null {
  const xs = data[0];
  if (!xs || xs.length === 0) return null;
  let lo = Infinity;
  let hi = -Infinity;
  const i0 = Math.max(0, lowerBound(xs, minT));
  const i1 = Math.min(xs.length - 1, lowerBound(xs, maxT));
  for (let s = 1; s < data.length; s++) {
    const col = data[s];
    for (let i = i0; i <= i1; i++) {
      const v = col[i];
      if (v !== null && v !== undefined && Number.isFinite(v)) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  if (hi - lo < 1e-6) {
    const pad = Math.max(1, Math.abs(lo) * 0.1);
    return [lo - pad, hi + pad];
  }
  const pad = (hi - lo) * 0.08;
  return [lo - pad, hi + pad];
}

export function createSyncedChartCard(
  parent: HTMLElement,
  bus: ChartSyncBus,
  title: string,
  unit: string,
  seriesList: SeriesInput[],
  height = 205,
): SyncedChartHandle | null {
  const valid = seriesList.filter((s) => s.times.length > 0 && s.values.length > 0);
  if (valid.length === 0) return null;

  const card = document.createElement('div');
  card.className = 'chart-card';

  const bodyRow = document.createElement('div');
  bodyRow.className = 'chart-body-row';

  // Left side rail: chart title + unit (saves full top header row for plot height)
  const sideMeta = document.createElement('div');
  sideMeta.className = 'chart-side-meta';
  sideMeta.title = unit ? `${title} (${unit})` : title;
  const titleEl = document.createElement('div');
  titleEl.className = 'chart-title';
  titleEl.textContent = title;
  sideMeta.appendChild(titleEl);
  if (unit) {
    const unitEl = document.createElement('div');
    unitEl.className = 'chart-unit mono';
    unitEl.textContent = unit;
    sideMeta.appendChild(unitEl);
  }

  const mainCol = document.createElement('div');
  mainCol.className = 'chart-main-col';

  const host = document.createElement('div');
  host.className = 'chart-host';

  const footer = document.createElement('div');
  footer.className = 'chart-footer';

  const legendSlot = document.createElement('div');
  legendSlot.className = 'chart-legend-slot';

  const controls = document.createElement('div');
  controls.className = 'chart-y-controls';

  const yAutoBtn = document.createElement('button');
  yAutoBtn.className = 'cy-btn active';
  yAutoBtn.title = '切换 Y 轴自动缩放 / 手动锁定（也可在左侧 Y 轴上滚轮/拖拽，或 Shift+滚轮缩放 Y）';
  yAutoBtn.textContent = 'AUTO';

  const yZoomInBtn = document.createElement('button');
  yZoomInBtn.className = 'cy-btn cy-btn-sym';
  yZoomInBtn.title = '放大此图 Y 轴';
  yZoomInBtn.textContent = '+';

  const yZoomOutBtn = document.createElement('button');
  yZoomOutBtn.className = 'cy-btn cy-btn-sym';
  yZoomOutBtn.title = '缩小此图 Y 轴';
  yZoomOutBtn.textContent = '-';

  const yResetBtn = document.createElement('button');
  yResetBtn.className = 'cy-btn cy-btn-wide';
  yResetBtn.title = '重置此图 Y 轴范围';
  yResetBtn.textContent = '重置';

  controls.append(yAutoBtn, yZoomInBtn, yZoomOutBtn, yResetBtn);
  footer.append(legendSlot, controls);

  mainCol.append(host, footer);
  bodyRow.append(sideMeta, mainCol);
  card.appendChild(bodyRow);
  parent.appendChild(card);

  const { data } = buildAlignedData(valid);
  const width = Math.max(420, host.clientWidth || parent.clientWidth - 110 || 800);

  let yManual = false;
  let yMin = 0;
  let yMax = 1;

  const updateYBadge = () => {
    yAutoBtn.classList.toggle('active', !yManual);
    yAutoBtn.classList.toggle('locked', yManual);
  };

  const applyYRange = (lo: number, hi: number) => {
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi - lo < 1e-7) return;
    yManual = true;
    yMin = lo;
    yMax = hi;
    plot.setScale('y', { min: yMin, max: yMax });
    updateYBadge();
  };

  const getCurrentY = (): [number, number] => {
    const sy = plot.scales.y;
    if (sy && Number.isFinite(sy.min) && Number.isFinite(sy.max)) {
      return [sy.min!, sy.max!];
    }
    return computeVisibleYBounds(data, bus.viewMinT, bus.viewMaxT) ?? [-1, 1];
  };

  const zoomYAt = (centerVal: number, factor: number) => {
    const [curMin, curMax] = getCurrentY();
    const span = curMax - curMin;
    if (!Number.isFinite(span) || span <= 0) return;
    const ratio = (centerVal - curMin) / span;
    const newSpan = Math.max(1e-6, span * factor);
    const lo = centerVal - newSpan * ratio;
    applyYRange(lo, lo + newSpan);
  };

  const resetY = () => {
    yManual = false;
    const b = computeVisibleYBounds(data, bus.viewMinT, bus.viewMaxT);
    if (b) plot.setScale('y', { min: b[0], max: b[1] });
    updateYBadge();
  };

  const uSeries: uPlot.Series[] = [
    { label: '时间(s)' },
    ...valid.map((s, idx) => ({
      label: s.label,
      stroke: s.color ?? PALETTE[idx % PALETTE.length],
      width: s.width ?? 1.5,
      dash: s.dash,
      points: { show: false },
    })),
  ];

  const opts: uPlot.Options = {
    width,
    height,
    padding: [6, 8, 0, 0],
    cursor: {
      sync: { key: bus.getSyncGroup().key, setSeries: false },
      drag: { x: false, y: false }, // custom drag handler handles X zoom / Alt pan / Y-axis drag
      x: true,
      y: true,
    },
    legend: { show: true },
    scales: {
      x: { time: false, min: bus.viewMinT, max: bus.viewMaxT },
      y: {
        auto: false,
        range: (_u, dMin, dMax) => {
          if (yManual) return [yMin, yMax];
          const vis = computeVisibleYBounds(data, bus.viewMinT, bus.viewMaxT);
          if (vis) return vis;
          if (Number.isFinite(dMin) && Number.isFinite(dMax) && dMax > dMin) {
            const pad = (dMax - dMin) * 0.08;
            return [dMin - pad, dMax + pad];
          }
          return [-1, 1];
        },
      },
    },
    axes: [
      {
        stroke: '#667085',
        grid: { stroke: 'rgba(52,59,71,0.45)', width: 1 },
        ticks: { stroke: 'rgba(52,59,71,0.7)', width: 1, size: 4 },
        font: '10px "Intel One Mono", "JetBrains Mono", monospace',
        size: 22,
        gap: 2,
        values: (_u, vals) => vals.map((v) => `${v.toFixed(1)}s`),
      },
      {
        stroke: '#98a2b3',
        grid: { stroke: 'rgba(52,59,71,0.45)', width: 1 },
        ticks: { stroke: 'rgba(52,59,71,0.7)', width: 1, size: 4 },
        font: '10px "Intel One Mono", "JetBrains Mono", monospace',
        size: 52,
        gap: 4,
      },
    ],
    series: uSeries,
    hooks: {
      setCursor: [
        (u) => {
          if (u.cursor.left !== undefined && u.cursor.left >= 0) {
            const t = u.posToVal(u.cursor.left, 'x');
            if (Number.isFinite(t)) bus.cursorT = t;
          }
        },
      ],
    },
  };

  const plot = new uPlot(opts, data, host);
  bus.getSyncGroup().sub(plot);

  // Move uPlot's live legend into the shared bottom bar, flush with AUTO / + / - / 重置
  const legendEl = plot.root.querySelector('.u-legend');
  if (legendEl) {
    legendSlot.appendChild(legendEl);
  }

  // Subtle selection overlay for horizontal drag-to-zoom X
  const selOverlay = document.createElement('div');
  selOverlay.className = 'chart-drag-sel hidden';
  plot.over.appendChild(selOverlay);

  // Track Y-axis gutter hover/drag/wheel (native DOM on plot.root)
  const overEl = plot.over;
  const rootEl = plot.root;

  // Helper: check if mouse X is inside left Y-axis gutter
  const isOverYGutter = (clientX: number): boolean => {
    const overRect = overEl.getBoundingClientRect();
    const rootRect = rootEl.getBoundingClientRect();
    return clientX >= rootRect.left && clientX < overRect.left;
  };

  // Wheel handler on whole chart root
  rootEl.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      e.stopPropagation();
      const overRect = overEl.getBoundingClientRect();
      const factor = e.deltaY < 0 ? 0.8 : 1.25;

      // Shift+wheel anywhere OR wheel over left Y-axis gutter -> zoom ONLY THIS CHART'S Y!
      if (e.shiftKey || isOverYGutter(e.clientX)) {
        const yPx = Math.max(0, Math.min(overRect.height, e.clientY - overRect.top));
        const val = plot.posToVal(yPx, 'y');
        const [curMin, curMax] = getCurrentY();
        zoomYAt(Number.isFinite(val) ? val : (curMin + curMax) * 0.5, factor);
        return;
      }

      // Normal wheel -> zoom X synced across ALL charts
      const xPx = Math.max(0, Math.min(overRect.width, e.clientX - overRect.left));
      const t = plot.posToVal(xPx, 'x');
      bus.zoomAround(Number.isFinite(t) ? t : (bus.viewMinT + bus.viewMaxT) * 0.5, factor);
    },
    { passive: false },
  );

  // Y-axis gutter vertical drag pan + double-click reset Y
  rootEl.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !isOverYGutter(e.clientX)) return;
    e.preventDefault();
    const startY = e.clientY;
    const [initMin, initMax] = getCurrentY();
    const hPx = overEl.getBoundingClientRect().height || 1;
    const valPerPx = (initMax - initMin) / hPx;
    rootEl.style.cursor = 'ns-resize';

    const onMove = (me: MouseEvent) => {
      const dy = me.clientY - startY;
      applyYRange(initMin + dy * valPerPx, initMax + dy * valPerPx);
    };
    const onUp = () => {
      rootEl.style.cursor = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  rootEl.addEventListener('dblclick', (e) => {
    if (isOverYGutter(e.clientX)) {
      e.preventDefault();
      e.stopPropagation();
      resetY();
    }
  });

  // Plot area drag:
  // - Normal drag: horizontal X range zoom (synced)
  // - Alt + drag (or middle/right button): pan X (synced) + pan Y (single chart if locked)
  overEl.addEventListener('mousedown', (e) => {
    if (e.button !== 0 && e.button !== 1) return;
    e.preventDefault();
    const rect = overEl.getBoundingClientRect();
    const startX = e.clientX - rect.left;
    const startY = e.clientY - rect.top;

    if (e.altKey || e.button === 1) {
      // Pan mode
      const initMinT = bus.viewMinT;
      const initMaxT = bus.viewMaxT;
      const spanT = initMaxT - initMinT;
      const [initMinY, initMaxY] = getCurrentY();
      const spanY = initMaxY - initMinY;

      const onMove = (me: MouseEvent) => {
        const dx = me.clientX - rect.left - startX;
        const dy = me.clientY - rect.top - startY;
        const dt = -(dx / Math.max(1, rect.width)) * spanT;
        bus.broadcastTimeRange(initMinT + dt, initMaxT + dt);
        if (Math.abs(dy) > 2 && yManual) {
          const dVal = (dy / Math.max(1, rect.height)) * spanY;
          applyYRange(initMinY + dVal, initMaxY + dVal);
        }
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    } else {
      // Horizontal zoom select
      let curX = startX;
      selOverlay.classList.remove('hidden');
      selOverlay.style.left = `${startX}px`;
      selOverlay.style.width = '0px';

      const onMove = (me: MouseEvent) => {
        curX = Math.max(0, Math.min(rect.width, me.clientX - rect.left));
        const loPx = Math.min(startX, curX);
        const wPx = Math.abs(curX - startX);
        selOverlay.style.left = `${loPx}px`;
        selOverlay.style.width = `${wPx}px`;
      };
      const onUp = () => {
        selOverlay.classList.add('hidden');
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        if (Math.abs(curX - startX) >= 8) {
          const t0 = plot.posToVal(Math.min(startX, curX), 'x');
          const t1 = plot.posToVal(Math.max(startX, curX), 'x');
          if (Number.isFinite(t0) && Number.isFinite(t1) && t1 - t0 > 0.02) {
            bus.broadcastTimeRange(t0, t1);
          }
        }
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    }
  });

  overEl.addEventListener('dblclick', (e) => {
    e.preventDefault();
    bus.broadcastTimeRange(bus.fullMinT, bus.fullMaxT);
    if (yManual) resetY();
  });

  yAutoBtn.addEventListener('click', () => {
    if (yManual) {
      resetY();
    } else {
      const [lo, hi] = getCurrentY();
      applyYRange(lo, hi);
    }
  });
  yZoomInBtn.addEventListener('click', () => {
    const [lo, hi] = getCurrentY();
    zoomYAt((lo + hi) * 0.5, 0.7);
  });
  yZoomOutBtn.addEventListener('click', () => {
    const [lo, hi] = getCurrentY();
    zoomYAt((lo + hi) * 0.5, 1.4);
  });
  yResetBtn.addEventListener('click', () => resetY());

  const resizeObs = new ResizeObserver(() => {
    const w = host.clientWidth;
    if (w > 100 && Math.abs(w - plot.width) > 4) {
      plot.setSize({ width: w, height });
    }
  });
  resizeObs.observe(host);

  const handle: SyncedChartHandle = {
    plot,
    card,
    resetY,
    zoomY: (factor: number) => {
      const [lo, hi] = getCurrentY();
      zoomYAt((lo + hi) * 0.5, factor);
    },
    setYAuto: (auto: boolean) => {
      if (auto) resetY();
      else {
        const [lo, hi] = getCurrentY();
        applyYRange(lo, hi);
      }
    },
    destroy: () => {
      resizeObs.disconnect();
      try {
        bus.getSyncGroup().unsub(plot);
        plot.destroy();
      } catch {
        // ignore
      }
    },
  };

  bus.register(handle);
  return handle;
}

/** Simple standalone uPlot chart (for PID step response in ms, FFT/PSD in Hz) with Y zoom support */
export function createSimpleChart(
  host: HTMLElement,
  xVals: number[],
  series: Array<{ label: string; values: number[]; color: string; dash?: number[]; width?: number }>,
  xUnit: string,
  yUnit: string,
  height = 200,
): uPlot {
  const width = Math.max(400, host.clientWidth || 720);
  const data = [xVals, ...series.map((s) => s.values)] as uPlot.AlignedData;
  const plot = new uPlot(
    {
      width,
      height,
      padding: [8, 12, 4, 0],
      legend: { show: true },
      cursor: { drag: { x: true, y: true } },
      scales: { x: { time: false }, y: { auto: true } },
      axes: [
        {
          stroke: '#667085',
          grid: { stroke: 'rgba(52,59,71,0.45)', width: 1 },
          font: '11px "Intel One Mono", monospace',
          values: (_u, vals) => vals.map((v) => `${v.toFixed(0)}${xUnit}`),
        },
        {
          stroke: '#98a2b3',
          grid: { stroke: 'rgba(52,59,71,0.45)', width: 1 },
          font: '11px "Intel One Mono", monospace',
          size: 60,
          label: yUnit,
        },
      ],
      series: [
        { label: xUnit },
        ...series.map((s) => ({
          label: s.label,
          stroke: s.color,
          width: s.width ?? 1.7,
          dash: s.dash,
          points: { show: false },
        })),
      ],
    },
    data,
    host,
  );
  const ro = new ResizeObserver(() => {
    const w = host.clientWidth;
    if (w > 100 && Math.abs(w - plot.width) > 4) plot.setSize({ width: w, height });
  });
  ro.observe(host);
  return plot;
}
