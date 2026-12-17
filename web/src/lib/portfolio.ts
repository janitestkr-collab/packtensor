/**
 * PackTensor portfolio-v1 Exact BigInt Browser Verifier
 *
 * Recomputes set-cover DP D(r,k), dual-grid lower bounds LB, exact rational Shapley
 * values phi(p), counterfactual removal Delta_i, round-half-to-even uint16 weights q,
 * and canonical ASCII SHA-256 digests entirely with BigInt (zero floating-point math).
 *
 * Verification scope separation:
 * - Browser verifies: manifest types, DP cover B(S), dual-grid bound witness, exact phi,
 *   counterfactual Delta_i, uint16 quantization q, and internal bundle SHA-256 digests.
 * - Python CLI verifies additionally: sr25519 request/reply signatures (REPLAY) and
 *   on-chain commit/reveal events + storage readback (ANCHORED).
 * Matching hashes within the same static bundle means "Local match" only.
 */

import type { RawBoxSpec, RawManifest, RawPlacement } from '../data/schema';

export type EvidenceTag = 'FIXTURE' | 'REPLAY' | 'ANCHORED';

export interface BigRational {
  num: bigint;
  den: bigint;
}

export interface GridPerBoxWitness {
  id: string;
  a: number;
  orientation: [number, number, number];
}

export interface LowerBoundWitness {
  feasible: boolean;
  infeasible_box_ids: string[];
  effective_container: [number, number, number];
  load_line_mm: number | null;
  max_payload_kg: number;
  lb: number | null;
  sources: string[];
  volume_bound: { lb: number; num: number; den: number } | null;
  weight_bound: { lb: number; num: number; den: number } | null;
  grid_bound: {
    lb: number;
    k: [number, number, number];
    num: number;
    den: number;
    per_box: GridPerBoxWitness[];
  } | null;
}

export interface OptimalityStatus {
  status: 'INFEASIBLE' | 'UNSOLVED' | 'PROVEN_MINIMUM' | 'BOUNDED_RANGE';
  proven_minimum: boolean;
  lb: number | null;
  u: number | null;
  gap: number | null;
  label: string;
}

export interface PortfolioTruckLayout {
  truck_index: number;
  pattern: number[];
  source: string;
  witness_digest: string;
  layout: RawPlacement[];
  box_ids: string[];
  volume_mm3: number;
  payload_kg: number;
}

export interface NovelPatternRecord {
  index: number;
  pattern: number[];
  uids: number[];
  witness_digest: string;
  phi: [number, number];
}

export interface CounterfactualCoverRecord {
  removed_uid: number;
  mask: number;
  trucks: number;
  delta: number;
  layouts: PortfolioTruckLayout[];
}

export interface PortfolioCaseData {
  slot_e: number;
  case_j: number;
  draw_digest: string;
  manifest: RawManifest;
  submissions: Record<string, RawPlacement[]>;
  comparable: boolean;
  scored: boolean;
  reason: string | null;
  baselines: Record<
    string,
    { ok: boolean; reason: string | null; bins: number | null; patterns: number[][] }
  >;
  types: string[];
  demand: number[];
  p0_count: number;
  p0_patterns: number[][];
  b: number | null;
  u: number | null;
  savings: number;
  bound: LowerBoundWitness;
  optimality: OptimalityStatus;
  v1: Record<
    string,
    {
      uid: number;
      valid: boolean;
      violation_type: string | null;
      v1_score_positive: boolean;
      layout_hash?: string | null;
      volume_mm3?: number | null;
      stranded_count?: number | null;
    }
  >;
  miner_patterns: Record<
    string,
    {
      uid: number;
      valid: boolean;
      pattern: number[] | null;
      witness_digest: string | null;
      in_p0: boolean;
      novel: boolean;
    }
  >;
  novel_patterns: NovelPatternRecord[];
  subset_costs: Record<string, number>;
  phi_by_uid: Record<string, [number, number]>;
  delta_by_uid: Record<string, number>;
  trucks_without_uid: Record<string, number | null>;
  baseline_trucks: PortfolioTruckLayout[];
  portfolio_trucks: PortfolioTruckLayout[];
  counterfactual_covers: Record<string, CounterfactualCoverRecord>;
  cooperative_multi_pattern: boolean;
  transcript?: Record<string, unknown> | null;
}

export interface PortfolioRoundDoc {
  evidence_tag: EvidenceTag;
  excluded_from_pilot?: boolean;
  excluded_from_chain_samples?: boolean;
  pilot_seed_index?: number;
  policy_hash: string;
  slot_e: number;
  prev_root: string;
  root: string;
  block: {
    height: number;
    finalized_hash: string;
    kind?: string;
    pilot_seed_index?: number;
  };
  roster: Array<{ uid: number; role: string; label?: string; address: string }>;
  ordered_case_digests: string[];
  scores_by_uid: Record<string, [number, number]>;
  q: { uids: number[]; weights: number[] };
  decision: 'SET_WEIGHTS' | 'ABSTAIN';
  round_savings?: number;
  cooperative_multi_pattern_orders?: number;
  signed: boolean;
  broadcast: boolean;
  anchor?: Record<string, unknown> | null;
  cases: Array<{ case_digest: string; data: PortfolioCaseData }>;
}

export interface CoverResult {
  cost: number;
  patterns: number[][];
  witnessDigests: string[];
}

export interface QuantizedWeightsResult {
  decision: 'SET_WEIGHTS' | 'ABSTAIN';
  abstained: boolean;
  uids: number[];
  weights: number[];
}

export interface BrowserAuditResult {
  ok: boolean;
  error: string | null;
  evidenceTag: 'LOCAL_MATCH' | 'INVALID';
  declaredEvidenceTag: EvidenceTag | 'INVALID';
  verifiedScope: 'LOCAL_MATCH' | 'INVALID';
  scopeLabel: string;
  caseDigestMatch: boolean;
  boundMatch: boolean;
  dpMatch: boolean;
  shapleyMatch: boolean;
  quantizationMatch: boolean;
  rootMatch: boolean;
  recomputedB: number | null;
  recomputedU: number | null;
  recomputedLb: number | null;
  recomputedPhiByUid: Record<string, BigRational>;
  recomputedDeltaByUid: Record<string, number>;
  recomputedQ: QuantizedWeightsResult | null;
  pythonOnlyNotice: string;
}

export interface CounterfactualEvaluation {
  activeMask: number;
  activeUids: number[];
  trucks: number;
  deltaFromFull: number;
  residualSavingsVsP0: number;
  residualPhiByUid: Record<string, BigRational>;
  residualDeltaByUid: Record<string, number>;
  originalPhiByUid: Record<string, BigRational>;
  originalDeltaByUid: Record<string, number>;
  witnessAvailable: boolean;
  missingWitnessReason: string | null;
  layouts: PortfolioTruckLayout[];
}

