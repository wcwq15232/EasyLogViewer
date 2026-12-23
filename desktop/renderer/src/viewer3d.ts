import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { lowerBound } from './lttb';
import type { ArmSegment, ParsedUlogPayload } from './types';

export interface Viewer3DPrefs {
  followPos: boolean;
  followYaw: boolean;
  armedOnly: boolean;
  showThrustArrows: boolean;
  colorRotorDiscs: boolean;
  showVoltage: boolean;
  showSticks: boolean;
  showThrottle: boolean;
  showMotors: boolean;
  showAttitudeIndicator: boolean;
  speed: number;
}

const PREFS_KEY = 'px4_fr_3d_prefs_v3';

export function loadViewer3DPrefs(): Viewer3DPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      return {
        followPos: p.followPos !== undefined ? Boolean(p.followPos) : true,
        followYaw: Boolean(p.followYaw),
        armedOnly: p.armedOnly !== undefined ? Boolean(p.armedOnly) : true,
        showThrustArrows: p.showThrustArrows !== undefined ? Boolean(p.showThrustArrows) : true,
        colorRotorDiscs: p.colorRotorDiscs !== undefined ? Boolean(p.colorRotorDiscs) : true,
        showVoltage: p.showVoltage !== undefined ? Boolean(p.showVoltage) : true,
        showSticks: p.showSticks !== undefined ? Boolean(p.showSticks) : true,
        showThrottle: p.showThrottle !== undefined ? Boolean(p.showThrottle) : true,
        showMotors: p.showMotors !== undefined ? Boolean(p.showMotors) : true,
        showAttitudeIndicator:
          p.showAttitudeIndicator !== undefined ? Boolean(p.showAttitudeIndicator) : true,
        speed: typeof p.speed === 'number' && p.speed > 0 ? p.speed : 1,
      };
    }
  } catch {
    // ignore
  }
  return {
    followPos: true,
    followYaw: false,
    armedOnly: true,
    showThrustArrows: true,
    colorRotorDiscs: true,
    showVoltage: true,
    showSticks: true,
    showThrottle: true,
    showMotors: true,
    showAttitudeIndicator: true,
    speed: 1,
  };
}

export function saveViewer3DPrefs(p: Viewer3DPrefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    // ignore
  }
}

interface TrajectoryData {
  hasPosition: boolean;
  hasMotors: boolean;
  hasVoltage: boolean;
  hasRc: boolean;
  times: number[];
  /** Three.js Y-up coords: X=East, Y=Up(-D), Z=-North */
  px: Float32Array;
  py: Float32Array;
  pz: Float32Array;
  speed: Float32Array;
  /** Attitude samples */
  attTimes: number[];
  attQw: Float32Array;
  attQx: Float32Array;
  attQy: Float32Array;
  attQz: Float32Array;
  attRoll: Float32Array;
  attPitch: Float32Array;
  attYaw: Float32Array;
  /** 4 motor outputs normalized [0..1] (PX4 Quad-X: M1=FR, M2=RL, M3=FL, M4=RR) */
  motorTimes: number[];
  motors: [Float32Array, Float32Array, Float32Array, Float32Array];
  /** Battery voltage (V) */
  voltTimes: number[];
  voltVals: Float32Array;
  /** RC sticks: roll/pitch/yaw in [-1..1], throttle in [0..1] */
  rcTimes: number[];
  rcRoll: Float32Array;
  rcPitch: Float32Array;
  rcYaw: Float32Array;
  rcThrottle: Float32Array;
  armSegments: ArmSegment[];
  durSec: number;
  firstArmT: number;
  groundY: number;
  center: THREE.Vector3;
  span: number;
}

interface RotorVisual {
  discMat: THREE.MeshBasicMaterial;
  ringMat: THREE.MeshBasicMaterial;
  arrowGroup: THREE.Group;
  shaftMesh: THREE.Mesh;
  headMesh: THREE.Mesh;
  arrowMat: THREE.MeshBasicMaterial;
}

function getTopic(parsed: ParsedUlogPayload, base: string) {
  return parsed.topics[base] ?? parsed.topics[`${base}[0]`];
}

function motorValueToColor(v: number, out: THREE.Color): THREE.Color {
  const c = Math.max(0, Math.min(1, v));
  if (c < 0.02) return out.setHex(0x475569);
  if (c < 0.45) {
    return out.setHex(0x0ea5e9).lerp(new THREE.Color(0x38bdf8), c / 0.45);
  }
  if (c < 0.78) {
    return out.setHex(0x38bdf8).lerp(new THREE.Color(0x22c55e), (c - 0.45) / 0.33);
  }
  if (c < 0.94) {
    return out.setHex(0x22c55e).lerp(new THREE.Color(0xf59e0b), (c - 0.78) / 0.16);
  }
  return out.setHex(0xf59e0b).lerp(new THREE.Color(0xef4444), (c - 0.94) / 0.06);
}

function motorValueToCss(v: number): string {
  const c = Math.max(0, Math.min(1, v));
  if (c < 0.02) return '#475569';
  if (c < 0.45) return '#38bdf8';
  if (c < 0.78) return '#22c55e';
  if (c < 0.94) return '#f59e0b';
  return '#ef4444';
}

function sampleScalar(times: number[], vals: Float32Array, t: number): number {
  if (times.length === 0) return 0;
  const pos = lowerBound(times, t);
  if (pos <= 0) return vals[0];
  if (pos >= times.length) return vals[times.length - 1];
  const i0 = pos - 1;
  const i1 = pos;
  const dt = times[i1] - times[i0];
  const f = dt > 1e-6 ? Math.max(0, Math.min(1, (t - times[i0]) / dt)) : 0;
  return vals[i0] + (vals[i1] - vals[i0]) * f;
}

