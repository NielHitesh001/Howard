/**
 * Howard Stark-style layered holographic construct core.
 *
 * Replaces the amorphous organic dust blob with an engineered optical instrument:
 * - Concentric 3D wireframe gimbal rings with vernier degree ticks & arc segments
 * - Faceted 3D icosahedron inner lattice + central optical kernel
 * - Thin tangential orbital particle trails
 *
 * Distinct state physics:
 * - idle: slow poised rotation + 4s breathing cycle, sparse orbital trails
 * - listening: rings tighten inward, higher orbital speed/density, live circular
 *   waveform ring outside the icosahedron driven by microphone input
 * - thinking: particles spiral inward toward the core (computing cue), faster
 *   counter-rotating inner lattice + subtle bronze-gold core kernel
 * - speaking: emissive pulse synced to voice amplitude, outer ring expands
 *   slightly with harmonic ring response + warm inner filament accent
 */

export type CorePhase = 'idle' | 'listening' | 'thinking' | 'speaking';

export interface StarkCoreFrame {
  /** Time in milliseconds (performance.now()) */
  tMs: number;
  /** Current voice loop phase */
  phase: CorePhase;
  /** Smoothed audio level (0..1) — mic level when listening, voice amp when speaking */
  level: number;
  /** Primary cyan/ice accent hex (e.g. '#5ec8ff') */
  accent: string;
  /** Secondary warm bronze-gold accent hex (e.g. '#d4a24c') */
  gold?: string;
  /** Brain effort stream level ('easy' | 'normal' | 'hard') */
  effort?: 'easy' | 'normal' | 'hard';
  /** Milliseconds elapsed since STT finalized an utterance (drives instant <100ms lock-on pulse) */
  ackAgeMs?: number;
}

type Vec3 = readonly [number, number, number];

interface TrailParticle {
  /** Base orbital angle (rad) */
  theta: number;
  /** Angular speed multiplier */
  speed: number;
  /** Normalized radius band (0..1) */
  band: number;
  /** Orbital plane tilt X (rad) */
  tiltX: number;
  /** Orbital plane tilt Y (rad) */
  tiltY: number;
  /** Inward spiral progress (0..1) used during thinking */
  inward: number;
  /** Brightness weight */
  alpha: number;
}

export interface StarkCoreState {
  verts: Vec3[];
  edges: readonly [number, number][];
  particles: TrailParticle[];
  lastMs: number;
  /** Smoothed state weights for seamless transitions */
  wListen: number;
  wThink: number;
  wSpeak: number;
  smoothLevel: number;
}

