/**
 * Local desktop history & HUD helper utilities.
 */
import { authHeaders } from './api';

export const isSynced = (): boolean => true;
export const hub = (): string => '';
export const hudListening = (mic: boolean): 0 | 1 => (mic ? 1 : 0);

export type HistoryEntry = { id: string; ts: number; role: 'user' | 'ultron'; text: string; from?: string };

async function postHistory(entries: HistoryEntry[], headers: Record<string, string>): Promise<boolean> {
  try {
    const r = await fetch('/v1/ultron/history', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ entries }),
    });
    return r.ok;
  } catch {
    return false;
  }
}

/** Store one exchange in local history. */
export async function logTurn(user: string, reply: string): Promise<void> {
  const ts = Date.now() / 1000;
  const from = 'mac';
  const id = () => `${from}-${crypto.randomUUID()}`;
  const entries: HistoryEntry[] = [
    { id: id(), ts, role: 'user', text: user, from },
    { id: id(), ts: ts + 0.001, role: 'ultron', text: reply, from },
  ];
  await postHistory(entries, authHeaders());
}

export async function fetchHistory(limit = 30): Promise<HistoryEntry[]> {
  try {
    const r = await fetch(`/v1/ultron/history?limit=${limit}`, { headers: authHeaders() });
    return r.ok ? (((await r.json()).entries as HistoryEntry[] | undefined) ?? []) : [];
  } catch {
    return [];
  }
}