function extractTrajectory(parsed: ParsedUlogPayload): TrajectoryData {
  const durSec = Math.max(0.1, parsed.durSec);
  const firstArmSeg = parsed.armSegments.find((s) => s.state === 1);
  const firstArmT =
    firstArmSeg && firstArmSeg.startT > 0 && firstArmSeg.startT < durSec - 0.2
      ? firstArmSeg.startT
      : 0;

  let hasPosition = false;
  let times: number[] = [];
  let px = new Float32Array(0);
  let py = new Float32Array(0);
  let pz = new Float32Array(0);
  let speed = new Float32Array(0);

  const lpos = getTopic(parsed, 'vehicle_local_position');
  if (lpos && lpos.times.length > 1 && lpos.fields['x'] && lpos.fields['y'] && lpos.fields['z']) {
    const fx = lpos.fields['x'];
    const fy = lpos.fields['y'];
    const fz = lpos.fields['z'];
    const fvx = lpos.fields['vx'];
    const fvy = lpos.fields['vy'];
    const fvz = lpos.fields['vz'];
    const validIdx: number[] = [];
    for (let i = 0; i < lpos.times.length; i++) {
      if (Number.isFinite(fx[i]) && Number.isFinite(fy[i]) && Number.isFinite(fz[i])) {
        validIdx.push(i);
      }
    }
    if (validIdx.length > 1) {
      hasPosition = true;
      const step = Math.max(1, Math.floor(validIdx.length / 20000));
      const n = Math.ceil(validIdx.length / step);
      times = new Array<number>(n);
      px = new Float32Array(n);
      py = new Float32Array(n);
      pz = new Float32Array(n);
      speed = new Float32Array(n);
      for (let k = 0, vi = 0; vi < validIdx.length; vi += step, k++) {
        const idx = validIdx[vi];
        times[k] = lpos.times[idx];
        px[k] = fy[idx];
        py[k] = -fz[idx];
        pz[k] = -fx[idx];
        const vx = fvx ? fvx[idx] || 0 : 0;
        const vy = fvy ? fvy[idx] || 0 : 0;
        const vz = fvz ? fvz[idx] || 0 : 0;
        speed[k] = Math.hypot(vx, vy, vz);
      }
    }
  }

  if (!hasPosition) {
    const gpos = getTopic(parsed, 'vehicle_global_position');
    if (gpos && gpos.times.length > 1 && gpos.fields['lat'] && gpos.fields['lon'] && gpos.fields['alt']) {
      const lat = gpos.fields['lat'];
      const lon = gpos.fields['lon'];
      const alt = gpos.fields['alt'];
      const validIdx: number[] = [];
      for (let i = 0; i < gpos.times.length; i++) {
        if (Number.isFinite(lat[i]) && Number.isFinite(lon[i]) && Number.isFinite(alt[i])) {
          validIdx.push(i);
        }
      }
      if (validIdx.length > 1) {
        hasPosition = true;
        const lat0 = lat[validIdx[0]];
        const lon0 = lon[validIdx[0]];
        const alt0 = alt[validIdx[0]];
        const cosLat = Math.cos((lat0 * Math.PI) / 180);
        const mPerDeg = 111320;
        const step = Math.max(1, Math.floor(validIdx.length / 20000));
        const n = Math.ceil(validIdx.length / step);
        times = new Array<number>(n);
        px = new Float32Array(n);
        py = new Float32Array(n);
        pz = new Float32Array(n);
        speed = new Float32Array(n);
        for (let k = 0, vi = 0; vi < validIdx.length; vi += step, k++) {
          const idx = validIdx[vi];
          times[k] = gpos.times[idx];
          px[k] = (lon[idx] - lon0) * mPerDeg * cosLat;
          py[k] = alt[idx] - alt0;
          pz[k] = -(lat[idx] - lat0) * mPerDeg;
          speed[k] = 0;
        }
      }
    }
  }

  // Attitude
  const att = getTopic(parsed, 'vehicle_attitude');
  let attTimes: number[] = [];
  let attQw = new Float32Array(0);
  let attQx = new Float32Array(0);
  let attQy = new Float32Array(0);
  let attQz = new Float32Array(0);
  let attRoll = new Float32Array(0);
  let attPitch = new Float32Array(0);
  let attYaw = new Float32Array(0);

  if (att && att.times.length > 0 && att.fields['q[0]'] && att.fields['q[1]'] && att.fields['q[2]'] && att.fields['q[3]']) {
    const q0 = att.fields['q[0]'];
    const q1 = att.fields['q[1]'];
    const q2 = att.fields['q[2]'];
    const q3 = att.fields['q[3]'];
    const r = att.fields['_roll_deg'];
    const p = att.fields['_pitch_deg'];
    const y = att.fields['_yaw_deg'];
    const step = Math.max(1, Math.floor(att.times.length / 25000));
    const n = Math.ceil(att.times.length / step);
    attTimes = new Array<number>(n);
    attQw = new Float32Array(n);
    attQx = new Float32Array(n);
    attQy = new Float32Array(n);
    attQz = new Float32Array(n);
    attRoll = new Float32Array(n);
    attPitch = new Float32Array(n);
    attYaw = new Float32Array(n);
    for (let k = 0, i = 0; i < att.times.length; i += step, k++) {
      attTimes[k] = att.times[i];
      attQw[k] = Number.isFinite(q0[i]) ? q0[i] : 1;
      attQx[k] = Number.isFinite(q1[i]) ? q1[i] : 0;
      attQy[k] = Number.isFinite(q2[i]) ? q2[i] : 0;
      attQz[k] = Number.isFinite(q3[i]) ? q3[i] : 0;
      attRoll[k] = r && Number.isFinite(r[i]) ? r[i] : 0;
      attPitch[k] = p && Number.isFinite(p[i]) ? p[i] : 0;
      attYaw[k] = y && Number.isFinite(y[i]) ? y[i] : 0;
    }
  }

  // Motors
  let hasMotors = false;
  let motorTimes: number[] = [];
  const motors: [Float32Array, Float32Array, Float32Array, Float32Array] = [
    new Float32Array(0),
    new Float32Array(0),
    new Float32Array(0),
    new Float32Array(0),
  ];

  const mTopic = getTopic(parsed, 'actuator_motors') ?? getTopic(parsed, 'actuator_outputs');
  if (mTopic && mTopic.times.length > 0) {
    const prefix = mTopic.fields['control[0]'] ? 'control' : 'output';
    const rawCols = [0, 1, 2, 3].map((i) => mTopic.fields[`${prefix}[${i}]`]);
    if (rawCols.some((c) => c && c.length > 0)) {
      hasMotors = true;
      let maxAbs = 0;
      for (const col of rawCols) {
        if (!col) continue;
        for (let i = 0; i < col.length; i += Math.max(1, Math.floor(col.length / 500))) {
          if (Number.isFinite(col[i]) && Math.abs(col[i]) > maxAbs) maxAbs = Math.abs(col[i]);
        }
      }
      const isPwm = maxAbs > 10;
      const step = Math.max(1, Math.floor(mTopic.times.length / 25000));
      const n = Math.ceil(mTopic.times.length / step);
      motorTimes = new Array<number>(n);
      for (let m = 0; m < 4; m++) motors[m] = new Float32Array(n);
      for (let k = 0, i = 0; i < mTopic.times.length; i += step, k++) {
        motorTimes[k] = mTopic.times[i];
        for (let m = 0; m < 4; m++) {
          const raw = rawCols[m]?.[i];
          if (raw === undefined || !Number.isFinite(raw)) {
            motors[m][k] = 0;
          } else if (isPwm) {
            motors[m][k] = Math.max(0, Math.min(1, (raw - 1000) / 1000));
          } else {
            motors[m][k] = Math.max(0, Math.min(1, raw));
          }
        }
      }
    }
  }

  // Battery voltage
  let hasVoltage = false;
  let voltTimes: number[] = [];
  let voltVals = new Float32Array(0);
  const batt = getTopic(parsed, 'battery_status');
  const vArr = batt?.fields['voltage_v'] ?? batt?.fields['voltage_filtered_v'];
  if (batt && vArr && batt.times.length > 0) {
    const step = Math.max(1, Math.floor(batt.times.length / 10000));
    const n = Math.ceil(batt.times.length / step);
    voltTimes = new Array<number>(n);
    voltVals = new Float32Array(n);
    for (let k = 0, i = 0; i < batt.times.length; i += step, k++) {
      voltTimes[k] = batt.times[i];
      voltVals[k] = Number.isFinite(vArr[i]) ? vArr[i] : 0;
    }
    hasVoltage = true;
  }

  // RC / Manual Control Setpoint (new: roll/pitch/yaw/throttle, legacy: y/x/r/z)
  let hasRc = false;
  let rcTimes: number[] = [];
  let rcRoll = new Float32Array(0);
  let rcPitch = new Float32Array(0);
  let rcYaw = new Float32Array(0);
  let rcThrottle = new Float32Array(0);

  const rc = getTopic(parsed, 'manual_control_setpoint');
  if (rc && rc.times.length > 0) {
    const fR = rc.fields['roll'] ?? rc.fields['y'];
    const fP = rc.fields['pitch'] ?? rc.fields['x'];
    const fY = rc.fields['yaw'] ?? rc.fields['r'];
    const fT = rc.fields['throttle'] ?? rc.fields['z'];
    if (fR || fP || fY || fT) {
      hasRc = true;
      let minThr = 0;
      if (fT) {
        for (let i = 0; i < fT.length; i += Math.max(1, Math.floor(fT.length / 400))) {
          if (Number.isFinite(fT[i]) && fT[i] < minThr) minThr = fT[i];
        }
      }
      const thrIsBipolar = minThr < -0.05; // PX4 modern throttle is [-1, 1]
      const step = Math.max(1, Math.floor(rc.times.length / 15000));
      const n = Math.ceil(rc.times.length / step);
      rcTimes = new Array<number>(n);
      rcRoll = new Float32Array(n);
      rcPitch = new Float32Array(n);
      rcYaw = new Float32Array(n);
      rcThrottle = new Float32Array(n);
      for (let k = 0, i = 0; i < rc.times.length; i += step, k++) {
        rcTimes[k] = rc.times[i];
        rcRoll[k] = fR && Number.isFinite(fR[i]) ? Math.max(-1, Math.min(1, fR[i])) : 0;
        rcPitch[k] = fP && Number.isFinite(fP[i]) ? Math.max(-1, Math.min(1, fP[i])) : 0;
        rcYaw[k] = fY && Number.isFinite(fY[i]) ? Math.max(-1, Math.min(1, fY[i])) : 0;
        const rawT = fT && Number.isFinite(fT[i]) ? fT[i] : 0;
        rcThrottle[k] = thrIsBipolar
          ? Math.max(0, Math.min(1, (rawT + 1) * 0.5))
          : Math.max(0, Math.min(1, rawT));
      }
    }
  }

  if (!hasPosition) {
    times = [0, durSec];
    px = new Float32Array([0, 0]);
    py = new Float32Array([0.5, 0.5]);
    pz = new Float32Array([0, 0]);
    speed = new Float32Array([0, 0]);
  }

  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < px.length; i++) {
    if (px[i] < minX) minX = px[i];
    if (px[i] > maxX) maxX = px[i];
    if (py[i] < minY) minY = py[i];
    if (py[i] > maxY) maxY = py[i];
    if (pz[i] < minZ) minZ = pz[i];
    if (pz[i] > maxZ) maxZ = pz[i];
  }
  const center = new THREE.Vector3((minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5);
  const span = Math.max(0.6, maxX - minX, maxY - minY, maxZ - minZ);
  const groundY = Math.min(0, minY);

  return {
    hasPosition,
    hasMotors,
    hasVoltage,
    hasRc,
    times,
    px,
    py,
    pz,
    speed,
    attTimes,
    attQw,
    attQx,
    attQy,
    attQz,
    attRoll,
    attPitch,
    attYaw,
    motorTimes,
    motors,
    voltTimes,
    voltVals,
    rcTimes,
    rcRoll,
    rcPitch,
    rcYaw,
    rcThrottle,
    armSegments: parsed.armSegments,
    durSec,
    firstArmT,
    groundY,
    center,
    span,
  };
}

