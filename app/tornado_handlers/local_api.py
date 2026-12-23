"""Tornado API handlers for the EasyLogViewer desktop app."""

from __future__ import annotations

import datetime
import json
import os
import re
import shutil
import sqlite3
import sys
import threading
import uuid

import bokeh
import tornado.web

_HANDLERS_DIR = os.path.dirname(os.path.realpath(__file__))
_APP_DIR = os.path.dirname(_HANDLERS_DIR)
_PLOT_APP_DIR = os.path.join(_APP_DIR, 'plot_app')
for p in (_APP_DIR, _PLOT_APP_DIR):
    if p not in sys.path:
        sys.path.insert(0, p)

from config import get_db_connection, get_log_filepath, get_parsed_cache_filepath
from helper import get_log_filename, validate_log_id
from analysis_json import build_analysis_json, get_analysis_cache_file
from db_entry import DBDataGenerated
from local_cache import (
    delete_log_cache,
    ensure_db_initialized,
    get_log_cache_file,
    get_parsing_status,
    is_cache_ready,
    read_cache_meta,
    set_parsing_status,
)


def _refresh_log_metadata_and_analysis(log_id: str, force: bool = True) -> None:
    """Fast local index update: refresh LogsGenerated metadata + analysis.json (no heavy Bokeh HTML)."""
    ulog_path = get_log_filename(log_id)
    if not os.path.isfile(ulog_path):
        set_parsing_status(log_id, 'error', '原始文件缺失', 0)
        return
    set_parsing_status(log_id, 'parsing', '解析中...', 20)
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
        print(f'[local_api] LogsGenerated update warning for {log_id}: {exc}')

    set_parsing_status(log_id, 'parsing', '计算频谱与 PID...', 65)
    try:
        res = build_analysis_json(log_id, ulog_path, force=force)
        if res.get('ok'):
            set_parsing_status(log_id, 'ready', '就绪', 100)
        else:
            set_parsing_status(log_id, 'ready', '就绪', 100)
    except Exception as exc:
        print(f'[local_api] analysis warning for {log_id}: {exc}')
        set_parsing_status(log_id, 'error', str(exc), 0)


def get_bokeh_static_js_dir() -> str:
    return os.path.join(os.path.dirname(bokeh.__file__), 'server', 'static', 'js')


_RE_LOG_PREFIX = re.compile(r'^log_(\d+)(?:_(.*))?$', re.IGNORECASE)
_RE_LOG_ANY_ID = re.compile(r'(?:^|[_-])log[_-]?(\d+)(?:$|[_-])', re.IGNORECASE)
_RE_DATE_SEP = re.compile(
    r'(?<!\d)(\d{4})[-_.](\d{2})[-_.](\d{2})(?:[T _-](\d{2})[-_:.](\d{2})(?:[-_:.](\d{2}))?)?(?!\d)'
)
_RE_DATE_COMPACT = re.compile(
    r'(?<!\d)(\d{4})(\d{2})(\d{2})(?:[T _-]?(\d{2})(\d{2})(\d{2}))?(?!\d)'
)