const TAU = Math.PI * 2;

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean;
  const n = Number.parseInt(full, 16);
  if (Number.isNaN(n)) return [94, 200, 255];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgba(rgb: [number, number, number], a: number): string {
  const clamped = Math.max(0, Math.min(1, a));
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${clamped.toFixed(3)})`;
}

/** Build unit icosahedron vertices and unique wireframe edges. */
export function buildIcosahedron(): { verts: Vec3[]; edges: [number, number][] } {
  const phi = (1 + Math.sqrt(5)) / 2;
  const raw: Vec3[] = [
    [-1, phi, 0],
    [1, phi, 0],
    [-1, -phi, 0],
    [1, -phi, 0],
    [0, -1, phi],
    [0, 1, phi],
    [0, -1, -phi],
    [0, 1, -phi],
    [phi, 0, -1],
    [phi, 0, 1],
    [-phi, 0, -1],
    [-phi, 0, 1],
  ];
  const verts: Vec3[] = raw.map(([x, y, z]) => {
    const len = Math.hypot(x, y, z);
    return [x / len, y / len, z / len] as const;
  });

  const edges: [number, number][] = [];
  for (let i = 0; i < verts.length; i++) {
    for (let j = i + 1; j < verts.length; j++) {
      const dx = verts[i][0] - verts[j][0];
      const dy = verts[i][1] - verts[j][1];
      const dz = verts[i][2] - verts[j][2];
      const d = Math.hypot(dx, dy, dz);
      // Unit icosahedron adjacent edge length is ~1.05146
      if (d > 0.95 && d < 1.15) {
        edges.push([i, j]);
      }
    }
  }
  return { verts, edges };
}

export function createStarkCore(particleCount = 84): StarkCoreState {
  const { verts, edges } = buildIcosahedron();
  const particles: TrailParticle[] = [];
  // Deterministic golden-angle distribution so trails look balanced, never clumpy
  for (let i = 0; i < particleCount; i++) {
    const u = (i + 0.5) / particleCount;
    const golden = (i * 2.399963229728653) % TAU;
    particles.push({
      theta: golden,
      speed: (0.45 + (i % 7) * 0.11) * (i % 2 === 0 ? 1 : -1),
      band: u,
      tiltX: ((i % 5) - 2) * 0.26,
      tiltY: (((i * 3) % 5) - 2) * 0.22,
      inward: u,
      alpha: 0.35 + (i % 4) * 0.16,
    });
  }
  return {
    verts,
    edges,
    particles,
    lastMs: 0,
    wListen: 0,
    wThink: 0,
    wSpeak: 0,
    smoothLevel: 0,
  };
}

function rot3D(x: number, y: number, z: number, rx: number, ry: number, rz: number): Vec3 {
  // Rotate around X
  const cy1 = y * Math.cos(rx) - z * Math.sin(rx);
  const cz1 = y * Math.sin(rx) + z * Math.cos(rx);
  // Rotate around Y
  const cx2 = x * Math.cos(ry) + cz1 * Math.sin(ry);
  const cz2 = -x * Math.sin(ry) + cz1 * Math.cos(ry);
  // Rotate around Z
  const cx3 = cx2 * Math.cos(rz) - cy1 * Math.sin(rz);
  const cy3 = cx2 * Math.sin(rz) + cy1 * Math.cos(rz);
  return [cx3, cy3, cz2];
}

function project(p: Vec3, cx: number, cy: number, scale: number): [number, number, number] {
  const fov = 3.6;
  const persp = fov / (fov - p[2] * 0.75);
  return [cx + p[0] * scale * persp, cy + p[1] * scale * persp, p[2]];
}

/** Draw a tilted 3D wireframe arc/ring on the 2D context. */
function drawTiltedRing(
  g: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  rx: number,
  ry: number,
  rz: number,
  startAngle: number,
  endAngle: number,
  steps = 64,
): void {
  g.beginPath();
  for (let i = 0; i <= steps; i++) {
    const a = startAngle + ((endAngle - startAngle) * i) / steps;
    const p = rot3D(Math.cos(a), Math.sin(a), 0, rx, ry, rz);
    const [sx, sy] = project(p, cx, cy, radius);
    if (i === 0) g.moveTo(sx, sy);
    else g.lineTo(sx, sy);
  }
  g.stroke();
}

/** Step smoothed state weights (exposed for deterministic unit tests). */
export function stepStarkCoreWeights(
  state: StarkCoreState,
  phase: CorePhase,
  level: number,
  dtSec: number,
): void {
  const k = 1 - Math.exp(-Math.max(0.001, Math.min(0.1, dtSec)) * 7.5);
  state.wListen += ((phase === 'listening' ? 1 : 0) - state.wListen) * k;
  state.wThink += ((phase === 'thinking' ? 1 : 0) - state.wThink) * k;
  state.wSpeak += ((phase === 'speaking' ? 1 : 0) - state.wSpeak) * k;
  state.smoothLevel += (Math.max(0, Math.min(1, level)) - state.smoothLevel) * (1 - Math.exp(-dtSec * 14));
}

export function renderStarkCore(
  g: CanvasRenderingContext2D,
  state: StarkCoreState,
  size: number,
  frame: StarkCoreFrame,
): void {
  if (size <= 0) return;
  const t = frame.tMs / 1000;
  const dt = state.lastMs ? Math.min(0.08, Math.max(0.001, (frame.tMs - state.lastMs) / 1000)) : 0.016;
  state.lastMs = frame.tMs;

  stepStarkCoreWeights(state, frame.phase, frame.level, dt);

  const { wListen, wThink, wSpeak, smoothLevel } = state;
  const cyan = hexToRgb(frame.accent || '#5ec8ff');
  const ice: [number, number, number] = [
    Math.min(255, cyan[0] + 55),
    Math.min(255, cyan[1] + 35),
    255,
  ];
  const gold = hexToRgb(frame.gold || '#d4a24c');

  g.clearRect(0, 0, size, size);
  const cx = size / 2;
  const cy = size / 2;

  // 4-second calm breathing cycle in idle; tightens on listen; expands on speak
  const breathe = Math.sin((TAU * t) / 4.0);
  const baseR = size * 0.31;
  const ringScale =
    1.0 +
    0.018 * breathe * (1 - 0.6 * (wListen + wThink + wSpeak)) -
    0.085 * wListen -
    0.035 * wThink +
    (0.055 + 0.045 * smoothLevel) * wSpeak;

  const R = baseR * ringScale;

  // 1. Subtle radial optical core field (no heavy blob — clean instrument bloom)
  const activeWarmth = Math.max(wThink * 0.55, wSpeak * (0.35 + smoothLevel * 0.5));
  const coreGlowR = R * (0.58 + 0.14 * wSpeak * smoothLevel);
  const grad = g.createRadialGradient(cx, cy, 0, cx, cy, coreGlowR);
  const innerCol = activeWarmth > 0.08 ? gold : ice;
  grad.addColorStop(0, rgba(innerCol, 0.22 + 0.22 * wSpeak * smoothLevel + 0.08 * wThink));
  grad.addColorStop(0.36, rgba(cyan, 0.11 + 0.09 * (wListen + wSpeak)));
  grad.addColorStop(1, rgba(cyan, 0));
  g.fillStyle = grad;
  g.beginPath();
  g.arc(cx, cy, coreGlowR, 0, TAU);
  g.fill();

  // 2. Concentric 3D Gimbal Wireframe Rings
  const effortBoost = frame.effort === 'hard' ? 0.85 : frame.effort === 'normal' ? 0.4 : 0;
  const speedMult = 1 + 1.35 * wListen + (2.1 + effortBoost) * wThink + 0.75 * wSpeak;
  const gimbalA = t * 0.24 * speedMult;
  const gimbalB = -t * 0.19 * speedMult;
  const gimbalC = t * 0.31 * speedMult;

  // Instant utterance-finalized lock-on ring (0..260ms inward convergence pulse, Task 6)
  if (typeof frame.ackAgeMs === 'number' && frame.ackAgeMs >= 0 && frame.ackAgeMs <= 260) {
    const pAck = frame.ackAgeMs / 260;
    const ackR = R * (1.06 - 0.56 * pAck);
    g.lineWidth = 1.4;
    g.strokeStyle = rgba(gold, (1 - pAck) * 0.72);
    g.beginPath();
    g.arc(cx, cy, ackR, 0, TAU);
    g.stroke();
  }

  // Outer segmented arc-reactor ring with degree ticks
  g.lineWidth = 1.1;
  g.strokeStyle = rgba(cyan, 0.34 + 0.2 * (wListen + wSpeak));
  for (let seg = 0; seg < 4; seg++) {
    const a0 = seg * (Math.PI / 2) + 0.14 + gimbalA * 0.45;
    drawTiltedRing(g, cx, cy, R * 1.04, 0.22 * Math.sin(t * 0.3), 0.18 * Math.cos(t * 0.25), 0, a0, a0 + Math.PI / 2 - 0.28, 20);
  }

  // Vernier tick marks on outer planar ring
  const ticks = 36;
  g.lineWidth = 0.9;
  for (let i = 0; i < ticks; i++) {
    const a = (i / ticks) * TAU - gimbalA * 0.25;
    const major = i % 3 === 0;
    const r0 = R * (major ? 0.96 : 0.985);
    const r1 = R * 1.02;
    g.strokeStyle = rgba(major ? ice : cyan, major ? 0.42 : 0.18);
    g.beginPath();
    g.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
    g.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
    g.stroke();
  }

  // Middle inclined gimbal ring 1
  g.lineWidth = 1.15;
  g.strokeStyle = rgba(ice, 0.42 + 0.22 * wListen);
  drawTiltedRing(g, cx, cy, R * 0.82, 0.68 + 0.15 * Math.sin(t * 0.4), gimbalA, 0.2, 0, TAU, 72);

  // Middle counter-inclined gimbal ring 2
  g.lineWidth = 1.0;
  g.strokeStyle = rgba(cyan, 0.32 + 0.24 * wThink);
  drawTiltedRing(g, cx, cy, R * 0.72, -0.58, gimbalB, -0.35, 0, TAU, 64);

  // Inner precision ring (warm gold tint only when thinking/speaking)
  g.lineWidth = 1.1;
  g.strokeStyle = activeWarmth > 0.15 ? rgba(gold, 0.38 * activeWarmth + 0.15) : rgba(cyan, 0.28);
  drawTiltedRing(g, cx, cy, R * 0.54, 0.35, -gimbalC * 0.9, gimbalA * 0.5, 0, TAU, 56);

  // 3. Listening Waveform Ring (appears smoothly right outside the icosahedron when listening/speaking)
  const waveWeight = Math.max(wListen, wSpeak * 0.65);
  if (waveWeight > 0.02) {
    const waveR = R * 0.46;
    const waveAmp = R * (0.018 + 0.085 * smoothLevel) * waveWeight;
    const samples = 96;
    g.lineWidth = 1.35;
    g.strokeStyle = rgba(ice, (0.5 + 0.4 * smoothLevel) * waveWeight);
    g.beginPath();
    for (let i = 0; i <= samples; i++) {
      const a = (i / samples) * TAU;
      const harmonic =
        Math.sin(a * 6 + t * 9) * 0.55 +
        Math.sin(a * 10 - t * 13) * 0.3 +
        Math.cos(a * 14 + t * 17) * 0.15;
      const rr = waveR + waveAmp * harmonic;
      const x = cx + Math.cos(a) * rr;
      const y = cy + Math.sin(a) * rr;
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.closePath();
    g.stroke();
  }

  // 4. Faceted 3D Icosahedron Core Construct
  const icoR = R * (0.31 + 0.015 * breathe + 0.05 * wSpeak * smoothLevel - 0.02 * wThink);
  const icoRx = t * (0.32 + 0.95 * wThink + 0.35 * wListen);
  const icoRy = t * (0.44 + 1.15 * wThink + 0.4 * wSpeak);
  const icoRz = t * 0.18;

  const projected = state.verts.map(([vx, vy, vz]) =>
    project(rot3D(vx, vy, vz, icoRx, icoRy, icoRz), cx, cy, icoR),
  );

  g.lineWidth = 1.05;
  for (const [i, j] of state.edges) {
    const a = projected[i];
    const b = projected[j];
    const depth = (a[2] + b[2]) * 0.5; // -1..1
    const depthAlpha = 0.16 + 0.48 * ((depth + 1) * 0.5);
    g.strokeStyle = rgba(
      activeWarmth > 0.25 && depth > 0.2 ? gold : ice,
      depthAlpha * (0.75 + 0.35 * (wListen + wThink + wSpeak)),
    );
    g.beginPath();
    g.moveTo(a[0], a[1]);
    g.lineTo(b[0], b[1]);
    g.stroke();
  }

  // Vertex nodes on front-facing icosahedron vertices
  for (const [px, py, pz] of projected) {
    if (pz < -0.15) continue;
    g.fillStyle = rgba(ice, 0.35 + 0.45 * pz);
    g.beginPath();
    g.arc(px, py, 1.4, 0, TAU);
    g.fill();
  }

  // Central focal kernel + crisp cross-reticle
  const kernelR = Math.max(2.5, R * (0.042 + 0.028 * wSpeak * smoothLevel + 0.008 * breathe));
  g.fillStyle = rgba(activeWarmth > 0.2 ? gold : [235, 250, 255], 0.88);
  g.beginPath();
  g.arc(cx, cy, kernelR, 0, TAU);
  g.fill();

  // 5. Thin Orbiting / Inward-Swirling Particle Trails
  // Idle: sparse (~40% visible); Listening/Speaking: dense & swift; Thinking: spirals inward toward core
  const activeCount = Math.round(
    state.particles.length * Math.min(1, 0.42 + 0.52 * wListen + 0.58 * wThink + 0.45 * wSpeak),
  );
  const trailArc = 0.14 + 0.12 * wListen + 0.16 * wThink + 0.1 * wSpeak * smoothLevel;

  for (let i = 0; i < activeCount; i++) {
    const pt = state.particles[i];
    pt.theta = (pt.theta + dt * pt.speed * (0.75 + 1.4 * wListen + 1.8 * wThink + 0.9 * wSpeak)) % TAU;
    if (wThink > 0.05) {
      pt.inward = (pt.inward + dt * (0.42 + 0.25 * Math.abs(pt.speed)) * wThink) % 1;
    }

    const orbitBandR = R * (0.58 + 0.44 * pt.band);
    // In thinking state, radius spirals smoothly from outer ring inward to the icosahedron core
    const spiralR = R * (1.02 - 0.74 * pt.inward);
    const curR = orbitBandR * (1 - wThink) + spiralR * wThink;
    const radialFade = wThink > 0.05 ? Math.sin(pt.inward * Math.PI) : 1;

    g.lineWidth = 1.05;
    const useWarm = activeWarmth > 0.25 && i % 5 === 0;
    g.strokeStyle = rgba(useWarm ? gold : ice, pt.alpha * radialFade * (0.65 + 0.35 * (wListen + wSpeak)));
    g.beginPath();
    const segs = 6;
    for (let s = 0; s <= segs; s++) {
      const frac = s / segs;
      const a = pt.theta - (1 - frac) * trailArc * Math.sign(pt.speed);
      const rStep = curR + (1 - frac) * (wThink * R * 0.055);
      const pos = rot3D(
        Math.cos(a),
        Math.sin(a),
        0,
        pt.tiltX + 0.15 * Math.sin(t * 0.35),
        pt.tiltY + 0.15 * Math.cos(t * 0.28),
        0,
      );
      const [sx, sy] = project(pos, cx, cy, rStep);
      if (s === 0) g.moveTo(sx, sy);
      else g.lineTo(sx, sy);
    }
    g.stroke();
  }
}
