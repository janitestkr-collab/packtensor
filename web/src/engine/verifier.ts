import type {
  ContainerSpec,
  CrushViolation,
  InvariantStatus,
  OverlapViolation,
  RawBoxSpec,
  RawManifest,
  RawPlacement,
  RawVerificationResult,
  SupportEdge,
  SupportViolation,
  VerificationResult,
} from '../data/schema';

/**
 * Exact Python-TS Verifier Parity Engine — matches `subnet/packtensor/verifier.py`:
 *  1. Raw manifest validation: non-empty layout, schema keys, exact manifest ID match,
 *     no duplicates/unknown IDs, positive integer dims & allowed rotations, integer mm coords
 *  2. Exact container bounds (0 <= pos, pos + size <= container)
 *  3. Pairwise strict AABB non-overlap (> 0 mm)
 *  4. Gravity support >= 75% flush base contact (4 * support >= 3 * base, BigInt)
 *  5. Top-down exact BigInt rational force splitting & crush limit (max_load_kg === 0 rejects any >0 load)
 *  6. Exact integer moment CoG axle bounds: L 40–60% (±10%), W 35–65% (±15%)
 *  7. Canonical SHA-256 commit-reveal uniqueness
 */
export const MIN_SUPPORT_RATIO = 0.75;

const MAX_COORD_MM = 1_000_000;