/**
 * Exact 11cm x 11cm (0.11m x 0.11m outer square) PX4 Quad-X model in local Three.js coordinates:
 *   Forward (+F) = -Z, Right (+R) = +X, Up (-D) = +Y
 */
function buildQuad11cmMesh(): { group: THREE.Group; rotors: RotorVisual[] } {
  const g = new THREE.Group();

  const armOffset = 0.030;
  const propRadius = 0.025; // 3.0cm + 2.5cm = 5.5cm half-width => 11.0cm square
  const armLen = Math.hypot(armOffset * 2, armOffset * 2);

  const carbonMat = new THREE.MeshStandardMaterial({
    color: 0x262c36,
    roughness: 0.45,
    metalness: 0.55,
  });
  const bodyMat = new THREE.MeshStandardMaterial({
    color: 0x1b2028,
    roughness: 0.4,
    metalness: 0.5,
  });

  const arm1 = new THREE.Mesh(new THREE.BoxGeometry(armLen, 0.003, 0.006), carbonMat);
  arm1.rotation.y = Math.PI / 4;
  g.add(arm1);

  const arm2 = new THREE.Mesh(new THREE.BoxGeometry(armLen, 0.003, 0.006), carbonMat);
  arm2.rotation.y = -Math.PI / 4;
  g.add(arm2);

  const core = new THREE.Mesh(new THREE.BoxGeometry(0.028, 0.010, 0.034), bodyMat);
  core.position.y = 0.002;
  g.add(core);

  const noseMat = new THREE.MeshStandardMaterial({
    color: 0xf59e0b,
    emissive: 0x6b3800,
    roughness: 0.25,
    metalness: 0.2,
  });
  const noseShaft = new THREE.Mesh(new THREE.BoxGeometry(0.005, 0.0035, 0.024), noseMat);
  noseShaft.position.set(0, 0.009, -0.014);
  g.add(noseShaft);

  const noseHeadGeo = new THREE.ConeGeometry(0.007, 0.016, 10);
  noseHeadGeo.rotateX(-Math.PI / 2);
  const noseHead = new THREE.Mesh(noseHeadGeo, noseMat);
  noseHead.position.set(0, 0.009, -0.032);
  g.add(noseHead);

  const motorCoords: Array<[number, number]> = [
    [armOffset, -armOffset],  // M1: Front-Right
    [-armOffset, armOffset],  // M2: Rear-Left
    [-armOffset, -armOffset], // M3: Front-Left
    [armOffset, armOffset],   // M4: Rear-Right
  ];

  const motorBellMat = new THREE.MeshStandardMaterial({
    color: 0x94a3b8,
    roughness: 0.3,
    metalness: 0.8,
  });

  const rotors: RotorVisual[] = [];
  for (let i = 0; i < 4; i++) {
    const [mx, mz] = motorCoords[i];

    const bell = new THREE.Mesh(new THREE.CylinderGeometry(0.0055, 0.006, 0.008, 12), motorBellMat);
    bell.position.set(mx, 0.004, mz);
    g.add(bell);

    const discMat = new THREE.MeshBasicMaterial({
      color: 0x64748b,
      transparent: true,
      opacity: 0.26,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const disc = new THREE.Mesh(new THREE.CircleGeometry(propRadius, 24), discMat);
    disc.rotation.x = -Math.PI / 2;
    disc.position.set(mx, 0.0095, mz);
    g.add(disc);

    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x94a3b8,
      transparent: true,
      opacity: 0.65,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const ring = new THREE.Mesh(new THREE.RingGeometry(propRadius - 0.0018, propRadius, 24), ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(mx, 0.0098, mz);
    g.add(ring);

    const arrowGroup = new THREE.Group();
    arrowGroup.position.set(mx, 0.011, mz);

    const arrowMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });
    const shaftGeo = new THREE.CylinderGeometry(0.0022, 0.0022, 1.0, 8);
    shaftGeo.translate(0, 0.5, 0);
    const shaftMesh = new THREE.Mesh(shaftGeo, arrowMat);
    arrowGroup.add(shaftMesh);

    const headGeo = new THREE.ConeGeometry(0.0055, 0.014, 10);
    headGeo.translate(0, 0.007, 0);
    const headMesh = new THREE.Mesh(headGeo, arrowMat);
    arrowGroup.add(headMesh);

    arrowGroup.visible = false;
    g.add(arrowGroup);

    rotors.push({ discMat, ringMat, arrowGroup, shaftMesh, headMesh, arrowMat });
  }

  return { group: g, rotors };
}

/** Draw classic circular Artificial Horizon / Attitude Indicator on a transparent canvas */
function drawAttitudeIndicator(canvas: HTMLCanvasElement, rollDeg: number, pitchDeg: number): void {
  const size = 112;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(size * dpr) || canvas.height !== Math.round(size * dpr)) {
    canvas.width = Math.round(size * dpr);
    canvas.height = Math.round(size * dpr);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, size, size);

  const cx = size / 2;
  const cy = size / 2;
  const r = size / 2 - 5;

  // Clip inside circular instrument dial
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.clip();

  // Translate to center, rotate by -roll, shift vertically by pitch (1.5 px per deg)
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((-rollDeg * Math.PI) / 180);
  const pxPerDeg = 1.45;
  const pitchShift = Math.max(-r * 1.4, Math.min(r * 1.4, pitchDeg * pxPerDeg));

  // Translucent FPV sky & ground
  ctx.fillStyle = 'rgba(56, 189, 248, 0.20)';
  ctx.fillRect(-size, -size + pitchShift, size * 2, size);
  ctx.fillStyle = 'rgba(180, 110, 40, 0.22)';
  ctx.fillRect(-size, pitchShift, size * 2, size);

  // Horizon line
  ctx.strokeStyle = 'rgba(230, 235, 242, 0.9)';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(-r, pitchShift);
  ctx.lineTo(r, pitchShift);
  ctx.stroke();

  // Pitch ladder ticks (±10°, ±20°, ±30°)
  ctx.strokeStyle = 'rgba(230, 235, 242, 0.65)';
  ctx.lineWidth = 1;
  ctx.font = '8px "Intel One Mono", monospace';
  ctx.fillStyle = 'rgba(230, 235, 242, 0.75)';
  ctx.textBaseline = 'middle';
  for (const deg of [-30, -20, -10, 10, 20, 30]) {
    const y = pitchShift - deg * pxPerDeg;
    const halfW = deg % 20 === 0 ? 15 : 9;
    ctx.beginPath();
    ctx.moveTo(-halfW, y);
    ctx.lineTo(halfW, y);
    ctx.stroke();
  }
  ctx.restore();

  // Top roll scale ticks
  ctx.save();
  ctx.translate(cx, cy);
  ctx.strokeStyle = 'rgba(230, 235, 242, 0.55)';
  ctx.lineWidth = 1;
  for (const a of [-60, -45, -30, -15, 0, 15, 30, 45, 60]) {
    const rad = ((a - 90) * Math.PI) / 180;
    const inner = a % 30 === 0 ? r - 6 : r - 4;
    ctx.beginPath();
    ctx.moveTo(Math.cos(rad) * inner, Math.sin(rad) * inner);
    ctx.lineTo(Math.cos(rad) * r, Math.sin(rad) * r);
    ctx.stroke();
  }
  // Live roll pointer triangle
  const bankRad = ((-rollDeg - 90) * Math.PI) / 180;
  ctx.save();
  ctx.rotate((-rollDeg * Math.PI) / 180);
  ctx.fillStyle = '#e8891c';
  ctx.beginPath();
  ctx.moveTo(0, -(r - 7));
  ctx.lineTo(-3.5, -(r - 1));
  ctx.lineTo(3.5, -(r - 1));
  ctx.closePath();
  ctx.fill();
  ctx.restore();
  void bankRad;
  ctx.restore();

  // Fixed amber center aircraft reticle
  ctx.strokeStyle = '#f59e0b';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(cx - 18, cy);
  ctx.lineTo(cx - 6, cy);
  ctx.lineTo(cx - 6, cy + 4);
  ctx.moveTo(cx + 18, cy);
  ctx.lineTo(cx + 6, cy);
  ctx.lineTo(cx + 6, cy + 4);
  ctx.stroke();
  ctx.fillStyle = '#f59e0b';
  ctx.beginPath();
  ctx.arc(cx, cy, 2, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();

  // Crisp outer instrument ring
  ctx.strokeStyle = 'rgba(152, 162, 179, 0.55)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.stroke();
}

/** Draw FPV-style transparent dual stick overlay (Mode 2: Left=Yaw/Thr, Right=Roll/Pitch) */
function drawSticksOverlay(
  canvas: HTMLCanvasElement,
  yaw: number,
  throttle01: number,
  roll: number,
  pitch: number,
): void {
  const box = 66;
  const gap = 18;
  const w = box * 2 + gap + 8;
  const h = box + 18;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const drawBox = (ox: number, oy: number, sx: number, sy: number, label: string) => {
    // Translucent frame (no heavy card)
    ctx.fillStyle = 'rgba(13, 15, 18, 0.28)';
    ctx.fillRect(ox, oy, box, box);
    ctx.strokeStyle = 'rgba(152, 162, 179, 0.55)';
    ctx.lineWidth = 1;
    ctx.strokeRect(ox + 0.5, oy + 0.5, box - 1, box - 1);

    // Center crosshair
    const cx = ox + box / 2;
    const cy = oy + box / 2;
    ctx.strokeStyle = 'rgba(152, 162, 179, 0.25)';
    ctx.beginPath();
    ctx.moveTo(ox + 4, cy);
    ctx.lineTo(ox + box - 4, cy);
    ctx.moveTo(cx, oy + 4);
    ctx.lineTo(cx, oy + box - 4);
    ctx.stroke();

    // Stick position dot (-1..+1 mapped inside box with margin)
    const pad = 6;
    const usable = box / 2 - pad;
    const dx = cx + Math.max(-1, Math.min(1, sx)) * usable;
    const dy = cy - Math.max(-1, Math.min(1, sy)) * usable;

    // Subtle stick arm line from center
    ctx.strokeStyle = 'rgba(232, 137, 28, 0.55)';
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(dx, dy);
    ctx.stroke();

    // Glowing stick dot
    ctx.fillStyle = '#f59e0b';
    ctx.beginPath();
    ctx.arc(dx, dy, 4.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#0d0f12';
    ctx.lineWidth = 1;
    ctx.stroke();

    // Label beneath
    ctx.font = '10px "Intel One Mono", monospace';
    ctx.fillStyle = 'rgba(203, 213, 225, 0.8)';
    ctx.textAlign = 'center';
    ctx.fillText(label, cx, oy + box + 12);
  };

  const thrBipolar = throttle01 * 2 - 1;
  drawBox(4, 2, yaw, thrBipolar, 'YAW / THR');
  drawBox(4 + box + gap, 2, roll, pitch, 'ROLL / PIT');
}

export class Trajectory3DViewer {
  private host: HTMLElement;
  private ribbonCanvas: HTMLCanvasElement;
  private osdEl: HTMLElement;
  private motorsHudEl: HTMLElement;
  private attCanvas: HTMLCanvasElement;
  private attWrapEl: HTMLElement;
  private sticksCanvas: HTMLCanvasElement;
  private sticksWrapEl: HTMLElement;
  private timeReadoutEl: HTMLElement;
  private playBtnEl: HTMLButtonElement;

  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private resizeObs: ResizeObserver;

  private worldGroup = new THREE.Group();
  private droneMesh: THREE.Group;
  private rotors: RotorVisual[];
  private dropLine: THREE.Line;
  private shadowDot: THREE.Mesh;
  private playedLine: THREE.Line | null = null;
  private unplayedLine: THREE.Line | null = null;
  private trajStartIdx = 0;
  private trajCount = 0;

  private data: TrajectoryData | null = null;
  private prefs: Viewer3DPrefs = loadViewer3DPrefs();

  private playStartT = 0;
  private playEndT = 1;
  private currentT = 0;
  private playing = false;
  private active = false;
  private rafId: number | null = null;
  private lastFrameMs = 0;

  // Incremental follow state (never snaps or fights OrbitControls)
  private lastFollowedPos = new THREE.Vector3();
  private followPosSynced = false;
  private lastFollowedYawRad = 0;
  private followYawSynced = false;

  // Scratch vectors/quaternions
  private qA = new THREE.Quaternion();
  private qB = new THREE.Quaternion();
  private qCur = new THREE.Quaternion();
  private posCur = new THREE.Vector3();
  private tmpVec = new THREE.Vector3();
  private upAxis = new THREE.Vector3(0, 1, 0);
  private tmpColor = new THREE.Color();
  private curMotors: [number, number, number, number] = [0, 0, 0, 0];

  private onKeyDownAlt: (e: KeyboardEvent) => void;
  private onKeyUpAlt: (e: KeyboardEvent) => void;
  private onTimeChangeCb?: (t: number) => void;

  constructor(opts: {
    host: HTMLElement;
    ribbonCanvas: HTMLCanvasElement;
    osdEl: HTMLElement;
    motorsHudEl: HTMLElement;
    attCanvas: HTMLCanvasElement;
    attWrapEl: HTMLElement;
    sticksCanvas: HTMLCanvasElement;
    sticksWrapEl: HTMLElement;
    timeReadoutEl: HTMLElement;
    playBtnEl: HTMLButtonElement;
    onTimeChange?: (t: number) => void;
  }) {
    this.host = opts.host;
    this.ribbonCanvas = opts.ribbonCanvas;
    this.osdEl = opts.osdEl;
    this.motorsHudEl = opts.motorsHudEl;
    this.attCanvas = opts.attCanvas;
    this.attWrapEl = opts.attWrapEl;
    this.sticksCanvas = opts.sticksCanvas;
    this.sticksWrapEl = opts.sticksWrapEl;
    this.timeReadoutEl = opts.timeReadoutEl;
    this.playBtnEl = opts.playBtnEl;
    this.onTimeChangeCb = opts.onTimeChange;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0d0f12);

    this.camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.01, 5000);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.domElement.tabIndex = 0;
    this.host.appendChild(this.renderer.domElement);

    // Foxglove / Lichtblick OrbitControls with drone as rotation center
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.screenSpacePanning = false;
    this.controls.zoomToCursor = false; // keep rotation target cleanly centered on drone unless panned
    this.controls.zoomSpeed = 1.15;
    this.controls.panSpeed = 1.0;
    this.controls.rotateSpeed = 0.85;
    this.controls.minDistance = 0.14;
    this.controls.maxDistance = 1200;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.mouseButtons = {
      LEFT: THREE.MOUSE.PAN,
      MIDDLE: THREE.MOUSE.DOLLY,
      RIGHT: THREE.MOUSE.ROTATE,
    };
    this.controls.keys = {
      LEFT: 'KeyA',
      UP: 'KeyW',
      RIGHT: 'KeyD',
      BOTTOM: 'KeyS',
    };
    this.controls.keyPanSpeed = 14;
    this.controls.listenToKeyEvents(this.renderer.domElement);

    // Right-click start: ensure rotation pivot snaps cleanly to drone position while keeping camera view!
    // Double-click: recenter rotation pivot on drone
    this.renderer.domElement.addEventListener('dblclick', () => {
      this.centerOnDrone();
    });

    this.onKeyDownAlt = (e: KeyboardEvent) => {
      if (e.altKey) this.controls.screenSpacePanning = true;
    };
    this.onKeyUpAlt = (e: KeyboardEvent) => {
      if (!e.altKey) this.controls.screenSpacePanning = false;
    };
    window.addEventListener('keydown', this.onKeyDownAlt);
    window.addEventListener('keyup', this.onKeyUpAlt);

    const hemi = new THREE.HemisphereLight(0xdbeafe, 0x1e232b, 1.35);
    this.scene.add(hemi);
    const dir = new THREE.DirectionalLight(0xffffff, 1.15);
    dir.position.set(8, 18, 10);
    this.scene.add(dir);

    this.scene.add(this.worldGroup);

    const built = buildQuad11cmMesh();
    this.droneMesh = built.group;
    this.rotors = built.rotors;
    this.scene.add(this.droneMesh);

    const dropGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 0, 0),
    ]);
    this.dropLine = new THREE.Line(
      dropGeo,
      new THREE.LineBasicMaterial({ color: 0xe8891c, transparent: true, opacity: 0.45 }),
    );
    this.scene.add(this.dropLine);

    this.shadowDot = new THREE.Mesh(
      new THREE.RingGeometry(0.045, 0.062, 24),
      new THREE.MeshBasicMaterial({ color: 0xe8891c, side: THREE.DoubleSide, transparent: true, opacity: 0.55 }),
    );
    this.shadowDot.rotation.x = -Math.PI / 2;
    this.scene.add(this.shadowDot);

    this.bindRibbonScrub();

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(this.host);
  }

  getPrefs(): Viewer3DPrefs {
    return { ...this.prefs };
  }

  updatePrefs(partial: Partial<Viewer3DPrefs>): void {
    const armedChanged = partial.armedOnly !== undefined && partial.armedOnly !== this.prefs.armedOnly;
    const followPosTurnedOn = partial.followPos === true && !this.prefs.followPos;
    const yawTurnedOn = partial.followYaw === true && !this.prefs.followYaw;

    this.prefs = { ...this.prefs, ...partial };
    saveViewer3DPrefs(this.prefs);

    if (followPosTurnedOn && this.data) {
      this.samplePositionAt(this.currentT, this.lastFollowedPos);
      this.followPosSynced = true;
    } else if (partial.followPos === false) {
      this.followPosSynced = false;
    }

    if (yawTurnedOn && this.data) {
      const { yaw } = this.sampleAttitudeAt(this.currentT, this.qCur);
      this.lastFollowedYawRad = (yaw * Math.PI) / 180;
      this.followYawSynced = true;
    } else if (partial.followYaw === false) {
      this.followYawSynced = false;
    }

    if (armedChanged && this.data) {
      this.rebuildPlayRangeAndTrack(true);
      this.followPosSynced = false;
      this.followYawSynced = false;
      this.resetCamera();
    }
    if (this.active) {
      this.renderOnce();
    }
  }

  setLog(parsed: ParsedUlogPayload | null): void {
    this.setPlaying(false);
    this.clearWorld();
    if (!parsed) {
      this.data = null;
      this.osdEl.innerHTML = '';
      this.motorsHudEl.innerHTML = '';
      this.attWrapEl.classList.add('hidden');
      this.sticksWrapEl.classList.add('hidden');
      this.drawRibbon();
      return;
    }

    this.data = extractTrajectory(parsed);
    this.followPosSynced = false;
    this.followYawSynced = false;
    this.rebuildSceneEnvironment();
    this.rebuildPlayRangeAndTrack(true);
    this.resetCamera();
    if (this.active) {
      this.resize();
      this.renderOnce();
    }
  }

  setActive(active: boolean): void {
    this.active = active;
    if (active) {
      this.resize();
      this.renderOnce();
      this.startLoop();
    } else {
      this.setPlaying(false);
      this.stopLoop();
    }
  }

  togglePlay(): void {
    if (!this.data) return;
    if (!this.playing && this.currentT >= this.playEndT - 0.02) {
      this.currentT = this.playStartT;
    }
    this.setPlaying(!this.playing);
  }

  setPlaying(playing: boolean): void {
    this.playing = playing;
    this.lastFrameMs = performance.now();
    this.playBtnEl.textContent = playing ? '⏸ 暂停' : '▶ 播放';
    this.playBtnEl.classList.toggle('playing', playing);
    if (playing && this.active) {
      this.startLoop();
    }
  }

  seekTo(t: number): void {
    if (!this.data) return;
    this.currentT = Math.max(this.playStartT, Math.min(this.playEndT, t));
    this.onTimeChangeCb?.(this.currentT);
    this.renderOnce();
  }

  /** Recenter OrbitControls pivot directly on the drone while preserving camera direction & distance */
  centerOnDrone(): void {
    if (!this.data) return;
    this.samplePositionAt(this.currentT, this.posCur);
    const offset = this.camera.position.clone().sub(this.controls.target);
    this.controls.target.copy(this.posCur);
    this.camera.position.copy(this.posCur).add(offset);
    this.lastFollowedPos.copy(this.posCur);
    this.followPosSynced = this.prefs.followPos;
    this.controls.update();
    if (this.active) this.renderOnce();
  }

  /**
   * Default view: drone at exact center of screen (and rotation pivot!),
   * camera positioned behind the tail and elevated above, looking forward toward the nose.
   */
  resetCamera(): void {
    if (!this.data) return;
    this.samplePositionAt(this.currentT, this.posCur);
    const { yaw } = this.sampleAttitudeAt(this.currentT, this.qCur);
    const yawRad = (yaw * Math.PI) / 180;

    // Camera distance comfortable for 11cm quad + immediate surrounding trajectory
    const dist = 0.65;
    const elevRad = (30 * Math.PI) / 180; // 30° elevated oblique rear-chase angle
    const horizDist = dist * Math.cos(elevRad);
    const vertDist = dist * Math.sin(elevRad);

    // Tail direction in Three.js Y-up frame: (-sin(yaw), 0, +cos(yaw))
    // Nose direction is (+sin(yaw), 0, -cos(yaw))
    this.controls.target.copy(this.posCur);
    this.camera.position.set(
      this.posCur.x - Math.sin(yawRad) * horizDist,
      this.posCur.y + vertDist,
      this.posCur.z + Math.cos(yawRad) * horizDist,
    );

    this.lastFollowedPos.copy(this.posCur);
    this.followPosSynced = this.prefs.followPos;
    this.lastFollowedYawRad = yawRad;
    this.followYawSynced = this.prefs.followYaw;
    const prevDamp = this.controls.enableDamping;
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = prevDamp;
    if (this.active) this.renderOnce();
  }

  private clearWorld(): void {
    while (this.worldGroup.children.length > 0) {
      const child = this.worldGroup.children[0];
      this.worldGroup.remove(child);
      if ((child as THREE.Mesh).geometry) (child as THREE.Mesh).geometry.dispose();
    }
    this.playedLine = null;
    this.unplayedLine = null;
  }

  private rebuildSceneEnvironment(): void {
    if (!this.data) return;
    const { center, span, groundY } = this.data;

    const gridSize = Math.max(4, Math.ceil((span * 1.8) / 2) * 2);
    const cellStep = gridSize <= 10 ? 0.5 : gridSize <= 30 ? 1 : gridSize <= 80 ? 2 : 5;
    const divisions = Math.min(80, Math.max(8, Math.round(gridSize / cellStep)));
    const grid = new THREE.GridHelper(gridSize, divisions, 0x343b47, 0x1b2028);
    grid.position.set(center.x, groundY, center.z);
    this.worldGroup.add(grid);

    const northLen = Math.max(0.35, Math.min(4.0, span * 0.12));
    const northArrow = new THREE.ArrowHelper(
      new THREE.Vector3(0, 0, -1),
      new THREE.Vector3(center.x, groundY + 0.005, center.z),
      northLen,
      0xef4444,
      northLen * 0.25,
      northLen * 0.12,
    );
    this.worldGroup.add(northArrow);
  }

  private getArmStateAt(t: number): 0 | 1 | 2 {
    if (!this.data) return 0;
    const segs = this.data.armSegments;
    for (let i = 0; i < segs.length; i++) {
      if (t >= segs[i].startT && t <= segs[i].endT) return segs[i].state;
    }
    return 0;
  }

  private rebuildPlayRangeAndTrack(resetCursor: boolean): void {
    if (!this.data) return;
    if (this.playedLine) {
      this.worldGroup.remove(this.playedLine);
      this.playedLine.geometry.dispose();
      this.playedLine = null;
    }
    if (this.unplayedLine) {
      this.worldGroup.remove(this.unplayedLine);
      this.unplayedLine.geometry.dispose();
      this.unplayedLine = null;
    }

    this.playStartT = this.prefs.armedOnly ? this.data.firstArmT : 0;
    this.playEndT = this.data.durSec;
    if (resetCursor || this.currentT < this.playStartT || this.currentT > this.playEndT) {
      this.currentT = this.playStartT;
    }

    const { times, px, py, pz } = this.data;
    const startIdx = Math.max(0, Math.min(times.length - 1, lowerBound(times, this.playStartT)));
    const count = Math.max(0, times.length - startIdx);
    this.trajStartIdx = startIdx;
    this.trajCount = count;

    if (count > 1 && this.data.hasPosition) {
      const positions = new Float32Array(count * 3);
      const colors = new Float32Array(count * 3);
      const cArmed = new THREE.Color(0x38bdf8);
      const cKill = new THREE.Color(0xeab308);
      const cDisarmed = new THREE.Color(0x64748b);

      for (let i = 0; i < count; i++) {
        const src = startIdx + i;
        positions[i * 3] = px[src];
        positions[i * 3 + 1] = py[src];
        positions[i * 3 + 2] = pz[src];
        const st = this.getArmStateAt(times[src]);
        const c = st === 1 ? cArmed : st === 2 ? cKill : cDisarmed;
        colors[i * 3] = c.r;
        colors[i * 3 + 1] = c.g;
        colors[i * 3 + 2] = c.b;
      }

      const unGeo = new THREE.BufferGeometry();
      unGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      this.unplayedLine = new THREE.Line(
        unGeo,
        new THREE.LineBasicMaterial({ color: 0x3b4758, transparent: true, opacity: 0.35 }),
      );
      this.worldGroup.add(this.unplayedLine);

      const plGeo = new THREE.BufferGeometry();
      plGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      plGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      plGeo.setDrawRange(0, 1);
      this.playedLine = new THREE.Line(
        plGeo,
        new THREE.LineBasicMaterial({ vertexColors: true, linewidth: 2 }),
      );
      this.worldGroup.add(this.playedLine);
    }

    this.drawRibbon();
  }

  private samplePositionAt(t: number, outPos: THREE.Vector3): { idx: number; speed: number } {
    const d = this.data!;
    const times = d.times;
    if (times.length === 0) {
      outPos.set(0, 0, 0);
      return { idx: 0, speed: 0 };
    }
    const pos = lowerBound(times, t);
    if (pos <= 0) {
      outPos.set(d.px[0], d.py[0], d.pz[0]);
      return { idx: 0, speed: d.speed[0] || 0 };
    }
    if (pos >= times.length) {
      const last = times.length - 1;
      outPos.set(d.px[last], d.py[last], d.pz[last]);
      return { idx: last, speed: d.speed[last] || 0 };
    }
    const i0 = pos - 1;
    const i1 = pos;
    const dt = times[i1] - times[i0];
    const f = dt > 1e-6 ? Math.max(0, Math.min(1, (t - times[i0]) / dt)) : 0;
    outPos.set(
      d.px[i0] + (d.px[i1] - d.px[i0]) * f,
      d.py[i0] + (d.py[i1] - d.py[i0]) * f,
      d.pz[i0] + (d.pz[i1] - d.pz[i0]) * f,
    );
    const spd = (d.speed[i0] || 0) + ((d.speed[i1] || 0) - (d.speed[i0] || 0)) * f;
    return { idx: i0, speed: spd };
  }

  private sampleAttitudeAt(t: number, outQuat: THREE.Quaternion): { roll: number; pitch: number; yaw: number } {
    const d = this.data!;
    const times = d.attTimes;
    if (times.length === 0) {
      outQuat.identity();
      return { roll: 0, pitch: 0, yaw: 0 };
    }
    const pos = lowerBound(times, t);
    const setQ = (target: THREE.Quaternion, i: number) => {
      target.set(d.attQy[i], -d.attQz[i], -d.attQx[i], d.attQw[i]).normalize();
    };
    if (pos <= 0) {
      setQ(outQuat, 0);
      return { roll: d.attRoll[0], pitch: d.attPitch[0], yaw: d.attYaw[0] };
    }
    if (pos >= times.length) {
      const last = times.length - 1;
      setQ(outQuat, last);
      return { roll: d.attRoll[last], pitch: d.attPitch[last], yaw: d.attYaw[last] };
    }
    const i0 = pos - 1;
    const i1 = pos;
    const dt = times[i1] - times[i0];
    const f = dt > 1e-6 ? Math.max(0, Math.min(1, (t - times[i0]) / dt)) : 0;
    setQ(this.qA, i0);
    setQ(this.qB, i1);
    outQuat.copy(this.qA).slerp(this.qB, f);
    return {
      roll: d.attRoll[i0] + (d.attRoll[i1] - d.attRoll[i0]) * f,
      pitch: d.attPitch[i0] + (d.attPitch[i1] - d.attPitch[i0]) * f,
      yaw: d.attYaw[i0],
    };
  }

  private sampleMotorsAt(t: number, out: [number, number, number, number]): void {
    const d = this.data!;
    if (!d.hasMotors || d.motorTimes.length === 0) {
      out[0] = out[1] = out[2] = out[3] = 0;
      return;
    }
    const times = d.motorTimes;
    const pos = lowerBound(times, t);
    if (pos <= 0) {
      for (let m = 0; m < 4; m++) out[m] = d.motors[m][0];
      return;
    }
    if (pos >= times.length) {
      const last = times.length - 1;
      for (let m = 0; m < 4; m++) out[m] = d.motors[m][last];
      return;
    }
    const i0 = pos - 1;
    const i1 = pos;
    const dt = times[i1] - times[i0];
    const f = dt > 1e-6 ? Math.max(0, Math.min(1, (t - times[i0]) / dt)) : 0;
    for (let m = 0; m < 4; m++) {
      out[m] = d.motors[m][i0] + (d.motors[m][i1] - d.motors[m][i0]) * f;
    }
  }

  private updateRotorsVisual(): void {
    const maxArrowLen = 0.14;
    for (let i = 0; i < 4; i++) {
      const val = this.curMotors[i];
      const r = this.rotors[i];
      motorValueToColor(val, this.tmpColor);

      if (this.prefs.colorRotorDiscs) {
        r.discMat.color.copy(this.tmpColor);
        r.discMat.opacity = val < 0.02 ? 0.18 : 0.25 + val * 0.55;
        r.ringMat.color.copy(this.tmpColor);
        r.ringMat.opacity = val < 0.02 ? 0.45 : 0.7 + val * 0.3;
      } else {
        r.discMat.color.setHex(0x64748b);
        r.discMat.opacity = 0.22;
        r.ringMat.color.setHex(0x94a3b8);
        r.ringMat.opacity = 0.55;
      }

      if (this.prefs.showThrustArrows && val > 0.015) {
        r.arrowGroup.visible = true;
        const shaftLen = Math.max(0.008, val * maxArrowLen);
        r.shaftMesh.scale.set(1, shaftLen, 1);
        r.headMesh.position.y = shaftLen;
        r.arrowMat.color.copy(this.tmpColor);
      } else {
        r.arrowGroup.visible = false;
      }
    }
  }

  private updateMotorsHud(): void {
    if (!this.data || !this.data.hasMotors || !this.prefs.showMotors) {
      this.motorsHudEl.innerHTML = '';
      return;
    }

    const m = this.curMotors;
    this.motorsHudEl.innerHTML = [0, 1, 2, 3]
      .map((idx) => {
        const pct = Math.round(m[idx] * 100);
        const col = motorValueToCss(m[idx]);
        return `
          <div class="mbar-col" title="M${idx + 1}: ${pct}%">
            <div class="mbar-track">
              <div class="mbar-fill" style="height:${pct}%;background:${col}"></div>
            </div>
            <span class="mbar-lbl mono">M${idx + 1}</span>
          </div>
        `;
      })
      .join('');
  }

  private applyIncrementalFollow(yawDeg: number): void {
    if (this.prefs.followPos) {
      if (!this.followPosSynced) {
        this.lastFollowedPos.copy(this.posCur);
        this.followPosSynced = true;
      } else {
        this.tmpVec.copy(this.posCur).sub(this.lastFollowedPos);
        if (this.tmpVec.lengthSq() > 0) {
          this.camera.position.add(this.tmpVec);
          this.controls.target.add(this.tmpVec);
          this.lastFollowedPos.copy(this.posCur);
        }
      }
    }

    if (this.prefs.followYaw) {
      const yawRad = (yawDeg * Math.PI) / 180;
      if (!this.followYawSynced) {
        this.lastFollowedYawRad = yawRad;
        this.followYawSynced = true;
      } else {
        let dYaw = yawRad - this.lastFollowedYawRad;
        while (dYaw > Math.PI) dYaw -= Math.PI * 2;
        while (dYaw < -Math.PI) dYaw += Math.PI * 2;
        if (Math.abs(dYaw) > 1e-6) {
          const rotY = -dYaw;
          this.camera.position.sub(this.posCur).applyAxisAngle(this.upAxis, rotY).add(this.posCur);
          this.controls.target.sub(this.posCur).applyAxisAngle(this.upAxis, rotY).add(this.posCur);
          this.lastFollowedYawRad = yawRad;
        }
      }
    }
  }

  private renderOnce(): void {
    if (!this.data) {
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
      this.drawRibbon();
      return;
    }

    const { idx, speed } = this.samplePositionAt(this.currentT, this.posCur);
    const { roll, pitch, yaw } = this.sampleAttitudeAt(this.currentT, this.qCur);
    this.sampleMotorsAt(this.currentT, this.curMotors);

    const volt = this.data.hasVoltage ? sampleScalar(this.data.voltTimes, this.data.voltVals, this.currentT) : 0;
    const rcRoll = this.data.hasRc ? sampleScalar(this.data.rcTimes, this.data.rcRoll, this.currentT) : 0;
    const rcPitch = this.data.hasRc ? sampleScalar(this.data.rcTimes, this.data.rcPitch, this.currentT) : 0;
    const rcYaw = this.data.hasRc ? sampleScalar(this.data.rcTimes, this.data.rcYaw, this.currentT) : 0;
    const rcThr = this.data.hasRc
      ? sampleScalar(this.data.rcTimes, this.data.rcThrottle, this.currentT)
      : (this.curMotors[0] + this.curMotors[1] + this.curMotors[2] + this.curMotors[3]) * 0.25;

    this.droneMesh.position.copy(this.posCur);
    this.droneMesh.quaternion.copy(this.qCur);
    this.updateRotorsVisual();

    const dropAttr = this.dropLine.geometry.getAttribute('position') as THREE.BufferAttribute;
    dropAttr.setXYZ(0, this.posCur.x, this.posCur.y, this.posCur.z);
    dropAttr.setXYZ(1, this.posCur.x, this.data.groundY, this.posCur.z);
    dropAttr.needsUpdate = true;
    this.shadowDot.position.set(this.posCur.x, this.data.groundY + 0.004, this.posCur.z);

    if (this.playedLine && this.trajCount > 1) {
      const drawn = Math.max(1, Math.min(this.trajCount, idx - this.trajStartIdx + 1));
      this.playedLine.geometry.setDrawRange(0, drawn);
    }

    this.applyIncrementalFollow(yaw);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this.drawRibbon();

    this.timeReadoutEl.textContent = `${this.currentT.toFixed(2)}s / ${this.playEndT.toFixed(2)}s`;

    // FPV Goggles-style transparent OSD strip along top edge (no box panel)
    const armState = this.getArmStateAt(this.currentT);
    const armText = armState === 1 ? 'ARMED' : armState === 2 ? 'KILL' : 'DISARMED';
    const armCls = armState === 1 ? 'osd-ok' : armState === 2 ? 'osd-warn' : 'osd-dim';

    const items: string[] = [];
    items.push(`<span class="osd-item ${armCls}">${armText}</span>`);
    items.push(`<span class="osd-item">ALT <b>${this.posCur.y.toFixed(2)}m</b></span>`);
    items.push(`<span class="osd-item">SPD <b>${speed.toFixed(2)}m/s</b></span>`);
    if (this.prefs.showVoltage && this.data.hasVoltage) {
      items.push(`<span class="osd-item osd-volt">BAT <b>${volt.toFixed(2)}V</b></span>`);
    }
    if (this.prefs.showThrottle) {
      items.push(`<span class="osd-item osd-thr">THR <b>${Math.round(rcThr * 100)}%</b></span>`);
    }
    items.push(
      `<span class="osd-item osd-att">R <b>${roll.toFixed(1)}°</b> P <b>${pitch.toFixed(1)}°</b> Y <b>${yaw.toFixed(0)}°</b></span>`,
    );
    if (!this.data.hasPosition) {
      items.push(`<span class="osd-item osd-warn">无位置数据</span>`);
    }
    this.osdEl.innerHTML = items.join('');

    // Top-right 4 bare vertical motor bars
    this.updateMotorsHud();

    // Right side (below motors): Artificial Horizon Attitude Indicator
    if (this.prefs.showAttitudeIndicator) {
      this.attWrapEl.classList.remove('hidden');
      drawAttitudeIndicator(this.attCanvas, roll, pitch);
    } else {
      this.attWrapEl.classList.add('hidden');
    }

    // Bottom-center FPV Dual Stick Overlay
    if (this.prefs.showSticks) {
      this.sticksWrapEl.classList.remove('hidden');
      drawSticksOverlay(this.sticksCanvas, rcYaw, rcThr, rcRoll, rcPitch);
    } else {
      this.sticksWrapEl.classList.add('hidden');
    }
  }

  drawRibbon(): void {
    const canvas = this.ribbonCanvas;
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

    if (!this.data) return;
    const span = this.playEndT - this.playStartT;
    if (span <= 0) return;

    const playX = Math.max(0, Math.min(w, ((this.currentT - this.playStartT) / span) * w));

    const drawSegs = (clipX0: number, clipX1: number, dimmed: boolean) => {
      if (clipX1 <= clipX0) return;
      ctx.save();
      ctx.beginPath();
      ctx.rect(clipX0, 0, clipX1 - clipX0, h);
      ctx.clip();
      for (const seg of this.data!.armSegments) {
        if (seg.endT < this.playStartT || seg.startT > this.playEndT) continue;
        const x0 = Math.max(0, ((seg.startT - this.playStartT) / span) * w);
        const x1 = Math.min(w, ((seg.endT - this.playStartT) / span) * w);
        if (x1 <= x0) continue;
        if (seg.state === 1) {
          ctx.fillStyle = dimmed ? '#123c24' : '#22c55e';
        } else if (seg.state === 2) {
          ctx.fillStyle = dimmed ? '#4f3f0a' : '#eab308';
        } else {
          ctx.fillStyle = dimmed ? '#14171d' : '#2f3745';
        }
        ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
      }
      ctx.restore();
    };

    drawSegs(0, playX, false);
    drawSegs(playX, w, true);

    ctx.fillStyle = '#e6ebf2';
    ctx.fillRect(Math.max(0, Math.min(w - 2, playX - 1)), 0, 2, h);
  }

  private bindRibbonScrub(): void {
    const scrubAt = (clientX: number) => {
      if (!this.data) return;
      const rect = this.ribbonCanvas.getBoundingClientRect();
      if (rect.width <= 0) return;
      const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const t = this.playStartT + frac * (this.playEndT - this.playStartT);
      this.seekTo(t);
    };

    this.ribbonCanvas.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      scrubAt(e.clientX);
      const onMove = (me: MouseEvent) => scrubAt(me.clientX);
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  }

  private startLoop(): void {
    if (this.rafId !== null) return;
    this.lastFrameMs = performance.now();
    const tick = (now: number) => {
      if (!this.active) {
        this.rafId = null;
        return;
      }
      const dt = Math.min(0.1, Math.max(0, (now - this.lastFrameMs) / 1000));
      this.lastFrameMs = now;
      if (this.playing && this.data) {
        this.currentT += dt * this.prefs.speed;
        if (this.currentT >= this.playEndT) {
          this.currentT = this.playEndT;
          this.setPlaying(false);
        }
        this.onTimeChangeCb?.(this.currentT);
        this.renderOnce();
      } else {
        this.controls.update();
        this.renderer.render(this.scene, this.camera);
      }
      this.rafId = window.requestAnimationFrame(tick);
    };
    this.rafId = window.requestAnimationFrame(tick);
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  resize(): void {
    const w = this.host.clientWidth;
    const h = this.host.clientHeight;
    if (w <= 0 || h <= 0) return;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, true);
    this.renderOnce();
  }

  destroy(): void {
    this.stopLoop();
    window.removeEventListener('keydown', this.onKeyDownAlt);
    window.removeEventListener('keyup', this.onKeyUpAlt);
    this.controls.dispose();
    this.resizeObs.disconnect();
    this.clearWorld();
    this.renderer.dispose();
  }
}
