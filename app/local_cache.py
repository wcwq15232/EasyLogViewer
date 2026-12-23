"""Local pre-parsed HTML cache builder for EasyLogViewer desktop app."""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import sys
import threading
import time
import traceback
from html import escape

from bokeh.document import Document
from bokeh.embed import components
from bokeh.io.doc import set_curdoc
from bokeh.layouts import column
from bokeh.models.widgets import Div
from bokeh.themes import Theme

_APP_DIR = os.path.dirname(os.path.realpath(__file__))
_PLOT_APP_DIR = os.path.join(_APP_DIR, 'plot_app')
if _PLOT_APP_DIR not in sys.path:
    sys.path.insert(0, _PLOT_APP_DIR)

from config import (
    get_cache_filepath,
    get_db_connection,
    get_db_filename,
    get_kml_filepath,
    get_log_filepath,
    get_overview_img_filepath,
    get_parsed_cache_filepath,
    plot_width,
)
from configured_plots import generate_plots
from db_entry import DBData, DBDataGenerated, DBVehicleData
from helper import PX4ULog, get_log_filename, load_ulog_file
from pid_analysis_plots import get_pid_analysis_plots

_THEME_PATH = os.path.join(_PLOT_APP_DIR, 'theme.yaml')
_RENDER_LOCK = threading.Lock()
_PARSING_STATUS: dict[str, dict] = {}
_STATUS_LOCK = threading.Lock()

# Version tag: bump when template/theme changes require re-generation
CACHE_SCHEMA_VERSION = 1

