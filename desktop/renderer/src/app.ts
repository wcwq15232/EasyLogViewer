import 'uplot/dist/uPlot.min.css';
import { ChartSyncBus, createSimpleChart, createSyncedChartCard } from './chart-engine';
import { createSpectrogramCard, type SpectrogramCardHandle } from './spectrogram';
import { Trajectory3DViewer } from './viewer3d';
import {
  PALETTE,
  PRESETS,
  type ChartTitleSide,
  loadChartTitleSide,
  loadCustomCharts,
  loadEnabledPresets,
  saveChartTitleSide,
  saveCustomCharts,
  saveEnabledPresets,
} from './presets';
import type {
  AnalysisJson,
  CustomChartConfig,
  CustomSeriesConfig,
  LogListItem,
  ParsedUlogPayload,
  SeriesInput,
  TopicStore,
} from './types';

interface DesktopBridge {
  getInfo: () => Promise<{
    backendUrl: string;
    dataDir: string;
    platform: string;
    capabilities?: {
      windowControls?: boolean;
      openLocalDir?: boolean;
      nativeFileDialog?: boolean;
    };
  }>;
  openUlogDialog: () => Promise<string[]>;
  openDataDir: () => Promise<boolean>;
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<boolean>;
  close: () => Promise<void>;
  onMaximized?: (cb: (isMax: boolean) => void) => void;
  getPathForFile?: (file: File) => string;
}

declare global {
  interface Window {
    desktopAPI?: DesktopBridge;
  }
}

type ViewTab = 'data' | '3d' | 'pid' | 'params' | 'messages';
type SortField = 'log_time' | 'log_id' | 'import_time';

const SORT_PREFS_KEY = 'px4_fr_sort_prefs_v1';

function loadSortPrefs(): { field: SortField; desc: boolean } {
  try {
    const raw = localStorage.getItem(SORT_PREFS_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      const field: SortField =
        p.field === 'log_id' || p.field === 'import_time' || p.field === 'log_time'
          ? p.field
          : 'log_time';
      return { field, desc: p.desc !== undefined ? Boolean(p.desc) : true };
    }
  } catch {
    // ignore
  }
  return { field: 'log_time', desc: true };
}

function saveSortPrefs(field: SortField, desc: boolean): void {
  try {
    localStorage.setItem(SORT_PREFS_KEY, JSON.stringify({ field, desc }));
  } catch {
    // ignore
  }
}

const initSort = loadSortPrefs();

const state = {
  backendUrl: '',
  logs: [] as LogListItem[],
  selectedId: null as string | null,
  activeTab: 'data' as ViewTab,
  searchQuery: '',
  sortField: initSort.field as SortField,
  sortDesc: initSort.desc,
  sidebarCollapsed: false,
  pollTimer: null as number | null,
  parsed: null as ParsedUlogPayload | null,
  parsedLogId: null as string | null,
  analysis: null as AnalysisJson | null,
  analysisLogId: null as string | null,
  enabledPresets: loadEnabledPresets(),
  customCharts: loadCustomCharts(),
  chartTitleSide: loadChartTitleSide() as ChartTitleSide,
  editingChartId: null as string | null,
  worker: null as Worker | null,
};

const bus = new ChartSyncBus();
const simplePlots: Array<{ destroy: () => void }> = [];
const activeSpectrograms: SpectrogramCardHandle[] = [];
let viewer3d: Trajectory3DViewer | null = null;

