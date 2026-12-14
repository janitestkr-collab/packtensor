import { ChainSnapshot } from '../data/schema';

export interface FinneyLiveState {
  status: 'connecting' | 'live' | 'offline';
  blockNumber: number | null;
  parentHash: string | null;
  snapshotBlockHash: string | null;
  endpoint: string;
  lastUpdatedIso: string | null;
}

interface RpcHeaderResponse {
  result?: {
    number?: string;
    parentHash?: string;
  };
}

/**
 * Fetches only the live head block header from Bittensor test.finney JSON-RPC.
 * Kept strictly separate from the Local Replay Proof: never marks connecting or
 * offline states as verified, and cleanly handles nullable block hashes.
 */
export async function fetchFinneyHead(
  snapshot: ChainSnapshot,
  signal?: AbortSignal,
): Promise<FinneyLiveState> {
  if (!snapshot.endpoint) {
    return {
      status: 'offline',
      blockNumber: null,
      parentHash: null,
      snapshotBlockHash: snapshot.blockHash,
      endpoint: snapshot.endpoint,
      lastUpdatedIso: null,
    };
  }

  try {
    const res = await fetch(snapshot.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'chain_getHeader',
        params: [],
      }),
      signal,
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const json = (await res.json()) as RpcHeaderResponse;
    const hexNum = json.result?.number;
    const parsed = hexNum ? Number.parseInt(hexNum, 16) : Number.NaN;

    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error('Malformed chain_getHeader response');
    }

    return {
      status: 'live',
      blockNumber: parsed,
      parentHash: json.result?.parentHash ?? null,
      snapshotBlockHash: snapshot.blockHash,
      endpoint: snapshot.endpoint,
      lastUpdatedIso: new Date().toISOString(),
    };
  } catch {
    return {
      status: 'offline',
      blockNumber: null,
      parentHash: null,
      snapshotBlockHash: snapshot.blockHash,
      endpoint: snapshot.endpoint,
      lastUpdatedIso: null,
    };
  }
}

export function shortHash(hash: string | null | undefined, lead = 8, tail = 6): string {
  if (!hash) return 'Unavailable (offline)';
  if (hash.length <= lead + tail + 2) return hash;
  return `${hash.slice(0, lead)}…${hash.slice(-tail)}`;
}