def _parse_log_filename(filename: str) -> tuple[int | None, str, int]:
    """Extract (log_num, log_time_str, log_time_ts) from PX4 log_xx_xxxxx style filenames."""
    stem = os.path.splitext(os.path.basename(filename or ''))[0]
    log_num: int | None = None
    date_haystack = stem

    m = _RE_LOG_PREFIX.match(stem)
    if m:
        try:
            log_num = int(m.group(1))
        except ValueError:
            log_num = None
        date_haystack = m.group(2) or ''
    else:
        m2 = _RE_LOG_ANY_ID.search(stem)
        if m2:
            try:
                log_num = int(m2.group(1))
            except ValueError:
                log_num = None

    if date_haystack and 'unknown' not in date_haystack.lower():
        for pat in (_RE_DATE_SEP, _RE_DATE_COMPACT):
            dm = pat.search(date_haystack)
            if not dm:
                continue
            y, mo, d = int(dm.group(1)), int(dm.group(2)), int(dm.group(3))
            has_time = dm.group(4) is not None and dm.group(5) is not None
            hh = int(dm.group(4)) if has_time else 0
            mm = int(dm.group(5)) if has_time else 0
            ss = int(dm.group(6)) if (has_time and dm.group(6) is not None) else 0
            if 2000 <= y <= 2100 and 1 <= mo <= 12 and 1 <= d <= 31 and 0 <= hh <= 23 and 0 <= mm <= 59 and 0 <= ss <= 59:
                try:
                    dt = datetime.datetime(y, mo, d, hh, mm, ss)
                    fmt = dt.strftime('%Y-%m-%d %H:%M:%S') if has_time else dt.strftime('%Y-%m-%d')
                    return log_num, fmt, int(dt.timestamp())
                except ValueError:
                    pass

    return log_num, '', 0


def _format_dt(val) -> str:
    if val is None:
        return ''
    if isinstance(val, datetime.datetime):
        return val.strftime('%Y-%m-%d %H:%M:%S')
    return str(val)


def _fetch_log_list() -> list[dict]:
    ensure_db_initialized()
    con = get_db_connection()
    cur = con.cursor()
    cur.execute(
        """
        SELECT
            l.Id,
            l.Title,
            l.Description,
            l.OriginalFilename,
            l.Date,
            l.Rating,
            l.Source,
            g.Duration,
            g.MavType,
            g.Estimator,
            g.Hardware,
            g.Software,
            g.SoftwareVersion,
            g.NumLoggedErrors,
            g.NumLoggedWarnings,
            g.StartTime
        FROM Logs l
        LEFT JOIN LogsGenerated g ON l.Id = g.Id
        ORDER BY l.Date DESC, COALESCE(g.StartTime, 0) DESC, l.Id DESC
        """
    )
    rows = cur.fetchall()
    cur.close()
    con.close()

    items: list[dict] = []
    for r in rows:
        log_id = r[0]
        ulog_path = get_log_filename(log_id)
        file_exists = os.path.exists(ulog_path)
        size_bytes = os.path.getsize(ulog_path) if file_exists else 0
        meta = read_cache_meta(log_id)
        live_status = get_parsing_status(log_id)
        data_ready = is_cache_ready(log_id, 'data')
        pid_ready = is_cache_ready(log_id, 'pid')

        analysis_ready = os.path.exists(get_analysis_cache_file(log_id))
        if live_status and live_status.get('state') == 'parsing':
            status = 'parsing'
            status_msg = '解析中'
        elif not file_exists:
            status = 'missing'
            status_msg = '文件缺失'
        elif analysis_ready or (data_ready and pid_ready and meta and (meta.get('data_ok') or meta.get('pid_ok'))):
            status = 'ready'
            status_msg = '就绪'
        elif live_status and live_status.get('state') == 'error':
            status = 'error'
            status_msg = '失败'
        else:
            status = 'ready'
            status_msg = '就绪'

        orig_name = r[3] or f'{log_id}.ulg'
        display_name = (r[1] or '').strip() or orig_name
        start_time_utc = int(r[15] or 0)
        parsed_num, parsed_time_str, parsed_time_ts = _parse_log_filename(orig_name)
        if parsed_time_ts <= 0 and start_time_utc >= 946684800:
            try:
                dt_utc = datetime.datetime.fromtimestamp(start_time_utc)
                parsed_time_str = dt_utc.strftime('%Y-%m-%d %H:%M:%S')
                parsed_time_ts = start_time_utc
            except (OSError, OverflowError, ValueError):
                pass

        import_date_str = _format_dt(r[4])
        import_ts = 0
        if isinstance(r[4], datetime.datetime):
            import_ts = int(r[4].timestamp())
        elif import_date_str:
            try:
                import_ts = int(datetime.datetime.fromisoformat(import_date_str.split('.')[0]).timestamp())
            except ValueError:
                import_ts = 0

        items.append({
            'id': log_id,
            'title': r[1] or '',
            'description': r[2] or '',
            'original_filename': orig_name,
            'display_name': display_name,
            'date': import_date_str,
            'import_ts': import_ts,
            'log_num': parsed_num,
            'log_time': parsed_time_str,
            'log_time_ts': parsed_time_ts,
            'rating': r[5] or '',
            'source': r[6] or 'local',
            'duration_s': int(r[7] or 0),
            'mav_type': r[8] or '',
            'estimator': r[9] or '',
            'hardware': r[10] or '',
            'software': r[11] or '',
            'software_version': r[12] or '',
            'num_errors': int(r[13] or 0),
            'num_warnings': int(r[14] or 0),
            'start_time_utc': start_time_utc,
            'size_bytes': size_bytes,
            'file_exists': file_exists,
            'status': status,
            'status_msg': status_msg,
            'data_ready': data_ready,
            'pid_ready': pid_ready,
            'data_ok': bool(meta.get('data_ok')) if meta else False,
            'pid_ok': bool(meta.get('pid_ok')) if meta else False,
            'parse_ms': int(meta.get('total_parse_ms', 0)) if meta else 0,
        })
    return items