const $ = <T extends HTMLElement = HTMLElement>(id: string): T =>
  document.getElementById(id) as T;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function nowTimeStr(): string {
  const d = new Date();
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function setStatus(text: string): void {
  const elTime = $('status-time');
  const elText = $('status-text');
  if (elTime) elTime.textContent = nowTimeStr();
  if (elText) elText.textContent = text;
}

function showToast(text: string, type: 'info' | 'ok' | 'err' = 'info', ms = 3000): void {
  const box = $('toast-container');
  if (!box) return;
  const item = document.createElement('div');
  item.className = `toast ${type === 'err' ? 'toast-err' : type === 'ok' ? 'toast-ok' : ''}`;
  item.textContent = text;
  box.appendChild(item);
  window.setTimeout(() => {
    item.style.opacity = '0';
    item.style.transition = 'opacity 180ms';
    window.setTimeout(() => item.remove(), 200);
  }, ms);
}

function formatDuration(sec: number): string {
  if (!sec || sec <= 0) return '--:--';
  const s = Math.round(sec);
  return `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`;
}

function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function escapeHtml(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function logLevelLabel(lvl: number): { text: string; cls: string } {
  if (lvl <= 51) return { text: '错误', cls: 'lvl-err' };
  if (lvl === 52) return { text: '警告', cls: 'lvl-warn' };
  if (lvl === 53) return { text: '提示', cls: 'lvl-info' };
  if (lvl === 54) return { text: '信息', cls: 'lvl-info' };
  return { text: '调试', cls: 'lvl-dim' };
}

function statusPillText(status: LogListItem['status']): string {
  switch (status) {
    case 'parsing':
      return '解析中';
    case 'error':
      return '失败';
    case 'missing':
      return '缺失';
    default:
      return '就绪';
  }
}

async function apiFetch(path: string, opts: RequestInit = {}): Promise<any> {
  const url = `${state.backendUrl}${path}`;
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok && data.ok !== false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function getTopic(baseName: string): TopicStore | undefined {
  if (!state.parsed) return undefined;
  return state.parsed.topics[baseName] ?? state.parsed.topics[`${baseName}[0]`];
}

// ==================== Sidebar Log List ====================

function compareNumOpt(a: number | null | undefined, b: number | null | undefined, desc: boolean): number {
  const ha = typeof a === 'number' && Number.isFinite(a);
  const hb = typeof b === 'number' && Number.isFinite(b);
  if (ha && hb) {
    if (a !== b) return desc ? b! - a! : a! - b!;
    return 0;
  }
  if (ha !== hb) return ha ? -1 : 1; // entries with valid value always come before missing ones
  return 0;
}

function filteredAndSortedLogs(): LogListItem[] {
  const q = state.searchQuery.trim().toLowerCase();
  const list = !q
    ? state.logs.slice()
    : state.logs.filter((l) => {
        const idTag = l.log_num != null ? `#${l.log_num} log_${l.log_num}` : '';
        const hay = [
          l.display_name,
          l.original_filename,
          l.log_time || '',
          idTag,
          l.mav_type,
          l.hardware,
          l.software_version,
        ]
          .join(' ')
          .toLowerCase();
        return hay.includes(q);
      });

  const desc = state.sortDesc;
  list.sort((a, b) => {
    const aLogTs = a.log_time_ts && a.log_time_ts > 0 ? a.log_time_ts : null;
    const bLogTs = b.log_time_ts && b.log_time_ts > 0 ? b.log_time_ts : null;
    const aImpTs = a.import_ts || (a.date ? Math.floor(Date.parse(a.date) / 1000) : 0);
    const bImpTs = b.import_ts || (b.date ? Math.floor(Date.parse(b.date) / 1000) : 0);

    if (state.sortField === 'log_id') {
      const cId = compareNumOpt(a.log_num, b.log_num, desc);
      if (cId !== 0) return cId;
      const cLt = compareNumOpt(aLogTs, bLogTs, desc);
      if (cLt !== 0) return cLt;
      if (aImpTs !== bImpTs) return desc ? bImpTs - aImpTs : aImpTs - bImpTs;
    } else if (state.sortField === 'import_time') {
      if (aImpTs !== bImpTs) return desc ? bImpTs - aImpTs : aImpTs - bImpTs;
      const cId = compareNumOpt(a.log_num, b.log_num, desc);
      if (cId !== 0) return cId;
    } else {
      // 'log_time': date first if present; if no date (e.g. log_237_UnknownDate), sort by ID!
      const cLt = compareNumOpt(aLogTs, bLogTs, desc);
      if (cLt !== 0) return cLt;
      const cId = compareNumOpt(a.log_num, b.log_num, desc);
      if (cId !== 0) return cId;
      if (aImpTs !== bImpTs) return desc ? bImpTs - aImpTs : aImpTs - bImpTs;
    }
    return desc ? b.id.localeCompare(a.id) : a.id.localeCompare(b.id);
  });
  return list;
}

function renderLogList(): void {
  const container = $('log-list');
  const items = filteredAndSortedLogs();
  $('tel-count').textContent = String(state.logs.length);
  $('sidebar-stats').textContent = `${items.length} 项`;
  ($('sort-field') as HTMLSelectElement).value = state.sortField;
  $('sort-label').textContent = state.sortDesc ? '↓' : '↑';

  if (items.length === 0) {
    container.innerHTML = state.logs.length
      ? '<div class="list-empty">没有匹配的日志</div>'
      : '<div class="list-empty">暂无本地日志，点击左上角「导入日志」或直接拖入 .ulg 文件</div>';
    return;
  }

  container.innerHTML = items
    .map((l) => {
      const activeCls = l.id === state.selectedId ? 'active' : '';
      const dotCls =
        l.status === 'ready'
          ? 'dot-ready'
          : l.status === 'parsing'
            ? 'dot-parsing'
            : l.status === 'error'
              ? 'dot-error'
              : 'dot-missing';
      const durStr = formatDuration(l.duration_s);
      const sizeStr = formatSize(l.size_bytes);
      const hw = l.mav_type || l.hardware || '';
      const pillCls =
        l.status === 'ready'
          ? 'st-ready'
          : l.status === 'parsing'
            ? 'st-parsing'
            : l.status === 'error'
              ? 'st-error'
              : 'st-missing';

      // Format primary time/ID label based on parsed log_xx_xxxxx & active sort mode
      const hasLogNum = typeof l.log_num === 'number' && Number.isFinite(l.log_num);
      const idBadge = hasLogNum ? `<span class="log-id-tag mono">#${l.log_num}</span>` : '';
      let timeOrIdText = '';
      if (state.sortField === 'import_time') {
        timeOrIdText = l.date ? `导入 ${l.date.slice(0, 16)}` : '';
      } else if (l.log_time) {
        timeOrIdText = l.log_time.slice(0, 16);
      } else if (hasLogNum) {
        timeOrIdText = `ID ${l.log_num}`;
      } else {
        timeOrIdText = l.date ? l.date.slice(0, 16) : '';
      }

      return `
        <div class="log-item ${activeCls}" data-id="${escapeHtml(l.id)}">
          <div class="log-item-row1">
            <span class="log-item-name" title="${escapeHtml(l.original_filename)}">
              <span class="status-dot ${dotCls}"></span>
              ${idBadge}
              <span class="log-item-title-txt">${escapeHtml(l.display_name)}</span>
            </span>
            <div class="log-item-actions">
              <button class="item-act-btn act-reparse" data-id="${escapeHtml(l.id)}" title="重新解析">↻</button>
              <button class="item-act-btn act-del" data-id="${escapeHtml(l.id)}" title="删除">✕</button>
            </div>
          </div>
          <div class="log-item-row2">
            <span class="mono">${escapeHtml(timeOrIdText)}</span>
            <span class="mono">${durStr}${sizeStr ? ' · ' + sizeStr : ''}</span>
          </div>
          <div class="log-item-row2">
            <span class="log-item-hw">${escapeHtml(hw)}</span>
            <span class="st-pill ${pillCls}">${statusPillText(l.status)}</span>
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.log-item').forEach((el) => {
    el.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.item-act-btn')) return;
      const id = el.getAttribute('data-id');
      if (id && id !== state.selectedId) {
        selectLog(id);
      }
    });
  });

  container.querySelectorAll('.act-reparse').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.getAttribute('data-id');
      if (id) handleReparse(id);
    });
  });

  container.querySelectorAll('.act-del').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.getAttribute('data-id');
      if (id) handleDelete(id);
    });
  });
}

// ==================== Loading & Parsing ====================

async function refreshLogs(selectFirst = false): Promise<void> {
  try {
    const res = await apiFetch('/api/logs');
    state.logs = res.logs || [];
    if (state.selectedId && !state.logs.some((l) => l.id === state.selectedId)) {
      state.selectedId = null;
      state.parsed = null;
      state.parsedLogId = null;
      state.analysis = null;
      state.analysisLogId = null;
    }
    if (selectFirst && !state.selectedId && state.logs.length > 0) {
      state.selectedId = state.logs[0].id;
    }
    renderLogList();
    schedulePollingIfNeeded();
    if (state.selectedId && state.parsedLogId !== state.selectedId) {
      await loadSelectedLog(state.selectedId);
    } else if (!state.selectedId) {
      showEmptyState();
    }
  } catch (err) {
    setStatus(`加载日志列表失败: ${(err as Error).message}`);
  }
}

function schedulePollingIfNeeded(): void {
  const hasParsing = state.logs.some((l) => l.status === 'parsing');
  if (hasParsing && !state.pollTimer) {
    state.pollTimer = window.setInterval(() => refreshLogs(false), 1800);
  } else if (!hasParsing && state.pollTimer) {
    window.clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function showEmptyState(): void {
  $('empty-state').classList.remove('hidden');
  $('parsing-overlay').classList.add('hidden');
  $('viewer-content').classList.add('hidden');
  $('arm-ribbon-track').classList.add('hidden');
  $('tel-duration').textContent = '--:--';
  bus.destroyAll();
  viewer3d?.setLog(null);
}

async function selectLog(id: string): Promise<void> {
  state.selectedId = id;
  renderLogList();
  await loadSelectedLog(id);
}

async function parseViaWorker(buffer: ArrayBuffer): Promise<ParsedUlogPayload> {
  if (state.worker) {
    state.worker.terminate();
    state.worker = null;
  }
  const worker = new Worker('./dist/ulog-worker.js');
  state.worker = worker;
  return new Promise((resolve, reject) => {
    worker.onmessage = (ev: MessageEvent<ParsedUlogPayload>) => {
      worker.terminate();
      if (state.worker === worker) state.worker = null;
      resolve(ev.data);
    };
    worker.onerror = (err) => {
      worker.terminate();
      if (state.worker === worker) state.worker = null;
      reject(new Error(err.message || 'ULog Worker 解析异常'));
    };
    worker.postMessage({ buffer }, [buffer]);
  });
}

async function loadSelectedLog(id: string): Promise<void> {
  const item = state.logs.find((l) => l.id === id);
  if (!item) return;

  $('empty-state').classList.add('hidden');
  $('tel-duration').textContent = formatDuration(item.duration_s);

  $('parsing-overlay').classList.remove('hidden');
  $('parsing-title').textContent = '正在加载并解析日志...';
  $('parsing-desc').textContent = '本地 Web Worker 解析中（支持残缺/截断日志容错恢复）';
  $('viewer-content').classList.add('hidden');
  $('arm-ribbon-track').classList.add('hidden');

  setStatus(`正在打开: ${item.display_name}`);

  try {
    const resp = await fetch(`${state.backendUrl}/api/logs/${id}/file`);
    if (!resp.ok) throw new Error(`读取日志文件失败 (HTTP ${resp.status})`);
    const buf = await resp.arrayBuffer();
    const parsed = await parseViaWorker(buf);
    if (state.selectedId !== id) return; // user switched away

    if (!parsed.ok) {
      throw new Error(parsed.error || 'ULog 解析失败');
    }

    state.parsed = parsed;
    state.parsedLogId = id;
    if (parsed.durSec > 0) {
      $('tel-duration').textContent = formatDuration(parsed.durSec);
    }

    const dur = Math.max(1, parsed.durSec);
    const firstArm = parsed.armSegments.find((seg) => seg.state === 1);
    const initMinT =
      firstArm && firstArm.startT > 0 && firstArm.startT < dur - 0.5 ? firstArm.startT : 0;
    bus.setFullRange(0, dur, initMinT, dur);

    $('parsing-overlay').classList.add('hidden');
    $('viewer-content').classList.remove('hidden');

    viewer3d?.setLog(parsed);
    renderCurrentTab();
    drawArmRibbon();
    setStatus(
      `已加载: ${item.display_name}${parsed.skippedCount > 0 ? `（容错跳过 ${parsed.skippedCount} 个损坏包）` : ''}`,
    );

    // Fetch Python JSON analysis in background (PID step response, Welch PSD, health summary)
    fetchAnalysisJson(id, false);
  } catch (err) {
    if (state.selectedId !== id) return;
    $('parsing-overlay').classList.add('hidden');
    showToast(`打开失败: ${(err as Error).message}`, 'err', 4500);
    setStatus(`打开失败: ${(err as Error).message}`);
  }
}

async function fetchAnalysisJson(id: string, force: boolean): Promise<void> {
  try {
    const data = (await apiFetch(`/api/logs/${id}/analysis${force ? '?force=1' : ''}`)) as AnalysisJson;
    if (state.selectedId !== id) return;
    state.analysis = data;
    state.analysisLogId = id;
    if (state.activeTab === 'data') {
      renderHealthSummary();
      renderSyncedSpectrogramSlots();
    } else if (state.activeTab === 'pid') {
      renderPidAndSpectra();
    }
  } catch (err) {
    if (state.activeTab === 'pid' && state.selectedId === id) {
      $('pid-container').innerHTML = `<div class="panel-msg err">PID / 频谱计算失败: ${escapeHtml((err as Error).message)}</div>`;
    }
  }
}

// ==================== Ribbons (Arm/Kill & IMU Clip) ====================

function drawArmRibbon(): void {
  const canvas = $('arm-ribbon-canvas') as HTMLCanvasElement | null;
  const parsed = state.parsed;
  if (!canvas || !parsed) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;

  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(dpr, dpr);

  const w = rect.width;
  const h = rect.height;
  ctx.fillStyle = '#090b0e';
  ctx.fillRect(0, 0, w, h);

  const span = bus.viewMaxT - bus.viewMinT;
  if (span <= 0) return;

  for (const seg of parsed.armSegments) {
    if (seg.endT < bus.viewMinT || seg.startT > bus.viewMaxT) continue;
    const x0 = Math.max(0, ((seg.startT - bus.viewMinT) / span) * w);
    const x1 = Math.min(w, ((seg.endT - bus.viewMinT) / span) * w);
    if (x1 <= x0) continue;
    if (seg.state === 1) {
      ctx.fillStyle = '#22c55e';
    } else if (seg.state === 2) {
      ctx.fillStyle = '#eab308';
    } else {
      ctx.fillStyle = '#1f242d';
    }
    ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
  }
}

let clipCanvasRef: HTMLCanvasElement | null = null;
function drawClipStrip(): void {
  const canvas = clipCanvasRef;
  const parsed = state.parsed;
  if (!canvas || !parsed) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;

  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(dpr, dpr);

  const w = rect.width;
  const h = rect.height;
  ctx.fillStyle = '#0f1216';
  ctx.fillRect(0, 0, w, h);

  const span = bus.viewMaxT - bus.viewMinT;
  if (span <= 0) return;

  ctx.strokeStyle = 'rgba(52,59,71,0.5)';
  ctx.beginPath();
  ctx.moveTo(0, h / 2);
  ctx.lineTo(w, h / 2);
  ctx.stroke();

  let visCount = 0;
  for (const ev of parsed.clipEvents) {
    if (ev.t < bus.viewMinT || ev.t > bus.viewMaxT) continue;
    visCount++;
    const x = ((ev.t - bus.viewMinT) / span) * w;
    ctx.fillStyle = ev.axis === 'X' ? '#ef4444' : ev.axis === 'Y' ? '#f59e0b' : '#fb7185';
    ctx.fillRect(x - 1, 2, 2.5, h - 4);
  }
  const badge = document.getElementById('clip-strip-count');
  if (badge) badge.textContent = `${visCount}/${parsed.clipEvents.length} 次`;
}

// ==================== Data Analysis View ====================

function renderHealthSummary(): void {
  const host = $('summary-cards');
  if (!host || !state.parsed) return;
  const cards: Array<{ label: string; value: string; level: 'ok' | 'warn' | 'danger' }> = [];

  cards.push({
    label: '飞行时长',
    value: formatDuration(state.parsed.durSec),
    level: 'ok',
  });
  cards.push({
    label: '话题数',
    value: String(Object.keys(state.parsed.topics).length),
    level: 'ok',
  });
  cards.push({
    label: '参数变更',
    value: `${state.parsed.params.filter((p) => p.changes.length > 0).length} 项`,
    level: 'ok',
  });
  cards.push({
    label: 'IMU 削波',
    value: `${state.parsed.clipEvents.length} 次`,
    level: state.parsed.clipEvents.length > 10 ? 'danger' : state.parsed.clipEvents.length > 0 ? 'warn' : 'ok',
  });

  if (state.analysis?.health?.items) {
    for (const it of state.analysis.health.items) {
      if (it.label === 'IMU 削波计数') continue; // avoid duplicate
      cards.push(it);
    }
  }

  host.innerHTML = cards
    .map(
      (c) => `
      <div class="sum-card sum-${c.level}">
        <div class="sum-label">${escapeHtml(c.label)}</div>
        <div class="sum-val mono">${escapeHtml(c.value)}</div>
      </div>
    `,
    )
    .join('');
}

function addClipStripCard(parent: HTMLElement): void {
  const card = document.createElement('div');
  card.className = 'chart-card chart-card-strip';
  card.innerHTML = `
    <div class="chart-body-row">
      <div class="chart-side-meta" title="IMU 削波事件条">
        <div class="chart-title">削波</div>
      </div>
      <div class="chart-main-col">
        <div class="clip-strip-wrap">
          <canvas class="clip-strip-canvas"></canvas>
        </div>
        <div class="chart-footer">
          <span class="dim">IMU 削波事件</span>
          <span id="clip-strip-count" class="chart-unit mono">0/0 次</span>
        </div>
      </div>
    </div>
  `;
  parent.appendChild(card);
  clipCanvasRef = card.querySelector('.clip-strip-canvas');
  drawClipStrip();
}

function destroySpectrograms(): void {
  while (activeSpectrograms.length > 0) {
    try {
      activeSpectrograms.pop()?.destroy();
    } catch {
      // ignore
    }
  }
}

let specAccelSlot: HTMLElement | null = null;
let specGyroSlot: HTMLElement | null = null;

function renderSyncedSpectrogramSlots(): void {
  destroySpectrograms();
  const specs = state.analysis && state.analysisLogId === state.selectedId ? state.analysis.spectrograms : null;

  const fillSlot = (slot: HTMLElement | null, spec: any, sideTitle: string) => {
    if (!slot) return;
    slot.innerHTML = '';
    if (!specs) {
      slot.innerHTML = `<div class="chart-card"><div class="spec-loading dim">正在计算 ${escapeHtml(sideTitle)}...</div></div>`;
      return;
    }
    if (!spec?.ok) {
      slot.innerHTML = `<div class="chart-card"><div class="spec-loading dim">${escapeHtml(sideTitle)}: ${escapeHtml(spec?.error || '无可用高频数据')}</div></div>`;
      return;
    }
    const h = createSpectrogramCard(slot, spec, { bus, sideTitle, height: 190 });
    if (h) activeSpectrograms.push(h);
  };

  fillSlot(specAccelSlot, specs?.accel, '加速度频谱');
  fillSlot(specGyroSlot, specs?.gyro, '角速度频谱');
}

function renderDataAnalysis(): void {
  bus.destroyAll();
  destroySpectrograms();
  clipCanvasRef = null;
  specAccelSlot = null;
  specGyroSlot = null;

  const stack = $('preset-charts');
  stack.innerHTML = '';
  if (!state.parsed) return;

  renderHealthSummary();

  const att = getTopic('vehicle_attitude');
  const attSp = getTopic('vehicle_attitude_setpoint');
  const rates = getTopic('vehicle_angular_velocity');
  const ratesSp = getTopic('vehicle_rates_setpoint');
  const r2d = 180 / Math.PI;
  const en = state.enabledPresets;

  const add = (title: string, unit: string, s: SeriesInput[], height = 210) => {
    createSyncedChartCard(stack, bus, title, unit, s, height);
  };

  if (en.has('roll_angle')) {
    const s: SeriesInput[] = [];
    if (att?.fields['_roll_deg']) s.push({ label: 'Roll 实际', times: att.times, values: att.fields['_roll_deg'], color: '#38bdf8' });
    if (attSp?.fields['_roll_deg']) s.push({ label: 'Roll 设定', times: attSp.times, values: attSp.fields['_roll_deg'], color: '#93c5fd', dash: [5, 4] });
    add('Roll 角度跟踪', 'deg', s);
  }
  if (en.has('pitch_angle')) {
    const s: SeriesInput[] = [];
    if (att?.fields['_pitch_deg']) s.push({ label: 'Pitch 实际', times: att.times, values: att.fields['_pitch_deg'], color: '#22c55e' });
    if (attSp?.fields['_pitch_deg']) s.push({ label: 'Pitch 设定', times: attSp.times, values: attSp.fields['_pitch_deg'], color: '#86efac', dash: [5, 4] });
    add('Pitch 角度跟踪', 'deg', s);
  }
  if (en.has('yaw_angle')) {
    const s: SeriesInput[] = [];
    if (att?.fields['_yaw_deg']) s.push({ label: 'Yaw 实际', times: att.times, values: att.fields['_yaw_deg'], color: '#f59e0b' });
    if (attSp?.fields['_yaw_deg']) s.push({ label: 'Yaw 设定', times: attSp.times, values: attSp.fields['_yaw_deg'], color: '#fde68a', dash: [5, 4] });
    add('Yaw 角度跟踪', 'deg', s);
  }
  if (en.has('roll_rate')) {
    const s: SeriesInput[] = [];
    if (rates?.fields['xyz[0]']) s.push({ label: 'Roll 角速度实际', times: rates.times, values: rates.fields['xyz[0]'].map((v) => v * r2d), color: '#38bdf8' });
    if (ratesSp?.fields['roll']) s.push({ label: 'Roll 角速度设定', times: ratesSp.times, values: ratesSp.fields['roll'].map((v) => v * r2d), color: '#93c5fd', dash: [5, 4] });
    add('Roll 角速度跟踪', 'deg/s', s);
  }
  if (en.has('pitch_rate')) {
    const s: SeriesInput[] = [];
    if (rates?.fields['xyz[1]']) s.push({ label: 'Pitch 角速度实际', times: rates.times, values: rates.fields['xyz[1]'].map((v) => v * r2d), color: '#22c55e' });
    if (ratesSp?.fields['pitch']) s.push({ label: 'Pitch 角速度设定', times: ratesSp.times, values: ratesSp.fields['pitch'].map((v) => v * r2d), color: '#86efac', dash: [5, 4] });
    add('Pitch 角速度跟踪', 'deg/s', s);
  }
  if (en.has('yaw_rate')) {
    const s: SeriesInput[] = [];
    if (rates?.fields['xyz[2]']) s.push({ label: 'Yaw 角速度实际', times: rates.times, values: rates.fields['xyz[2]'].map((v) => v * r2d), color: '#f59e0b' });
    if (ratesSp?.fields['yaw']) s.push({ label: 'Yaw 角速度设定', times: ratesSp.times, values: ratesSp.fields['yaw'].map((v) => v * r2d), color: '#fde68a', dash: [5, 4] });
    add('Yaw 角速度跟踪', 'deg/s', s);
  }
  if (en.has('motors_mix')) {
    const motors = getTopic('actuator_motors') ?? getTopic('actuator_outputs');
    const s: SeriesInput[] = [];
    if (motors) {
      const prefix = motors.fields['control[0]'] ? 'control' : 'output';
      for (let i = 0; i < 8; i++) {
        const arr = motors.fields[`${prefix}[${i}]`];
        if (arr && arr.some((v) => Number.isFinite(v) && Math.abs(v) > 0.0001)) {
          s.push({ label: `电机 M${i + 1}`, times: motors.times, values: arr });
        }
      }
    }
    if (s.length === 0) {
      const tq = getTopic('vehicle_torque_setpoint');
      if (tq?.fields['xyz[0]']) s.push({ label: 'Torque X', times: tq.times, values: tq.fields['xyz[0]'], color: '#38bdf8' });
      if (tq?.fields['xyz[1]']) s.push({ label: 'Torque Y', times: tq.times, values: tq.fields['xyz[1]'], color: '#22c55e' });
      if (tq?.fields['xyz[2]']) s.push({ label: 'Torque Z', times: tq.times, values: tq.fields['xyz[2]'], color: '#f59e0b' });
    }
    add('电机 / 混控输出', '输出', s);
  }
  if (en.has('rc_input')) {
    const rc = getTopic('manual_control_setpoint');
    const s: SeriesInput[] = [];
    if (rc?.fields['roll']) s.push({ label: 'Roll', times: rc.times, values: rc.fields['roll'], color: '#38bdf8' });
    if (rc?.fields['pitch']) s.push({ label: 'Pitch', times: rc.times, values: rc.fields['pitch'], color: '#22c55e' });
    if (rc?.fields['yaw']) s.push({ label: 'Yaw', times: rc.times, values: rc.fields['yaw'], color: '#f59e0b' });
    if (rc?.fields['throttle']) s.push({ label: 'Throttle', times: rc.times, values: rc.fields['throttle'], color: '#ef4444' });
    add('遥控输入 (RC)', '归一化', s);
  }
  if (en.has('raw_accel')) {
    const sc = getTopic('sensor_combined');
    const sa = getTopic('sensor_accel');
    const s: SeriesInput[] = [];
    if (sc && sc.fields['accelerometer_m_s2[0]']) {
      s.push({ label: 'Accel X', times: sc.times, values: sc.fields['accelerometer_m_s2[0]'], color: '#38bdf8' });
      if (sc.fields['accelerometer_m_s2[1]']) s.push({ label: 'Accel Y', times: sc.times, values: sc.fields['accelerometer_m_s2[1]'], color: '#22c55e' });
      if (sc.fields['accelerometer_m_s2[2]']) s.push({ label: 'Accel Z', times: sc.times, values: sc.fields['accelerometer_m_s2[2]'], color: '#f59e0b' });
    } else if (sa?.fields['x']) {
      s.push({ label: 'Accel X', times: sa.times, values: sa.fields['x'], color: '#38bdf8' });
      if (sa.fields['y']) s.push({ label: 'Accel Y', times: sa.times, values: sa.fields['y'], color: '#22c55e' });
      if (sa.fields['z']) s.push({ label: 'Accel Z', times: sa.times, values: sa.fields['z'], color: '#f59e0b' });
    }
    add('原始加速度 (IMU)', 'm/s²', s);
  }
  if (en.has('raw_gyro')) {
    const sc = getTopic('sensor_combined');
    const sg = getTopic('sensor_gyro');
    const s: SeriesInput[] = [];
    if (sc && sc.fields['gyro_rad[0]']) {
      s.push({ label: 'Gyro X', times: sc.times, values: sc.fields['gyro_rad[0]'].map((v) => v * r2d), color: '#38bdf8' });
      if (sc.fields['gyro_rad[1]']) s.push({ label: 'Gyro Y', times: sc.times, values: sc.fields['gyro_rad[1]'].map((v) => v * r2d), color: '#22c55e' });
      if (sc.fields['gyro_rad[2]']) s.push({ label: 'Gyro Z', times: sc.times, values: sc.fields['gyro_rad[2]'].map((v) => v * r2d), color: '#f59e0b' });
    } else if (sg?.fields['x']) {
      s.push({ label: 'Gyro X', times: sg.times, values: sg.fields['x'].map((v) => v * r2d), color: '#38bdf8' });
      if (sg.fields['y']) s.push({ label: 'Gyro Y', times: sg.times, values: sg.fields['y'].map((v) => v * r2d), color: '#22c55e' });
      if (sg.fields['z']) s.push({ label: 'Gyro Z', times: sg.times, values: sg.fields['z'].map((v) => v * r2d), color: '#f59e0b' });
    }
    add('原始角速度 (IMU)', 'deg/s', s);
  }
  if (en.has('vibration_metrics')) {
    const s: SeriesInput[] = [];
    const colors = ['#38bdf8', '#22c55e', '#f59e0b', '#ef4444'];
    for (let i = 0; i < 4; i++) {
      const key = i === 0 ? 'vehicle_imu_status' : `vehicle_imu_status[${i}]`;
      const imu = state.parsed.topics[key] ?? (i === 0 ? state.parsed.topics['vehicle_imu_status[0]'] : undefined);
      const vib = imu?.fields['accel_vibration_metric'];
      if (imu && vib && vib.some((v) => Number.isFinite(v))) {
        s.push({ label: `IMU ${i} 震动`, times: imu.times, values: vib, color: colors[i] });
      }
    }
    add('震动指标', 'm/s²', s);
  }
  if (en.has('spec_accel')) {
    specAccelSlot = document.createElement('div');
    stack.appendChild(specAccelSlot);
  }
  if (en.has('spec_gyro')) {
    specGyroSlot = document.createElement('div');
    stack.appendChild(specGyroSlot);
  }
  if (specAccelSlot || specGyroSlot) {
    renderSyncedSpectrogramSlots();
  }
  if (en.has('imu_clip')) {
    addClipStripCard(stack);
  }
  if (en.has('altitude')) {
    const pos = getTopic('vehicle_local_position');
    const s: SeriesInput[] = [];
    if (pos?.fields['z']) s.push({ label: '相对高度 (-z)', times: pos.times, values: pos.fields['z'].map((v) => -v), color: '#38bdf8' });
    if (pos?.fields['vz']) s.push({ label: '垂直速度 (-vz)', times: pos.times, values: pos.fields['vz'].map((v) => -v), color: '#a78bfa' });
    add('相对高度与垂直速度', 'm / m/s', s);
  }
  if (en.has('local_xy')) {
    const pos = getTopic('vehicle_local_position');
    const s: SeriesInput[] = [];
    if (pos?.fields['x']) s.push({ label: '位置 X (N)', times: pos.times, values: pos.fields['x'], color: '#38bdf8' });
    if (pos?.fields['y']) s.push({ label: '位置 Y (E)', times: pos.times, values: pos.fields['y'], color: '#22c55e' });
    if (pos?.fields['vx']) s.push({ label: '速度 Vx', times: pos.times, values: pos.fields['vx'], color: '#93c5fd', dash: [5, 4] });
    if (pos?.fields['vy']) s.push({ label: '速度 Vy', times: pos.times, values: pos.fields['vy'], color: '#86efac', dash: [5, 4] });
    add('水平位置与速度 (NE)', 'm / m/s', s);
  }
  if (en.has('ekf_innov')) {
    const es = getTopic('estimator_status');
    const s: SeriesInput[] = [];
    if (es?.fields['vel_test_ratio']) s.push({ label: '速度检验比', times: es.times, values: es.fields['vel_test_ratio'], color: '#38bdf8' });
    if (es?.fields['pos_test_ratio']) s.push({ label: '位置检验比', times: es.times, values: es.fields['pos_test_ratio'], color: '#22c55e' });
    if (es?.fields['hgt_test_ratio']) s.push({ label: '高度检验比', times: es.times, values: es.fields['hgt_test_ratio'], color: '#f59e0b' });
    if (es?.fields['mag_test_ratio']) s.push({ label: '磁力计检验比', times: es.times, values: es.fields['mag_test_ratio'], color: '#ef4444' });
    add('EKF2 检验比 (新息)', 'ratio', s);
  }
  if (en.has('battery')) {
    const batt = getTopic('battery_status');
    const s: SeriesInput[] = [];
    const v = batt?.fields['voltage_v'] ?? batt?.fields['voltage_filtered_v'];
    const c = batt?.fields['current_a'] ?? batt?.fields['current_filtered_a'];
    if (batt && v) s.push({ label: '电压 (V)', times: batt.times, values: v, color: '#22c55e' });
    if (batt && c) s.push({ label: '电流 (A)', times: batt.times, values: c, color: '#ef4444' });
    add('电池电压与电流', 'V / A', s);
  }

  // Render user-configured Custom Charts right alongside presets!
  for (const cfg of state.customCharts) {
    if (!cfg.enabled) continue;
    const s: SeriesInput[] = [];
    for (const sc of cfg.series) {
      const topic = state.parsed.topics[sc.topic];
      const arr = topic?.fields[sc.field];
      if (!topic || !arr) continue;
      const scale = Number.isFinite(sc.scale) && sc.scale !== 0 ? sc.scale : 1;
      s.push({
        label: sc.label || `${sc.topic}.${sc.field}`,
        times: topic.times,
        values: scale === 1 ? arr : arr.map((v) => v * scale),
        color: sc.color,
        dash: sc.dash ? [6, 4] : undefined,
      });
    }
    if (s.length > 0) {
      add(cfg.title || '自定义图表', cfg.unit || '', s, 210);
    }
  }

  if (stack.children.length === 0) {
    stack.innerHTML =
      '<div class="panel-msg">当前没有可显示的图表，点击顶栏「设置」勾选预设或新增自定义图表。</div>';
  }
  drawArmRibbon();
}

// ==================== PID & Spectra View ====================

function destroySimplePlots(): void {
  while (simplePlots.length > 0) {
    try {
      simplePlots.pop()?.destroy();
    } catch {
      // ignore
    }
  }
}

function renderPidAndSpectra(): void {
  destroySimplePlots();
  const container = $('pid-container');
  if (!state.selectedId) {
    container.innerHTML = '<div class="panel-msg">请先选择一份日志</div>';
    return;
  }
  if (!state.analysis || state.analysisLogId !== state.selectedId) {
    container.innerHTML = '<div class="panel-msg">正在通过 Python 后端计算 PID 阶跃响应与 FFT 频谱，请稍候...</div>';
    fetchAnalysisJson(state.selectedId, false);
    return;
  }
  if (!state.analysis.ok) {
    container.innerHTML = `<div class="panel-msg err">分析失败: ${escapeHtml(state.analysis.error)}</div>`;
    return;
  }

  container.innerHTML = '';

  // 1. PID Step Response
  const pidSec = document.createElement('div');
  pidSec.className = 'analysis-section';
  pidSec.innerHTML = '<h3 class="sec-title">PID 阶跃响应（角速度环）</h3>';
  container.appendChild(pidSec);

  const pid = state.analysis.pid;
  if (!pid?.ok || !pid.axes?.length) {
    const msg = document.createElement('div');
    msg.className = 'panel-msg';
    msg.textContent = pid?.error || '无可用 PID 响应数据';
    pidSec.appendChild(msg);
  } else {
    for (const ax of pid.axes) {
      const card = document.createElement('div');
      card.className = 'chart-card';
      const title = ax.axis.toUpperCase();
      if (ax.error || !ax.time_ms || !ax.low_mean) {
        card.innerHTML = `<div class="chart-header"><span class="chart-title">${title} 轴阶跃响应</span><span class="chart-unit">${escapeHtml(ax.error || '数据不足')}</span></div>`;
        pidSec.appendChild(card);
        continue;
      }
      const m = ax.metrics_low || {};
      const metricsStr = [
        m.overshoot_pct !== undefined ? `超调 ${m.overshoot_pct}%` : '',
        m.rise_ms !== null && m.rise_ms !== undefined ? `上升 ${m.rise_ms} ms` : '',
        m.settled_ms !== null && m.settled_ms !== undefined ? `稳定 ${m.settled_ms} ms` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      card.innerHTML = `
        <div class="chart-header">
          <span class="chart-title">${title} 轴阶跃响应</span>
          <span class="chart-unit mono">${escapeHtml(metricsStr)}</span>
        </div>
        <div class="chart-host"></div>
      `;
      pidSec.appendChild(card);
      const s: Array<{ label: string; values: number[]; color: string; dash?: number[] }> = [
        { label: '目标 (1.0)', values: ax.time_ms.map(() => 1.0), color: '#64748b', dash: [4, 4] },
        { label: '低输入响应', values: ax.low_mean, color: '#38bdf8' },
      ];
      if (ax.high_mean && ax.high_mean.length === ax.time_ms.length) {
        s.push({ label: '高输入响应', values: ax.high_mean, color: '#e8891c' });
      }
      simplePlots.push(createSimpleChart(card.querySelector('.chart-host')!, ax.time_ms, s, 'ms', '响应', 190));
    }
  }

  // 2. IMU Welch PSD Spectra
  const specSec = document.createElement('div');
  specSec.className = 'analysis-section';
  specSec.innerHTML = '<h3 class="sec-title">IMU 功率谱密度 (Welch PSD / 谐振频率识别)</h3>';
  container.appendChild(specSec);

  const renderPsd = (label: string, psd: any) => {
    const card = document.createElement('div');
    card.className = 'chart-card';
    if (!psd?.ok || !psd.freqs_hz || !psd.channels) {
      card.innerHTML = `<div class="chart-header"><span class="chart-title">${label}</span><span class="chart-unit">${escapeHtml(psd?.error || '无数据')}</span></div>`;
      specSec.appendChild(card);
      return;
    }
    const peakText = (psd.peaks || [])
      .map((p: any) => `${p.channel}: ${p.freq_hz}Hz (${p.db}dB)`)
      .join(' · ');
    card.innerHTML = `
      <div class="chart-header">
        <span class="chart-title">${label}（采样率 ${psd.sample_rate_hz} Hz）</span>
        <span class="chart-unit mono">主峰: ${escapeHtml(peakText || '--')}</span>
      </div>
      <div class="chart-host"></div>
    `;
    specSec.appendChild(card);
    const colors: Record<string, string> = { X: '#38bdf8', Y: '#22c55e', Z: '#f59e0b' };
    const s = Object.entries(psd.channels).map(([ch, vals]) => ({
      label: ch,
      values: vals as number[],
      color: colors[ch] || '#e8891c',
    }));
    simplePlots.push(createSimpleChart(card.querySelector('.chart-host')!, psd.freqs_hz, s, 'Hz', 'dB', 200));
  };

  renderPsd('陀螺仪频谱 (Gyro PSD)', state.analysis.spectra?.gyro);
  renderPsd('加速度计频谱 (Accel PSD)', state.analysis.spectra?.accel);

  // 3. 2D Time-Frequency Vibration Spectrograms (PX4 Flight Review Viridis heatmaps)
  const specs = state.analysis.spectrograms;
  if (specs) {
    const wfSec = document.createElement('div');
    wfSec.className = 'analysis-section';
    wfSec.innerHTML = '<h3 class="sec-title">震动时频频谱图（时间 × 频率 Viridis 热力图）</h3>';
    container.appendChild(wfSec);

    const addSpec = (sp: any, fallbackTitle: string) => {
      if (!sp?.ok) return;
      const h = createSpectrogramCard(wfSec, sp, {
        sideTitle: fallbackTitle,
        height: 215,
        useHeaderStyle: true,
      });
      if (h) simplePlots.push(h);
    };
    addSpec(specs.accel, '加速度震动频谱图');
    addSpec(specs.gyro, '角速度震动频谱图');
    addSpec(specs.ang_accel, '角加速度频谱图');
  }
}

// ==================== Params & Messages Views ====================

function renderParams(): void {
  const tbody = $('param-tbody');
  const countEl = $('param-count');
  if (!state.parsed) {
    tbody.innerHTML = '';
    countEl.textContent = '0 项';
    return;
  }
  const q = ($('param-search') as HTMLInputElement).value.trim().toLowerCase();
  const changedOnly = ($('param-changed-only') as HTMLInputElement).checked;
  const rows = state.parsed.params.filter((p) => {
    if (changedOnly && p.changes.length === 0) return false;
    if (q && !p.name.toLowerCase().includes(q)) return false;
    return true;
  });
  countEl.textContent = `显示 ${rows.length} / ${state.parsed.params.length} 项`;
  tbody.innerHTML = rows
    .map((p) => {
      const chHtml = p.changes.length
        ? p.changes
            .map(
              (c) =>
                `<span class="chg-tag mono" data-t="${c.t.toFixed(2)}">${c.t.toFixed(1)}s → ${escapeHtml(c.value)}</span>`,
            )
            .join(' ')
        : '<span class="dim">—</span>';
      return `<tr><td class="mono param-name">${escapeHtml(p.name)}</td><td class="mono">${escapeHtml(p.initial)}</td><td>${chHtml}</td></tr>`;
    })
    .join('');

  tbody.querySelectorAll('.chg-tag').forEach((el) => {
    el.addEventListener('click', () => {
      const t = Number(el.getAttribute('data-t'));
      if (Number.isFinite(t)) jumpToTime(t);
    });
  });
}

function renderMessages(): void {
  const tbody = $('msg-tbody');
  const countEl = $('msg-count');
  if (!state.parsed) {
    tbody.innerHTML = '';
    countEl.textContent = '0 条';
    return;
  }
  const filter = ($('log-level-filter') as HTMLSelectElement).value;
  const rows = state.parsed.logs.filter((l) => (filter === 'warn' ? l.level <= 52 : true));
  countEl.textContent = `显示 ${rows.length} / ${state.parsed.logs.length} 条（点击行跳转时间）`;
  tbody.innerHTML = rows
    .map((l) => {
      const lvl = logLevelLabel(l.level);
      return `<tr class="msg-row" data-t="${l.t.toFixed(3)}">
        <td class="mono">${l.t.toFixed(2)} s</td>
        <td><span class="lvl-pill ${lvl.cls}">${lvl.text}</span></td>
        <td class="mono">${escapeHtml(l.message)}</td>
      </tr>`;
    })
    .join('');

  tbody.querySelectorAll('.msg-row').forEach((tr) => {
    tr.addEventListener('click', () => {
      const t = Number(tr.getAttribute('data-t'));
      if (Number.isFinite(t)) jumpToTime(t);
    });
  });
}

function jumpToTime(t: number): void {
  switchTab('data');
  bus.jumpToWindow(t, 4.0);
  showToast(`已跳转到 ${t.toFixed(2)}s 附近`, 'info', 1800);
}

function renderCurrentTab(): void {
  document.querySelectorAll('.mode-btn').forEach((b) => {
    const active = b.getAttribute('data-tab') === state.activeTab;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${state.activeTab}`);
  });

  const is3d = state.activeTab === '3d';
  $('viewer-content').classList.toggle('viewer-content-3d', is3d);
  $('arm-ribbon-track').classList.toggle('hidden', is3d || !state.parsed);
  viewer3d?.setActive(is3d);

  if (state.activeTab === 'data') {
    renderDataAnalysis();
  } else if (state.activeTab === '3d') {
    viewer3d?.resize();
  } else if (state.activeTab === 'pid') {
    renderPidAndSpectra();
  } else if (state.activeTab === 'params') {
    renderParams();
  } else if (state.activeTab === 'messages') {
    renderMessages();
  }
}

function switchTab(tab: ViewTab): void {
  state.activeTab = tab;
  renderCurrentTab();
}

// ==================== Settings Modal (Presets + Custom Charts) ====================

function applyChartTitleSide(): void {
  $('app-root').classList.toggle('chart-title-right', state.chartTitleSide === 'right');
  document.querySelectorAll('.side-opt-btn').forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-side') === state.chartTitleSide);
  });
}

