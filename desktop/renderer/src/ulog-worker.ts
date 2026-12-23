import {
  MessageType,
  parseMessageDefinition,
  parseFieldDefinition,
  parseBasicFieldValue,
  parseMessage,
  type MessageDefinition,
} from '@foxglove/ulog';
import type { ArmSegment, ClipEvent, LogEntry, ParamRow, ParsedUlogPayload, TopicStore } from './types';

function quatToEulerDeg(w: number, x: number, y: number, z: number): [number, number, number] {
  const sinrCosp = 2 * (w * x + y * z);
  const cosrCosp = 1 - 2 * (x * x + y * y);
  const roll = Math.atan2(sinrCosp, cosrCosp);

  const sinp = 2 * (w * y - z * x);
  const pitch = Math.abs(sinp) >= 1 ? Math.sign(sinp) * (Math.PI / 2) : Math.asin(sinp);

  const sinyCosp = 2 * (w * z + x * y);
  const cosyCosp = 1 - 2 * (y * y + z * z);
  const yaw = Math.atan2(sinyCosp, cosyCosp);

  const r2d = 180 / Math.PI;
  return [roll * r2d, pitch * r2d, yaw * r2d];
}

function flattenNumericFields(
  obj: Record<string, unknown>,
  prefix: string,
  out: Array<[string, number]>,
): void {
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'timestamp' || k === 'timestamp_sample') continue;
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'number' && Number.isFinite(v)) {
      out.push([key, v]);
    } else if (typeof v === 'boolean') {
      out.push([key, v ? 1 : 0]);
    } else if (ArrayBuffer.isView(v) && !(v instanceof DataView)) {
      const arr = v as unknown as ArrayLike<number | bigint>;
      const lim = Math.min(arr.length, 16);
      for (let i = 0; i < lim; i++) {
        const elem = Number(arr[i]);
        if (Number.isFinite(elem)) out.push([`${key}[${i}]`, elem]);
      }
    } else if (Array.isArray(v)) {
      const lim = Math.min(v.length, 16);
      for (let i = 0; i < lim; i++) {
        const elem = v[i];
        if (typeof elem === 'number' && Number.isFinite(elem)) {
          out.push([`${key}[${i}]`, elem]);
        }
      }
    }
  }
}

function recordMessage(
  store: TopicStore,
  val: Record<string, unknown>,
  t0: bigint,
  scratch: Array<[string, number]>,
): void {
  const tsRaw = val.timestamp;
  const ts = typeof tsRaw === 'bigint' ? tsRaw : 0n;
  const tSec = Number(ts - t0) / 1e6;
  if (!Number.isFinite(tSec) || tSec < -10 || tSec > 86400) return;

  store.times.push(tSec);
  scratch.length = 0;
  flattenNumericFields(val, '', scratch);
  const idx = store.times.length - 1;

  for (let i = 0; i < scratch.length; i++) {
    const [fk, fv] = scratch[i];
    let col = store.fields[fk];
    if (!col) {
      col = new Array<number>(idx).fill(NaN);
      store.fields[fk] = col;
    }
    col.push(fv);
  }

  // Derive Euler angles for attitude topics
  if (store.name === 'vehicle_attitude' || store.name === 'vehicle_attitude_setpoint') {
    const q = val.q ?? val.q_d;
    if (q && (Array.isArray(q) || ArrayBuffer.isView(q))) {
      const qa = q as ArrayLike<number>;
      if (qa.length >= 4) {
        const [r, p, y] = quatToEulerDeg(Number(qa[0]), Number(qa[1]), Number(qa[2]), Number(qa[3]));
        for (const [ek, ev] of [
          ['_roll_deg', r],
          ['_pitch_deg', p],
          ['_yaw_deg', y],
        ] as Array<[string, number]>) {
          let col = store.fields[ek];
          if (!col) {
            col = new Array<number>(idx).fill(NaN);
            store.fields[ek] = col;
          }
          col.push(ev);
        }
      }
    }
  }
}