interface Rational {
  num: bigint;
  den: bigint;
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function absBigInt(a: bigint): bigint {
  return a < 0n ? -a : a;
}

function makeRat(num: bigint, den: bigint): Rational {
  if (num === 0n) return { num: 0n, den: 1n };
  const g = gcdBigInt(num, den);
  return { num: num / g, den: den / g };
}

function addRat(a: Rational, b: Rational): Rational {
  if (a.num === 0n) return b;
  if (b.num === 0n) return a;
  return makeRat(a.num * b.den + b.num * a.den, a.den * b.den);
}

function mulRat(a: Rational, b: Rational): Rational {
  if (a.num === 0n || b.num === 0n) return { num: 0n, den: 1n };
  return makeRat(a.num * b.num, a.den * b.den);
}

function ratToNumber(r: Rational): number {
  if (r.num === 0n) return 0;
  return Number(r.num) / Number(r.den);
}

function isIntVector(v: unknown, minimum: number): v is [number, number, number] {
  if (!Array.isArray(v) || v.length !== 3) return false;
  for (let i = 0; i < 3; i++) {
    const x = v[i];
    if (typeof x !== 'number' || !Number.isInteger(x) || x < minimum || x > MAX_COORD_MM) {
      return false;
    }
  }
  return true;
}

function allowedOrientations(box: RawBoxSpec): Array<[number, number, number]> {
  const [a, b, c] = box.size;
  if (box.rotations === 2) {
    return a === b ? [[a, b, c]] : [[a, b, c], [b, a, c]];
  }
  if (box.rotations === 6) {
    const perms: Array<[number, number, number]> = [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ];
    const seen = new Set<string>();
    const out: Array<[number, number, number]> = [];
    for (const p of perms) {
      const k = `${p[0]},${p[1]},${p[2]}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push(p);
      }
    }
    return out;
  }
  throw new Error('Unsupported manifest rotations');
}

function matchesOrientation(box: RawBoxSpec, size: [number, number, number]): boolean {
  const allowed = allowedOrientations(box);
  for (const o of allowed) {
    if (o[0] === size[0] && o[1] === size[1] && o[2] === size[2]) {
      return true;
    }
  }
  return false;
}

function rejectRaw(
  kind: string,
  offendingIds: string[] = [],
  details: Partial<RawVerificationResult> = {},
): RawVerificationResult {
  return {
    valid: false,
    score: 0.0,
    violation_type: kind,
    offending_box_ids: offendingIds,
    overlap_cm3: null,
    support_pct: null,
    crush_ratio: null,
    ...details,
  };
}

interface InternalDiagnostics {
  raw: RawVerificationResult;
  ids: string[];
  positions: Array<[number, number, number]>;
  sizes: Array<[number, number, number]>;
  masses: number[];
  boundsViolationIds: string[];
  manifestViolationDetail: string | null;
  overlaps: OverlapViolation[];
  floating: SupportViolation[];
  crushes: CrushViolation[];
  supportEdges: SupportEdge[];
  loadAboveKg: Record<string, number>;
  supportRatioByBox: Record<string, number>;
  cogMmPython: [number, number, number];
  offsetPct: [number, number];
  cogInSafeZone: boolean;
  totalMassKg: number;
  packedVolMm3: number;
  strandedCount: number;
}

function evaluateInternal(
  manifest: RawManifest,
  layout: unknown,
): InternalDiagnostics {
  const boxes = new Map<string, RawBoxSpec>();
  for (const b of manifest.boxes) {
    if (boxes.has(b.id)) {
      throw new Error('Ambiguous inventory');
    }
    boxes.set(b.id, b);
  }

  const container = manifest.container;
  const emptyCog: [number, number, number] = [container[0] * 0.5, container[1] * 0.5, 0];

  const makeEarlyFail = (
    raw: RawVerificationResult,
    detail: string,
    boundsIds: string[] = [],
  ): InternalDiagnostics => ({
    raw,
    ids: [],
    positions: [],
    sizes: [],
    masses: [],
    boundsViolationIds: boundsIds,
    manifestViolationDetail: detail,
    overlaps: [],
    floating: [],
    crushes: [],
    supportEdges: [],
    loadAboveKg: {},
    supportRatioByBox: {},
    cogMmPython: emptyCog,
    offsetPct: [0, 0],
    cogInSafeZone: false,
    totalMassKg: 0,
    packedVolMm3: 0,
    strandedCount: manifest.boxes.length,
  });

  if (!Array.isArray(layout) || layout.length === 0 || layout.length > boxes.size) {
    return makeEarlyFail(
      rejectRaw('inventory'),
      !Array.isArray(layout) || layout.length === 0
        ? 'Empty or invalid layout'
        : `Layout count (${layout.length}) exceeds manifest (${boxes.size})`,
    );
  }

  const ids: string[] = [];
  const seen = new Set<string>();
  const positions: Array<[number, number, number]> = [];
  const sizes: Array<[number, number, number]> = [];
  const masses: number[] = [];

  for (const item of layout) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return makeEarlyFail(rejectRaw('schema'), 'Malformed placement entry (expected object)');
    }
    const keys = Object.keys(item as Record<string, unknown>);
    if (
      keys.length !== 3 ||
      !Object.prototype.hasOwnProperty.call(item, 'id') ||
      !Object.prototype.hasOwnProperty.call(item, 'pos') ||
      !Object.prototype.hasOwnProperty.call(item, 'size')
    ) {
      return makeEarlyFail(rejectRaw('schema'), 'Placement keys must be exactly {id, pos, size}');
    }

    const rec = item as Record<string, unknown>;
    const key = rec.id;
    const pos = rec.pos;
    const size = rec.size;

    if (typeof key !== 'string' || !boxes.has(key) || seen.has(key)) {
      const badId = typeof key === 'string' ? key : '?';
      return makeEarlyFail(
        rejectRaw('inventory', [badId]),
        typeof key !== 'string'
          ? 'Non-string box ID'
          : !boxes.has(key)
            ? `Unknown manifest box ID: ${badId}`
            : `Duplicate box ID in layout: ${badId}`,
        [badId],
      );
    }

    const box = boxes.get(key)!;
    if (!isIntVector(size, 1) || !matchesOrientation(box, size)) {
      return makeEarlyFail(
        rejectRaw('orientation', [key]),
        `Invalid size or disallowed rotation for ${key}`,
        [key],
      );
    }

    if (!isIntVector(pos, 0)) {
      return makeEarlyFail(
        rejectRaw('bounds', [key]),
        `Non-integer or negative coordinates for ${key}`,
        [key],
      );
    }

    seen.add(key);
    ids.push(key);
    positions.push(pos);
    sizes.push(size);
    masses.push(box.kg);
  }

  const n = ids.length;
  const hi: Array<[number, number, number]> = new Array(n);
  const boundsViolationIds: string[] = [];
  let packedVolMm3 = 0;
  let totalMassKg = 0;

  for (let i = 0; i < n; i++) {
    const p = positions[i];
    const s = sizes[i];
    const hx = p[0] + s[0];
    const hy = p[1] + s[1];
    const hz = p[2] + s[2];
    hi[i] = [hx, hy, hz];
    packedVolMm3 += s[0] * s[1] * s[2];
    totalMassKg += masses[i];

    if (hx > container[0] || hy > container[1] || hz > container[2]) {
      boundsViolationIds.push(ids[i]);
    }
  }

  // Exact CoG via BigInt integer moments (always computed from raw coordinates)
  let massBig = 0n;
  let m0 = 0n;
  let m1 = 0n;
  let m2 = 0n;
  for (let i = 0; i < n; i++) {
    const m = BigInt(masses[i]);
    massBig += m;
    m0 += m * BigInt(2 * positions[i][0] + sizes[i][0]);
    m1 += m * BigInt(2 * positions[i][1] + sizes[i][1]);
    m2 += m * BigInt(2 * positions[i][2] + sizes[i][2]);
  }

  const cogMmPython: [number, number, number] =
    massBig > 0n
      ? [
          Number(m0) / (2 * Number(massBig)),
          Number(m1) / (2 * Number(massBig)),
          Number(m2) / (2 * Number(massBig)),
        ]
      : emptyCog;

  const off0 = absBigInt(m0 - massBig * BigInt(container[0]));
  const off1 = absBigInt(m1 - massBig * BigInt(container[1]));
  const cogLFail = massBig > 0n && off0 * 100n > 10n * 2n * massBig * BigInt(container[0]);
  const cogWFail = massBig > 0n && off1 * 100n > 15n * 2n * massBig * BigInt(container[1]);
  const cogInSafeZone = massBig > 0n && !cogLFail && !cogWFail;
  const offsetPct: [number, number] =
    massBig > 0n
      ? [
          (50 * Number(off0)) / (Number(massBig) * container[0]),
          (50 * Number(off1)) / (Number(massBig) * container[1]),
        ]
      : [0, 0];

  const strandedCount = boxes.size - seen.size;

  // Step 4: Container bounds fail (exact Python order)
  if (boundsViolationIds.length > 0) {
    return {
      raw: rejectRaw('bounds', [boundsViolationIds[0]]),
      ids,
      positions,
      sizes,
      masses,
      boundsViolationIds,
      manifestViolationDetail: `${boundsViolationIds.length} box(es) exceed container walls`,
      overlaps: [],
      floating: [],
      crushes: [],
      supportEdges: [],
      loadAboveKg: {},
      supportRatioByBox: {},
      cogMmPython,
      offsetPct,
      cogInSafeZone,
      totalMassKg,
      packedVolMm3,
      strandedCount,
    };
  }

  // Step 5: Pairwise AABB overlap (strictly > 0 mm)
  const overlaps: OverlapViolation[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const xLo = Math.max(positions[i][0], positions[j][0]);
      const xHi = Math.min(hi[i][0], hi[j][0]);
      const ox = xHi - xLo;
      if (ox <= 0) continue;

      const yLo = Math.max(positions[i][1], positions[j][1]);
      const yHi = Math.min(hi[i][1], hi[j][1]);
      const oy = yHi - yLo;
      if (oy <= 0) continue;

      const zLo = Math.max(positions[i][2], positions[j][2]);
      const zHi = Math.min(hi[i][2], hi[j][2]);
      const oz = zHi - zLo;
      if (oz <= 0) continue;

      const volBig = BigInt(ox) * BigInt(oy) * BigInt(oz);
      const volNum = Number(volBig);
      // Note Three.js Y-up mapping for 3D overlay box: ix=X, iy=Z(height), iz=Y(width)
      overlaps.push({
        boxA: ids[i],
        boxB: ids[j],
        ix: xLo,
        iy: zLo,
        iz: yLo,
        ilx: ox,
        ily: oz,
        ilz: oy,
        overlapVolumeMm3: volNum,
        overlapCm3: volNum / 1000,
      });
    }
  }

  if (overlaps.length > 0) {
    const first = overlaps[0];
    return {
      raw: rejectRaw('overlap', [first.boxA, first.boxB], {
        overlap_cm3: first.overlapCm3,
      }),
      ids,
      positions,
      sizes,
      masses,
      boundsViolationIds,
      manifestViolationDetail: null,
      overlaps,
      floating: [],
      crushes: [],
      supportEdges: [],
      loadAboveKg: {},
      supportRatioByBox: {},
      cogMmPython,
      offsetPct,
      cogInSafeZone,
      totalMassKg,
      packedVolMm3,
      strandedCount,
    };
  }

  // Step 6: Gravity support >= 75% flush contact (exact BigInt: 4 * support < 3 * base)
  const isFloor: boolean[] = new Array(n);
  const baseArea: bigint[] = new Array(n);
  const supportArea: bigint[] = new Array(n);
  const supportersByIdx: Array<Array<{ lowerIdx: number; area: bigint }>> = new Array(n);
  const floating: SupportViolation[] = [];
  const supportRatioByBox: Record<string, number> = {};
  const supportPctRecord: Record<string, number> = {};

  for (let i = 0; i < n; i++) {
    const base = BigInt(sizes[i][0]) * BigInt(sizes[i][1]);
    baseArea[i] = base;
    isFloor[i] = positions[i][2] === 0;
    const sups: Array<{ lowerIdx: number; area: bigint }> = [];
    supportersByIdx[i] = sups;

    if (isFloor[i]) {
      supportArea[i] = base;
      supportRatioByBox[ids[i]] = 1;
      supportPctRecord[ids[i]] = 100;
      continue;
    }

    let supSum = 0n;
    let nearestGap = positions[i][2];
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const ox = Math.min(hi[i][0], hi[j][0]) - Math.max(positions[i][0], positions[j][0]);
      if (ox <= 0) continue;
      const oy = Math.min(hi[i][1], hi[j][1]) - Math.max(positions[i][1], positions[j][1]);
      if (oy <= 0) continue;

      const gap = positions[i][2] - hi[j][2];
      if (gap >= 0 && gap < nearestGap) {
        nearestGap = gap;
      }
      if (gap === 0) {
        const a = BigInt(ox) * BigInt(oy);
        supSum += a;
        sups.push({ lowerIdx: j, area: a });
      }
    }

    supportArea[i] = supSum;
    const pct = (100 * Number(supSum)) / Number(base);
    supportPctRecord[ids[i]] = pct;
    supportRatioByBox[ids[i]] = Number(supSum) / Number(base);

    if (4n * supSum < 3n * base) {
      floating.push({
        boxId: ids[i],
        supportRatio: Number(supSum) / Number(base),
        gapMm: Math.max(0, nearestGap),
      });
    }
  }

  if (floating.length > 0) {
    const first = floating[0];
    return {
      raw: rejectRaw('floating_gravity', [first.boxId], {
        support_pct: supportPctRecord[first.boxId],
      }),
      ids,
      positions,
      sizes,
      masses,
      boundsViolationIds,
      manifestViolationDetail: null,
      overlaps,
      floating,
      crushes: [],
      supportEdges: [],
      loadAboveKg: {},
      supportRatioByBox,
      cogMmPython,
      offsetPct,
      cogInSafeZone,
      totalMassKg,
      packedVolMm3,
      strandedCount,
    };
  }

  // Step 7: Top-down exact BigInt rational load transfer + floor cumulative DAG + crush check
  const order = Array.from({ length: n }, (_, i) => i).sort(
    (a, b) => positions[b][2] - positions[a][2],
  );
  const loads: Rational[] = Array.from({ length: n }, () => ({ num: 0n, den: 1n }));
  const supportEdges: SupportEdge[] = [];
  const crushersByIdx: Array<Set<string>> = Array.from({ length: n }, () => new Set<string>());
  const crushes: CrushViolation[] = [];
  let firstCrushRaw: RawVerificationResult | null = null;

  for (const i of order) {
    const box = boxes.get(ids[i])!;
    const limit = BigInt(box.max_load_kg);
    const appliedRat = loads[i];
    const appliedNum = ratToNumber(appliedRat);

    // Exact BigInt rational comparison: applied > limit (0 tolerance; limit=0 rejects any >0 load)
    if (appliedRat.num > limit * appliedRat.den) {
      const crushRatio =
        limit > 0n
          ? ratToNumber(mulRat(appliedRat, { num: 1n, den: limit }))
          : null;

      crushes.push({
        crushedBoxId: ids[i],
        crusherBoxIds: Array.from(crushersByIdx[i]),
        appliedLoadKg: appliedNum,
        maxLoadKg: box.max_load_kg,
        crushRatio,
      });

      if (!firstCrushRaw) {
        firstCrushRaw = rejectRaw('crush_fragile', [ids[i]], {
          load_kg: appliedNum,
          max_load_kg: box.max_load_kg,
          crush_ratio: crushRatio,
        });
      }
    }

    const force = addRat(appliedRat, { num: BigInt(masses[i]), den: 1n });
    const forceNum = ratToNumber(force);

    if (isFloor[i]) {
      // Cumulative own_kg + received_load_kg transmitted into container floor!
      supportEdges.push({
        upperId: ids[i],
        lowerId: 'FLOOR',
        contactAreaRatio: 1,
        transferredKg: forceNum,
      });
    } else {
      const supTotal = supportArea[i];
      for (const s of supportersByIdx[i]) {
        const transferred =
          s.area === supTotal ? force : mulRat(force, { num: s.area, den: supTotal });
        loads[s.lowerIdx] = addRat(loads[s.lowerIdx], transferred);
        crushersByIdx[s.lowerIdx].add(ids[i]);
        supportEdges.push({
          upperId: ids[i],
          lowerId: ids[s.lowerIdx],
          contactAreaRatio: Number(s.area) / Number(baseArea[i]),
          transferredKg: ratToNumber(transferred),
        });
      }
    }
  }

  const loadAboveKg: Record<string, number> = {};
  for (let i = 0; i < n; i++) {
    loadAboveKg[ids[i]] = ratToNumber(loads[i]);
  }

  if (firstCrushRaw) {
    return {
      raw: firstCrushRaw,
      ids,
      positions,
      sizes,
      masses,
      boundsViolationIds,
      manifestViolationDetail: null,
      overlaps,
      floating,
      crushes,
      supportEdges,
      loadAboveKg,
      supportRatioByBox,
      cogMmPython,
      offsetPct,
      cogInSafeZone,
      totalMassKg,
      packedVolMm3,
      strandedCount,
    };
  }

  // Step 8: CoG axle balance check (exact Python bounds L 40–60%, W 35–65%)
  if (!cogInSafeZone) {
    return {
      raw: rejectRaw('axle_balance', [...ids], { cog_mm: cogMmPython }),
      ids,
      positions,
      sizes,
      masses,
      boundsViolationIds,
      manifestViolationDetail: null,
      overlaps,
      floating,
      crushes,
      supportEdges,
      loadAboveKg,
      supportRatioByBox,
      cogMmPython,
      offsetPct,
      cogInSafeZone,
      totalMassKg,
      packedVolMm3,
      strandedCount,
    };
  }

  // Step 9: Valid!
  const containerVol = container[0] * container[1] * container[2];
  const fill = packedVolMm3 / containerVol;
  const stranded = manifest.boxes
    .map((b) => b.id)
    .filter((id) => !seen.has(id))
    .sort();

  const rawValid: RawVerificationResult = {
    valid: true,
    score: fill,
    violation_type: null,
    offending_box_ids: [],
    overlap_cm3: null,
    support_pct: supportPctRecord,
    crush_ratio: null,
    utilization: fill,
    volume_mm3: packedVolMm3,
    cog_mm: cogMmPython,
    offset_pct: offsetPct,
    load_kg: loadAboveKg,
    stranded,
  };

  return {
    raw: rawValid,
    ids,
    positions,
    sizes,
    masses,
    boundsViolationIds,
    manifestViolationDetail: null,
    overlaps,
    floating,
    crushes,
    supportEdges,
    loadAboveKg,
    supportRatioByBox,
    cogMmPython,
    offsetPct,
    cogInSafeZone,
    totalMassKg,
    packedVolMm3,
    strandedCount,
  };
}

/**
 * Direct Python-parity entrypoint matching `subnet/packtensor/verifier.py::verify(manifest, layout)`.
 */
export function verifyRawLayout(
  manifest: RawManifest,
  layout: unknown,
): RawVerificationResult {
  return evaluateInternal(manifest, layout).raw;
}

export interface VerifyOptions {
  ssotScore?: number;
  yumaWeight?: number;
  ssotVerifyMs?: number;
  cloneOfUid?: string | null;
  forcedOffendingIds?: string[];
}

export function formatLoadKg(kg: number): string {
  if (kg === 0) return '0';
  if (kg > 0 && kg < 0.01) return kg.toExponential(2);
  if (Number.isInteger(kg)) return String(kg);
  return kg < 10 ? kg.toFixed(2) : String(Math.round(kg));
}

export function formatCrushRatio(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return 'N/A (0 kg max)';
  return `${ratio.toFixed(2)}×`;
}

/**
 * Full UI verification wrapper backed strictly by `evaluateInternal` (zero divergence
 * from Python `verify()`, never overwrites computed CoG with rounded JSON, never
 * reports VERIFIED or 6/6 when any invariant fails).
 */
export function verifyPacking(
  container: ContainerSpec,
  manifest: RawManifest,
  rawLayout: RawPlacement[],
  options: VerifyOptions = {},
): VerificationResult {
  const t0 = performance.now();
  const diag = evaluateInternal(manifest, rawLayout);
  const raw = diag.raw;

  const cloneOfUid = options.cloneOfUid ?? null;
  const uniquenessPassed = !cloneOfUid;

  const manifestBoundsPassed =
    raw.violation_type !== 'inventory' &&
    raw.violation_type !== 'schema' &&
    raw.violation_type !== 'orientation' &&
    raw.violation_type !== 'bounds' &&
    diag.boundsViolationIds.length === 0;

  const overlapPassed = raw.violation_type !== 'overlap' && diag.overlaps.length === 0;
  const supportPassed = raw.violation_type !== 'floating_gravity' && diag.floating.length === 0;
  const crushPassed = raw.violation_type !== 'crush_fragile' && diag.crushes.length === 0;
  const cogPassed = raw.violation_type !== 'axle_balance' && diag.cogInSafeZone;

  const rx = diag.cogMmPython[0] / container.lengthMm;
  const rz = diag.cogMmPython[1] / container.widthMm;

  const invariants: InvariantStatus[] = [
    {
      key: 'bounds',
      label: 'Bounds/ID',
      passed: manifestBoundsPassed,
      detail: manifestBoundsPassed
        ? `Exact manifest IDs, integer mm & rotations inside ${container.lengthMm.toLocaleString()}×${container.widthMm.toLocaleString()}×${container.heightMm.toLocaleString()} mm`
        : diag.manifestViolationDetail ?? `Manifest or bounds violation (${raw.violation_type})`,
    },
    {
      key: 'overlap',
      label: 'No-Overlap',
      passed: overlapPassed,
      detail: overlapPassed
        ? '0 pairwise AABB collisions (exact integer mm)'
        : `${diag.overlaps.length} collision (${diag.overlaps[0].overlapCm3.toLocaleString()} cm³ intersect)`,
    },
    {
      key: 'support',
      label: 'Support ≥75%',
      passed: supportPassed,
      detail: supportPassed
        ? 'All elevated boxes ≥75% flush supported'
        : `${diag.floating.length} floating box (+${diag.floating[0].gapMm} mm air gap, ${Math.round(diag.floating[0].supportRatio * 100)}% support)`,
    },
    {
      key: 'crush',
      label: 'Crush Limit',
      passed: crushPassed,
      detail: crushPassed
        ? 'Exact rational load DAG within crate ratings'
        : `${formatLoadKg(diag.crushes[0].appliedLoadKg)} kg on ${diag.crushes[0].maxLoadKg} kg max (${formatCrushRatio(diag.crushes[0].crushRatio)})`,
    },
    {
      key: 'cog',
      label: 'CoG Axle',
      passed: cogPassed,
      detail: cogPassed
        ? `(${(rx * 100).toFixed(1)}% L [40–60%], ${(rz * 100).toFixed(1)}% W [35–65%]) · Δ${diag.offsetPct[0].toFixed(2)}% L`
        : `Off-balance (${(rx * 100).toFixed(1)}% L [40–60%], ${(rz * 100).toFixed(1)}% W [35–65%])`,
    },
    {
      key: 'uniqueness',
      label: 'Unique Hash',
      passed: uniquenessPassed,
      detail: uniquenessPassed
        ? 'Unique canonical SHA-256 layout in local epoch'
        : `Clone replay rejected — duplicate SHA-256 of Miner ${cloneOfUid}`,
    },
  ];

  // Single authoritative pass predicate: strictly requires raw Python parity AND uniqueness
  const passed = raw.valid && uniquenessPassed;
  const passedInvariantCount = invariants.filter((inv) => inv.passed).length;

  const containerVol = container.lengthMm * container.widthMm * container.heightMm;
  const fillRatio = containerVol > 0 ? Math.min(1, diag.packedVolMm3 / containerVol) : 0;
  const trucksRequired = diag.strandedCount === 0 ? 1 : 2;

  // Offending box IDs for 3D crimson highlight
  const offendingSet = new Set<string>(options.forcedOffendingIds ?? []);
  for (const id of raw.offending_box_ids) offendingSet.add(id);
  for (const id of diag.boundsViolationIds) offendingSet.add(id);
  for (const o of diag.overlaps) {
    offendingSet.add(o.boxA);
    offendingSet.add(o.boxB);
  }
  for (const f of diag.floating) offendingSet.add(f.boxId);
  for (const c of diag.crushes) {
    offendingSet.add(c.crushedBoxId);
    for (const cid of c.crusherBoxIds) offendingSet.add(cid);
  }

  const clientVerifyMs = Number(Math.max(0.05, performance.now() - t0).toFixed(2));
  const verifyTimeMs =
    typeof options.ssotVerifyMs === 'number'
      ? Number(options.ssotVerifyMs.toFixed(2))
      : clientVerifyMs;

  return {
    passed,
    verdict: passed ? 'VERIFIED' : 'SLASHED',
    violationType: passed ? null : raw.violation_type ?? 'clone_replay',
    passedInvariantCount,
    totalInvariantCount: invariants.length,
    score: passed ? (options.ssotScore ?? raw.score) : 0,
    yumaWeight: passed ? (options.yumaWeight ?? 0) : 0,
    verifyTimeMs,
    clientVerifyMs,
    fillRatio,
    packedCount: diag.ids.length,
    strandedCount: diag.strandedCount,
    trucksRequired,
    totalMassKg: Math.round(diag.totalMassKg),
    // Convert Python Z-up [X=length, Y=width, Z=height] -> Three.js Y-up {x=L, y=H, z=W}
    // Always uses raw computed moment CoG (never rounded SSOT override)
    cogMm: {
      x: diag.cogMmPython[0],
      y: diag.cogMmPython[2],
      z: diag.cogMmPython[1],
    },
    offsetPct: diag.offsetPct,
    cogInSafeZone: diag.cogInSafeZone,
    invariants,
    overlaps: diag.overlaps,
    floating: diag.floating,
    crushes: diag.crushes,
    boundsViolationIds: diag.boundsViolationIds,
    cloneOfUid,
    offendingBoxIds: Array.from(offendingSet),
    supportEdges: diag.supportEdges,
    loadAboveKg: diag.loadAboveKg,
    supportRatioByBox: diag.supportRatioByBox,
  };
}