const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const GRID_MAX_K = 8n;

// --- Exact BigInt arithmetic & rationals ---

export function gcdBig(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

export function makeRat(num: bigint, den: bigint = 1n): BigRational {
  if (den === 0n) throw new Error('Zero denominator in rational');
  let n = num;
  let d = den;
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  if (n === 0n) return { num: 0n, den: 1n };
  const g = gcdBig(n, d);
  return { num: n / g, den: d / g };
}

export function addRat(a: BigRational, b: BigRational): BigRational {
  return makeRat(a.num * b.den + b.num * a.den, a.den * b.den);
}

export function mulRat(a: BigRational, b: BigRational): BigRational {
  return makeRat(a.num * b.num, a.den * b.den);
}

export function divRat(a: BigRational, b: BigRational): BigRational {
  if (b.num === 0n) throw new Error('Division by zero rational');
  return makeRat(a.num * b.den, a.den * b.num);
}

export function cmpRat(a: BigRational, b: BigRational): number {
  const lhs = a.num * b.den;
  const rhs = b.num * a.den;
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

export function formatRat(r: BigRational): string {
  if (r.den === 1n) return r.num.toString();
  return `${r.num.toString()}/${r.den.toString()}`;
}

export function ceilDivBig(num: bigint, den: bigint): bigint {
  if (num < 0n || den <= 0n) {
    throw new Error(`ceilDivBig requires num>=0, den>0; got ${num}, ${den}`);
  }
  if (num === 0n) return 0n;
  return (num + den - 1n) / den;
}

export function roundHalfToEvenBig(num: bigint, den: bigint): bigint {
  if (num < 0n || den <= 0n) {
    throw new Error(`roundHalfToEvenBig requires num>=0, den>0; got ${num}, ${den}`);
  }
  const q = num / den;
  const rem = num % den;
  const twice = rem * 2n;
  if (twice > den) return q + 1n;
  if (twice < den) return q;
  return (q & 1n) === 1n ? q + 1n : q;
}

export function factorialBig(n: number): bigint {
  if (!Number.isInteger(n) || n < 0) throw new Error(`Invalid factorial input: ${n}`);
  let acc = 1n;
  for (let i = 2n; i <= BigInt(n); i++) acc *= i;
  return acc;
}

// --- Canonical ASCII JSON & SHA-256 matching Python receipt.H ---

function isAsciiString(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

export function canonicalAsciiJson(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'bigint') {
    const bi = value as bigint;
    if (bi > MAX_SAFE_BIG || bi < -MAX_SAFE_BIG) {
      return JSON.stringify(bi.toString());
    }
    return bi.toString();
  }
  if (t === 'number') {
    const n = value as number;
    if (!Number.isFinite(n) || !Number.isInteger(n)) {
      throw new Error(`Non-integer or non-finite number forbidden in canonical JSON: ${n}`);
    }
    if (!Number.isSafeInteger(n)) {
      throw new Error(`Unsafe integer forbidden in canonical JSON: ${n}`);
    }
    return JSON.stringify(n);
  }
  if (t === 'string') {
    const s = value as string;
    if (!isAsciiString(s)) {
      throw new Error('Non-ASCII string forbidden in portfolio canonical JSON');
    }
    return JSON.stringify(s);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => canonicalAsciiJson(v)).join(',') + ']';
  }
  if (t === 'object') {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    for (const k of keys) {
      if (!isAsciiString(k)) {
        throw new Error(`Non-ASCII key forbidden in canonical JSON: ${k}`);
      }
    }
    return (
      '{' +
      keys.map((k) => `${JSON.stringify(k)}:${canonicalAsciiJson(rec[k])}`).join(',') +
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

export async function portfolioHash(tag: string, ...fields: unknown[]): Promise<string> {
  return sha256Hex(canonicalAsciiJson([tag, ...fields]));
}

export async function recomputeCaseDigest(caseData: PortfolioCaseData): Promise<string> {
  return portfolioHash('pt/case/1', caseData);
}

export async function recomputeRoundRoot(
  policyHash: string,
  slotE: number,
  prevRoot: string,
  block: PortfolioRoundDoc['block'],
  roster: PortfolioRoundDoc['roster'],
  orderedCaseDigests: string[],
  q: { uids: number[]; weights: number[] },
  decision: 'SET_WEIGHTS' | 'ABSTAIN',
): Promise<string> {
  return portfolioHash(
    'pt/receipt/1',
    policyHash,
    slotE,
    prevRoot,
    block,
    roster,
    orderedCaseDigests,
    q,
    decision,
  );
}

// --- Orientations, effective container, and BigInt dual-grid lower bound ---

const PRESET_PAYLOAD: Record<string, number> = {
  '20ft_std': 28200,
  '40ft_std': 26700,
  '40ft_hc': 26480,
  '40ft_reefer': 26480,
  '53ft_van': 20412,
};

const PRESET_RED_LINE: Record<string, number | null> = {
  '20ft_std': null,
  '40ft_std': null,
  '40ft_hc': null,
  '40ft_reefer': 2420,
  '53ft_van': null,
};

export function boxOrientations(box: RawBoxSpec): Array<[number, number, number]> {
  const [a, b, c] = box.size;
  const raw: Array<[number, number, number]> =
    box.rotations === 2
      ? [
          [a, b, c],
          [b, a, c],
        ]
      : box.rotations === 6
        ? [
            [a, b, c],
            [a, c, b],
            [b, a, c],
            [b, c, a],
            [c, a, b],
            [c, b, a],
          ]
        : (() => {
            throw new Error(`Unsupported rotations: ${box.rotations}`);
          })();
  const seen = new Set<string>();
  const uniq: Array<[number, number, number]> = [];
  for (const o of raw) {
    const key = `${o[0]},${o[1]},${o[2]}`;
    if (!seen.has(key)) {
      seen.add(key);
      uniq.push(o);
    }
  }
  uniq.sort((u, v) => u[0] - v[0] || u[1] - v[1] || u[2] - v[2]);
  return uniq;
}

export function payloadLimitForManifest(manifest: RawManifest): number {
  if (manifest.max_payload_kg !== undefined) return manifest.max_payload_kg;
  if (manifest.equipment_preset && manifest.equipment_preset in PRESET_PAYLOAD) {
    return PRESET_PAYLOAD[manifest.equipment_preset];
  }
  return 26480;
}

export function loadLineForManifest(manifest: RawManifest): number | null {
  if (manifest.reefer_max_load_height_mm !== undefined) {
    return manifest.reefer_max_load_height_mm;
  }
  if (
    manifest.equipment_preset &&
    manifest.equipment_preset in PRESET_RED_LINE &&
    manifest.is_reefer !== false
  ) {
    return PRESET_RED_LINE[manifest.equipment_preset];
  }
  return null;
}

export function effectiveContainerDims(manifest: RawManifest): [number, number, number] {
  const [lx, ly, lzRaw] = manifest.container;
  if (
    !Number.isInteger(lx) ||
    !Number.isInteger(ly) ||
    !Number.isInteger(lzRaw) ||
    lx <= 0 ||
    ly <= 0 ||
    lzRaw <= 0
  ) {
    throw new Error('Container dimensions must be positive integers');
  }
  const redLine = loadLineForManifest(manifest);
  const lz = redLine !== null ? Math.min(lzRaw, redLine) : lzRaw;
  return [lx, ly, lz];
}

export function gridPlaneHitsBig(side: bigint, length: bigint, k: bigint): bigint {
  if (side <= 0n || length <= 0n || k <= 0n) {
    throw new Error('gridPlaneHitsBig expects positive bigints');
  }
  const hits = ceilDivBig((k + 1n) * side, length) - 1n;
  return hits > 0n ? hits : 0n;
}

export function evaluateGridKBigInt(
  manifest: RawManifest,
  k: [number, number, number],
): {
  lb: number;
  k: [number, number, number];
  num: number;
  den: number;
  per_box: GridPerBoxWitness[];
} {
  const [kx, ky, kz] = k;
  if (
    ![kx, ky, kz].every((v) => Number.isInteger(v) && v >= 1 && v <= Number(GRID_MAX_K))
  ) {
    throw new Error(`Invalid grid k: ${JSON.stringify(k)}`);
  }
  const [lx, ly, lz] = effectiveContainerDims(manifest);
  const Lx = BigInt(lx);
  const Ly = BigInt(ly);
  const Lz = BigInt(lz);
  const Kx = BigInt(kx);
  const Ky = BigInt(ky);
  const Kz = BigInt(kz);

  let totalA = 0n;
  const perBox: GridPerBoxWitness[] = [];
  for (const box of manifest.boxes) {
    const fitted = boxOrientations(box).filter(
      ([dx, dy, dz]) => dx <= lx && dy <= ly && dz <= lz,
    );
    if (fitted.length === 0) {
      throw new Error(`Box ${box.id} has no fitting orientation`);
    }
    let bestA: bigint | null = null;
    let bestOrient: [number, number, number] = fitted[0];
    for (const [dx, dy, dz] of fitted) {
      const a =
        gridPlaneHitsBig(BigInt(dx), Lx, Kx) *
        gridPlaneHitsBig(BigInt(dy), Ly, Ky) *
        gridPlaneHitsBig(BigInt(dz), Lz, Kz);
      if (bestA === null || a < bestA) {
        bestA = a;
        bestOrient = [dx, dy, dz];
        if (bestA === 0n) break;
      }
    }
    totalA += bestA!;
    perBox.push({ id: box.id, a: Number(bestA!), orientation: bestOrient });
  }
  const den = Kx * Ky * Kz;
  const lb = ceilDivBig(totalA, den);
  return {
    lb: Number(lb),
    k: [kx, ky, kz],
    num: Number(totalA),
    den: Number(den),
    per_box: perBox,
  };
}

export function computeLowerBoundBigInt(manifest: RawManifest): LowerBoundWitness {
  const eff = effectiveContainerDims(manifest);
  const [lx, ly, lz] = eff;
  const cap = payloadLimitForManifest(manifest);
  const redLine = loadLineForManifest(manifest);
  if (!manifest.boxes || manifest.boxes.length === 0) {
    throw new Error('Empty manifest');
  }

  const infeasible: string[] = [];
  const fittedList: Array<Array<[number, number, number]>> = [];
  for (const b of manifest.boxes) {
    const fitted = boxOrientations(b).filter(
      ([dx, dy, dz]) => dx <= lx && dy <= ly && dz <= lz,
    );
    if (fitted.length === 0 || b.kg > cap) {
      infeasible.push(b.id);
    }
    fittedList.push(fitted);
  }
  if (infeasible.length > 0) {
    infeasible.sort();
    return {
      feasible: false,
      infeasible_box_ids: infeasible,
      effective_container: eff,
      load_line_mm: redLine,
      max_payload_kg: cap,
      lb: null,
      sources: [],
      volume_bound: null,
      weight_bound: null,
      grid_bound: null,
    };
  }

  const Lx = BigInt(lx);
  const Ly = BigInt(ly);
  const Lz = BigInt(lz);
  const effVol = Lx * Ly * Lz;
  let totalVol = 0n;
  let totalKg = 0n;
  for (const b of manifest.boxes) {
    totalVol += BigInt(b.size[0]) * BigInt(b.size[1]) * BigInt(b.size[2]);
    totalKg += BigInt(b.kg);
  }
  const volLb = ceilDivBig(totalVol, effVol);
  const wtLb = ceilDivBig(totalKg, BigInt(cap));

  let bestLb = -1n;
  let bestDen = 0n;
  let bestK: [number, number, number] = [1, 1, 1];
  for (let kx = 1; kx <= 8; kx++) {
    const Kx = BigInt(kx);
    for (let ky = 1; ky <= 8; ky++) {
      const Ky = BigInt(ky);
      for (let kz = 1; kz <= 8; kz++) {
        const Kz = BigInt(kz);
        let sumA = 0n;
        for (const fitted of fittedList) {
          let minA: bigint | null = null;
          for (const [dx, dy, dz] of fitted) {
            const a =
              gridPlaneHitsBig(BigInt(dx), Lx, Kx) *
              gridPlaneHitsBig(BigInt(dy), Ly, Ky) *
              gridPlaneHitsBig(BigInt(dz), Lz, Kz);
            if (minA === null || a < minA) {
              minA = a;
              if (minA === 0n) break;
            }
          }
          sumA += minA!;
        }
        const den = Kx * Ky * Kz;
        const val = ceilDivBig(sumA, den);
        if (
          val > bestLb ||
          (val === bestLb &&
            (den < bestDen ||
              (den === bestDen &&
                (kx < bestK[0] ||
                  (kx === bestK[0] && (ky < bestK[1] || (ky === bestK[1] && kz < bestK[2])))))))
        ) {
          bestLb = val;
          bestDen = den;
          bestK = [kx, ky, kz];
        }
      }
    }
  }

  const gridBound = evaluateGridKBigInt(manifest, bestK);
  const lb = Math.max(Number(volLb), Number(wtLb), gridBound.lb);
  const sources: string[] = [];
  if (Number(volLb) === lb) sources.push('volume');
  if (Number(wtLb) === lb) sources.push('weight');
  if (gridBound.lb === lb) sources.push('grid');

  return {
    feasible: true,
    infeasible_box_ids: [],
    effective_container: eff,
    load_line_mm: redLine,
    max_payload_kg: cap,
    lb,
    sources,
    volume_bound: { lb: Number(volLb), num: Number(totalVol), den: Number(effVol) },
    weight_bound: { lb: Number(wtLb), num: Number(totalKg), den: cap },
    grid_bound: gridBound,
  };
}

export function verifyBoundWitnessBigInt(
  manifest: RawManifest,
  witness: LowerBoundWitness,
): { valid: boolean; reason: string | null } {
  try {
    const eff = effectiveContainerDims(manifest);
    const cap = payloadLimitForManifest(manifest);
    const infeasible = manifest.boxes
      .filter(
        (b) =>
          b.kg > cap ||
          boxOrientations(b).every(([dx, dy, dz]) => dx > eff[0] || dy > eff[1] || dz > eff[2]),
      )
      .map((b) => b.id)
      .sort();

    if (infeasible.length > 0) {
      const ok =
        witness.feasible === false &&
        witness.lb === null &&
        JSON.stringify(witness.infeasible_box_ids) === JSON.stringify(infeasible);
      return { valid: ok, reason: ok ? null : 'infeasible_mismatch' };
    }
    if (!witness.feasible || !witness.volume_bound || !witness.weight_bound || !witness.grid_bound) {
      return { valid: false, reason: 'missing_bound_fields' };
    }
    if (JSON.stringify(witness.effective_container) !== JSON.stringify(eff)) {
      return { valid: false, reason: 'effective_container_mismatch' };
    }
    const effVol = BigInt(eff[0]) * BigInt(eff[1]) * BigInt(eff[2]);
    let totalVol = 0n;
    let totalKg = 0n;
    for (const b of manifest.boxes) {
      totalVol += BigInt(b.size[0]) * BigInt(b.size[1]) * BigInt(b.size[2]);
      totalKg += BigInt(b.kg);
    }
    const volLb = Number(ceilDivBig(totalVol, effVol));
    const wtLb = Number(ceilDivBig(totalKg, BigInt(cap)));
    if (
      witness.volume_bound.lb !== volLb ||
      BigInt(witness.volume_bound.num) !== totalVol ||
      BigInt(witness.volume_bound.den) !== effVol
    ) {
      return { valid: false, reason: 'volume_bound_mismatch' };
    }
    if (
      witness.weight_bound.lb !== wtLb ||
      BigInt(witness.weight_bound.num) !== totalKg ||
      witness.weight_bound.den !== cap
    ) {
      return { valid: false, reason: 'weight_bound_mismatch' };
    }
    const gridRecomp = evaluateGridKBigInt(manifest, witness.grid_bound.k);
    if (canonicalAsciiJson(gridRecomp) !== canonicalAsciiJson(witness.grid_bound)) {
      return { valid: false, reason: 'grid_witness_mismatch' };
    }
    const expectedLb = Math.max(volLb, wtLb, gridRecomp.lb);
    if (witness.lb !== expectedLb) {
      return { valid: false, reason: 'lb_mismatch' };
    }
    return { valid: true, reason: null };
  } catch (err) {
    return { valid: false, reason: err instanceof Error ? err.message : 'bound_error' };
  }
}

// --- Exact Set-Cover DP D(r, k) matching Python portfolio.cover ---

function cmpIntArray(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function cmpCover(a: CoverResult, b: CoverResult): number {
  if (a.cost !== b.cost) return a.cost - b.cost;
  const pn = Math.min(a.patterns.length, b.patterns.length);
  for (let i = 0; i < pn; i++) {
    const c = cmpIntArray(a.patterns[i], b.patterns[i]);
    if (c !== 0) return c;
  }
  if (a.patterns.length !== b.patterns.length) return a.patterns.length - b.patterns.length;
  for (let i = 0; i < a.witnessDigests.length; i++) {
    if (a.witnessDigests[i] !== b.witnessDigests[i]) {
      return a.witnessDigests[i] < b.witnessDigests[i] ? -1 : 1;
    }
  }
  return 0;
}

export function coverBigInt(
  demand: number[],
  patternEntries: Array<{ pattern: number[]; witnessDigest: string }>,
  maxTrucks: number = 4,
): CoverResult | null {
  const nTypes = demand.length;
  if (demand.some((v) => !Number.isInteger(v) || v < 0)) {
    throw new Error('Demand must contain non-negative integers');
  }
  const entries = patternEntries
    .filter((e) => e.pattern.length === nTypes && e.pattern.some((x) => x > 0))
    .slice()
    .sort((a, b) => {
      const pc = cmpIntArray(a.pattern, b.pattern);
      if (pc !== 0) return pc;
      return a.witnessDigest < b.witnessDigest ? -1 : a.witnessDigest > b.witnessDigest ? 1 : 0;
    });

  const memo = new Map<string, CoverResult | null>();

  function dp(r: number[], k: number): CoverResult | null {
    if (r.every((x) => x === 0)) {
      return { cost: 0, patterns: [], witnessDigests: [] };
    }
    if (k === 0) return null;
    const key = `${r.join(',')}|${k}`;
    if (memo.has(key)) return memo.get(key)!;

    let first = 0;
    while (r[first] === 0) first++;

    let best: CoverResult | null = null;
    for (const entry of entries) {
      const p = entry.pattern;
      if (p[first] === 0) continue;
      let fits = true;
      for (let i = 0; i < nTypes; i++) {
        if (p[i] > r[i]) {
          fits = false;
          break;
        }
      }
      if (!fits) continue;

      const rNext = new Array<number>(nTypes);
      for (let i = 0; i < nTypes; i++) rNext[i] = r[i] - p[i];
      const sub = dp(rNext, k - 1);
      if (!sub) continue;

      const paired = [
        { p, wd: entry.witnessDigest },
        ...sub.patterns.map((sp, idx) => ({ p: sp, wd: sub.witnessDigests[idx] })),
      ].sort((x, y) => {
        const pc = cmpIntArray(x.p, y.p);
        if (pc !== 0) return pc;
        return x.wd < y.wd ? -1 : x.wd > y.wd ? 1 : 0;
      });
      const cand: CoverResult = {
        cost: 1 + sub.cost,
        patterns: paired.map((x) => x.p),
        witnessDigests: paired.map((x) => x.wd),
      };
      if (best === null || cmpCover(cand, best) < 0) {
        best = cand;
      }
    }

    memo.set(key, best);
    return best;
  }

  return dp(demand, maxTrucks);
}

// --- Exact BigInt Shapley, Counterfactual Removal & uint16 Quantization ---

export function computeShapleyBigInt(
  subsetCosts: Map<number, number>,
  novelCount: number,
  novelUidsByIndex: number[][],
  rosterUids: number[],
): {
  phiByPattern: BigRational[];
  phiByUid: Record<string, BigRational>;
  deltaByUid: Record<string, number>;
  trucksWithoutUid: Record<string, number>;
} {
  const b = subsetCosts.get(0);
  const fullMask = (1 << novelCount) - 1;
  const u = subsetCosts.get(fullMask);
  if (b === undefined || u === undefined) {
    throw new Error('Missing empty or full coalition cost');
  }
  if (u > b) {
    throw new Error(`Monotonicity violated: U=${u} > b=${b}`);
  }

  const factM = factorialBig(novelCount);
  const phiByPattern: BigRational[] = [];
  let sumPhi = makeRat(0n, 1n);

  for (let idx = 0; idx < novelCount; idx++) {
    const bit = 1 << idx;
    let acc = makeRat(0n, 1n);
    for (let mask = 0; mask < 1 << novelCount; mask++) {
      if (mask & bit) continue;
      let sSize = 0;
      for (let t = mask; t > 0; t &= t - 1) sSize++;
      const cBefore = subsetCosts.get(mask);
      const cAfter = subsetCosts.get(mask | bit);
      if (cBefore === undefined || cAfter === undefined) {
        throw new Error(`Missing coalition cost for mask ${mask}`);
      }
      const marginal = BigInt(cBefore - cAfter);
      if (marginal < 0n) {
        throw new Error(`Negative marginal contribution at mask ${mask}`);
      }
      const coeff = makeRat(
        factorialBig(sSize) * factorialBig(novelCount - sSize - 1),
        factM,
      );
      acc = addRat(acc, mulRat(coeff, makeRat(marginal, 1n)));
    }
    phiByPattern.push(acc);
    sumPhi = addRat(sumPhi, acc);
  }

  if (cmpRat(sumPhi, makeRat(BigInt(b - u), 1n)) !== 0) {
    throw new Error(`Shapley efficiency violated: ${formatRat(sumPhi)} != ${b - u}`);
  }

  const phiByUid: Record<string, BigRational> = {};
  for (const uid of rosterUids) {
    phiByUid[String(uid)] = makeRat(0n, 1n);
  }
  for (let idx = 0; idx < novelCount; idx++) {
    const supporters = novelUidsByIndex[idx];
    if (!supporters.length) throw new Error(`Novel pattern ${idx} has no supporters`);
    const share = divRat(phiByPattern[idx], makeRat(BigInt(supporters.length), 1n));
    for (const uid of supporters) {
      phiByUid[String(uid)] = share;
    }
  }

  const deltaByUid: Record<string, number> = {};
  const trucksWithoutUid: Record<string, number> = {};
  for (const uid of rosterUids) {
    let maskWo = 0;
    for (let idx = 0; idx < novelCount; idx++) {
      if (novelUidsByIndex[idx].some((sup) => sup !== uid)) {
        maskWo |= 1 << idx;
      }
    }
    const cWo = subsetCosts.get(maskWo);
    if (cWo === undefined) throw new Error(`Missing counterfactual mask ${maskWo}`);
    trucksWithoutUid[String(uid)] = cWo;
    deltaByUid[String(uid)] = cWo - u;
  }

  return { phiByPattern, phiByUid, deltaByUid, trucksWithoutUid };
}

export function quantizeRoundWeightsBigInt(
  scoresByUid: Record<string, BigRational>,
): QuantizedWeightsResult {
  const uidsSorted = Object.keys(scoresByUid)
    .map((k) => Number(k))
    .sort((a, b) => a - b);

  let maxScore = makeRat(0n, 1n);
  for (const uid of uidsSorted) {
    if (!Number.isInteger(uid) || uid < 1 || uid > 65535) {
      throw new Error(`Invalid or forbidden miner UID: ${uid}`);
    }
    const s = scoresByUid[String(uid)];
    if (s.num < 0n) throw new Error(`Negative score for UID ${uid}`);
    if (cmpRat(s, maxScore) > 0) maxScore = s;
  }

  if (maxScore.num === 0n) {
    return { decision: 'ABSTAIN', abstained: true, uids: [], weights: [] };
  }

  const outUids: number[] = [];
  const outWeights: number[] = [];
  for (const uid of uidsSorted) {
    const s = scoresByUid[String(uid)];
    if (s.num === 0n) continue;
    const ratio = divRat(s, maxScore);
    const qBig = roundHalfToEvenBig(65535n * ratio.num, ratio.den);
    if (qBig <= 0n) {
      throw new Error(`Positive score rounded to zero for UID ${uid}`);
    }
    if (qBig > 65535n) {
      throw new Error(`Quantized weight overflow for UID ${uid}`);
    }
    outUids.push(uid);
    outWeights.push(Number(qBig));
  }
  return {
    decision: 'SET_WEIGHTS',
    abstained: false,
    uids: outUids,
    weights: outWeights,
  };
}

/**
 * Interactive counterfactual evaluation when an arbitrary set of UIDs is removed.
 *
 * Recomputes exact residual-coalition Shapley phi and counterfactual Delta_i
 * dynamically for the remaining active miners, distinguishes original full-coalition
 * metrics from active residual metrics, and NEVER silently substitutes baseline_trucks
 * when a multi-removal subset witness is not bundled.
 */
export function evaluateCounterfactualSubset(
  caseData: PortfolioCaseData,
  removedUids: Set<number>,
  rosterUids?: number[],
): CounterfactualEvaluation {
  const allUids = (
    rosterUids ??
    Object.keys(caseData.phi_by_uid)
      .map((k) => Number(k))
      .filter((u) => Number.isInteger(u))
      .sort((a, b) => a - b)
  ).slice();

  const originalPhiByUid: Record<string, BigRational> = {};
  const originalDeltaByUid: Record<string, number> = {};
  const zeroPhiByUid: Record<string, BigRational> = {};
  const zeroDeltaByUid: Record<string, number> = {};
  for (const uid of allUids) {
    const key = String(uid);
    const pair = caseData.phi_by_uid[key];
    originalPhiByUid[key] = pair ? makeRat(BigInt(pair[0]), BigInt(pair[1])) : makeRat(0n, 1n);
    originalDeltaByUid[key] = caseData.delta_by_uid[key] ?? 0;
    zeroPhiByUid[key] = makeRat(0n, 1n);
    zeroDeltaByUid[key] = 0;
  }

  const activeUids = allUids.filter((u) => !removedUids.has(u));

  if (!caseData.comparable || caseData.u === null || caseData.b === null) {
    return {
      activeMask: 0,
      activeUids,
      trucks: 0,
      deltaFromFull: 0,
      residualSavingsVsP0: 0,
      residualPhiByUid: zeroPhiByUid,
      residualDeltaByUid: zeroDeltaByUid,
      originalPhiByUid,
      originalDeltaByUid,
      witnessAvailable: false,
      missingWitnessReason: 'Order is incomparable with baseline P0',
      layouts: [],
    };
  }

  const novel = caseData.novel_patterns;
  const activeNovel: Array<{ origBit: number; supporters: number[] }> = [];
  let mask = 0;
  for (let i = 0; i < novel.length; i++) {
    const remainingSupporters = novel[i].uids.filter((u) => !removedUids.has(u));
    if (remainingSupporters.length > 0) {
      mask |= 1 << i;
      activeNovel.push({ origBit: 1 << i, supporters: remainingSupporters });
    }
  }

  const fullMask = (1 << novel.length) - 1;
  const rawCost = caseData.subset_costs[String(mask)];
  if (rawCost === undefined) {
    return {
      activeMask: mask,
      activeUids,
      trucks: caseData.b,
      deltaFromFull: caseData.b - caseData.u,
      residualSavingsVsP0: 0,
      residualPhiByUid: zeroPhiByUid,
      residualDeltaByUid: zeroDeltaByUid,
      originalPhiByUid,
      originalDeltaByUid,
      witnessAvailable: false,
      missingWitnessReason: `Subset cost missing in bundle for mask ${mask}`,
      layouts: [],
    };
  }

  const trucks = rawCost;
  const deltaFromFull = trucks - caseData.u;
  const residualSavingsVsP0 = caseData.b - trucks;

  // Recompute exact Shapley phi and counterfactual Delta dynamically on the residual coalition.
  const residualPhiByUid: Record<string, BigRational> = { ...zeroPhiByUid };
  const residualDeltaByUid: Record<string, number> = { ...zeroDeltaByUid };
  if (activeNovel.length > 0) {
    const residualSubsetCosts = new Map<number, number>();
    let allSubMasksPresent = true;
    for (let subMask = 0; subMask < 1 << activeNovel.length; subMask++) {
      let origMask = 0;
      for (let k = 0; k < activeNovel.length; k++) {
        if (subMask & (1 << k)) origMask |= activeNovel[k].origBit;
      }
      const cVal = caseData.subset_costs[String(origMask)];
      if (cVal === undefined) {
        allSubMasksPresent = false;
        break;
      }
      residualSubsetCosts.set(subMask, cVal);
    }
    if (allSubMasksPresent) {
      const resShp = computeShapleyBigInt(
        residualSubsetCosts,
        activeNovel.length,
        activeNovel.map((n) => n.supporters),
        activeUids,
      );
      for (const uid of activeUids) {
        const key = String(uid);
        residualPhiByUid[key] = resShp.phiByUid[key] ?? makeRat(0n, 1n);
        residualDeltaByUid[key] = resShp.deltaByUid[key] ?? 0;
      }
    }
  }

  // Locate concrete verified witness layouts for activeMask (NEVER silently substitute baseline!).
  let layouts: PortfolioTruckLayout[] | null = null;
  if (mask === fullMask) {
    layouts = caseData.portfolio_trucks;
  } else if (mask === 0) {
    layouts = caseData.baseline_trucks;
  } else {
    for (const cov of Object.values(caseData.counterfactual_covers)) {
      if (cov.mask === mask) {
        layouts = cov.layouts;
        break;
      }
    }
  }

  if (layouts === null) {
    return {
      activeMask: mask,
      activeUids,
      trucks,
      deltaFromFull,
      residualSavingsVsP0,
      residualPhiByUid,
      residualDeltaByUid,
      originalPhiByUid,
      originalDeltaByUid,
      witnessAvailable: false,
      missingWitnessReason: `No verified concrete truck layout witness bundled for subset mask ${mask}`,
      layouts: [],
    };
  }

  return {
    activeMask: mask,
    activeUids,
    trucks,
    deltaFromFull,
    residualSavingsVsP0,
    residualPhiByUid,
    residualDeltaByUid,
    originalPhiByUid,
    originalDeltaByUid,
    witnessAvailable: true,
    missingWitnessReason: null,
    layouts,
  };
}

const HEX64_RE = /^[0-9a-f]{64}$/;
const HASH0X_RE = /^0x[0-9a-f]{64}$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function hasPopulatedSignedTranscript(
  transcript: unknown,
  rosterUids: number[],
): boolean {
  if (!isPlainObject(transcript)) return false;
  if (
    typeof transcript.validator_address !== 'string' ||
    transcript.validator_address.length === 0 ||
    typeof transcript.nonce !== 'string' ||
    transcript.nonce.length === 0 ||
    typeof transcript.challenge !== 'string' ||
    !HEX64_RE.test(transcript.challenge) ||
    !Array.isArray(transcript.commit_order) ||
    !Array.isArray(transcript.roster_snapshot) ||
    transcript.roster_snapshot.length !== rosterUids.length ||
    !isPlainObject(transcript.pre_close_seals) ||
    !isPlainObject(transcript.miners)
  ) {
    return false;
  }
  const miners = transcript.miners;
  if (Object.keys(miners).length !== rosterUids.length) return false;
  for (const uid of rosterUids) {
    const rec = miners[String(uid)];
    if (!isPlainObject(rec)) return false;
    if (typeof rec.address !== 'string' || rec.address.length === 0) return false;
    if (!isPlainObject(rec.commit_request) || Object.keys(rec.commit_request).length === 0) {
      return false;
    }
  }
  return true;
}

function hasPopulatedAnchorRecord(anchor: unknown): boolean {
  if (!isPlainObject(anchor)) return false;
  if (
    typeof anchor.network !== 'string' ||
    anchor.network.length === 0 ||
    !Number.isInteger(anchor.netuid) ||
    typeof anchor.signer !== 'string' ||
    anchor.signer.length === 0 ||
    !Number.isInteger(anchor.version_key) ||
    typeof anchor.r_hex !== 'string' ||
    !HEX64_RE.test(anchor.r_hex) ||
    typeof anchor.commit_hash !== 'string' ||
    !HASH0X_RE.test(anchor.commit_hash) ||
    !Array.isArray(anchor.salt) ||
    anchor.salt.length !== 16 ||
    !anchor.salt.every(
      (v) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 65535,
    )
  ) {
    return false;
  }
  const ce = anchor.commit_event;
  const reEv = anchor.reveal_event;
  const readback = anchor.storage_readback;
  if (!isPlainObject(ce) || !isPlainObject(reEv) || !isPlainObject(readback)) {
    return false;
  }
  if (
    ce.success !== true ||
    reEv.success !== true ||
    !Number.isInteger(ce.block_number) ||
    !Number.isInteger(reEv.block_number) ||
    (reEv.block_number as number) <= (ce.block_number as number) ||
    typeof ce.block_hash !== 'string' ||
    !HASH0X_RE.test(ce.block_hash) ||
    typeof reEv.block_hash !== 'string' ||
    !HASH0X_RE.test(reEv.block_hash) ||
    ce.commit_hash !== anchor.commit_hash ||
    reEv.commit_hash !== anchor.commit_hash
  ) {
    return false;
  }
  if (
    readback.block_hash !== reEv.block_hash ||
    !Array.isArray(readback.weights) ||
    readback.weights.length === 0
  ) {
    return false;
  }
  return true;
}

/**
 * Top header badge formatter strictly anchored to browser verification scope.
 * NEVER renders any declared bundle evidence_tag (such as ANCHORED or REPLAY) as a verified badge.
 */
export function formatPortfolioHeaderBadge(
  audit: BrowserAuditResult | null,
  isExample: boolean,
): string {
  if (!audit) return 'Verifying';
  if (!audit.ok) return 'Unverified bundle';
  return `Local match — Browser Recompute · ${isExample ? 'Synthetic Example' : 'Offline Pilot'}`;
}

/**
 * Explicit unverified disclosure for a bundle's self-declared evidence tag.
 */
export function formatDeclaredBundleTagNotice(
  doc: Pick<PortfolioRoundDoc, 'evidence_tag' | 'signed' | 'broadcast'>,
): string {
  return `Declared tag: ${doc.evidence_tag} — unverified in browser; CLI --check required (signed=${String(doc.signed)}, broadcast=${String(doc.broadcast)}).`;
}

/**
 * Order selector option formatter: hides raw b/u truck counts while verification is pending or failed.
 */
export function formatOrderSelectorOptionLabel(
  caseData: Pick<PortfolioCaseData, 'case_j' | 'manifest' | 'b' | 'u'>,
  isVerified: boolean,
): string {
  const baseLabel = `Case ${caseData.case_j}: ${caseData.manifest.name}`;
  if (!isVerified) return baseLabel;
  return `${baseLabel} (${caseData.b ?? '?'} to ${caseData.u ?? '?'} trucks)`;
}

/**
 * End-to-end in-browser BigInt verification of a round & selected case.
 * Returns structured failure reason on malformed/corrupted/inconsistent bundles
 * and reports ONLY "Local match" (never promotes unsigned or unverified bundles to Anchored).
 */
export async function verifyPortfolioRoundInBrowser(
  roundDoc: PortfolioRoundDoc,
  caseIndex: number = 0,
): Promise<BrowserAuditResult> {
  const pythonOnlyNotice =
    'Browser verifies local bundle consistency only ("Local match": BigInt DP, dual-grid LB, Shapley phi, uint16 q, and SHA-256). ' +
    'sr25519 signatures (REPLAY) require Python replay_portfolio --check; live ANCHORED verification additionally requires a runtime commitment verifier and external chain verifier (plain --check alone cannot verify live ANCHORED).';

  try {
    if (
      !roundDoc ||
      typeof roundDoc !== 'object' ||
      !Array.isArray(roundDoc.cases) ||
      !Array.isArray(roundDoc.roster) ||
      !Array.isArray(roundDoc.ordered_case_digests)
    ) {
      throw new Error('Malformed round document structure');
    }
    const tag = roundDoc.evidence_tag;
    if (tag !== 'FIXTURE' && tag !== 'REPLAY' && tag !== 'ANCHORED') {
      throw new Error(`Invalid evidence tag: ${String(tag)}`);
    }
    if (roundDoc.cases.length !== roundDoc.ordered_case_digests.length || roundDoc.cases.length === 0) {
      throw new Error('Case array does not match ordered_case_digests');
    }
    if (caseIndex < 0 || caseIndex >= roundDoc.cases.length) {
      throw new Error(`Case index out of range: ${caseIndex}`);
    }

    const rosterUids = roundDoc.roster.map((r) => r.uid);
    if (rosterUids.length === 0 || new Set(rosterUids).size !== rosterUids.length) {
      throw new Error('Round roster must contain unique non-empty miner UIDs');
    }
    for (const uid of rosterUids) {
      if (!Number.isInteger(uid) || uid < 1 || uid > 65535) {
        throw new Error(`Forbidden or out-of-range miner UID in roster: ${uid}`);
      }
    }

    // Enforce strict evidence-tag vs signed/broadcast/populated transcript/anchor consistency (P0-01).
    const allHavePopulatedTranscript = roundDoc.cases.every((cw) =>
      hasPopulatedSignedTranscript(cw?.data?.transcript, rosterUids),
    );
    if (tag === 'FIXTURE') {
      if (
        roundDoc.signed !== false ||
        roundDoc.broadcast !== false ||
        (roundDoc.anchor !== undefined && roundDoc.anchor !== null)
      ) {
        throw new Error('FIXTURE round cannot declare signed=true, broadcast=true, or anchor record');
      }
    } else if (tag === 'REPLAY') {
      if (
        roundDoc.signed !== true ||
        roundDoc.broadcast !== false ||
        !allHavePopulatedTranscript ||
        (roundDoc.anchor !== undefined && roundDoc.anchor !== null)
      ) {
        throw new Error(
          'Declared REPLAY tag rejected: requires signed=true, broadcast=false, and populated signed transcripts',
        );
      }
    } else if (tag === 'ANCHORED') {
      if (
        roundDoc.signed !== true ||
        roundDoc.broadcast !== true ||
        !allHavePopulatedTranscript ||
        roundDoc.decision !== 'SET_WEIGHTS' ||
        roundDoc.q.uids.length === 0 ||
        !hasPopulatedAnchorRecord(roundDoc.anchor)
      ) {
        throw new Error(
          'Declared ANCHORED tag rejected: requires signed SET_WEIGHTS round with populated transcripts and complete anchor record',
        );
      }
    }
    const roundScores: Record<string, BigRational> = {};
    for (const uid of rosterUids) roundScores[String(uid)] = makeRat(0n, 1n);

    let allCaseDigestsMatch = true;
    let allCasesDpMatch = true;
    const recomputedDigests: string[] = [];

    let selectedBoundMatch = false;
    let selectedDpMatch = false;
    let selectedShapleyMatch = false;
    let selectedB: number | null = null;
    let selectedU: number | null = null;
    let selectedLb: number | null = null;
    let selectedPhiByUid: Record<string, BigRational> = {};
    let selectedDeltaByUid: Record<string, number> = {};

    for (let i = 0; i < roundDoc.cases.length; i++) {
      const wrap = roundDoc.cases[i];
      const data = wrap.data;
      const dig = await recomputeCaseDigest(data);
      recomputedDigests.push(dig);
      if (dig !== wrap.case_digest || dig !== roundDoc.ordered_case_digests[i]) {
        allCaseDigestsMatch = false;
      }

      // Verify bound witness and DP/Shapley for selected case (and sum scores across all cases)
      if (i === caseIndex) {
        const bCheck = verifyBoundWitnessBigInt(data.manifest, data.bound);
        selectedBoundMatch = bCheck.valid;
        selectedLb = data.bound.lb;
        if (!bCheck.valid) {
          throw new Error(`Lower-bound witness mismatch: ${bCheck.reason}`);
        }
      }

      if (data.scored && data.comparable) {
        // Recompute P0 + novel DP subsets and exact BigInt Shapley
        const p0Entries = data.p0_patterns.map((p, idx) => ({
          pattern: p,
          witnessDigest: `p0:${idx}`,
        }));
        const novel = data.novel_patterns;
        const subsetCosts = new Map<number, number>();
        for (let mask = 0; mask < 1 << novel.length; mask++) {
          const entries = p0Entries.slice();
          for (let idx = 0; idx < novel.length; idx++) {
            if (mask & (1 << idx)) {
              entries.push({
                pattern: novel[idx].pattern,
                witnessDigest: novel[idx].witness_digest,
              });
            }
          }
          const res = coverBigInt(data.demand, entries, 4);
          if (!res) throw new Error(`Cover DP failed for case ${i} mask ${mask}`);
          subsetCosts.set(mask, res.cost);
        }

        const fullMask = (1 << novel.length) - 1;
        const bCost = subsetCosts.get(0)!;
        const uCost = subsetCosts.get(fullMask)!;
        if (data.bound.lb !== null && data.bound.lb > uCost) {
          throw new Error(`Impossible bound contradiction: LB=${data.bound.lb} > U=${uCost}`);
        }

        let caseDpOk = data.b === bCost && data.u === uCost;
        for (const [mKey, cVal] of subsetCosts.entries()) {
          if (data.subset_costs[String(mKey)] !== cVal) caseDpOk = false;
        }
        if (!caseDpOk) allCasesDpMatch = false;

        const shp = computeShapleyBigInt(
          subsetCosts,
          novel.length,
          novel.map((n) => n.uids),
          rosterUids,
        );

        if (i === caseIndex) {
          selectedB = bCost;
          selectedU = uCost;
          selectedPhiByUid = shp.phiByUid;
          selectedDeltaByUid = shp.deltaByUid;
          selectedDpMatch = caseDpOk;

          let shpOk = true;
          for (const uid of rosterUids) {
            const pair = data.phi_by_uid[String(uid)];
            const expRat = shp.phiByUid[String(uid)];
            if (!pair || BigInt(pair[0]) !== expRat.num || BigInt(pair[1]) !== expRat.den) {
              shpOk = false;
            }
            if (data.delta_by_uid[String(uid)] !== shp.deltaByUid[String(uid)]) {
              shpOk = false;
            }
          }
          selectedShapleyMatch = shpOk;
        }

        for (const uid of rosterUids) {
          roundScores[String(uid)] = addRat(roundScores[String(uid)], shp.phiByUid[String(uid)]);
        }
      } else {
        if (data.scored) allCasesDpMatch = false;
        if (i === caseIndex) {
          selectedDpMatch = !data.scored;
          selectedShapleyMatch = !data.scored;
          for (const uid of rosterUids) {
            selectedPhiByUid[String(uid)] = makeRat(0n, 1n);
            selectedDeltaByUid[String(uid)] = 0;
          }
        }
      }
    }

    const qRecomp = quantizeRoundWeightsBigInt(roundScores);
    const qMatch =
      qRecomp.decision === roundDoc.decision &&
      JSON.stringify(qRecomp.uids) === JSON.stringify(roundDoc.q.uids) &&
      JSON.stringify(qRecomp.weights) === JSON.stringify(roundDoc.q.weights);

    const rootRecomp = await recomputeRoundRoot(
      roundDoc.policy_hash,
      roundDoc.slot_e,
      roundDoc.prev_root,
      roundDoc.block,
      roundDoc.roster,
      recomputedDigests,
      { uids: qRecomp.uids, weights: qRecomp.weights },
      qRecomp.decision,
    );
    const rootMatch = rootRecomp === roundDoc.root;

    const dpMatchAll = allCasesDpMatch && selectedDpMatch;
    const ok =
      allCaseDigestsMatch &&
      selectedBoundMatch &&
      dpMatchAll &&
      selectedShapleyMatch &&
      qMatch &&
      rootMatch;

    // Browser can ONLY prove local bundle consistency ("Local match"), never signature or chain anchoring.
    const scopeLabel = ok ? 'Local match' : 'Verification mismatch';

    return {
      ok,
      error: ok ? null : 'Recomputed portfolio hashes or values differ from bundle',
      evidenceTag: ok ? 'LOCAL_MATCH' : 'INVALID',
      declaredEvidenceTag: ok ? tag : 'INVALID',
      verifiedScope: ok ? 'LOCAL_MATCH' : 'INVALID',
      scopeLabel,
      caseDigestMatch: allCaseDigestsMatch,
      boundMatch: selectedBoundMatch,
      dpMatch: dpMatchAll,
      shapleyMatch: selectedShapleyMatch,
      quantizationMatch: qMatch,
      rootMatch,
      recomputedB: selectedB,
      recomputedU: selectedU,
      recomputedLb: selectedLb,
      recomputedPhiByUid: selectedPhiByUid,
      recomputedDeltaByUid: selectedDeltaByUid,
      recomputedQ: qRecomp,
      pythonOnlyNotice,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid portfolio bundle',
      evidenceTag: 'INVALID',
      declaredEvidenceTag: 'INVALID',
      verifiedScope: 'INVALID',
      scopeLabel: 'Verification failed',
      caseDigestMatch: false,
      boundMatch: false,
      dpMatch: false,
      shapleyMatch: false,
      quantizationMatch: false,
      rootMatch: false,
      recomputedB: null,
      recomputedU: null,
      recomputedLb: null,
      recomputedPhiByUid: {},
      recomputedDeltaByUid: {},
      recomputedQ: null,
      pythonOnlyNotice,
    };
  }
}
