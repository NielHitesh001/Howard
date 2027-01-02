import { describe, expect, it, vi } from 'vitest';
import { playAckEarcon } from './awake';
import { buildIcosahedron, createStarkCore, renderStarkCore, stepStarkCoreWeights } from './starkCore';

describe('StarkCore holographic construct', () => {
  it('builds a valid 12-vertex, 30-edge unit icosahedron lattice', () => {
    const { verts, edges } = buildIcosahedron();
    expect(verts).toHaveLength(12);
    expect(edges).toHaveLength(30);
    for (const [x, y, z] of verts) {
      expect(Math.hypot(x, y, z)).toBeCloseTo(1, 5);
    }
  });

  it('transitions state weights smoothly across idle, listening, thinking, and speaking', () => {
    const core = createStarkCore(48);
    expect(core.particles).toHaveLength(48);

    for (let i = 0; i < 20; i++) stepStarkCoreWeights(core, 'listening', 0.6, 0.05);
    expect(core.wListen).toBeGreaterThan(0.9);
    expect(core.wThink).toBeLessThan(0.05);
    expect(core.smoothLevel).toBeGreaterThan(0.5);

    for (let i = 0; i < 20; i++) stepStarkCoreWeights(core, 'thinking', 0, 0.05);
    expect(core.wThink).toBeGreaterThan(0.9);
    expect(core.wListen).toBeLessThan(0.1);

    for (let i = 0; i < 20; i++) stepStarkCoreWeights(core, 'speaking', 0.8, 0.05);
    expect(core.wSpeak).toBeGreaterThan(0.9);
    expect(core.smoothLevel).toBeGreaterThan(0.7);
  });

  it('schedules <150ms non-blocking acknowledgment earcon and instant lock-on ring within <5ms (Task 6)', () => {
    const freqCalls: Array<[number, number]> = [];
    let stopAt = 0;
    const mockCtx = {
      state: 'running',
      currentTime: 10.0,
      destination: {},
      createOscillator: () => ({
        type: 'sine',
        frequency: { setValueAtTime: (hz: number, at: number) => freqCalls.push([hz, at]) },
        connect: vi.fn(),
        start: vi.fn(),
        stop: (at: number) => {
          stopAt = at;
        },
        disconnect: vi.fn(),
        onended: null,
      }),
      createGain: () => ({
        gain: {
          setValueAtTime: vi.fn(),
          exponentialRampToValueAtTime: vi.fn(),
        },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }),
    } as unknown as AudioContext;

    const t0 = performance.now();
    const toneMs = playAckEarcon(mockCtx);
    const dispatchMs = performance.now() - t0;

    expect(toneMs).toBe(95);
    expect(toneMs).toBeLessThan(150);
    expect(dispatchMs).toBeLessThan(5);
    expect(stopAt - 10.0).toBeLessThan(0.15);
    expect(freqCalls).toEqual([
      [528, 10.0],
      [704, 10.042],
    ]);

    // Verify StarkCore renders the bronze-gold ack lock-on ring immediately at ackAgeMs=12ms (<100ms)
    const strokes: string[] = [];
    const mockCanvas = {
      clearRect: vi.fn(),
      createRadialGradient: () => ({ addColorStop: vi.fn() }),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: function (this: { strokeStyle: string }) {
        strokes.push(String(this.strokeStyle));
      },
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
    } as unknown as CanvasRenderingContext2D;

    const core = createStarkCore(24);
    const r0 = performance.now();
    renderStarkCore(mockCanvas, core, 320, {
      tMs: 1000,
      phase: 'thinking',
      level: 0,
      accent: '#5ec8ff',
      gold: '#d4a24c',
      effort: 'normal',
      ackAgeMs: 12,
    });
    const renderMs = performance.now() - r0;
    expect(renderMs).toBeLessThan(25);
    // Gold lock-on ring rgba(212,162,76,...) drawn on very first frame after STT finalization
    expect(strokes.some((s) => s.startsWith('rgba(212,162,76,'))).toBe(true);
  });
});