def _register_and_copy_log(src_path: str, original_filename: str | None = None) -> tuple[str, str]:
    ensure_db_initialized()
    src_path = os.path.abspath(src_path)
    if not os.path.isfile(src_path):
        raise FileNotFoundError(f'文件不存在: {src_path}')
    if not original_filename:
        original_filename = os.path.basename(src_path)

    log_id = str(uuid.uuid4())
    dest_path = get_log_filename(log_id)
    os.makedirs(os.path.dirname(dest_path), exist_ok=True)
    shutil.copy2(src_path, dest_path)

    # Record actual import time
    import_dt = datetime.datetime.now()

    con = get_db_connection()
    cur = con.cursor()
    cur.execute(
        'INSERT INTO Logs (Id, Title, Description, OriginalFilename, Date, '
        'AllowForAnalysis, Obfuscated, Source, Email, WindSpeed, Rating, Feedback, '
        'Type, VideoUrl, ErrorLabels, Public, Token) '
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
            log_id,
            os.path.splitext(original_filename)[0],
            '',
            original_filename,
            import_dt,
            0,
            0,
            'local',
            '',
            -1,
            '',
            '',
            'personal',
            '',
            '',
            0,
            '',
        ],
    )
    con.commit()
    cur.close()
    con.close()
    set_parsing_status(log_id, 'parsing', '已导入，准备解析...', 5)
    return log_id, original_filename


class _JSONHandler(tornado.web.RequestHandler):
    def set_default_headers(self):
        self.set_header('Content-Type', 'application/json; charset=utf-8')
        self.set_header('Cache-Control', 'no-store')

    def write_json(self, obj, status=200):
        self.set_status(status)
        self.write(json.dumps(obj, ensure_ascii=False))


class HealthAPIHandler(_JSONHandler):
    def get(self):
        ensure_db_initialized()
        self.write_json({
            'ok': True,
            'bokeh_version': bokeh.__version__,
            'data_dir': os.path.dirname(get_log_filepath()),
            'parsed_cache_dir': get_parsed_cache_filepath(),
        })


class LogsListAPIHandler(_JSONHandler):
    def get(self):
        try:
            logs = _fetch_log_list()
            self.write_json({'ok': True, 'logs': logs})
        except Exception as exc:
            self.write_json({'ok': False, 'error': str(exc)}, status=500)