function buildArmSegments(topics: Record<string, TopicStore>, durSec: number): ArmSegment[] {
  const vs = topics['vehicle_status'];
  if (!vs || vs.times.length === 0) return [];
  const armArr = vs.fields['arming_state'];
  if (!armArr) return [];

  const actArmed = topics['actuator_armed'];
  const killArr = actArmed?.fields['manual_lockdown'] ?? actArmed?.fields['lockdown'];
  const killTimes = actArmed?.times;

  const isKilledAt = (t: number): boolean => {
    if (!killArr || !killTimes || killTimes.length === 0) return false;
    let lo = 0;
    let hi = killTimes.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (killTimes[mid] <= t) lo = mid;
      else hi = mid - 1;
    }
    return killArr[lo] >= 0.5;
  };

  const segs: ArmSegment[] = [];
  for (let i = 0; i < vs.times.length; i++) {
    const t = vs.times[i];
    const nextT = i + 1 < vs.times.length ? vs.times[i + 1] : Math.max(t, durSec);
    const armed = armArr[i] === 2;
    const state: 0 | 1 | 2 = isKilledAt(t) ? 2 : armed ? 1 : 0;
    if (segs.length > 0 && segs[segs.length - 1].state === state) {
      segs[segs.length - 1].endT = nextT;
    } else {
      segs.push({ startT: t, endT: nextT, state });
    }
  }
  return segs;
}

function buildClipEvents(topics: Record<string, TopicStore>): ClipEvent[] {
  const events: ClipEvent[] = [];
  // Primary: vehicle_imu_status clipping counters
  for (const [key, store] of Object.entries(topics)) {
    if (store.name !== 'vehicle_imu_status') continue;
    const axes: Array<[string, string]> = [
      ['accel_clipping[0]', 'X'],
      ['accel_clipping[1]', 'Y'],
      ['accel_clipping[2]', 'Z'],
    ];
    for (const [field, axis] of axes) {
      const arr = store.fields[field];
      if (!arr) continue;
      let prev = arr[0] || 0;
      for (let i = 1; i < arr.length; i++) {
        const cur = arr[i] || 0;
        if (cur > prev) {
          events.push({
            t: store.times[i],
            axis,
            source: key,
            severity: cur - prev,
          });
        }
        prev = cur;
      }
    }
  }
  // Fallback: raw accel saturation (>= 15.5g)
  if (events.length === 0) {
    const sc = topics['sensor_combined'];
    if (sc) {
      const th = 152.0; // m/s^2
      const axes: Array<[string, string]> = [
        ['accelerometer_m_s2[0]', 'X'],
        ['accelerometer_m_s2[1]', 'Y'],
        ['accelerometer_m_s2[2]', 'Z'],
      ];
      let lastT = -999;
      for (let i = 0; i < sc.times.length; i++) {
        for (const [f, axis] of axes) {
          const v = sc.fields[f]?.[i];
          if (v !== undefined && Math.abs(v) >= th && sc.times[i] - lastT > 0.05) {
            events.push({ t: sc.times[i], axis, source: 'sensor_combined', severity: 1 });
            lastT = sc.times[i];
          }
        }
      }
    }
  }
  events.sort((a, b) => a.t - b.t);
  return events;
}