function sync3dSettingsCheckboxes(): void {
  if (!viewer3d) return;
  const p = viewer3d.getPrefs();
  ($('st-3d-thrust-arrows') as HTMLInputElement).checked = p.showThrustArrows;
  ($('st-3d-rotor-color') as HTMLInputElement).checked = p.colorRotorDiscs;
  ($('st-3d-voltage') as HTMLInputElement).checked = p.showVoltage;
  ($('st-3d-throttle') as HTMLInputElement).checked = p.showThrottle;
  ($('st-3d-sticks') as HTMLInputElement).checked = p.showSticks;
  ($('st-3d-motors') as HTMLInputElement).checked = p.showMotors;
  ($('st-3d-att') as HTMLInputElement).checked = p.showAttitudeIndicator;
}

function openSettingsModal(): void {
  $('settings-modal').classList.remove('hidden');
  applyChartTitleSide();
  sync3dSettingsCheckboxes();
  renderSettingsPresets();
  renderCustomChartsManager();
}

function closeSettingsModal(): void {
  $('settings-modal').classList.add('hidden');
  if (state.parsed && state.activeTab === 'data') {
    renderDataAnalysis();
  }
}

function renderSettingsPresets(): void {
  const host = $('settings-preset-grid');
  const groups = new Map<string, typeof PRESETS>();
  for (const p of PRESETS) {
    if (!groups.has(p.group)) groups.set(p.group, []);
    groups.get(p.group)!.push(p);
  }
  host.innerHTML = Array.from(groups.entries())
    .map(
      ([grp, list]) => `
      <div class="preset-group">
        <div class="preset-group-title">${escapeHtml(grp)}</div>
        <div class="preset-group-items">
          ${list
            .map(
              (p) => `
              <label class="preset-check">
                <input type="checkbox" data-preset="${escapeHtml(p.id)}" ${state.enabledPresets.has(p.id) ? 'checked' : ''} />
                <span>${escapeHtml(p.label)}</span>
              </label>
            `,
            )
            .join('')}
        </div>
      </div>
    `,
    )
    .join('');

  host.querySelectorAll('input[data-preset]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const id = cb.getAttribute('data-preset')!;
      if ((cb as HTMLInputElement).checked) state.enabledPresets.add(id);
      else state.enabledPresets.delete(id);
      saveEnabledPresets(state.enabledPresets);
    });
  });
}