class ImportLogsAPIHandler(_JSONHandler):
    def post(self):
        ensure_db_initialized()
        imported: list[dict] = []
        errors: list[dict] = []

        content_type = self.request.headers.get('Content-Type', '')
        if content_type.startswith('application/json'):
            try:
                body = json.loads(self.request.body.decode('utf-8') or '{}')
            except Exception as exc:
                self.write_json({'ok': False, 'error': f'JSON 无效: {exc}'}, status=400)
                return

            paths = body.get('paths') or []
            sync_parse = bool(body.get('sync', False))
            for p in paths:
                try:
                    log_id, orig_name = _register_and_copy_log(p)
                    imported.append({'id': log_id, 'original_filename': orig_name})
                except Exception as exc:
                    errors.append({'path': str(p), 'error': str(exc)})
        else:
            sync_parse = self.get_argument('sync', '0') == '1'
            files = self.request.files.get('files') or self.request.files.get('filearg') or []
            if not files:
                self.write_json({'ok': False, 'error': '未提供 .ulg 文件'}, status=400)
                return
            for fobj in files:
                orig_name = os.path.basename(fobj.get('filename', 'log.ulg'))
                log_id = str(uuid.uuid4())
                dest_path = get_log_filename(log_id)
                try:
                    with open(dest_path, 'wb') as out:
                        out.write(fobj['body'])
                    con = get_db_connection()
                    cur = con.cursor()
                    cur.execute(
                        'INSERT INTO Logs (Id, Title, Description, OriginalFilename, Date, '
                        'AllowForAnalysis, Obfuscated, Source, Email, WindSpeed, Rating, Feedback, '
                        'Type, VideoUrl, ErrorLabels, Public, Token) '
                        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                        [
                            log_id,
                            os.path.splitext(orig_name)[0],
                            '',
                            orig_name,
                            datetime.datetime.now(),
                            0,
                            0,
                            'local',
                            '',
                            -1,
                            '',
                            '',
                            'personal',
                            '',
                            '',
                            0,
                            '',
                        ],
                    )
                    con.commit()
                    cur.close()
                    con.close()
                    set_parsing_status(log_id, 'parsing', '已上传，准备解析...', 5)
                    imported.append({'id': log_id, 'original_filename': orig_name})
                except Exception as exc:
                    errors.append({'filename': orig_name, 'error': str(exc)})

        if imported:
            ids = [x['id'] for x in imported]
            if sync_parse:
                for lid in ids:
                    _refresh_log_metadata_and_analysis(lid, force=True)
            else:
                def _bg_parse(log_ids: list[str]):
                    for lid in log_ids:
                        try:
                            _refresh_log_metadata_and_analysis(lid, force=True)
                        except Exception as exc:
                            print(f'[local_api] parse error for {lid}: {exc}')

                t = threading.Thread(target=_bg_parse, args=(ids,), daemon=True)
                t.start()

        self.write_json({'ok': True, 'imported': imported, 'errors': errors})


class LogDetailAPIHandler(_JSONHandler):
    def get(self, log_id: str):
        if not validate_log_id(log_id):
            self.write_json({'ok': False, 'error': '无效日志 ID'}, status=400)
            return
        meta = read_cache_meta(log_id)
        status = get_parsing_status(log_id)
        self.write_json({'ok': True, 'id': log_id, 'meta': meta, 'status': status})

    def patch(self, log_id: str):
        if not validate_log_id(log_id):
            self.write_json({'ok': False, 'error': '无效日志 ID'}, status=400)
            return
        try:
            body = json.loads(self.request.body.decode('utf-8') or '{}')
        except Exception as exc:
            self.write_json({'ok': False, 'error': str(exc)}, status=400)
            return

        con = get_db_connection()
        cur = con.cursor()
        if 'title' in body:
            cur.execute('UPDATE Logs SET Title = ? WHERE Id = ?', [str(body['title'])[:200], log_id])
        if 'description' in body:
            cur.execute('UPDATE Logs SET Description = ? WHERE Id = ?', [str(body['description'])[:2000], log_id])
        if 'rating' in body:
            cur.execute('UPDATE Logs SET Rating = ? WHERE Id = ?', [str(body['rating'])[:64], log_id])
        con.commit()
        cur.close()
        con.close()
        self.write_json({'ok': True})

    def delete(self, log_id: str):
        if not validate_log_id(log_id):
            self.write_json({'ok': False, 'error': '无效日志 ID'}, status=400)
            return
        try:
            con = get_db_connection()
            cur = con.cursor()
            cur.execute('DELETE FROM LogsGenerated WHERE Id = ?', [log_id])
            cur.execute('DELETE FROM Logs WHERE Id = ?', [log_id])
            con.commit()
            cur.close()
            con.close()
        except sqlite3.Error as exc:
            self.write_json({'ok': False, 'error': str(exc)}, status=500)
            return

        ulog_path = get_log_filename(log_id)
        if os.path.exists(ulog_path):
            try:
                os.remove(ulog_path)
            except OSError:
                pass
        delete_log_cache(log_id)
        self.write_json({'ok': True})