_DARK_PLOT_HTML_TEMPLATE = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>{page_title}</title>
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  :root {{
    --bg-app: #0d0f12;
    --bg-sunken: #0f1216;
    --bg-header: #14171c;
    --bg-panel: #16191f;
    --bg-elevated: #1e232b;
    --border-subtle: #252a33;
    --border-strong: #343b47;
    --fg-primary: #e6ebf2;
    --fg-secondary: #98a2b3;
    --fg-dim: #667085;
    --accent: #e8891c;
    --accent-hover: #f59e0b;
    --info: #38bdf8;
    --success: #22c55e;
    --warn: #eab308;
    --danger: #ef4444;
    --font-ui: 'HarmonyOS Sans SC', 'Inter', -apple-system, sans-serif;
    --font-mono: 'Intel One Mono', 'JetBrains Mono', ui-monospace, monospace;
  }}
  * {{
    box-sizing: border-box;
    border-radius: 0 !important;
  }}
  html, body {{
    margin: 0;
    padding: 0;
    background: var(--bg-app);
    color: var(--fg-primary);
    font-family: var(--font-ui);
    font-size: 13px;
    line-height: 1.5;
    overflow-x: hidden;
  }}
  ::-webkit-scrollbar {{
    width: 8px;
    height: 8px;
  }}
  ::-webkit-scrollbar-track {{
    background: var(--bg-sunken);
  }}
  ::-webkit-scrollbar-thumb {{
    background: var(--border-strong);
  }}
  ::-webkit-scrollbar-thumb:hover {{
    background: var(--fg-dim);
  }}
  .fr-wrap {{
    padding: 12px 16px 32px 16px;
    max-width: 100%;
  }}
  .fr-meta {{
    margin-bottom: 14px;
    padding: 12px 14px;
    background: var(--bg-panel);
    border: 1px solid var(--border-strong);
  }}
  .fr-meta h1, .fr-meta h2, .fr-meta h3, .fr-meta h4, .fr-meta h5 {{
    margin: 0 0 8px 0;
    color: var(--fg-primary);
    font-weight: 600;
    text-transform: none;
  }}
  .fr-meta p {{
    margin: 6px 0;
    color: var(--fg-secondary);
  }}
  .fr-meta a {{
    color: var(--accent);
    text-decoration: none;
  }}
  .fr-meta a:hover {{
    color: var(--accent-hover);
    text-decoration: underline;
  }}
  /* Override bootstrap-like markup emitted by plotted_tables.py */
  .fr-meta table, table.info-table, .bk-root table {{
    width: 100% !important;
    border-collapse: collapse !important;
    margin: 8px 0 !important;
    background: var(--bg-sunken) !important;
    color: var(--fg-primary) !important;
    font-family: var(--font-mono);
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }}
  .fr-meta th, .fr-meta td, table.info-table th, table.info-table td, .bk-root th, .bk-root td {{
    border: 1px solid var(--border-subtle) !important;
    padding: 5px 8px !important;
    color: var(--fg-primary) !important;
    background: transparent !important;
    vertical-align: top;
    text-align: left;
  }}
  .fr-meta th, table.info-table th, .bk-root th {{
    background: var(--bg-header) !important;
    color: var(--fg-secondary) !important;
    font-weight: 600;
  }}
  .fr-meta tr:hover td, .bk-root tr:hover td {{
    background: var(--bg-elevated) !important;
  }}
  pre {{
    background: var(--bg-sunken) !important;
    border: 1px solid var(--border-strong) !important;
    color: var(--fg-primary) !important;
    padding: 10px 12px;
    overflow-x: auto;
    font-family: var(--font-mono);
    font-size: 12px;
  }}
  .alert {{
    padding: 8px 12px;
    margin: 8px 0;
    border: 1px solid var(--border-strong);
    background: var(--bg-header);
    color: var(--fg-primary);
  }}
  .alert-danger {{
    border-color: var(--danger);
    color: #fecaca;
    background: rgba(239, 68, 68, 0.14);
  }}
  .alert-warning {{
    border-color: var(--warn);
    color: #fef08a;
    background: rgba(234, 179, 8, 0.12);
  }}
  .btn, button {{
    background: var(--bg-elevated);
    color: var(--fg-primary);
    border: 1px solid var(--border-strong);
    padding: 4px 10px;
    cursor: pointer;
    font-size: 12px;
  }}
  .btn:hover, button:hover {{
    border-color: var(--accent);
    color: var(--accent);
  }}
  /* Quick section jump bar */
  .fr-nav {{
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-bottom: 12px;
    padding: 6px;
    background: var(--bg-header);
    border: 1px solid var(--border-subtle);
  }}
  .fr-nav a {{
    display: inline-block;
    padding: 3px 8px;
    font-size: 11px;
    color: var(--fg-secondary);
    background: var(--bg-panel);
    border: 1px solid var(--border-subtle);
    text-decoration: none;
  }}
  .fr-nav a:hover {{
    color: #0d0f12;
    background: var(--accent);
    border-color: var(--accent);
  }}
  /* Bokeh root dark adaptation */
  .fr-plots {{
    width: 100%;
  }}
  .bk-root, .bk-root * {{
    color: var(--fg-primary);
    font-family: var(--font-ui) !important;
  }}
  .bk-root a {{
    color: var(--accent) !important;
  }}
  .bk-root h1, .bk-root h2, .bk-root h3, .bk-root h4, .bk-root h5 {{
    color: var(--fg-primary) !important;
    margin-top: 14px;
    margin-bottom: 6px;
  }}
  .bk-root hr {{
    border: 0;
    border-top: 1px solid var(--border-subtle);
    margin: 12px 0;
  }}
  .bk-DataTable, .slick-header-column, .slick-cell {{
    background: var(--bg-sunken) !important;
    color: var(--fg-primary) !important;
    border-color: var(--border-subtle) !important;
    font-family: var(--font-mono) !important;
    font-size: 12px !important;
  }}
  .slick-header-column {{
    background: var(--bg-header) !important;
    color: var(--fg-secondary) !important;
  }}
  .slick-row.odd {{
    background: #12151a !important;
  }}
  .bk-toolbar .bk-tool-icon {{
    filter: invert(0.85) hue-rotate(180deg);
  }}
  .bk-btn {{
    background: var(--bg-elevated) !important;
    border: 1px solid var(--border-strong) !important;
    color: var(--fg-primary) !important;
  }}
  .bk-input {{
    background: var(--bg-sunken) !important;
    border: 1px solid var(--border-strong) !important;
    color: var(--fg-primary) !important;
  }}
  /* Mode legend strip */
  .fr-cache-badge {{
    display: inline-block;
    padding: 2px 6px;
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--success);
    border: 1px solid rgba(34, 197, 94, 0.45);
    background: rgba(34, 197, 94, 0.08);
    margin-left: 8px;
    font-variant-numeric: tabular-nums;
  }}
  /* Hide links that point outside desktop app navigation */
  a[href^="3d?"], a[href^="?plots=pid_analysis"], a[href^="?log="] {{
    display: none !important;
  }}
