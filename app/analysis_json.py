"""Lightweight JSON analytics builder (PID step response, IMU PSD/FFT, health summary)."""

from __future__ import annotations

import base64
import json
import os
import sys
import traceback
from typing import Any

import numpy as np
from scipy.interpolate import interp1d
from scipy.signal import spectrogram as scipy_spectrogram
from scipy.signal import welch

_APP_DIR = os.path.dirname(os.path.realpath(__file__))
_PLOT_APP_DIR = os.path.join(_APP_DIR, 'plot_app')
if _PLOT_APP_DIR not in sys.path:
    sys.path.insert(0, _PLOT_APP_DIR)

from config import get_parsed_cache_filepath
from helper import ActuatorControls, load_ulog_file
from pid_analysis import Trace
from plotting import add_virtual_fifo_topic_data

ANALYSIS_SCHEMA_VERSION = 2


def get_analysis_cache_file(log_id: str) -> str:
    return os.path.join(get_parsed_cache_filepath(), log_id, 'analysis.json')


def _safe_float_list(arr, max_points: int = 400, decimals: int = 4) -> list[float]:
    a = np.asarray(arr, dtype=float)
    if a.size == 0:
        return []
    if a.size > max_points:
        idx = np.linspace(0, a.size - 1, max_points).astype(int)
        a = a[idx]
    out: list[float] = []
    for v in a:
        if np.isfinite(v):
            out.append(round(float(v), decimals))
        else:
            out.append(0.0)
    return out


def _resample(t_src: np.ndarray, y_src: np.ndarray, t_dst: np.ndarray) -> np.ndarray:
    f = interp1d(t_src, y_src, bounds_error=False, fill_value=(y_src[0], y_src[-1]))
    return f(t_dst)


def _step_metrics(time_s: np.ndarray, resp: np.ndarray) -> dict[str, Any]:
    if time_s.size < 4 or resp.size != time_s.size:
        return {}
    peak = float(np.max(resp))
    overshoot_pct = max(0.0, (peak - 1.0) * 100.0)
    rise_ms = None
    idx_10 = np.where(resp >= 0.1)[0]
    idx_90 = np.where(resp >= 0.9)[0]
    if idx_10.size > 0 and idx_90.size > 0 and idx_90[0] >= idx_10[0]:
        rise_ms = round(float((time_s[idx_90[0]] - time_s[idx_10[0]]) * 1000.0), 1)
    # 5% settling time
    settled_ms = None
    out_of_band = np.where(np.abs(resp - 1.0) > 0.05)[0]
    if out_of_band.size == 0:
        settled_ms = 0.0
    elif out_of_band[-1] + 1 < time_s.size:
        settled_ms = round(float(time_s[out_of_band[-1] + 1] * 1000.0), 1)
    return {
        'peak': round(peak, 3),
        'overshoot_pct': round(overshoot_pct, 1),
        'rise_ms': rise_ms,
        'settled_ms': settled_ms,
    }