function parseUlogTolerant(buf: Uint8Array): ParsedUlogPayload {
  if (buf.byteLength < 16) {
    return {
      ok: false,
      error: '文件过短，不是有效的 ULog 文件',
      info: {},
      durSec: 0,
      skippedCount: 0,
      topics: {},
      topicFields: {},
      params: [],
      logs: [],
      armSegments: [],
      clipEvents: [],
    };
  }

  const td = new TextDecoder();
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const headerTimestamp = dv.getBigUint64(8, true);

  const info: Record<string, unknown> = {};
  const definitions = new Map<string, MessageDefinition>();
  const paramMap = new Map<string, ParamRow>();
  const topics: Record<string, TopicStore> = {};
  const idToStore = new Map<number, { store: TopicStore; def: MessageDefinition }>();

  let minTs: bigint | null = null;
  let maxTs: bigint | null = null;
  let skippedCount = 0;

  // ULog magic sync packet (0x2f 73 13 20 25 0c bb 12) for resilient crash-log recovery
  const findNextSync = (startPos: number): number => {
    for (let i = startPos; i <= buf.byteLength - 8; i++) {
      if (
        buf[i] === 0x2f && buf[i + 1] === 0x73 && buf[i + 2] === 0x13 && buf[i + 3] === 0x20 &&
        buf[i + 4] === 0x25 && buf[i + 5] === 0x0c && buf[i + 6] === 0xbb && buf[i + 7] === 0x12
      ) {
        return i + 8;
      }
    }
    return -1;
  };

  let pos = 16;
  const len = buf.byteLength;
  const scratch: Array<[string, number]> = [];
  const rawLogs: Array<{ ts: bigint; level: number; message: string }> = [];
  const rawRecords: Array<{ store: TopicStore; val: Record<string, unknown> }> = [];
  const paramChangesRaw: Array<{ name: string; ts: bigint; value: number | string }> = [];

  while (pos + 3 <= len) {
    const msgSize = dv.getUint16(pos, true);
    const msgType = buf[pos + 2];
    const bodyStart = pos + 3;
    const bodyEnd = bodyStart + msgSize;
    if (bodyEnd > len) {
      skippedCount++;
      const resync = findNextSync(pos + 1);
      if (resync > 0) {
        pos = resync;
        continue;
      }
      break;
    }
    pos = bodyEnd;

    try {
      if (msgType === MessageType.FormatDefinition) {
        const fmt = td.decode(buf.subarray(bodyStart, bodyEnd));
        const def = parseMessageDefinition(fmt);
        if (def) definitions.set(def.name, def);
      } else if (msgType === MessageType.Information) {
        if (msgSize >= 1) {
          const keyLen = buf[bodyStart];
          if (1 + keyLen <= msgSize) {
            const key = td.decode(buf.subarray(bodyStart + 1, bodyStart + 1 + keyLen));
            const valBytes = buf.subarray(bodyStart + 1 + keyLen, bodyEnd);
            const field = parseFieldDefinition(key);
            if (field) {
              const vdv = new DataView(valBytes.buffer, valBytes.byteOffset, valBytes.byteLength);
              const val = parseBasicFieldValue(field, vdv);
              info[field.name] = typeof val === 'bigint' ? Number(val) : val;
            }
          }
        }
      } else if (msgType === MessageType.Parameter || msgType === MessageType.ParameterDefault) {
        const prefix = msgType === MessageType.ParameterDefault ? 1 : 0;
        if (msgSize >= prefix + 1) {
          const keyLen = buf[bodyStart + prefix];
          if (prefix + 1 + keyLen <= msgSize) {
            const key = td.decode(buf.subarray(bodyStart + prefix + 1, bodyStart + prefix + 1 + keyLen));
            const valBytes = buf.subarray(bodyStart + prefix + 1 + keyLen, bodyEnd);
            const field = parseFieldDefinition(key);
            if (field && valBytes.byteLength >= 4) {
              const vdv = new DataView(valBytes.buffer, valBytes.byteOffset, valBytes.byteLength);
              const parsed = parseBasicFieldValue(field, vdv);
              if (typeof parsed === 'number' && Number.isFinite(parsed)) {
                const formatted = Number.isInteger(parsed) ? parsed : Number(parsed.toFixed(6));
                const existing = paramMap.get(field.name);
                if (!existing) {
                  paramMap.set(field.name, { name: field.name, initial: formatted, changes: [] });
                } else if (String(existing.initial) !== String(formatted)) {
                  const lastTs = maxTs ?? headerTimestamp;
                  paramChangesRaw.push({ name: field.name, ts: lastTs, value: formatted });
                }
              }
            }
          }
        }
      } else if (msgType === MessageType.AddLogged) {
        if (msgSize >= 3) {
          const multiId = buf[bodyStart];
          const msgId = dv.getUint16(bodyStart + 1, true);
          const name = td.decode(buf.subarray(bodyStart + 3, bodyEnd));
          const def = definitions.get(name);
          if (def) {
            const key = multiId > 0 ? `${name}[${multiId}]` : name;
            let store = topics[key];
            if (!store) {
              store = { name, multiId, key, times: [], fields: {} };
              topics[key] = store;
            }
            idToStore.set(msgId, { store, def });
          }
        }
      } else if (msgType === MessageType.Log && msgSize >= 9) {
        const level = buf[bodyStart];
        const ts = dv.getBigUint64(bodyStart + 1, true);
        const message = td.decode(buf.subarray(bodyStart + 9, bodyEnd));
        rawLogs.push({ ts, level, message });
      } else if (msgType === MessageType.LogTagged && msgSize >= 11) {
        const level = buf[bodyStart];
        const ts = dv.getBigUint64(bodyStart + 3, true);
        const message = td.decode(buf.subarray(bodyStart + 11, bodyEnd));
        rawLogs.push({ ts, level, message });
      } else if (msgType === MessageType.Data && msgSize >= 2) {
        const msgId = dv.getUint16(bodyStart, true);
        const entry = idToStore.get(msgId);
        if (entry) {
          const payload = buf.subarray(bodyStart + 2, bodyEnd);
          const pdv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
          const parsed = parseMessage(entry.def, definitions, pdv, 0) as Record<string, unknown>;
          const ts = typeof parsed.timestamp === 'bigint' ? parsed.timestamp : 0n;
          if (ts > 0n) {
            if (minTs === null || ts < minTs) minTs = ts;
            if (maxTs === null || ts > maxTs) maxTs = ts;
          }
          rawRecords.push({ store: entry.store, val: parsed });
        }
      }
    } catch {
      skippedCount++;
    }
  }

  const t0 = minTs ?? headerTimestamp;
  for (let i = 0; i < rawRecords.length; i++) {
    recordMessage(rawRecords[i].store, rawRecords[i].val, t0, scratch);
  }

  // Pad trailing NaNs so every field array matches times.length
  const topicFields: Record<string, string[]> = {};
  for (const [k, st] of Object.entries(topics)) {
    const tLen = st.times.length;
    const fNames: string[] = [];
    for (const [fk, arr] of Object.entries(st.fields)) {
      while (arr.length < tLen) arr.push(NaN);
      fNames.push(fk);
    }
    if (fNames.length > 0 && tLen > 0) {
      topicFields[k] = fNames.sort();
    }
  }

  const logs: LogEntry[] = rawLogs.map((l) => ({
    t: Number(l.ts - t0) / 1e6,
    level: l.level,
    message: l.message,
  }));

  for (const ch of paramChangesRaw) {
    const row = paramMap.get(ch.name);
    if (row) {
      row.changes.push({ t: Math.max(0, Number(ch.ts - t0) / 1e6), value: ch.value });
    }
  }

  const params = Array.from(paramMap.values()).sort((a, b) => a.name.localeCompare(b.name));
  const durSec = minTs !== null && maxTs !== null ? Number(maxTs - minTs) / 1e6 : 0;
  const armSegments = buildArmSegments(topics, durSec);
  const clipEvents = buildClipEvents(topics);

  return {
    ok: true,
    info,
    durSec,
    skippedCount,
    topics,
    topicFields,
    params,
    logs,
    armSegments,
    clipEvents,
  };
}

self.onmessage = (ev: MessageEvent<{ buffer: ArrayBuffer }>) => {
  try {
    const buf = new Uint8Array(ev.data.buffer);
    const result = parseUlogTolerant(buf);
    (self as unknown as Worker).postMessage(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    (self as unknown as Worker).postMessage({
      ok: false,
      error: msg,
      info: {},
      durSec: 0,
      skippedCount: 0,
      topics: {},
      topicFields: {},
      params: [],
      logs: [],
      armSegments: [],
      clipEvents: [],
    } satisfies ParsedUlogPayload);
  }
};