function renderCustomChartsManager(): void {
  const listEl = $('cc-list');
  const editorEl = $('cc-editor');

  if (state.customCharts.length === 0) {
    listEl.innerHTML = '<div class="list-empty">尚未创建自定义图表，点击上方「+ 新建图表」开始配置</div>';
  } else {
    listEl.innerHTML = state.customCharts
      .map(
        (c) => `
        <div class="cc-item ${c.id === state.editingChartId ? 'active' : ''}" data-id="${escapeHtml(c.id)}">
          <div class="cc-item-left">
            <input type="checkbox" class="cc-enable" data-id="${escapeHtml(c.id)}" ${c.enabled ? 'checked' : ''} />
            <div>
              <div class="cc-item-title">${escapeHtml(c.title || '未命名图表')}</div>
              <div class="cc-item-meta mono">${c.series.length} 条曲线${c.unit ? ' · ' + escapeHtml(c.unit) : ''}</div>
            </div>
          </div>
          <div class="cc-item-actions">
            <button class="item-act-btn cc-edit" data-id="${escapeHtml(c.id)}" title="编辑">✎</button>
            <button class="item-act-btn cc-del" data-id="${escapeHtml(c.id)}" title="删除">✕</button>
          </div>
        </div>
      `,
      )
      .join('');

    listEl.querySelectorAll('.cc-enable').forEach((cb) => {
      cb.addEventListener('change', (e) => {
        e.stopPropagation();
        const id = cb.getAttribute('data-id');
        const chart = state.customCharts.find((x) => x.id === id);
        if (chart) {
          chart.enabled = (cb as HTMLInputElement).checked;
          saveCustomCharts(state.customCharts);
        }
      });
    });
    listEl.querySelectorAll('.cc-edit').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.editingChartId = btn.getAttribute('data-id');
        renderCustomChartsManager();
      });
    });
    listEl.querySelectorAll('.cc-del').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-id');
        state.customCharts = state.customCharts.filter((x) => x.id !== id);
        if (state.editingChartId === id) state.editingChartId = null;
        saveCustomCharts(state.customCharts);
        renderCustomChartsManager();
      });
    });
  }

  const editing = state.customCharts.find((x) => x.id === state.editingChartId);
  if (!editing) {
    editorEl.innerHTML = '<div class="list-empty">在左侧选择图表进行编辑，或点击「+ 新建图表」</div>';
    return;
  }

  const topicNames = state.parsed ? Object.keys(state.parsed.topicFields).sort() : [];
  const topicOptions = (selected: string) => {
    const opts = topicNames.slice();
    if (selected && !opts.includes(selected)) opts.unshift(selected);
    return opts
      .map((t) => `<option value="${escapeHtml(t)}" ${t === selected ? 'selected' : ''}>${escapeHtml(t)}</option>`)
      .join('');
  };
  const fieldOptions = (topic: string, selected: string) => {
    const fields = state.parsed?.topicFields[topic] ? [...state.parsed.topicFields[topic]] : [];
    if (selected && !fields.includes(selected)) fields.unshift(selected);
    return fields
      .map((f) => `<option value="${escapeHtml(f)}" ${f === selected ? 'selected' : ''}>${escapeHtml(f)}</option>`)
      .join('');
  };

  editorEl.innerHTML = `
    <div class="cc-form-row">
      <label class="cc-field">
        <span>图表名称</span>
        <input id="cc-title" class="search-input" type="text" value="${escapeHtml(editing.title)}" placeholder="例如：电机与姿态对比" />
      </label>
      <label class="cc-field" style="max-width:140px">
        <span>Y 轴单位</span>
        <input id="cc-unit" class="search-input" type="text" value="${escapeHtml(editing.unit)}" placeholder="deg / m/s" />
      </label>
    </div>
    <div class="cc-series-head">
      <span>包含内容（数据通道）</span>
      <button id="cc-add-series" class="sub-btn">+ 添加通道</button>
    </div>
    <div id="cc-series-list" class="cc-series-list">
      ${
        editing.series.length === 0
          ? '<div class="list-empty" style="padding:12px">暂无通道，点击「+ 添加通道」选择 uORB Topic 与字段</div>'
          : editing.series
              .map(
                (sc, idx) => `
          <div class="cc-series-row" data-idx="${idx}">
            <input type="color" class="cc-color" value="${escapeHtml(sc.color)}" title="颜色" />
            <select class="cc-topic search-input">${topicOptions(sc.topic)}</select>
            <select class="cc-field-sel search-input">${fieldOptions(sc.topic, sc.field)}</select>
            <input type="text" class="cc-label search-input" value="${escapeHtml(sc.label)}" placeholder="图例名" />
            <input type="number" step="any" class="cc-scale search-input" value="${sc.scale}" title="缩放系数（如 57.2958 为 rad→deg，-1 为取反）" placeholder="倍率" style="width:70px" />
            <label class="cc-dash-lbl" title="虚线"><input type="checkbox" class="cc-dash" ${sc.dash ? 'checked' : ''} />虚</label>
            <button class="item-act-btn cc-rm-series" title="移除此通道">✕</button>
          </div>
        `,
              )
              .join('')
      }
    </div>
    <div class="cc-hint">提示：缩放系数可填 <code>57.2958</code>（弧度转角度）或 <code>-1</code>（取反）。如未加载日志，也可以先建好图表再加载日志查看。</div>
  `;

  $('cc-title').addEventListener('input', (e) => {
    editing.title = (e.target as HTMLInputElement).value;
    saveCustomCharts(state.customCharts);
    const titleNode = listEl.querySelector(`.cc-item[data-id="${editing.id}"] .cc-item-title`);
    if (titleNode) titleNode.textContent = editing.title || '未命名图表';
  });
  $('cc-unit').addEventListener('input', (e) => {
    editing.unit = (e.target as HTMLInputElement).value;
    saveCustomCharts(state.customCharts);
  });
  $('cc-add-series').addEventListener('click', () => {
    const defTopic = topicNames[0] || 'vehicle_attitude';
    const defField = state.parsed?.topicFields[defTopic]?.[0] || '_roll_deg';
    const sc: CustomSeriesConfig = {
      id: `s_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      topic: defTopic,
      field: defField,
      label: '',
      color: PALETTE[editing.series.length % PALETTE.length],
      dash: false,
      scale: 1,
    };
    editing.series.push(sc);
    saveCustomCharts(state.customCharts);
    renderCustomChartsManager();
  });

  editorEl.querySelectorAll('.cc-series-row').forEach((row) => {
    const idx = Number(row.getAttribute('data-idx'));
    const sc = editing.series[idx];
    if (!sc) return;

    row.querySelector('.cc-color')?.addEventListener('input', (e) => {
      sc.color = (e.target as HTMLInputElement).value;
      saveCustomCharts(state.customCharts);
    });
    row.querySelector('.cc-topic')?.addEventListener('change', (e) => {
      sc.topic = (e.target as HTMLSelectElement).value;
      const fields = state.parsed?.topicFields[sc.topic] || [];
      sc.field = fields[0] || '';
      saveCustomCharts(state.customCharts);
      renderCustomChartsManager();
    });
    row.querySelector('.cc-field-sel')?.addEventListener('change', (e) => {
      sc.field = (e.target as HTMLSelectElement).value;
      saveCustomCharts(state.customCharts);
    });
    row.querySelector('.cc-label')?.addEventListener('input', (e) => {
      sc.label = (e.target as HTMLInputElement).value;
      saveCustomCharts(state.customCharts);
    });
    row.querySelector('.cc-scale')?.addEventListener('input', (e) => {
      const v = Number((e.target as HTMLInputElement).value);
      sc.scale = Number.isFinite(v) && v !== 0 ? v : 1;
      saveCustomCharts(state.customCharts);
    });
    row.querySelector('.cc-dash')?.addEventListener('change', (e) => {
      sc.dash = (e.target as HTMLInputElement).checked;
      saveCustomCharts(state.customCharts);
    });
    row.querySelector('.cc-rm-series')?.addEventListener('click', () => {
      editing.series.splice(idx, 1);
      saveCustomCharts(state.customCharts);
      renderCustomChartsManager();
    });
  });
}

// ==================== Actions (Import / Delete / Reparse) ====================

async function importPaths(paths: string[]): Promise<void> {
  if (!paths.length) return;
  setStatus(`正在导入 ${paths.length} 份日志...`);
  try {
    const res = await apiFetch('/api/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths, sync: false }),
    });
    if (res.errors?.length) {
      showToast(`导入部分失败: ${res.errors[0].error}`, 'err', 4500);
    }
    if (res.imported?.length) {
      showToast(`已导入 ${res.imported.length} 份日志`, 'ok');
      state.selectedId = res.imported[0].id;
      await refreshLogs(false);
    }
  } catch (err) {
    showToast(`导入失败: ${(err as Error).message}`, 'err', 4500);
  }
}

async function handleImportClick(): Promise<void> {
  if (window.desktopAPI?.openUlogDialog) {
    const paths = await window.desktopAPI.openUlogDialog();
    if (paths.length) await importPaths(paths);
  }
}

async function handleReparse(id: string): Promise<void> {
  try {
    await apiFetch(`/api/logs/${id}/reparse`, { method: 'POST' });
    showToast('已开始重新解析', 'info', 2000);
    await refreshLogs(false);
    if (id === state.selectedId) {
      state.parsedLogId = null;
      state.analysisLogId = null;
      await loadSelectedLog(id);
    }
  } catch (err) {
    showToast(`重新解析失败: ${(err as Error).message}`, 'err');
  }
}

async function handleDelete(id: string): Promise<void> {
  const item = state.logs.find((l) => l.id === id);
  if (!item) return;
  if (!window.confirm(`确定删除日志「${item.display_name}」吗？\n原始 .ulg 文件将从本地目录永久移除。`)) return;
  try {
    await apiFetch(`/api/logs/${id}`, { method: 'DELETE' });
    if (state.selectedId === id) {
      state.selectedId = null;
      state.parsed = null;
      state.parsedLogId = null;
      state.analysis = null;
      state.analysisLogId = null;
    }
    showToast('已删除日志', 'ok');
    await refreshLogs(true);
  } catch (err) {
    showToast(`删除失败: ${(err as Error).message}`, 'err');
  }
}

// ==================== Init & Event Binding ====================

function bindEvents(): void {
  // PX4 LOG brand button toggles sidebar collapse/expand
  $('btn-toggle-sidebar').addEventListener('click', () => {
    state.sidebarCollapsed = !state.sidebarCollapsed;
    $('app-root').classList.toggle('sidebar-collapsed', state.sidebarCollapsed);
  });

  // Settings modal button right next to PX4 LOG
  $('btn-settings').addEventListener('click', openSettingsModal);
  $('btn-settings-close').addEventListener('click', closeSettingsModal);
  $('settings-modal').addEventListener('click', (e) => {
    if (e.target === $('settings-modal')) closeSettingsModal();
  });

  // Settings modal tabs
  document.querySelectorAll('.st-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-st-tab')!;
      document.querySelectorAll('.st-tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.st-tab-panel').forEach((p) => p.classList.toggle('active', p.id === `st-panel-${target}`));
    });
  });

  // Chart title side toggle (left / right)
  document.querySelectorAll('.side-opt-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const side = btn.getAttribute('data-side') as ChartTitleSide;
      if (side === 'left' || side === 'right') {
        state.chartTitleSide = side;
        saveChartTitleSide(side);
        applyChartTitleSide();
      }
    });
  });

  // Preset quick buttons
  $('btn-preset-all').addEventListener('click', () => {
    state.enabledPresets = new Set(PRESETS.map((p) => p.id));
    saveEnabledPresets(state.enabledPresets);
    renderSettingsPresets();
  });
  $('btn-preset-core').addEventListener('click', () => {
    state.enabledPresets = new Set(PRESETS.filter((p) => p.core).map((p) => p.id));
    saveEnabledPresets(state.enabledPresets);
    renderSettingsPresets();
  });
  $('btn-preset-default').addEventListener('click', () => {
    state.enabledPresets = new Set(PRESETS.filter((p) => p.defaultEnabled).map((p) => p.id));
    saveEnabledPresets(state.enabledPresets);
    renderSettingsPresets();
  });

  // Create new custom chart
  $('cc-new-chart').addEventListener('click', () => {
    const cfg: CustomChartConfig = {
      id: `cc_${Date.now()}`,
      title: `自定义图表 ${state.customCharts.length + 1}`,
      unit: '',
      enabled: true,
      series: [],
    };
    state.customCharts.push(cfg);
    state.editingChartId = cfg.id;
    saveCustomCharts(state.customCharts);
    renderCustomChartsManager();
  });

  // Sort field & direction controls
  $('sort-field').addEventListener('change', (e) => {
    const v = (e.target as HTMLSelectElement).value as SortField;
    state.sortField = v;
    saveSortPrefs(state.sortField, state.sortDesc);
    renderLogList();
  });
  $('btn-sort-toggle').addEventListener('click', () => {
    state.sortDesc = !state.sortDesc;
    saveSortPrefs(state.sortField, state.sortDesc);
    renderLogList();
  });

  // Import & refresh
  $('btn-import').addEventListener('click', handleImportClick);
  $('btn-import-empty').addEventListener('click', handleImportClick);
  $('btn-refresh').addEventListener('click', () => refreshLogs(false));
  $('btn-reset-zoom').addEventListener('click', () => bus.resetAllZoom());

  // Main analysis tabs
  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.getAttribute('data-tab') as ViewTab;
      if (tab) switchTab(tab);
    });
  });

  // Sidebar search
  $('search-input').addEventListener('input', (e) => {
    state.searchQuery = (e.target as HTMLInputElement).value;
    renderLogList();
  });

  // Params / Messages filters
  $('param-search').addEventListener('input', renderParams);
  $('param-changed-only').addEventListener('change', renderParams);
  $('log-level-filter').addEventListener('change', renderMessages);

  // Open data dir & window controls
  if (window.desktopAPI?.openDataDir) {
    $('btn-open-dir').style.display = 'inline-flex';
    $('btn-open-dir').addEventListener('click', () => window.desktopAPI!.openDataDir());
  }
  if (window.desktopAPI?.minimize) {
    $('win-controls').style.display = 'flex';
    $('win-min').addEventListener('click', () => window.desktopAPI!.minimize());
    $('win-max').addEventListener('click', () => window.desktopAPI!.toggleMaximize());
    $('win-close').addEventListener('click', () => window.desktopAPI!.close());
  }

  // Drag-and-drop .ulg import
  const dropOverlay = $('drop-overlay');
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    dropOverlay.classList.remove('hidden');
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropOverlay.classList.add('hidden');
  });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    dropOverlay.classList.add('hidden');
    const files = Array.from(e.dataTransfer?.files || []);
    const ulgPaths = files
      .filter((f) => f.name.toLowerCase().endsWith('.ulg'))
      .map((f) =>
        window.desktopAPI?.getPathForFile ? window.desktopAPI.getPathForFile(f) : (f as any).path,
      )
      .filter(Boolean);
    if (ulgPaths.length) {
      await importPaths(ulgPaths);
    }
  });

  // Sync topbar time readout + bottom Arm/Kill ribbon + IMU clip strip + 2D spectrograms
  bus.onChange(() => {
    $('top-time-readout').textContent = `${bus.viewMinT.toFixed(2)}s ~ ${bus.viewMaxT.toFixed(2)}s`;
    drawArmRibbon();
    drawClipStrip();
    for (const sp of activeSpectrograms) sp.redraw();
  });

  window.addEventListener('resize', () => {
    drawArmRibbon();
    drawClipStrip();
  });

  // Initialize 3D Trajectory Viewer
  viewer3d = new Trajectory3DViewer({
    host: $('v3d-canvas-host'),
    ribbonCanvas: $('v3d-ribbon-canvas') as HTMLCanvasElement,
    osdEl: $('v3d-osd'),
    motorsHudEl: $('v3d-motors-hud'),
    attCanvas: $('v3d-att-canvas') as HTMLCanvasElement,
    attWrapEl: $('v3d-att-wrap'),
    sticksCanvas: $('v3d-sticks-canvas') as HTMLCanvasElement,
    sticksWrapEl: $('v3d-sticks-wrap'),
    timeReadoutEl: $('v3d-time-readout'),
    playBtnEl: $('v3d-btn-play') as HTMLButtonElement,
  });

  const sync3dPrefUI = () => {
    const p = viewer3d!.getPrefs();
    $('v3d-opt-follow-pos').classList.toggle('active', p.followPos);
    $('v3d-opt-follow-yaw').classList.toggle('active', p.followYaw);
    $('v3d-opt-armed-only').classList.toggle('active', p.armedOnly);
    ($('v3d-speed') as HTMLSelectElement).value = String(p.speed);
    sync3dSettingsCheckboxes();
  };
  sync3dPrefUI();

  // 3D Preview settings checkboxes inside Settings modal
  const bind3dCheck = (id: string, key: keyof ReturnType<Trajectory3DViewer['getPrefs']>) => {
    $(id).addEventListener('change', (e) => {
      viewer3d?.updatePrefs({ [key]: (e.target as HTMLInputElement).checked } as any);
    });
  };
  bind3dCheck('st-3d-thrust-arrows', 'showThrustArrows');
  bind3dCheck('st-3d-rotor-color', 'colorRotorDiscs');
  bind3dCheck('st-3d-voltage', 'showVoltage');
  bind3dCheck('st-3d-throttle', 'showThrottle');
  bind3dCheck('st-3d-sticks', 'showSticks');
  bind3dCheck('st-3d-motors', 'showMotors');
  bind3dCheck('st-3d-att', 'showAttitudeIndicator');

  $('v3d-btn-play').addEventListener('click', () => viewer3d?.togglePlay());
  $('v3d-speed').addEventListener('change', (e) => {
    const v = Number((e.target as HTMLSelectElement).value);
    if (Number.isFinite(v) && v > 0) viewer3d?.updatePrefs({ speed: v });
  });
  $('v3d-opt-follow-pos').addEventListener('click', () => {
    const p = viewer3d!.getPrefs();
    viewer3d!.updatePrefs({ followPos: !p.followPos });
    sync3dPrefUI();
  });
  $('v3d-opt-follow-yaw').addEventListener('click', () => {
    const p = viewer3d!.getPrefs();
    viewer3d!.updatePrefs({ followYaw: !p.followYaw });
    sync3dPrefUI();
  });
  $('v3d-opt-armed-only').addEventListener('click', () => {
    const p = viewer3d!.getPrefs();
    viewer3d!.updatePrefs({ armedOnly: !p.armedOnly });
    sync3dPrefUI();
  });
  $('v3d-btn-reset-cam').addEventListener('click', () => viewer3d?.resetCamera());

  // Keyboard shortcuts: Left/Right pan, +/- zoom, R reset, Space play/pause in 3D, Esc close modal
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('settings-modal').classList.contains('hidden')) {
      closeSettingsModal();
      return;
    }
    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (state.activeTab === '3d' && state.parsed) {
      if (e.code === 'Space') {
        e.preventDefault();
        viewer3d?.togglePlay();
      } else if (e.key === 'r' || e.key === 'R') {
        viewer3d?.resetCamera();
      }
      return;
    }
    if (!state.parsed || state.activeTab !== 'data') return;
    if (e.key === 'ArrowLeft') bus.panByFraction(-0.15);
    else if (e.key === 'ArrowRight') bus.panByFraction(0.15);
    else if (e.key === '+' || e.key === '=') bus.zoomAround((bus.viewMinT + bus.viewMaxT) * 0.5, 0.75);
    else if (e.key === '-') bus.zoomAround((bus.viewMinT + bus.viewMaxT) * 0.5, 1.33);
    else if (e.key === 'r' || e.key === 'R') bus.resetAllZoom();
  });
}

async function init(): Promise<void> {
  bindEvents();
  applyChartTitleSide();
  if (window.desktopAPI?.getInfo) {
    const info = await window.desktopAPI.getInfo();
    state.backendUrl = info.backendUrl;
  } else {
    state.backendUrl = window.location.origin;
  }
  setStatus('就绪');
  await refreshLogs(true);
}

init();