def _compute_pid_response(ulog) -> dict[str, Any]:
    data = ulog.data_list
    if any(elem.name == 'vehicle_angular_velocity' for elem in data):
        rate_topic_name = 'vehicle_angular_velocity'
        rate_fields = ['xyz[0]', 'xyz[1]', 'xyz[2]']
    elif any(elem.name == 'rate_ctrl_status' for elem in data):
        rate_topic_name = 'rate_ctrl_status'
        rate_fields = ['rollspeed', 'pitchspeed', 'yawspeed']
    else:
        return {'ok': False, 'error': '缺少角速度话题 (vehicle_angular_velocity)'}

    dynamic_ca = any(elem.name in ('actuator_motors', 'actuator_servos') for elem in data)
    try:
        ac0 = ActuatorControls(ulog, dynamic_ca, 0)
        rate_ds = ulog.get_dataset(rate_topic_name)
        sp_ds = ulog.get_dataset('vehicle_rates_setpoint')
        thrust_ds = ulog.get_dataset(ac0.thrust_sp_topic)
    except (KeyError, IndexError, ValueError) as exc:
        return {'ok': False, 'error': f'缺少 PID 分析所需话题: {exc}'}

    gyro_t = np.asarray(rate_ds.data['timestamp'], dtype=float)
    sp_t = np.asarray(sp_ds.data['timestamp'], dtype=float)
    thr_t = np.asarray(thrust_ds.data['timestamp'], dtype=float)
    if gyro_t.size < 200 or sp_t.size < 50 or thr_t.size < 10:
        return {'ok': False, 'error': '日志采样点数过少，无法计算 PID 阶跃响应'}

    thr_vals = np.asarray(ac0.thrust, dtype=float) * 100.0
    throttle = _resample(thr_t, thr_vals, gyro_t)
    t_sec = gyro_t / 1e6

    axes_out: list[dict[str, Any]] = []
    r2d = 180.0 / np.pi
    for idx, axis in enumerate(['roll', 'pitch', 'yaw']):
        try:
            gyro = np.asarray(rate_ds.data[rate_fields[idx]], dtype=float) * r2d
            sp = _resample(sp_t, np.asarray(sp_ds.data[axis], dtype=float) * r2d, gyro_t)
            trace = Trace(axis, t_sec, gyro, sp, throttle)
            t_resp = np.asarray(trace.time_resp, dtype=float)
            low_mean = np.asarray(trace.resp_low[0], dtype=float)
            low_std = np.asarray(trace.resp_low[1], dtype=float)
            item: dict[str, Any] = {
                'axis': axis,
                'time_ms': _safe_float_list(t_resp * 1000.0, max_points=300, decimals=2),
                'low_mean': _safe_float_list(low_mean, max_points=300, decimals=4),
                'low_std': _safe_float_list(low_std, max_points=300, decimals=4),
                'metrics_low': _step_metrics(t_resp, low_mean),
            }
            if hasattr(trace, 'resp_high'):
                high_mean = np.asarray(trace.resp_high[0], dtype=float)
                high_std = np.asarray(trace.resp_high[1], dtype=float)
                item['high_mean'] = _safe_float_list(high_mean, max_points=300, decimals=4)
                item['high_std'] = _safe_float_list(high_std, max_points=300, decimals=4)
                item['metrics_high'] = _step_metrics(t_resp, high_mean)
            axes_out.append(item)
        except Exception as exc:
            axes_out.append({'axis': axis, 'error': str(exc)})

    return {'ok': True, 'axes': axes_out}


