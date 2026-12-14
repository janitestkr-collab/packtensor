import type { RawManifest, RawPlacement } from '../data/schema';

/**
 * Matches Python `json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False)`
 * so the browser can independently recompute commit & canonical geometry SHA-256 hashes.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Non-finite number not allowed in canonical JSON');
    }
    return JSON.stringify(value);
  }
  if (t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((v) => canonicalJson(v)).join(',') + ']';
  }
  if (t === 'object') {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    return (
      '{' +
      keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',') +
      '}'
    );
  }
  throw new Error(`Unsupported canonical JSON type: ${t}`);
}

export async function sha256Hex(payload: string): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Web Crypto subtle API unavailable');
  }
  const bytes = new TextEncoder().encode(payload);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function recomputeCommitHash(
  manifest: RawManifest,
  commitKey: string,
  layout: RawPlacement[],
  nonce: string,
): Promise<string> {
  const payload = canonicalJson(['commit-v1', manifest, commitKey, layout, nonce]);
  return sha256Hex(payload);
}

type AttrTuple =
  | [number, number, number, number, string, number, number, number]
  | [number, number, number, number, string, number, number, number, number, string, number];
type GeometryRow = [number, number, AttrTuple];

function compareTuples(a: unknown[], b: unknown[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const va = a[i];
    const vb = b[i];
    if (Array.isArray(va) && Array.isArray(vb)) {
      const cmp = compareTuples(va, vb);
      if (cmp !== 0) return cmp;
    } else if (typeof va === 'number' && typeof vb === 'number') {
      if (va !== vb) return va - vb;
    } else if (typeof va === 'string' && typeof vb === 'string') {
      if (va !== vb) return va < vb ? -1 : 1;
    }
  }
  return a.length - b.length;
}

export async function recomputeCanonicalGeometryHash(
  manifest: RawManifest,
  layout: RawPlacement[],
): Promise<string | null> {
  if (!layout.length) return null;
  const boxes = new Map(manifest.boxes.map((b) => [b.id, b]));
  let left = Infinity;
  let right = -Infinity;
  let front = Infinity;
  let back = -Infinity;

  for (const p of layout) {
    if (!boxes.has(p.id)) return null;
    left = Math.min(left, p.pos[0]);
    right = Math.max(right, p.pos[0] + p.size[0]);
    front = Math.min(front, p.pos[1]);
    back = Math.max(back, p.pos[1] + p.size[1]);
  }

  const variants: GeometryRow[][] = [[], [], [], []];
  for (const p of layout) {
    const [x, y, z] = p.pos;
    const [a, b, c] = p.size;
    const box = boxes.get(p.id)!;
    const hasExtended =
      box.material !== undefined ||
      box.stop_seq !== undefined ||
      box.lashing_capacity_daN !== undefined;
    const attrs: AttrTuple = hasExtended
      ? [
          z,
          a,
          b,
          c,
          box.item_class,
          box.kg,
          box.max_load_kg,
          box.rotations,
          box.stop_seq ?? 1,
          box.material ?? '',
          box.lashing_capacity_daN ?? -1,
        ]
      : [
          z,
          a,
          b,
          c,
          box.item_class,
          box.kg,
          box.max_load_kg,
          box.rotations,
        ];
    const u = x - left;
    const v = y - front;
    const r = right - x - a;
    const s = back - y - b;
    variants[0].push([u, v, attrs]);
    variants[1].push([u, s, attrs]);
    variants[2].push([r, v, attrs]);
    variants[3].push([r, s, attrs]);
  }

  for (const variant of variants) {
    variant.sort((a, b) => compareTuples(a, b));
  }

  let best = variants[0];
  for (let i = 1; i < variants.length; i++) {
    if (compareTuples(variants[i], best) < 0) {
      best = variants[i];
    }
  }

  const rows = best.map(([x, y, attrs]) => [2 * x, 2 * y, ...attrs]);
  const payload = canonicalJson(['geometry-v1', manifest.seed, rows]);
  return sha256Hex(payload);
}
