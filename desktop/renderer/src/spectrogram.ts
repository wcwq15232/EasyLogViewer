import type { ChartSyncBus } from './chart-engine';
import type { SpectrogramResult } from './types';

// Exact Viridis colormap stops (matching PX4 Flight Review Bokeh Viridis256)
const VIRIDIS_STOPS: Array<[number, number, number, number]> = [
  [0.0, 68, 1, 84],
  [0.14, 72, 40, 120],
  [0.28, 62, 73, 137],
  [0.42, 49, 104, 142],
  [0.56, 38, 130, 142],
  [0.7, 31, 158, 137],
  [0.84, 109, 205, 89],
  [0.95, 194, 223, 35],
  [1.0, 253, 231, 37],
];

const VIRIDIS_LUT = new Uint8Array(256 * 3);
(function initViridisLut() {
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let s0 = VIRIDIS_STOPS[0];
    let s1 = VIRIDIS_STOPS[VIRIDIS_STOPS.length - 1];
    for (let k = 0; k < VIRIDIS_STOPS.length - 1; k++) {
      if (t >= VIRIDIS_STOPS[k][0] && t <= VIRIDIS_STOPS[k + 1][0]) {
        s0 = VIRIDIS_STOPS[k];
        s1 = VIRIDIS_STOPS[k + 1];
        break;
      }
    }
    const f = s1[0] > s0[0] ? (t - s0[0]) / (s1[0] - s0[0]) : 0;
    VIRIDIS_LUT[i * 3] = Math.round(s0[1] + (s1[1] - s0[1]) * f);
    VIRIDIS_LUT[i * 3 + 1] = Math.round(s0[2] + (s1[2] - s0[2]) * f);
    VIRIDIS_LUT[i * 3 + 2] = Math.round(s0[3] + (s1[3] - s0[3]) * f);
  }
})();