</style>
{bokeh_scripts}
</head>
<body>
<div class="fr-wrap">
  <div class="fr-meta">
    {title_html}
    {hardfault_html}
    {corrupt_log_html}
    {info_table_html}
    {error_labels_html}
  </div>
  {nav_html}
  <div class="fr-plots">
    {plot_div}
  </div>
  {additional_info}
</div>
{plot_script}
<script>
  // Smooth scroll for plot anchor navigation
  document.addEventListener('click', function(e) {{
    var a = e.target.closest('a[data-fragment]');
    if (!a) return;
    e.preventDefault();
    var frag = a.getAttribute('data-fragment');
    var target = document.getElementById(frag) || document.querySelector('[name="' + frag + '"]');
    if (target) {{
      target.scrollIntoView({{ behavior: 'smooth', block: 'start' }});
      return;
    }}
    // Fallback: match text inside bokeh Div headings
    var titleText = a.textContent.trim().toLowerCase();
    var headings = document.querySelectorAll('.bk-root h3, .bk-root h4, .bk-root h5');
    for (var i = 0; i < headings.length; i++) {{
      if (headings[i].textContent.trim().toLowerCase().indexOf(titleText) !== -1) {{
        headings[i].scrollIntoView({{ behavior: 'smooth', block: 'start' }});
        break;
      }}
    }}
  }});