class LogReparseAPIHandler(_JSONHandler):
    def post(self, log_id: str):
        if not validate_log_id(log_id):
            self.write_json({'ok': False, 'error': '无效日志 ID'}, status=400)
            return
        set_parsing_status(log_id, 'parsing', '解析中...', 10)

        def _bg():
            try:
                _refresh_log_metadata_and_analysis(log_id, force=True)
            except Exception as exc:
                print(f'[local_api] reparse error for {log_id}: {exc}')

        threading.Thread(target=_bg, daemon=True).start()
        self.write_json({'ok': True, 'id': log_id})


class LogFileAPIHandler(tornado.web.RequestHandler):
    """Serve raw .ulg file directly to the frontend Web Worker parser."""

    def get(self, log_id: str):
        if not validate_log_id(log_id):
            self.set_status(400)
            self.write('Invalid log id')
            return
        ulog_path = get_log_filename(log_id)
        if not os.path.isfile(ulog_path):
            self.set_status(404)
            self.write('Log file not found')
            return
        self.set_header('Content-Type', 'application/octet-stream')
        self.set_header('Cache-Control', 'private, max-age=3600')
        with open(ulog_path, 'rb') as f:
            while True:
                chunk = f.read(1024 * 1024)
                if not chunk:
                    break
                self.write(chunk)


class LogAnalysisAPIHandler(_JSONHandler):
    """Compute/return lightweight JSON analytics (PID step response, FFT PSD, health)."""

    def get(self, log_id: str):
        if not validate_log_id(log_id):
            self.write_json({'ok': False, 'error': '无效日志 ID'}, status=400)
            return
        ulog_path = get_log_filename(log_id)
        if not os.path.isfile(ulog_path):
            self.write_json({'ok': False, 'error': '原始文件缺失'}, status=404)
            return
        force = self.get_argument('force', '0') == '1'
        try:
            data = build_analysis_json(log_id, ulog_path, force=force)
            self.write_json(data)
        except Exception as exc:
            self.write_json({'ok': False, 'error': str(exc)}, status=500)


class LogViewHandler(tornado.web.RequestHandler):
    def set_default_headers(self):
        self.set_header('Content-Type', 'text/html; charset=utf-8')
        self.set_header('Cache-Control', 'no-cache')

    def get(self, log_id: str):
        if not validate_log_id(log_id):
            self.set_status(400)
            self.write('Invalid log id')
            return
        mode = self.get_argument('mode', 'data')
        if mode not in ('data', 'pid'):
            mode = 'data'

        cache_file = get_log_cache_file(log_id, mode)
        if not is_cache_ready(log_id, mode):
            try:
                from local_cache import generate_log_cache
                generate_log_cache(log_id, force=False)
            except Exception as exc:
                self.set_status(500)
                self.write(f'<pre style="color:#ef4444;background:#0d0f12;padding:16px">解析失败: {exc}</pre>')
                return

        if not os.path.exists(cache_file):
            self.set_status(404)
            self.write('Cache not found')
            return

        with open(cache_file, 'r', encoding='utf-8') as f:
            self.write(f.read())