def _compute_psd(t_us: np.ndarray, sigs: dict[str, np.ndarray], label: str) -> dict[str, Any]:
    if t_us.size < 128:
        return {'ok': False, 'error': f'{label} 采样点数不足'}
    t_s = (t_us - t_us[0]) / 1e6
    dt = float(np.median(np.diff(t_s)))
    if not np.isfinite(dt) or dt <= 0:
        return {'ok': False, 'error': f'{label} 时间戳无效'}
    fs = 1.0 / dt
    # Re-grid uniformly for Welch PSD
    n_uni = min(t_s.size, int(t_s[-1] * fs) + 1)
    if n_uni < 128 or n_uni > 250000:
        # Cap memory/CPU on very long logs
        step = max(1, int(np.ceil(t_s.size / 120000)))
        t_s = t_s[::step]
        dt = float(np.median(np.diff(t_s)))
        fs = 1.0 / dt
        sigs = {k: v[::step] for k, v in sigs.items()}

    nperseg = min(1024, max(128, 1 << int(np.floor(np.log2(max(128, t_s.size // 4))))))
    freqs_ref = None
    channels: dict[str, list[float]] = {}
    peaks: list[dict[str, Any]] = []

    for ch_name, y in sigs.items():
        y_arr = np.asarray(y, dtype=float)
        if y_arr.size != t_s.size:
            continue
        # Remove DC
        y_arr = np.nan_to_num(y_arr - np.nanmean(y_arr), nan=0.0)
        f, pxx = welch(y_arr, fs=fs, nperseg=nperseg, scaling='density')
        # Skip DC bin
        mask = f > 0.5
        f = f[mask]
        pxx = np.maximum(pxx[mask], 1e-12)
        psd_db = 10.0 * np.log10(pxx)
        if freqs_ref is None:
            freqs_ref = f
        channels[ch_name] = _safe_float_list(psd_db, max_points=450, decimals=2)

        # Find strongest peak >= 5 Hz
        hi_mask = f >= 5.0
        if np.any(hi_mask):
            f_hi = f[hi_mask]
            p_hi = psd_db[hi_mask]
            p_idx = int(np.argmax(p_hi))
            peaks.append({
                'channel': ch_name,
                'freq_hz': round(float(f_hi[p_idx]), 1),
                'db': round(float(p_hi[p_idx]), 1),
            })

    if freqs_ref is None or not channels:
        return {'ok': False, 'error': f'{label} 无法计算频谱'}

    return {
        'ok': True,
        'sample_rate_hz': round(fs, 1),
        'freqs_hz': _safe_float_list(freqs_ref, max_points=450, decimals=2),
        'channels': channels,
        'peaks': peaks,
    }


def _compute_spectra(ulog) -> dict[str, Any]:
    out: dict[str, Any] = {}
    r2d = 180.0 / np.pi
    # Prefer sensor_combined, fallback to sensor_gyro / sensor_accel
    sc = None
    try:
        sc = ulog.get_dataset('sensor_combined')
    except Exception:
        pass

    if sc is not None and 'gyro_rad[0]' in sc.data:
        t = np.asarray(sc.data['timestamp'], dtype=float)
        out['gyro'] = _compute_psd(
            t,
            {
                'X': np.asarray(sc.data['gyro_rad[0]'], dtype=float) * r2d,
                'Y': np.asarray(sc.data['gyro_rad[1]'], dtype=float) * r2d,
                'Z': np.asarray(sc.data['gyro_rad[2]'], dtype=float) * r2d,
            },
            '陀螺仪',
        )
    else:
        try:
            sg = ulog.get_dataset('sensor_gyro')
            t = np.asarray(sg.data['timestamp'], dtype=float)
            out['gyro'] = _compute_psd(
                t,
                {
                    'X': np.asarray(sg.data['x'], dtype=float) * r2d,
                    'Y': np.asarray(sg.data['y'], dtype=float) * r2d,
                    'Z': np.asarray(sg.data['z'], dtype=float) * r2d,
                },
                '陀螺仪',
            )
        except Exception:
            out['gyro'] = {'ok': False, 'error': '未找到陀螺仪数据'}

    if sc is not None and 'accelerometer_m_s2[0]' in sc.data:
        t = np.asarray(sc.data['timestamp'], dtype=float)
        out['accel'] = _compute_psd(
            t,
            {
                'X': np.asarray(sc.data['accelerometer_m_s2[0]'], dtype=float),
                'Y': np.asarray(sc.data['accelerometer_m_s2[1]'], dtype=float),
                'Z': np.asarray(sc.data['accelerometer_m_s2[2]'], dtype=float),
            },
            '加速度计',
        )
    else:
        try:
            sa = ulog.get_dataset('sensor_accel')
            t = np.asarray(sa.data['timestamp'], dtype=float)
            out['accel'] = _compute_psd(
                t,
                {
                    'X': np.asarray(sa.data['x'], dtype=float),
                    'Y': np.asarray(sa.data['y'], dtype=float),
                    'Z': np.asarray(sa.data['z'], dtype=float),
                },
                '加速度计',
            )
        except Exception:
            out['accel'] = {'ok': False, 'error': '未找到加速度计数据'}

    return out


def _compute_2d_spectrogram(
    t_us: np.ndarray,
    arrays: list[np.ndarray],
    ulog_start_us: int,
    title: str,
    window_length: int = 256,
    noverlap: int = 128,
    max_time_bins: int = 640,
) -> dict[str, Any]:
    """Compute PX4 Flight Review style 2D time-frequency spectrogram (Viridis heatmap data)."""
    if t_us.size < window_length:
        return {'ok': False, 'error': f'{title} 采样点数不足'}
    dt_diff = np.diff(t_us.astype(float))
    pos_dt = dt_diff[dt_diff > 0]
    if pos_dt.size == 0:
        return {'ok': False, 'error': f'{title} 时间戳无效'}
    delta_t = float(np.median(pos_dt)) * 1e-6
    mean_delta_t = float(np.mean(pos_dt)) * 1e-6
    if delta_t < 1e-6:
        return {'ok': False, 'error': f'{title} 采样间隔无效'}
    fs = 1.0 / delta_t
    if fs < 50.0:
        return {'ok': False, 'error': f'{title} 采样率过低 ({fs:.1f} Hz)'}

    nperseg = min(window_length, max(64, int(t_us.size // 2)))
    nover = min(noverlap, nperseg // 2)

    sum_psd = None
    freqs = None
    times_rel = None
    for arr in arrays:
        y = np.nan_to_num(np.asarray(arr, dtype=float), nan=0.0)
        if y.size != t_us.size:
            continue
        f, t_spec, sxx = scipy_spectrogram(
            y,
            fs=fs,
            window='hann',
            nperseg=nperseg,
            noverlap=nover,
            scaling='density',
        )
        if sum_psd is None:
            sum_psd = sxx
            freqs = f
            times_rel = t_spec
        else:
            sum_psd = sum_psd + sxx

    if sum_psd is None or freqs is None or times_rel is None or times_rel.size == 0:
        return {'ok': False, 'error': f'{title} 无法计算时频谱'}

    # Realign time bins to seconds relative to ulog.start_timestamp (matching frontend worker t0)
    t_offset_s = (float(t_us[0]) - float(ulog_start_us)) * 1e-6
    times_s = times_rel * (mean_delta_t / delta_t) + t_offset_s

    with np.errstate(divide='ignore'):
        db = 10.0 * np.log10(np.maximum(sum_psd, 1e-18))

    # Downsample time axis if very long, preserving peaks via max-pooling per bucket
    n_f, n_t = db.shape
    if n_t > max_time_bins:
        edges = np.linspace(0, n_t, max_time_bins + 1).astype(int)
        pooled = np.empty((n_f, max_time_bins), dtype=float)
        new_t = np.empty(max_time_bins, dtype=float)
        for bi in range(max_time_bins):
            a, b = edges[bi], max(edges[bi] + 1, edges[bi + 1])
            pooled[:, bi] = np.max(db[:, a:b], axis=1)
            new_t[bi] = 0.5 * (times_s[a] + times_s[min(b - 1, n_t - 1)])
        db = pooled
        times_s = new_t
        n_t = max_time_bins

    finite_vals = db[np.isfinite(db)]
    if finite_vals.size == 0:
        return {'ok': False, 'error': f'{title} 无有效频谱值'}
    # Clip extreme floor so contrast matches Flight Review Viridis heatmap
    db_min = float(np.percentile(finite_vals, 2))
    db_max = float(np.max(finite_vals))
    if db_max - db_min < 1.0:
        db_max = db_min + 1.0

    norm = np.clip((db - db_min) / (db_max - db_min), 0.0, 1.0)
    # Row 0 = highest freq (top of canvas), Row n_f-1 = 0 Hz (bottom of canvas)
    img_u8 = np.ascontiguousarray(np.round(norm[::-1, :] * 255.0).astype(np.uint8))

    return {
        'ok': True,
        'title': title,
        'sample_rate_hz': round(fs, 1),
        't_start': round(float(times_s[0]), 3),
        't_end': round(float(times_s[-1]), 3),
        'f_min': round(float(freqs[0]), 2),
        'f_max': round(float(freqs[-1]), 2),
        'db_min': round(db_min, 1),
        'db_max': round(db_max, 1),
        'n_freq': int(n_f),
        'n_time': int(n_t),
        'data_b64': base64.b64encode(img_u8.tobytes()).decode('ascii'),
    }


def _compute_spectrograms(ulog) -> dict[str, Any]:
    out: dict[str, Any] = {}
    start_us = int(ulog.start_timestamp)

    # 1. Acceleration spectrogram (prefer high-rate FIFO if logged, else sensor_combined / sensor_accel)
    accel_done = False
    try:
        if add_virtual_fifo_topic_data(ulog, 'sensor_accel_fifo', 0):
            ds = ulog.get_dataset('sensor_accel_fifo_virtual', 0)
            t = np.asarray(ds.data['timestamp'], dtype=float)
            out['accel'] = _compute_2d_spectrogram(
                t,
                [ds.data['x'], ds.data['y'], ds.data['z']],
                start_us,
                '加速度震动频谱图 (FIFO)',
                window_length=512,
                noverlap=256,
            )
            accel_done = out['accel'].get('ok', False)
    except Exception:
        pass

    if not accel_done:
        try:
            sc = ulog.get_dataset('sensor_combined')
            t_key = 'timestamp_sample' if 'timestamp_sample' in sc.data else 'timestamp'
            t = np.asarray(sc.data[t_key], dtype=float)
            out['accel'] = _compute_2d_spectrogram(
                t,
                [sc.data['accelerometer_m_s2[0]'], sc.data['accelerometer_m_s2[1]'], sc.data['accelerometer_m_s2[2]']],
                start_us,
                '加速度震动频谱图',
            )
            accel_done = out['accel'].get('ok', False)
        except Exception:
            pass

    if not accel_done:
        try:
            sa = ulog.get_dataset('sensor_accel')
            t_key = 'timestamp_sample' if 'timestamp_sample' in sa.data else 'timestamp'
            t = np.asarray(sa.data[t_key], dtype=float)
            out['accel'] = _compute_2d_spectrogram(
                t,
                [sa.data['x'], sa.data['y'], sa.data['z']],
                start_us,
                '加速度震动频谱图',
            )
        except Exception:
            out['accel'] = {'ok': False, 'error': '未找到高频加速度数据'}

    # 2. Angular velocity / Gyro spectrogram (prefer FIFO, else vehicle_angular_velocity, else sensor_combined)
    gyro_done = False
    try:
        if add_virtual_fifo_topic_data(ulog, 'sensor_gyro_fifo', 0):
            ds = ulog.get_dataset('sensor_gyro_fifo_virtual', 0)
            t = np.asarray(ds.data['timestamp'], dtype=float)
            out['gyro'] = _compute_2d_spectrogram(
                t,
                [ds.data['x'], ds.data['y'], ds.data['z']],
                start_us,
                '角速度震动频谱图 (FIFO)',
                window_length=512,
                noverlap=256,
            )
            gyro_done = out['gyro'].get('ok', False)
    except Exception:
        pass

    if not gyro_done:
        try:
            av = ulog.get_dataset('vehicle_angular_velocity')
            t_key = 'timestamp_sample' if 'timestamp_sample' in av.data else 'timestamp'
            t = np.asarray(av.data[t_key], dtype=float)
            out['gyro'] = _compute_2d_spectrogram(
                t,
                [av.data['xyz[0]'], av.data['xyz[1]'], av.data['xyz[2]']],
                start_us,
                '角速度震动频谱图',
            )
            gyro_done = out['gyro'].get('ok', False)
        except Exception:
            pass

    if not gyro_done:
        try:
            sc = ulog.get_dataset('sensor_combined')
            t_key = 'timestamp_sample' if 'timestamp_sample' in sc.data else 'timestamp'
            t = np.asarray(sc.data[t_key], dtype=float)
            out['gyro'] = _compute_2d_spectrogram(
                t,
                [sc.data['gyro_rad[0]'], sc.data['gyro_rad[1]'], sc.data['gyro_rad[2]']],
                start_us,
                '陀螺仪震动频谱图',
            )
        except Exception:
            out['gyro'] = {'ok': False, 'error': '未找到高频角速度数据'}

    # 3. Optional angular acceleration spectrogram
    try:
        aa = ulog.get_dataset('vehicle_angular_acceleration')
        t_key = 'timestamp_sample' if 'timestamp_sample' in aa.data else 'timestamp'
        t = np.asarray(aa.data[t_key], dtype=float)
        spec_aa = _compute_2d_spectrogram(
            t,
            [aa.data['xyz[0]'], aa.data['xyz[1]'], aa.data['xyz[2]']],
            start_us,
            '角加速度频谱图',
        )
        if spec_aa.get('ok'):
            out['ang_accel'] = spec_aa
    except Exception:
        pass

    return out


def _compute_health(ulog) -> dict[str, Any]:
    items: list[dict[str, Any]] = []
    # 1. Motor saturation
    try:
        m = ulog.get_dataset('actuator_motors')
        sat_count = 0
        total_count = 0
        for i in range(8):
            k = f'control[{i}]'
            if k in m.data:
                arr = np.asarray(m.data[k], dtype=float)
                finite = arr[np.isfinite(arr)]
                if finite.size > 0 and np.max(np.abs(finite)) > 0.01:
                    total_count += int(finite.size)
                    sat_count += int(np.sum(finite >= 0.98))
        if total_count > 0:
            pct = (sat_count / total_count) * 100.0
            items.append({
                'label': '电机饱和占比',
                'value': f'{pct:.2f}%',
                'level': 'danger' if pct > 5.0 else ('warn' if pct > 1.0 else 'ok'),
            })
    except Exception:
        pass

    # 2. Battery voltage sag
    try:
        b = ulog.get_dataset('battery_status')
        vk = 'voltage_v' if 'voltage_v' in b.data else 'voltage_filtered_v'
        if vk in b.data:
            v = np.asarray(b.data[vk], dtype=float)
            v = v[np.isfinite(v) & (v > 1.0)]
            if v.size > 0:
                items.append({
                    'label': '电池电压范围',
                    'value': f'{float(np.min(v)):.2f} ~ {float(np.max(v)):.2f} V',
                    'level': 'ok',
                })
    except Exception:
        pass

    # 3. IMU clipping (from sensor_accel.clip_counter or vehicle_imu_status)
    clip_total = 0
    found_clip = False
    for ds in ulog.data_list:
        if ds.name == 'vehicle_imu_status':
            for k in ('accel_clipping[0]', 'accel_clipping[1]', 'accel_clipping[2]'):
                if k in ds.data:
                    arr = np.asarray(ds.data[k], dtype=float)
                    if arr.size > 0:
                        clip_total += int(np.nanmax(arr))
                        found_clip = True
    if found_clip:
        items.append({
            'label': 'IMU 削波计数',
            'value': str(clip_total),
            'level': 'danger' if clip_total > 10 else ('warn' if clip_total > 0 else 'ok'),
        })

    # 4. EKF innovation max
    try:
        es = ulog.get_dataset('estimator_status')
        checks = [
            ('vel_test_ratio', '速度新息比'),
            ('pos_test_ratio', '位置新息比'),
            ('hgt_test_ratio', '高度新息比'),
            ('mag_test_ratio', '磁力计新息比'),
        ]
        max_ratio = 0.0
        max_name = ''
        for key, label in checks:
            if key in es.data:
                arr = np.asarray(es.data[key], dtype=float)
                finite = arr[np.isfinite(arr)]
                if finite.size == 0:
                    continue
                r = float(np.max(finite))
                if r > max_ratio:
                    max_ratio = r
                    max_name = label
        if max_name:
            items.append({
                'label': f'EKF 最大检验比 ({max_name})',
                'value': f'{max_ratio:.2f}',
                'level': 'danger' if max_ratio > 1.0 else ('warn' if max_ratio > 0.5 else 'ok'),
            })
    except Exception:
        pass

    return {'items': items}


def build_analysis_json(log_id: str, ulog_path: str, force: bool = False) -> dict[str, Any]:
    cache_path = get_analysis_cache_file(log_id)
    if not force and os.path.exists(cache_path):
        try:
            with open(cache_path, 'r', encoding='utf-8') as f:
                data = json.load(f)
            if data.get('schema_version') == ANALYSIS_SCHEMA_VERSION:
                return data
        except Exception:
            pass

    os.makedirs(os.path.dirname(cache_path), exist_ok=True)
    try:
        ulog = load_ulog_file(ulog_path)
        result: dict[str, Any] = {
            'ok': True,
            'schema_version': ANALYSIS_SCHEMA_VERSION,
            'log_id': log_id,
            'pid': _compute_pid_response(ulog),
            'spectra': _compute_spectra(ulog),
            'spectrograms': _compute_spectrograms(ulog),
            'health': _compute_health(ulog),
        }
    except Exception as exc:
        traceback.print_exc()
        result = {
            'ok': False,
            'schema_version': ANALYSIS_SCHEMA_VERSION,
            'log_id': log_id,
            'error': str(exc),
        }

    tmp_path = cache_path + '.tmp'
    with open(tmp_path, 'w', encoding='utf-8') as f:
        json.dump(result, f, ensure_ascii=False)
    os.replace(tmp_path, cache_path)
    return result