</script>
</body>
</html>
"""


def _bokeh_script_tags(_bokeh_version: str) -> str:
    return (
        '<script src="/local_bokeh/bokeh.min.js"></script>\n'
        '<script src="/local_bokeh/bokeh-gl.min.js"></script>\n'
        '<script src="/local_bokeh/bokeh-widgets.min.js"></script>\n'
        '<script src="/local_bokeh/bokeh-tables.min.js"></script>'
    )


def ensure_storage_dirs() -> None:
    for d in (
        get_log_filepath(),
        get_cache_filepath(),
        get_kml_filepath(),
        get_overview_img_filepath(),
        get_parsed_cache_filepath(),
    ):
        os.makedirs(d, exist_ok=True)


def ensure_db_initialized() -> None:
    """Create SQLite schema if missing (idempotent, safe to run on every launch)."""
    ensure_storage_dirs()
    db_path = get_db_filename()
    con = sqlite3.connect(db_path)
    con.execute('PRAGMA journal_mode=WAL')
    with con:
        cur = con.cursor()
        cur.execute("PRAGMA table_info('Logs')")
        if len(cur.fetchall()) == 0:
            cur.execute(
                "CREATE TABLE Logs("
                "Id TEXT, Title TEXT, Description TEXT, OriginalFilename TEXT, "
                "Date TIMESTAMP, AllowForAnalysis INTEGER, Obfuscated INTEGER, "
                "Source TEXT, Email TEXT, WindSpeed INT, Rating TEXT, Feedback TEXT, "
                "Type TEXT, VideoUrl TEXT, ErrorLabels TEXT, Public INT, Token TEXT, "
                "CONSTRAINT Id_PK PRIMARY KEY (Id))"
            )
        cur.execute("PRAGMA table_info('LogsGenerated')")
        if len(cur.fetchall()) == 0:
            cur.execute(
                "CREATE TABLE LogsGenerated("
                "Id TEXT, Duration INT, MavType TEXT, Estimator TEXT, "
                "AutostartId INT, Hardware TEXT, Software TEXT, "
                "NumLoggedErrors INT, NumLoggedWarnings INT, FlightModes TEXT, "
                "SoftwareVersion TEXT, UUID TEXT, FlightModeDurations TEXT, "
                "StartTime INT, CONSTRAINT Id_PK PRIMARY KEY (Id))"
            )
        cur.execute("PRAGMA table_info('Vehicle')")
        if len(cur.fetchall()) == 0:
            cur.execute(
                "CREATE TABLE Vehicle("
                "UUID TEXT, LatestLogId TEXT, Name TEXT, FlightTime INTEGER, "
                "CONSTRAINT UUID_PK PRIMARY KEY (UUID))"
            )
        cur.execute(
            "CREATE INDEX IF NOT EXISTS idx_logs_public_source_date "
            "ON Logs(Public, Source, Date DESC)"
        )
    con.close()


def get_log_cache_dir(log_id: str) -> str:
    return os.path.join(get_parsed_cache_filepath(), log_id)


def get_log_cache_file(log_id: str, mode: str) -> str:
    filename = 'pid.html' if mode == 'pid' else 'data.html'
    return os.path.join(get_log_cache_dir(log_id), filename)


def get_log_cache_meta_file(log_id: str) -> str:
    return os.path.join(get_log_cache_dir(log_id), 'meta.json')


def set_parsing_status(log_id: str, state: str, message: str = '', progress: int = 0) -> None:
    with _STATUS_LOCK:
        _PARSING_STATUS[log_id] = {
            'state': state,
            'message': message,
            'progress': progress,
            'updated_at': time.time(),
        }


def get_parsing_status(log_id: str) -> dict | None:
    with _STATUS_LOCK:
        st = _PARSING_STATUS.get(log_id)
        return dict(st) if st else None


def read_cache_meta(log_id: str) -> dict | None:
    meta_path = get_log_cache_meta_file(log_id)
    if not os.path.exists(meta_path):
        return None
    try:
        with open(meta_path, 'r', encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return None


def is_cache_ready(log_id: str, mode: str | None = None) -> bool:
    meta = read_cache_meta(log_id)
    if not meta or meta.get('schema_version') != CACHE_SCHEMA_VERSION:
        return False
    if mode == 'data':
        return os.path.exists(get_log_cache_file(log_id, 'data'))
    if mode == 'pid':
        return os.path.exists(get_log_cache_file(log_id, 'pid'))
    return (
        os.path.exists(get_log_cache_file(log_id, 'data'))
        and os.path.exists(get_log_cache_file(log_id, 'pid'))
    )


def _atomic_write_text(path: str, content: str) -> None:
    tmp_path = path + '.tmp'
    with open(tmp_path, 'w', encoding='utf-8') as f:
        f.write(content)
    os.replace(tmp_path, path)


def _load_db_data(log_id: str, ulog) -> tuple[DBData, DBVehicleData | None]:
    db_data = DBData()
    vehicle_data = None
    try:
        con = get_db_connection()
        cur = con.cursor()
        cur.execute(
            'SELECT Description, Feedback, Type, WindSpeed, Rating, VideoUrl, ErrorLabels '
            'FROM Logs WHERE Id = ?',
            [log_id],
        )
        row = cur.fetchone()
        if row is not None:
            db_data.description = row[0] or ''
            db_data.feedback = row[1] or ''
            db_data.type = row[2] or ''
            db_data.wind_speed = row[3] if row[3] is not None else -1
            db_data.rating = row[4] or ''
            db_data.video_url = row[5] or ''
            db_data.error_labels = (
                sorted([int(x) for x in row[6].split(',') if x]) if row[6] else []
            )
        if 'sys_uuid' in ulog.msg_info_dict:
            sys_uuid = escape(str(ulog.msg_info_dict['sys_uuid']))
            cur.execute(
                'SELECT LatestLogId, Name, FlightTime FROM Vehicle WHERE UUID = ?',
                [sys_uuid],
            )
            vrow = cur.fetchone()
            if vrow is not None:
                vehicle_data = DBVehicleData()
                vehicle_data.log_id = vrow[0] or ''
                vehicle_data.name = vrow[1] or ''
                try:
                    vehicle_data.flight_time = int(vrow[2] or 0)
                except (TypeError, ValueError):
                    pass
        cur.close()
        con.close()
    except Exception as exc:
        print(f'[local_cache] DB read warning for {log_id}: {exc}')
    return db_data, vehicle_data


def _render_mode_html(doc: Document, layout, page_title: str, mode_label: str, elapsed_ms: int) -> str:
    import bokeh

    if os.path.exists(_THEME_PATH):
        doc.theme = Theme(filename=_THEME_PATH)
    doc.add_root(layout)

    tv = doc.template_variables
    title_html = str(tv.get('title_html', ''))
    info_table_html = str(tv.get('info_table_html', ''))
    hardfault_html = str(tv.get('hardfault_html', ''))
    corrupt_log_html = str(tv.get('corrupt_log_html', ''))
    error_labels_html = str(tv.get('error_labels_html', ''))
    additional_info = str(tv.get('additional_info', ''))

    nav_items = tv.get('plots') or []
    nav_html = ''
    if nav_items:
        links = []
        for item in nav_items:
            t = escape(str(item.get('title', '')))
            frag = escape(str(item.get('fragment', '')))
            if t:
                links.append(f'<a href="#" data-fragment="{frag}">{t}</a>')
        if links:
            nav_html = '<div class="fr-nav">' + ''.join(links) + '</div>'

    badge = f'<span class="fr-cache-badge">{escape(mode_label)} · 预解析 {elapsed_ms}ms</span>'
    if title_html:
        title_html = f'<div>{title_html}{badge}</div>'
    else:
        title_html = f'<div>{badge}</div>'

    plot_script, plot_div = components(layout, theme=doc.theme)
    return _DARK_PLOT_HTML_TEMPLATE.format(
        page_title=escape(page_title),
        bokeh_scripts=_bokeh_script_tags(bokeh.__version__),
        title_html=title_html,
        hardfault_html=hardfault_html,
        corrupt_log_html=corrupt_log_html,
        info_table_html=info_table_html,
        error_labels_html=error_labels_html,
        nav_html=nav_html,
        plot_div=plot_div,
        plot_script=plot_script,
        additional_info=additional_info,
    )


def _render_error_html(title: str, error_text: str) -> str:
    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>{escape(title)}</title>
<style>
  html, body {{ margin: 0; padding: 24px; background: #0d0f12; color: #e6ebf2;
    font-family: 'HarmonyOS Sans SC', 'Inter', sans-serif; }}
  .err {{ border: 1px solid #ef4444; background: rgba(239,68,68,0.12);
    padding: 16px; max-width: 720px; }}
  pre {{ color: #fca5a5; white-space: pre-wrap; word-break: break-word;
    font-family: 'Intel One Mono', 'JetBrains Mono', monospace; font-size: 12px; }}
</style></head>
<body><div class="err"><h3>{escape(title)}</h3><pre>{escape(error_text)}</pre></div></body></html>"""