function decodeSpectrogramToCanvas(spec: SpectrogramResult): {
  offscreen: HTMLCanvasElement;
  raw: Uint8Array;
} | null {
  if (!spec.ok || !spec.data_b64 || !spec.n_freq || !spec.n_time) return null;
  const binStr = atob(spec.data_b64);
  const nF = spec.n_freq;
  const nT = spec.n_time;
  const raw = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) raw[i] = binStr.charCodeAt(i);
  if (raw.length < nF * nT) return null;

  const offscreen = document.createElement('canvas');
  offscreen.width = nT;
  offscreen.height = nF;
  const ctx = offscreen.getContext('2d');
  if (!ctx) return null;
  const img = ctx.createImageData(nT, nF);
  const dst = img.data;
  for (let i = 0; i < nF * nT; i++) {
    const v = raw[i];
    const o = i * 4;
    dst[o] = VIRIDIS_LUT[v * 3];
    dst[o + 1] = VIRIDIS_LUT[v * 3 + 1];
    dst[o + 2] = VIRIDIS_LUT[v * 3 + 2];
    dst[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return { offscreen, raw };
}

export interface SpectrogramCardHandle {
  redraw: () => void;
  destroy: () => void;
}

export function createSpectrogramCard(
  parent: HTMLElement,
  spec: SpectrogramResult,
  opts: {
    bus?: ChartSyncBus;
    sideTitle: string;
    height?: number;
    useHeaderStyle?: boolean;
  },
): SpectrogramCardHandle | null {
  const decoded = decodeSpectrogramToCanvas(spec);
  if (!decoded) return null;

  const { offscreen, raw } = decoded;
  const height = opts.height ?? 195;
  const nF = spec.n_freq!;
  const nT = spec.n_time!;
  const tStart = spec.t_start ?? 0;
  const tEnd = Math.max(tStart + 0.1, spec.t_end ?? 1);
  const fMin = spec.f_min ?? 0;
  const fMax = Math.max(fMin + 1, spec.f_max ?? 100);
  const dbMin = spec.db_min ?? -80;
  const dbMax = spec.db_max ?? 0;

  const card = document.createElement('div');
  card.className = 'chart-card';

  const canvas = document.createElement('canvas');
  canvas.className = 'spec-canvas';
  canvas.style.height = `${height}px`;

  const readoutEl = document.createElement('span');
  readoutEl.className = 'spec-readout mono';
  readoutEl.textContent = `${spec.sample_rate_hz ?? '--'} Hz · ${dbMin.toFixed(0)} ~ ${dbMax.toFixed(0)} dB`;

  const selOverlay = document.createElement('div');
  selOverlay.className = 'chart-drag-sel hidden';

  const host = document.createElement('div');
  host.className = 'spec-host';
  host.append(canvas, selOverlay);

  if (opts.useHeaderStyle) {
    const header = document.createElement('div');
    header.className = 'chart-header';
    header.innerHTML = `<span class="chart-title">${spec.title || opts.sideTitle}</span>`;
    header.appendChild(readoutEl);
    card.append(header, host);
  } else {
    const bodyRow = document.createElement('div');
    bodyRow.className = 'chart-body-row';

    const sideMeta = document.createElement('div');
    sideMeta.className = 'chart-side-meta';
    sideMeta.title = `${spec.title || opts.sideTitle} (Hz / dB)`;
    sideMeta.innerHTML = `<div class="chart-title">${opts.sideTitle}</div><div class="chart-unit mono">Hz</div>`;

    const mainCol = document.createElement('div');
    mainCol.className = 'chart-main-col';

    const footer = document.createElement('div');
    footer.className = 'chart-footer';
    const labelSpan = document.createElement('span');
    labelSpan.className = 'dim';
    labelSpan.textContent = `${spec.title || opts.sideTitle} (X+Y+Z 功率谱 dB)`;
    footer.append(labelSpan, readoutEl);

    mainCol.append(host, footer);
    bodyRow.append(sideMeta, mainCol);
    card.appendChild(bodyRow);
  }

  parent.appendChild(card);

  const PAD_L = 52;
  const PAD_R = 44; // space for Viridis colorbar + dB ticks
  const PAD_T = 6;
  const PAD_B = 22;

  let hoverX: number | null = null;
  let hoverY: number | null = null;

  const getViewRange = (): [number, number] => {
    if (opts.bus) return [opts.bus.viewMinT, opts.bus.viewMaxT];
    return [tStart, tEnd];
  };

  const redraw = () => {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const w = rect.width;
    const h = rect.height;
    const plotW = Math.max(10, w - PAD_L - PAD_R);
    const plotH = Math.max(10, h - PAD_T - PAD_B);

    ctx.fillStyle = '#0f1216';
    ctx.fillRect(0, 0, w, h);

    const [vMinT, vMaxT] = getViewRange();
    const vSpan = Math.max(0.05, vMaxT - vMinT);
    const specSpan = tEnd - tStart;

    // Intersect [vMinT, vMaxT] with [tStart, tEnd]
    const drawT0 = Math.max(vMinT, tStart);
    const drawT1 = Math.min(vMaxT, tEnd);
    if (drawT1 > drawT0 && specSpan > 0) {
      const srcX = ((drawT0 - tStart) / specSpan) * nT;
      const srcW = Math.max(1, ((drawT1 - drawT0) / specSpan) * nT);
      const dstX = PAD_L + ((drawT0 - vMinT) / vSpan) * plotW;
      const dstW = ((drawT1 - drawT0) / vSpan) * plotW;
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(offscreen, srcX, 0, srcW, nF, dstX, PAD_T, dstW, plotH);
    }

    // Subtle border around spectrogram plot area
    ctx.strokeStyle = 'rgba(52,59,71,0.7)';
    ctx.lineWidth = 1;
    ctx.strokeRect(PAD_L + 0.5, PAD_T + 0.5, plotW - 1, plotH - 1);

    // Y-axis frequency ticks (Hz)
    ctx.font = '10px "Intel One Mono", "JetBrains Mono", monospace';
    ctx.fillStyle = '#98a2b3';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    const yTicks = 5;
    for (let i = 0; i <= yTicks; i++) {
      const frac = i / yTicks;
      const freq = fMin + (fMax - fMin) * (1 - frac);
      const y = PAD_T + frac * plotH;
      ctx.fillText(`${freq.toFixed(0)}`, PAD_L - 6, y);
      if (i > 0 && i < yTicks) {
        ctx.strokeStyle = 'rgba(255,255,255,0.12)';
        ctx.beginPath();
        ctx.moveTo(PAD_L, y);
        ctx.lineTo(PAD_L + plotW, y);
        ctx.stroke();
      }
    }

    // X-axis time ticks (s)
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#667085';
    const xTicks = Math.max(4, Math.min(10, Math.floor(plotW / 100)));
    for (let i = 0; i <= xTicks; i++) {
      const frac = i / xTicks;
      const t = vMinT + vSpan * frac;
      const x = PAD_L + frac * plotW;
      ctx.fillText(`${t.toFixed(1)}s`, x, PAD_T + plotH + 5);
    }

    // Viridis colorbar on right
    const cbX = PAD_L + plotW + 8;
    const cbW = 8;
    const grad = ctx.createLinearGradient(0, PAD_T, 0, PAD_T + plotH);
    for (const [stop, r, g, b] of VIRIDIS_STOPS) {
      grad.addColorStop(1 - stop, `rgb(${r},${g},${b})`);
    }
    ctx.fillStyle = grad;
    ctx.fillRect(cbX, PAD_T, cbW, plotH);
    ctx.strokeStyle = 'rgba(52,59,71,0.8)';
    ctx.strokeRect(cbX + 0.5, PAD_T + 0.5, cbW - 1, plotH - 1);

    ctx.fillStyle = '#98a2b3';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(`${dbMax.toFixed(0)}`, cbX + cbW + 3, PAD_T);
    ctx.textBaseline = 'bottom';
    ctx.fillText(`${dbMin.toFixed(0)}`, cbX + cbW + 3, PAD_T + plotH);

    // Interactive crosshair
    if (
      hoverX !== null &&
      hoverY !== null &&
      hoverX >= PAD_L &&
      hoverX <= PAD_L + plotW &&
      hoverY >= PAD_T &&
      hoverY <= PAD_T + plotH
    ) {
      ctx.strokeStyle = 'rgba(230,235,242,0.55)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hoverX, PAD_T);
      ctx.lineTo(hoverX, PAD_T + plotH);
      ctx.moveTo(PAD_L, hoverY);
      ctx.lineTo(PAD_L + plotW, hoverY);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  };

  // Hover readout + synced zoom/pan when bus is attached
  canvas.addEventListener('mousemove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const plotW = Math.max(10, rect.width - PAD_L - PAD_R);
    const plotH = Math.max(10, rect.height - PAD_T - PAD_B);
    hoverX = x;
    hoverY = y;

    if (x >= PAD_L && x <= PAD_L + plotW && y >= PAD_T && y <= PAD_T + plotH) {
      const [vMinT, vMaxT] = getViewRange();
      const t = vMinT + ((x - PAD_L) / plotW) * (vMaxT - vMinT);
      const fFrac = 1 - (y - PAD_T) / plotH;
      const freq = fMin + fFrac * (fMax - fMin);
      const ti = Math.max(0, Math.min(nT - 1, Math.round(((t - tStart) / (tEnd - tStart)) * (nT - 1))));
      const fi = Math.max(0, Math.min(nF - 1, Math.round((1 - fFrac) * (nF - 1))));
      const u8 = raw[fi * nT + ti];
      const dbVal = dbMin + (u8 / 255) * (dbMax - dbMin);
      readoutEl.textContent = `${t.toFixed(2)}s · ${freq.toFixed(1)} Hz · ${dbVal.toFixed(1)} dB`;
    }
    redraw();
  });

  canvas.addEventListener('mouseleave', () => {
    hoverX = null;
    hoverY = null;
    readoutEl.textContent = `${spec.sample_rate_hz ?? '--'} Hz · ${dbMin.toFixed(0)} ~ ${dbMax.toFixed(0)} dB`;
    redraw();
  });

  if (opts.bus) {
    const bus = opts.bus;
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const plotW = Math.max(10, rect.width - PAD_L - PAD_R);
        const frac = Math.max(0, Math.min(1, (e.clientX - rect.left - PAD_L) / plotW));
        const centerT = bus.viewMinT + frac * (bus.viewMaxT - bus.viewMinT);
        bus.zoomAround(centerT, e.deltaY < 0 ? 0.8 : 1.25);
      },
      { passive: false },
    );

    canvas.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      const rect = canvas.getBoundingClientRect();
      const plotW = Math.max(10, rect.width - PAD_L - PAD_R);
      const startX = Math.max(PAD_L, Math.min(PAD_L + plotW, e.clientX - rect.left));

      if (e.altKey) {
        const initMin = bus.viewMinT;
        const initMax = bus.viewMaxT;
        const span = initMax - initMin;
        const onMove = (me: MouseEvent) => {
          const dx = me.clientX - rect.left - startX;
          const dt = -(dx / plotW) * span;
          bus.broadcastTimeRange(initMin + dt, initMax + dt);
        };
        const onUp = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      } else {
        let curX = startX;
        selOverlay.classList.remove('hidden');
        selOverlay.style.left = `${startX}px`;
        selOverlay.style.width = '0px';
        const onMove = (me: MouseEvent) => {
          curX = Math.max(PAD_L, Math.min(PAD_L + plotW, me.clientX - rect.left));
          selOverlay.style.left = `${Math.min(startX, curX)}px`;
          selOverlay.style.width = `${Math.abs(curX - startX)}px`;
        };
        const onUp = () => {
          selOverlay.classList.add('hidden');
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          if (Math.abs(curX - startX) >= 8) {
            const f0 = (Math.min(startX, curX) - PAD_L) / plotW;
            const f1 = (Math.max(startX, curX) - PAD_L) / plotW;
            const t0 = bus.viewMinT + f0 * (bus.viewMaxT - bus.viewMinT);
            const t1 = bus.viewMinT + f1 * (bus.viewMaxT - bus.viewMinT);
            if (t1 - t0 > 0.02) bus.broadcastTimeRange(t0, t1);
          }
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      }
    });

    canvas.addEventListener('dblclick', () => bus.resetAllZoom());
  }

  const ro = new ResizeObserver(() => redraw());
  ro.observe(host);
  redraw();

  return {
    redraw,
    destroy: () => ro.disconnect(),
  };
}
