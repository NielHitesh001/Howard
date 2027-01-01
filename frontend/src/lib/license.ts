// Supporter key verification (disabled by default — upstream public key removed).
// Set PUBLIC_KEY to your own Ed25519 public key if you ever issue offline keys.
export const PUBLIC_KEY = '';
const STORE = 'howard.license';
const GRACE_MS = 3 * 864e5; // a few days to renew after the month ends

export type License = { who: string; exp: string };

const bytes = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export async function checkKey(key: string, now = Date.now(), pub = PUBLIC_KEY): Promise<License | null> {
  if (!pub) return null;
  const [tag, body, sig] = key.trim().split('.');
  if (tag !== 'PRO1' || !body || !sig) return null;
  try {
    const k = await crypto.subtle.importKey('raw', bytes(pub), { name: 'Ed25519' }, false, ['verify']);
    const ok = await crypto.subtle.verify('Ed25519', k, bytes(sig), new TextEncoder().encode(body));
    if (!ok) return null;
    const lic = JSON.parse(new TextDecoder().decode(bytes(body))) as License;
    return now <= Date.parse(lic.exp) + GRACE_MS ? lic : null;
  } catch {
    return null; // malformed key, or a WebView too old for Ed25519
  }
}

/** Ed25519 in WebCrypto needs Chrome/WebView 137+ (May 2025). */
export const keysSupported = () =>
  PUBLIC_KEY
    ? crypto.subtle.importKey('raw', bytes(PUBLIC_KEY), { name: 'Ed25519' }, false, ['verify']).then(
        () => true,
        () => false,
      )
    : Promise.resolve(false);

export const savedKey = () => localStorage.getItem(STORE) ?? '';
export const saveKey = (key: string) => localStorage.setItem(STORE, key.trim());