def generate_log_cache(log_id: str, force: bool = False) -> dict:
    """Parse ULog and persist both data analysis and PID analysis HTML caches."""
    ensure_storage_dirs()
    cache_dir = get_log_cache_dir(log_id)
    os.makedirs(cache_dir, exist_ok=True)

    if not force and is_cache_ready(log_id):
        meta = read_cache_meta(log_id)
        if meta:
            return meta

    t_total_start = time.perf_counter()
    set_parsing_status(log_id, 'parsing', '正在读取 ULog 文件...', 10)

    ulog_path = get_log_filename(log_id)
    if not os.path.exists(ulog_path):
        msg = f'找不到日志文件: {ulog_path}'
        set_parsing_status(log_id, 'error', msg, 0)
        raise FileNotFoundError(msg)

    with _RENDER_LOCK:
        meta = {
            'schema_version': CACHE_SCHEMA_VERSION,
            'log_id': log_id,
            'data_ok': False,
            'pid_ok': False,
            'data_error': '',
            'pid_error': '',
            'data_parse_ms': 0,
            'pid_parse_ms': 0,
            'total_parse_ms': 0,
            'parsed_at': time.strftime('%Y-%m-%d %H:%M:%S'),
            'file_size_bytes': os.path.getsize(ulog_path),
        }

        try:
            ulog = load_ulog_file(ulog_path)
            px4_ulog = PX4ULog(ulog)
            px4_ulog.add_roll_pitch_yaw()
        except Exception as exc:
            err_msg = f'ULog 解析失败: {exc}'
            _atomic_write_text(get_log_cache_file(log_id, 'data'), _render_error_html('数据分析解析失败', err_msg))
            _atomic_write_text(get_log_cache_file(log_id, 'pid'), _render_error_html('PID 分析解析失败', err_msg))
            meta['data_error'] = err_msg
            meta['pid_error'] = err_msg
            meta['total_parse_ms'] = int((time.perf_counter() - t_total_start) * 1000)
            _atomic_write_text(get_log_cache_meta_file(log_id), json.dumps(meta, ensure_ascii=False, indent=2))
            set_parsing_status(log_id, 'error', err_msg, 0)
            return meta

        # Persist LogsGenerated metadata in SQLite
        try:
            db_data_gen = DBDataGenerated.from_log_file(log_id)
            con = get_db_connection()
            cur = con.cursor()
            cur.execute(
                'INSERT OR REPLACE INTO LogsGenerated '
                '(Id, Duration, MavType, Estimator, AutostartId, Hardware, Software, '
                'NumLoggedErrors, NumLoggedWarnings, FlightModes, SoftwareVersion, UUID, '
                'FlightModeDurations, StartTime) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [
                    log_id,
                    db_data_gen.duration_s,
                    db_data_gen.mav_type,
                    db_data_gen.estimator,
                    db_data_gen.sys_autostart_id,
                    db_data_gen.sys_hw,
                    db_data_gen.ver_sw,
                    db_data_gen.num_logged_errors,
                    db_data_gen.num_logged_warnings,
                    ','.join(map(str, db_data_gen.flight_modes)),
                    db_data_gen.ver_sw_release,
                    db_data_gen.vehicle_uuid,
                    db_data_gen.flight_mode_durations_str(),
                    db_data_gen.start_time_utc,
                ],
            )
            con.commit()
            cur.close()
            con.close()
        except Exception as exc:
            print(f'[local_cache] LogsGenerated update warning for {log_id}: {exc}')

        db_data, vehicle_data = _load_db_data(log_id, ulog)
        mav_title = px4_ulog.get_mav_type() or 'PX4 Log'

        # 1. Data analysis plots
        set_parsing_status(log_id, 'parsing', '正在生成数据分析图表...', 40)
        t_data = time.perf_counter()
        data_doc = Document()
        set_curdoc(data_doc)
        try:
            data_doc.template_variables['is_plot_page'] = True
            data_doc.template_variables['log_id'] = log_id
            plots = generate_plots(
                ulog,
                px4_ulog,
                db_data,
                vehicle_data,
                f'3d?log={log_id}',
                f'?plots=pid_analysis&log={log_id}',
            )
            data_ms = int((time.perf_counter() - t_data) * 1000)
            layout = column(plots, sizing_mode='stretch_width')
            html = _render_mode_html(data_doc, layout, f'{mav_title} - 数据分析', '数据分析', data_ms)
            _atomic_write_text(get_log_cache_file(log_id, 'data'), html)
            meta['data_ok'] = True
            meta['data_parse_ms'] = data_ms
        except Exception as exc:
            traceback.print_exc()
            data_ms = int((time.perf_counter() - t_data) * 1000)
            meta['data_error'] = str(exc)
            meta['data_parse_ms'] = data_ms
            _atomic_write_text(
                get_log_cache_file(log_id, 'data'),
                _render_error_html('数据分析生成失败', f'{exc}\n\n{traceback.format_exc()}'),
            )

        # 2. PID analysis plots
        set_parsing_status(log_id, 'parsing', '正在计算 PID 阶跃响应...', 75)
        t_pid = time.perf_counter()
        pid_doc = Document()
        set_curdoc(pid_doc)
        try:
            plots_pid = get_pid_analysis_plots(ulog, px4_ulog, db_data, f'?log={log_id}')
            pid_ms = int((time.perf_counter() - t_pid) * 1000)
            layout_pid = column(plots_pid, sizing_mode='stretch_width')
            html_pid = _render_mode_html(pid_doc, layout_pid, f'{mav_title} - PID 分析', 'PID 分析', pid_ms)
            _atomic_write_text(get_log_cache_file(log_id, 'pid'), html_pid)
            meta['pid_ok'] = True
            meta['pid_parse_ms'] = pid_ms
        except Exception as exc:
            traceback.print_exc()
            pid_ms = int((time.perf_counter() - t_pid) * 1000)
            meta['pid_error'] = str(exc)
            meta['pid_parse_ms'] = pid_ms
            _atomic_write_text(
                get_log_cache_file(log_id, 'pid'),
                _render_error_html('PID 分析生成失败', f'{exc}\n\n{traceback.format_exc()}'),
            )

        meta['total_parse_ms'] = int((time.perf_counter() - t_total_start) * 1000)
        _atomic_write_text(get_log_cache_meta_file(log_id), json.dumps(meta, ensure_ascii=False, indent=2))

        if meta['data_ok'] or meta['pid_ok']:
            set_parsing_status(
                log_id,
                'ready',
                f'解析完成 ({meta["total_parse_ms"]} ms)',
                100,
            )
        else:
            set_parsing_status(log_id, 'error', meta['data_error'] or meta['pid_error'], 0)

        return meta


def delete_log_cache(log_id: str) -> None:
    cache_dir = get_log_cache_dir(log_id)
    if os.path.isdir(cache_dir):
        shutil.rmtree(cache_dir, ignore_errors=True)
    with _STATUS_LOCK:
        _PARSING_STATUS.pop(log_id, None)
