import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

// Linux's window has no speechSynthesis (nor does Node): with the browser voice saved,
// every start crashed (#476).
it('opens with the browser voice saved where the browser has none', async () => {
  expect(typeof speechSynthesis).toBe('undefined');
  const saved: Record<string, string> = { 'howard.settings': JSON.stringify({ howard: 2, engine: 'browser' }), 'howard.toured': '1' };
  vi.stubGlobal('location', { search: '', protocol: 'http:', hostname: 'localhost', port: '', host: 'localhost', origin: 'http://localhost' });
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('localStorage', { getItem: (k: string) => saved[k] ?? null, setItem: () => undefined, removeItem: () => undefined });
  const { HowardPage } = await import('./HowardPage');
  const page = renderToStaticMarkup(<MemoryRouter><HowardPage /></MemoryRouter>);
  expect(page).toContain('<dd>Howard</dd>');
});
