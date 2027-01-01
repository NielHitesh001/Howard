import { describe, expect, it } from 'vitest';
import { buildIcosahedron, createStarkCore, stepStarkCoreWeights } from './starkCore';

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
});
