import type {
  BlockingDirection,
  BlockingFlags,
  ContainerSpec,
  CrushViolation,
  GradeComparisonEntry,
  GradeProfileId,
  HazmatViolation,
  InvariantStatus,
  LifoViolation,
  OverlapViolation,
  RawBoxSpec,
  RawManifest,
  RawPlacement,
  RawVerificationResult,
  ReeferViolation,
  RoadGradeReport,
  RoadSecurementReport,
  RoadUnitSecurement,
  RoadViolation,
  SupportEdge,
  SupportViolation,
  VehicleDynamicsReport,
  VerificationResult,
} from '../data/schema';
import {
  G,
  GRADE_ORDER,
  GRADE_PROFILES,
  evaluateDriveCycle,
  loadLine,
  payloadLimit,
  vehicleEnabled,
} from './vehicleDynamics.ts';

/**
 * Exact Python-TS Verifier Parity Engine (10 Laws) — matches `subnet/packtensor/verifier.py`:
 *  1. Bounds / Inventory: non-empty layout, schema keys, exact manifest IDs, allowed rotations, integer mm inside container
 *  2. No-Overlap: pairwise strict AABB non-overlap (> 0 mm)
 *  3. Base Support: gravity support >= 75% flush base contact (4 * support >= 3 * base, BigInt)
 *  4. Crush DAG: top-down exact BigInt rational force splitting & crush limit
 *  5. Axle Balance & Payload: gross payload <= max_payload_kg + CoG L 40-60% (+/-10%), W 35-65% (+/-15%) + 23 U.S.C. §127 Bridge Formula
 *  6. Unique Hash: canonical SHA-256 commit-reveal deduplication
 *  7. Road Securement (FMCSA 49 CFR 393.102 / EN 12195-1 + Mountain Grades): 0.8g+g*sin(theta) forward & 0.5g lateral tipping + sliding + lashing daN
 *  8. Reefer Airflow (ISO 1496-2): reject z + dz > reefer_max_load_height_mm (2,420 mm Red Load Line)
 *  9. Multi-Stop LIFO: reject earlier stop_seq blocked toward rear doors (+x) or buried under later stop
 * 10. Hazmat & Food/Pharma Segregation (49 CFR §177.848 / §177.841(e)): X prohibited pairs & O minimum horizontal clearance
 */
export const MIN_SUPPORT_RATIO = 0.75;
export const BLOCKING_GAP_MM = 50;
const MAX_COORD_MM = 1_000_000;

const POISON_CLASS = '6.1_PG1_ZA';
export const HAZMAT_CLASSES = new Set<string>([
  'NONE',
  'FOOD_PHARMA',
  '2.1',
  '3',
  '5.1',
  POISON_CLASS,
  '8',
]);

function hazmatPairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

const PROHIBITED_HAZMAT = new Set<string>([
  hazmatPairKey('2.1', '3'),
  hazmatPairKey('2.1', '5.1'),
  hazmatPairKey('2.1', POISON_CLASS),
  hazmatPairKey('3', '5.1'),
  hazmatPairKey('3', POISON_CLASS),
  hazmatPairKey('5.1', '8'),
  hazmatPairKey('5.1', POISON_CLASS),
  hazmatPairKey('8', POISON_CLASS),
  hazmatPairKey(POISON_CLASS, 'FOOD_PHARMA'),
]);

const FEDERAL_O_UPGRADED_TO_X_PAIR = hazmatPairKey('3', '5.1');

const SEPARATION_HAZMAT = new Map<string, number>([
  [hazmatPairKey('2.1', '8'), 600],
  [hazmatPairKey('3', '8'), 600],
  [hazmatPairKey('3', 'FOOD_PHARMA'), 1000],
  [hazmatPairKey('5.1', 'FOOD_PHARMA'), 1000],
  [hazmatPairKey('8', 'FOOD_PHARMA'), 1000],
]);

export const FRICTION_MU: Record<string, number> = {
  wood_on_wood: 45,
  metal_on_wood: 45,
  carton_on_plywood: 30,
  steel_on_steel: 20,
  anti_slip_mat: 60,
};

export function getFrictionMuValue(material?: string): number {
  const key = material ?? 'carton_on_plywood';
  const mu = FRICTION_MU[key];
  if (mu === undefined) {
    throw new Error(`Unsupported friction material: ${key}`);
  }
  return mu;
}

export function formatMaterialLabel(material?: string): string {
  const key = material ?? 'carton_on_plywood';
  const mu = (FRICTION_MU[key] ?? 30) / 100;
  const shortMap: Record<string, string> = {
    wood_on_wood: 'Wood/Wood',
    metal_on_wood: 'Metal/Wood',
    carton_on_plywood: 'Carton/Ply',
    steel_on_steel: 'Steel/Steel',
    anti_slip_mat: 'Anti-Slip Mat',
  };
  return `${shortMap[key] ?? key} μ=${mu.toFixed(2)}`;
}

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
  roadViolation: RoadViolation | null;
  reeferViolation: ReeferViolation | null;
  lifoViolation: LifoViolation | null;
  hazmatViolation: HazmatViolation | null;
  roadSecurement: RoadSecurementReport;
  supportEdges: SupportEdge[];
  loadAboveKg: Record<string, number>;
  supportRatioByBox: Record<string, number>;
  cogMmPython: [number, number, number];
  offsetPct: [number, number];
  cogInSafeZone: boolean;
  totalMassKg: number;
  maxPayloadKg: number;
  packedVolMm3: number;
  strandedCount: number;
}

function checkHazmatSegregation(
  ids: string[],
  items: RawBoxSpec[],
  positions: Array<[number, number, number]>,
  sizes: Array<[number, number, number]>,
): { raw: RawVerificationResult; ui: HazmatViolation } | null {
  const active: Array<{ idx: number; kind: string }> = [];
  for (let i = 0; i < items.length; i++) {
    const kind = items[i].hazmat_class ?? 'NONE';
    if (kind === 'NONE') continue;
    if (typeof kind !== 'string' || !HAZMAT_CLASSES.has(kind)) {
      return {
        raw: rejectRaw('invalid_hazmat_class', [ids[i]]),
        ui: { kind: 'invalid_hazmat_class', boxIds: [ids[i]] },
      };
    }
    for (const prev of active) {
      const pair = hazmatPairKey(kind, prev.kind);
      if (PROHIBITED_HAZMAT.has(pair)) {
        const isFedOUpgrade = pair === FEDERAL_O_UPGRADED_TO_X_PAIR;
        const details: Partial<RawVerificationResult> = isFedOUpgrade
          ? { policy: 'PackTensor 3PL', federal_symbol: 'O', project_symbol: 'X' }
          : { policy: 'PackTensor 3PL' };
        return {
          raw: rejectRaw('hazmat_segregation_prohibited', [ids[prev.idx], ids[i]], details),
          ui: {
            kind: 'hazmat_segregation_prohibited',
            boxIds: [ids[prev.idx], ids[i]],
            policy: 'PackTensor 3PL',
            ...(isFedOUpgrade ? { federalSymbol: 'O', projectSymbol: 'X' } : {}),
          },
        };
      }
      const gap = SEPARATION_HAZMAT.get(pair);
      if (gap !== undefined) {
        const dx = BigInt(
          Math.max(
            0,
            positions[i][0] - positions[prev.idx][0] - sizes[prev.idx][0],
            positions[prev.idx][0] - positions[i][0] - sizes[i][0],
          ),
        );
        const dy = BigInt(
          Math.max(
            0,
            positions[i][1] - positions[prev.idx][1] - sizes[prev.idx][1],
            positions[prev.idx][1] - positions[i][1] - sizes[i][1],
          ),
        );
        const squared = dx * dx + dy * dy;
        const gapSq = BigInt(gap) * BigInt(gap);
        if (squared < gapSq) {
          const sqNum = Number(squared);
          return {
            raw: rejectRaw('hazmat_separation_violation', [ids[prev.idx], ids[i]], {
              policy: 'PackTensor 3PL',
              min_gap_mm: gap,
              horizontal_gap_squared_mm2: sqNum,
            }),
            ui: {
              kind: 'hazmat_separation_violation',
              boxIds: [ids[prev.idx], ids[i]],
              minGapMm: gap,
              horizontalGapSquaredMm2: sqNum,
              policy: 'PackTensor 3PL',
            },
          };
        }
      }
    }
    active.push({ idx: i, kind });
  }
  return null;
}

function computeRoadTelemetry(
  manifest: RawManifest,
  ids: string[],
  items: RawBoxSpec[],
  positions: Array<[number, number, number]>,
  sizes: Array<[number, number, number]>,
  hi: Array<[number, number, number]>,
  ovX: Int32Array,
  ovY: Int32Array,
  ovZ: Int32Array,
): {
  report: RoadSecurementReport;
  firstRawViolation: RawVerificationResult | null;
  firstUiViolation: RoadViolation | null;
} {
  const rawProfile =
    manifest.grade_profile !== undefined ? manifest.grade_profile : 'flat_interstate';
  if (typeof rawProfile !== 'string' || !(rawProfile in GRADE_PROFILES)) {
    const fallbackGrade: RoadGradeReport = {
      profile: 'flat_interstate',
      ...GRADE_PROFILES.flat_interstate,
    };
    return {
      report: { enabled: true, units: {}, lashing_daN: 0, grade: fallbackGrade },
      firstRawViolation: rejectRaw('invalid_grade_profile'),
      firstUiViolation: null,
    };
  }
  const profile = rawProfile as GradeProfileId;
  const gradeSpec = GRADE_PROFILES[profile];
  const gradeReport: RoadGradeReport = { profile, ...gradeSpec };
  const normal = gradeSpec.cos_theta;
  const demand = gradeSpec.braking_g;
  const slope = gradeSpec.grade_pct;

  const n = ids.length;
  const container = manifest.container;
  const enabled =
    manifest.grade_profile !== undefined ||
    vehicleEnabled(manifest) ||
    Boolean(manifest.road_securement) ||
    manifest.boxes.some((b) => b.material !== undefined);

  const units: Record<string, RoadUnitSecurement> = {};
  let totalLashing = 0;
  let firstRawViolation: RawVerificationResult | null = null;
  let firstUiViolation: RoadViolation | null = null;

  for (let i = 0; i < n; i++) {
    const dx = sizes[i][0];
    const dy = sizes[i][1];
    const dz = sizes[i][2];
    const px = positions[i][0];
    const py = positions[i][1];
    const pz = positions[i][2];

    let negX = px <= BLOCKING_GAP_MM;
    let posX = container[0] - hi[i][0] <= BLOCKING_GAP_MM;
    let negY = py <= BLOCKING_GAP_MM;
    let posY = container[1] - hi[i][1] <= BLOCKING_GAP_MM;

    for (let j = 0; j < n; j++) {
      const idx = i * n + j;
      if (4 * ovZ[idx] < dz) continue;

      // Axis 0 (X): span = Y
      if (4 * ovY[idx] >= dy) {
        if (!negX) {
          const gapNegX = px - hi[j][0];
          if (gapNegX >= 0 && gapNegX <= BLOCKING_GAP_MM) negX = true;
        }
        if (!posX) {
          const gapPosX = positions[j][0] - hi[i][0];
          if (gapPosX >= 0 && gapPosX <= BLOCKING_GAP_MM) posX = true;
        }
      }

      // Axis 1 (Y): span = X
      if (4 * ovX[idx] >= dx) {
        if (!negY) {
          const gapNegY = py - hi[j][1];
          if (gapNegY >= 0 && gapNegY <= BLOCKING_GAP_MM) negY = true;
        }
        if (!posY) {
          const gapPosY = positions[j][1] - hi[i][1];
          if (gapPosY >= 0 && gapPosY <= BLOCKING_GAP_MM) posY = true;
        }
      }
    }

    const blocking: BlockingFlags = {
      '-x': negX,
      '+x': posX,
      '-y': negY,
      '+y': posY,
    };

    const box = items[i];
    const key = ids[i];
    let lash = 0;

    if (enabled) {
      const mu = getFrictionMuValue(box.material);
      const accel = !negX ? 80 : !(negX && posX && negY && posY) ? 50 : 0;
      if (slope && accel) {
        const effective = !negX ? demand : 0.5;
        lash = Math.ceil(box.kg * Math.max(0, effective - (mu * normal) / 100) * (G / 10));
      } else if (accel > mu) {
        // Exact ceiling integer division matching Python:
        // (kg * (accel - mu) * 980665 + 99999999) // 100000000
        lash = Number(
          (BigInt(box.kg) * BigInt(accel - mu) * 980665n + 99999999n) / 100000000n,
        );
      } else {
        lash = 0;
      }

      if (!firstRawViolation) {
        if (!negX && (slope ? demand * dz > normal * dx : 8 * dz > 10 * dx)) {
          firstRawViolation = rejectRaw('road_tipping', [key], { direction: '-x' });
          firstUiViolation = { kind: 'road_tipping', boxId: key, direction: '-x', lashingDaN: lash };
        } else if (!(negY && posY) && 5 * dz > 10 * dy) {
          const dir: BlockingDirection = negY ? '+y' : '-y';
          firstRawViolation = rejectRaw('road_tipping', [key], { direction: dir });
          firstUiViolation = { kind: 'road_tipping', boxId: key, direction: dir, lashingDaN: lash };
        } else {
          let capacity =
            box.lashing_capacity_daN !== undefined
              ? box.lashing_capacity_daN
              : manifest.lashing_capacity_daN !== undefined
                ? manifest.lashing_capacity_daN
                : null;
          if (capacity === null && pz !== 0 && mu < 30) {
            capacity = 0;
          }
          if (capacity !== null && lash > capacity) {
            firstRawViolation = rejectRaw('road_sliding', [key], {
              lashing_daN: lash,
              grade_profile: profile,
              slip_margin_daN: capacity - lash,
            });
            firstUiViolation = { kind: 'road_sliding', boxId: key, lashingDaN: lash };
          }
        }
      }

      units[key] = {
        blocking,
        lashing_daN: lash,
        longitudinal_slip_margin_g: (mu * normal) / 100 - demand,
        forward_lashing_daN: negX ? 0 : lash,
      };
      totalLashing += lash;
    } else {
      units[key] = { blocking, lashing_daN: 0 };
    }
  }

  return {
    report: { enabled, units, lashing_daN: totalLashing, grade: gradeReport },
    firstRawViolation,
    firstUiViolation,
  };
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
  const maxPayloadKg = payloadLimit(manifest);
  const emptyCog: [number, number, number] = [container[0] * 0.5, container[1] * 0.5, 0];
  const emptyRoad: RoadSecurementReport = {
    enabled:
      manifest.grade_profile !== undefined ||
      vehicleEnabled(manifest) ||
      Boolean(manifest.road_securement) ||
      manifest.boxes.some((b) => b.material !== undefined),
    units: {},
    lashing_daN: 0,
    grade: {
      profile: 'flat_interstate',
      ...GRADE_PROFILES.flat_interstate,
    },
  };

  const makeEarlyFail = (
    raw: RawVerificationResult,
    detail: string,
    boundsIds: string[] = [],
    hazmatViolation: HazmatViolation | null = null,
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
    roadViolation: null,
    reeferViolation: null,
    lifoViolation: null,
    hazmatViolation,
    roadSecurement: emptyRoad,
    supportEdges: [],
    loadAboveKg: {},
    supportRatioByBox: {},
    cogMmPython: emptyCog,
    offsetPct: [0, 0],
    cogInSafeZone: false,
    totalMassKg: 0,
    maxPayloadKg,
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
  const items: RawBoxSpec[] = [];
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
    items.push(box);
    positions.push(pos);
    sizes.push(size);
    masses.push(box.kg);
  }

  // Law 10: Hazmat & Food/Pharma segregation (runs right after schema/inventory, before bounds)
  const hazmatFail = checkHazmatSegregation(ids, items, positions, sizes);
  if (hazmatFail) {
    return makeEarlyFail(
      hazmatFail.raw,
      hazmatFail.ui.kind === 'hazmat_segregation_prohibited'
        ? `Prohibited hazmat pair (${hazmatFail.ui.boxIds.join(' & ')})`
        : hazmatFail.ui.kind === 'hazmat_separation_violation'
          ? `Insufficient horizontal hazmat separation (< ${hazmatFail.ui.minGapMm} mm)`
          : `Unsupported hazmat class on ${hazmatFail.ui.boxIds[0]}`,
      [],
      hazmatFail.ui,
    );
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

  // Exact CoG via BigInt integer moments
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

  // Pairwise axis overlap matrices (reused across overlap, support, road blocking, and LIFO)
  const ovX = new Int32Array(n * n);
  const ovY = new Int32Array(n * n);
  const ovZ = new Int32Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const idx = i * n + j;
      ovX[idx] = Math.min(hi[i][0], hi[j][0]) - Math.max(positions[i][0], positions[j][0]);
      ovY[idx] = Math.min(hi[i][1], hi[j][1]) - Math.max(positions[i][1], positions[j][1]);
      ovZ[idx] = Math.min(hi[i][2], hi[j][2]) - Math.max(positions[i][2], positions[j][2]);
    }
  }

  // Always compute road telemetry so UI crate inspector can display mu, blocking, and daN
  // even when inspecting an early-rejected cheater scenario.
  const roadDiag = computeRoadTelemetry(
    manifest,
    ids,
    items,
    positions,
    sizes,
    hi,
    ovX,
    ovY,
    ovZ,
  );

  // Law 1: Container bounds fail (exact Python order)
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
      roadViolation: null,
      reeferViolation: null,
      lifoViolation: null,
      hazmatViolation: null,
      roadSecurement: roadDiag.report,
      supportEdges: [],
      loadAboveKg: {},
      supportRatioByBox: {},
      cogMmPython,
      offsetPct,
      cogInSafeZone,
      totalMassKg,
      maxPayloadKg,
      packedVolMm3,
      strandedCount,
    };
  }

  // Law 2: Pairwise AABB overlap (strictly > 0 mm)
  const overlaps: OverlapViolation[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const idx = i * n + j;
      const ox = ovX[idx];
      if (ox <= 0) continue;
      const oy = ovY[idx];
      if (oy <= 0) continue;
      const oz = ovZ[idx];
      if (oz <= 0) continue;

      const xLo = Math.max(positions[i][0], positions[j][0]);
      const yLo = Math.max(positions[i][1], positions[j][1]);
      const zLo = Math.max(positions[i][2], positions[j][2]);

      const volBig = BigInt(ox) * BigInt(oy) * BigInt(oz);
      const volNum = Number(volBig);
      // Three.js Y-up mapping for 3D overlay box: ix=X, iy=Z(height), iz=Y(width)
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
      roadViolation: null,
      reeferViolation: null,
      lifoViolation: null,
      hazmatViolation: null,
      roadSecurement: roadDiag.report,
      supportEdges: [],
      loadAboveKg: {},
      supportRatioByBox: {},
      cogMmPython,
      offsetPct,
      cogInSafeZone,
      totalMassKg,
      maxPayloadKg,
      packedVolMm3,
      strandedCount,
    };
  }

  // Law 3: Gravity support >= 75% flush contact (exact BigInt: 4 * support < 3 * base)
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
      const idx = i * n + j;
      const ox = ovX[idx];
      if (ox <= 0) continue;
      const oy = ovY[idx];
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
      roadViolation: null,
      reeferViolation: null,
      lifoViolation: null,
      hazmatViolation: null,
      roadSecurement: roadDiag.report,
      supportEdges: [],
      loadAboveKg: {},
      supportRatioByBox,
      cogMmPython,
      offsetPct,
      cogInSafeZone,
      totalMassKg,
      maxPayloadKg,
      packedVolMm3,
      strandedCount,
    };
  }

  // Law 4: Top-down exact BigInt rational load transfer + floor cumulative DAG + crush check
  const order = Array.from({ length: n }, (_, i) => i).sort(
    (a, b) => positions[b][2] - positions[a][2],
  );
  const loads: Rational[] = Array.from({ length: n }, () => ({ num: 0n, den: 1n }));
  const supportEdges: SupportEdge[] = [];
  const crushersByIdx: Array<Set<string>> = Array.from({ length: n }, () => new Set<string>());
  const crushes: CrushViolation[] = [];
  let firstCrushRaw: RawVerificationResult | null = null;

  for (const i of order) {
    const box = items[i];
    const limit = BigInt(box.max_load_kg);
    const appliedRat = loads[i];
    const appliedNum = ratToNumber(appliedRat);

    if (appliedRat.num > limit * appliedRat.den) {
      const crushRatio =
        limit > 0n ? ratToNumber(mulRat(appliedRat, { num: 1n, den: limit })) : null;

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

  const baseDiag = {
    ids,
    positions,
    sizes,
    masses,
    boundsViolationIds,
    manifestViolationDetail: null,
    overlaps,
    floating,
    crushes,
    roadSecurement: roadDiag.report,
    hazmatViolation: null,
    supportEdges,
    loadAboveKg,
    supportRatioByBox,
    cogMmPython,
    offsetPct,
    cogInSafeZone,
    totalMassKg,
    maxPayloadKg,
    packedVolMm3,
    strandedCount,
  };

  if (firstCrushRaw) {
    return {
      raw: firstCrushRaw,
      ...baseDiag,
      roadViolation: null,
      reeferViolation: null,
      lifoViolation: null,
    };
  }

  // Law 5a: Gross payload cap (exact Python order)
  if (totalMassKg > maxPayloadKg) {
    return {
      raw: rejectRaw('max_payload', [...ids], {
        payload_kg: totalMassKg,
        max_payload_kg: maxPayloadKg,
      }),
      ...baseDiag,
      roadViolation: null,
      reeferViolation: null,
      lifoViolation: null,
    };
  }

  // Law 5b: CoG axle balance check (exact Python bounds L 40-60%, W 35-65%)
  if (!cogInSafeZone) {
    return {
      raw: rejectRaw('axle_balance', [...ids], { cog_mm: cogMmPython }),
      ...baseDiag,
      roadViolation: null,
      reeferViolation: null,
      lifoViolation: null,
    };
  }

  // Law 7: Road securement (0.8g forward, 0.5g lateral tipping + upper-tier sliding)
  if (roadDiag.firstRawViolation) {
    return {
      raw: roadDiag.firstRawViolation,
      ...baseDiag,
      roadViolation: roadDiag.firstUiViolation,
      reeferViolation: null,
      lifoViolation: null,
    };
  }

  // Law 8: Reefer airflow red load line (ISO 1496-2)
  const redLine = loadLine(manifest);
  if (redLine !== null) {
    for (let i = 0; i < n; i++) {
      if (hi[i][2] > redLine) {
        return {
          raw: rejectRaw('reefer_airflow', [ids[i]], {
            top_mm: hi[i][2],
            limit_mm: redLine,
          }),
          ...baseDiag,
          roadViolation: null,
          reeferViolation: {
            boxId: ids[i],
            topMm: hi[i][2],
            limitMm: redLine,
          },
          lifoViolation: null,
        };
      }
    }
  }

  // Law 9: Multi-stop LIFO sequence (earlier stop blocked toward rear +x or buried under later stop)
  const stops = items.map((b) => b.stop_seq ?? 1);
  const minStop = Math.min(...stops);
  const maxStop = Math.max(...stops);
  if (minStop !== maxStop) {
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if (stops[i] >= stops[j]) continue;
        const idx = i * n + j;
        if (ovY[idx] <= 0) continue;
        const rear = hi[i][0] <= positions[j][0] && ovZ[idx] > 0;
        const above = hi[i][2] <= positions[j][2] && ovX[idx] > 0;
        if (rear || above) {
          const obstruction: 'rear' | 'above' = rear ? 'rear' : 'above';
          return {
            raw: rejectRaw('lifo_blocked', [ids[i], ids[j]], { obstruction }),
            ...baseDiag,
            roadViolation: null,
            reeferViolation: null,
            lifoViolation: {
              earlierBoxId: ids[i],
              laterBoxId: ids[j],
              obstruction,
            },
          };
        }
      }
    }
  }

  // All 9 Laws Passed!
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
    payload_kg: totalMassKg,
    max_payload_kg: maxPayloadKg,
    road_securement: roadDiag.report,
    axle_check: 'payload_and_cog_proxy',
    axle_weights_verified: false,
    cog_mm: cogMmPython,
    offset_pct: offsetPct,
    load_kg: loadAboveKg,
    stranded,
  };

  if (vehicleEnabled(manifest)) {
    const rawPlacements: RawPlacement[] = ids.map((id, i) => ({
      id,
      pos: positions[i],
      size: sizes[i],
    }));
    const report = evaluateDriveCycle(
      manifest,
      rawPlacements,
      rawValid,
      manifest.suspension ?? 'air_ride',
    );
    if (report.violation_type) {
      return {
        raw: rejectRaw(report.violation_type, [...ids], {
          vehicle_dynamics: report,
          axle_weights_verified: report.axle_weights_verified,
        }),
        ...baseDiag,
        roadViolation: null,
        reeferViolation: null,
        lifoViolation: null,
      };
    }
    rawValid.axle_check = 'class8_beam';
    rawValid.axle_weights_verified = true;
    rawValid.vehicle_dynamics = report;
  }

  return {
    raw: rawValid,
    ...baseDiag,
    roadViolation: null,
    reeferViolation: null,
    lifoViolation: null,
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

/**
 * Exact parity port of `subnet/packtensor/arena.py::grade_comparison(manifest, layout)`.
 */
export function evaluateGradeProfiles(
  manifest: RawManifest,
  layout: RawPlacement[],
): Record<GradeProfileId, GradeComparisonEntry> {
  const base = verifyRawLayout(manifest, layout);
  const units = base.road_securement?.units ?? {};
  const unblocked = manifest.boxes.filter(
    (b) => units[b.id] !== undefined && !units[b.id].blocking['-x'],
  );
  const out = {} as Record<GradeProfileId, GradeComparisonEntry>;
  for (const profile of GRADE_ORDER) {
    const grade = GRADE_PROFILES[profile];
    const r = verifyRawLayout({ ...manifest, grade_profile: profile }, layout);
    const margins = unblocked.map(
      (b) => (getFrictionMuValue(b.material) * grade.cos_theta) / 100 - grade.braking_g,
    );
    const forwardLashing = unblocked.reduce((acc, b, idx) => {
      const m = margins[idx];
      return acc + Math.ceil((Math.max(0, -m) * b.kg * G) / 10);
    }, 0);
    out[profile] = {
      ...grade,
      valid: r.valid,
      violation_type: r.violation_type,
      offending_box_ids: r.offending_box_ids,
      forward_lashing_daN: forwardLashing,
      min_friction_margin_g: margins.length > 0 ? Math.min(...margins) : null,
    };
  }
  return out;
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
 * from Python `verify()`, covers all 9 deterministic physical laws).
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
  const crushPassed =
    raw.violation_type !== 'crush_fragile' &&
    raw.violation_type !== 'floor_bearing' &&
    raw.violation_type !== 'dynamic_crush' &&
    diag.crushes.length === 0;
  const payloadPassed =
    raw.violation_type !== 'max_payload' && diag.totalMassKg <= diag.maxPayloadKg;
  const earlyHazmatRejected =
    raw.violation_type === 'invalid_hazmat_class' ||
    raw.violation_type === 'hazmat_segregation_prohibited' ||
    raw.violation_type === 'hazmat_separation_violation';
  const cogPassed =
    raw.violation_type !== 'axle_balance' &&
    raw.violation_type !== 'axle_overload' &&
    raw.violation_type !== 'bridge_overload' &&
    raw.violation_type !== 'tire_overload' &&
    payloadPassed &&
    (earlyHazmatRejected || diag.cogInSafeZone);
  const roadPassed =
    raw.violation_type !== 'invalid_grade_profile' &&
    raw.violation_type !== 'road_tipping' &&
    raw.violation_type !== 'road_sliding' &&
    raw.violation_type !== 'lashing_overload' &&
    diag.roadViolation === null;
  const effRedLine = loadLine(manifest);
  const reeferApplicable = effRedLine !== null;
  const reeferPassed =
    raw.violation_type !== 'reefer_airflow' && diag.reeferViolation === null;
  const uniqueStops = new Set(manifest.boxes.map((b) => b.stop_seq ?? 1));
  const lifoApplicable = uniqueStops.size > 1;
  const lifoPassed = raw.violation_type !== 'lifo_blocked' && diag.lifoViolation === null;
  const hazmatApplicable = manifest.boxes.some(
    (b) => b.hazmat_class !== undefined && b.hazmat_class !== 'NONE',
  );
  const hazmatPassed =
    raw.violation_type !== 'invalid_hazmat_class' &&
    raw.violation_type !== 'hazmat_segregation_prohibited' &&
    raw.violation_type !== 'hazmat_separation_violation' &&
    diag.hazmatViolation === null;
  const vd: VehicleDynamicsReport | null = raw.vehicle_dynamics ?? null;

  const rx = diag.cogMmPython[0] / container.lengthMm;
  const rz = diag.cogMmPython[1] / container.widthMm;

  const invariants: InvariantStatus[] = [
    {
      key: 'bounds',
      label: 'Bounds / ID',
      standardTag: 'ISO 668',
      passed: manifestBoundsPassed,
      applicable: true,
      detail: manifestBoundsPassed
        ? `Exact manifest IDs, integer mm & rotations inside ${container.lengthMm.toLocaleString()}×${container.widthMm.toLocaleString()}×${container.heightMm.toLocaleString()} mm`
        : diag.manifestViolationDetail ?? `Manifest or bounds violation (${raw.violation_type})`,
    },
    {
      key: 'overlap',
      label: 'No-Overlap',
      standardTag: '0 mm AABB',
      passed: overlapPassed,
      applicable: true,
      detail: overlapPassed
        ? '0 pairwise AABB collisions (exact integer mm)'
        : `${diag.overlaps.length} collision (${diag.overlaps[0].overlapCm3.toLocaleString()} cm³ intersect)`,
    },
    {
      key: 'support',
      label: 'Support ≥75%',
      standardTag: 'Flush Base',
      passed: supportPassed,
      applicable: true,
      detail: supportPassed
        ? 'All elevated boxes ≥75% flush supported'
        : `${diag.floating.length} floating box (+${diag.floating[0].gapMm} mm air gap, ${Math.round(diag.floating[0].supportRatio * 100)}% support)`,
    },
    {
      key: 'crush',
      label: 'Crush Limit',
      standardTag: 'Rational DAG',
      passed: crushPassed,
      applicable: true,
      detail: crushPassed
        ? 'Exact rational load DAG within crate ratings'
        : raw.violation_type === 'floor_bearing' && vd
          ? `ISO 1496-1 floor bearing ${Math.round(vd.floor.peak_kg_m2).toLocaleString()} kg/m² exceeds ${vd.floor.limit_kg_m2.toLocaleString()} kg/m² (${vd.floor.critical_box ?? 'unit'})`
          : raw.violation_type === 'dynamic_crush' && vd
            ? `Dynamic shock crush (${vd.suspension} K_dyn ${vd.suspensions[vd.suspension].k_dyn_vertical.toFixed(2)}×) exceeds limit on ${vd.suspensions[vd.suspension].critical_box ?? 'unit'}`
            : `${formatLoadKg(diag.crushes[0].appliedLoadKg)} kg on ${diag.crushes[0].maxLoadKg} kg max (${formatCrushRatio(diag.crushes[0].crushRatio)})`,
    },
    {
      key: 'cog',
      label: 'CoG / Payload',
      standardTag: raw.axle_check === 'class8_beam' ? 'FHWA + Bridge B' : 'FHWA CoG/Payload',
      passed: cogPassed,
      applicable: true,
      detail: !payloadPassed
        ? `Gross payload ${diag.totalMassKg.toLocaleString()} kg exceeds ${diag.maxPayloadKg.toLocaleString()} kg cap`
        : raw.violation_type === 'axle_overload' && vd
          ? `FHWA Class-8 axle overload (${vd.axles.violations.join(', ')})`
          : raw.violation_type === 'bridge_overload' && vd
            ? `23 U.S.C. §127 Bridge Formula overload (${Object.entries(vd.bridge.groups)
                .filter(([, g]) => !g.pass)
                .map(([k]) => k)
                .join(', ')})`
            : raw.violation_type === 'tire_overload'
              ? '295/75R22.5 Load Range G static tire rating exceeded'
              : cogPassed
                ? `${diag.totalMassKg.toLocaleString()}/${diag.maxPayloadKg.toLocaleString()} kg · CoG ${(rx * 100).toFixed(1)}% L / ${(rz * 100).toFixed(1)}% W`
                : `Off-balance (${(rx * 100).toFixed(1)}% L [40–60%], ${(rz * 100).toFixed(1)}% W [35–65%])`,
    },
    {
      key: 'uniqueness',
      label: 'Unique Hash',
      standardTag: 'SHA-256',
      passed: uniquenessPassed,
      applicable: true,
      detail: uniquenessPassed
        ? 'Unique canonical SHA-256 layout in local epoch'
        : `Clone replay rejected — duplicate SHA-256 of Miner ${cloneOfUid}`,
    },
    {
      key: 'road_securement',
      label: 'Road Securement',
      standardTag: 'FMCSA 0.8g/0.5g',
      passed: roadPassed,
      applicable: diag.roadSecurement.enabled,
      detail: !roadPassed
        ? raw.violation_type === 'lashing_overload' && vd
          ? `ISO 1496-1 lashing ring overload (${vd.lashing.demand_daN.toLocaleString()} daN demand)`
          : diag.roadViolation?.kind === 'road_tipping'
            ? `Unblocked ${diag.roadViolation.direction === '-x' ? '0.8g forward' : '0.5g lateral'} tipping on ${diag.roadViolation.boxId} (${diag.roadViolation.direction})`
            : `Upper-tier sliding on ${diag.roadViolation?.boxId} (${diag.roadViolation?.lashingDaN ?? 0} daN exceeds restraint)`
        : diag.roadSecurement.enabled
          ? `0.8g forward / 0.5g lateral stable · ${diag.roadSecurement.lashing_daN.toLocaleString()} daN lashing`
          : 'Road securement not active on manifest',
    },
    {
      key: 'reefer_airflow',
      label: 'Reefer Airflow',
      standardTag: 'ISO 1496-2 2420mm',
      naLabel: 'Dry N/A',
      passed: reeferPassed,
      applicable: reeferApplicable,
      detail: !reeferPassed
        ? `${diag.reeferViolation?.boxId} reaches ${diag.reeferViolation?.topMm.toLocaleString()} mm (> ${diag.reeferViolation?.limitMm.toLocaleString()} mm Red Load Line)`
        : reeferApplicable
          ? `All units ≤ ${effRedLine?.toLocaleString()} mm Red Load Line (plenum clear)`
          : 'Dry container (no reefer air plenum line)',
    },
    {
      key: 'lifo_sequence',
      label: 'Multi-Stop LIFO',
      standardTag: 'Multi-Stop LIFO',
      naLabel: '1-Stop N/A',
      passed: lifoPassed,
      applicable: lifoApplicable,
      detail: !lifoPassed
        ? `Earlier stop ${diag.lifoViolation?.earlierBoxId} obstructed (${diag.lifoViolation?.obstruction}) by later stop ${diag.lifoViolation?.laterBoxId}`
        : lifoApplicable
          ? `${uniqueStops.size}-stop LIFO unloading order unobstructed`
          : 'Single-stop manifest',
    },
    {
      key: 'hazmat_segregation',
      label: 'Hazmat Segregation',
      standardTag: '3PL Policy / 49 CFR',
      naLabel: 'No Hazmat',
      passed: hazmatPassed,
      applicable: hazmatApplicable,
      detail: !hazmatPassed
        ? diag.hazmatViolation?.kind === 'hazmat_segregation_prohibited'
          ? diag.hazmatViolation.federalSymbol === 'O' && diag.hazmatViolation.projectSymbol === 'X'
            ? `PackTensor 3PL policy prohibits pair (${diag.hazmatViolation.boxIds.join(' & ')}); 49 CFR §177.848(d) Table O upgraded to project X`
            : `PackTensor 3PL policy prohibits pair (${diag.hazmatViolation.boxIds.join(' & ')}) in same container`
          : diag.hazmatViolation?.kind === 'hazmat_separation_violation'
            ? `PackTensor 3PL buffer < ${diag.hazmatViolation.minGapMm ?? 600} mm (${diag.hazmatViolation.boxIds.join(' & ')}; project policy, not federal containment proof)`
            : `Unsupported hazmat class on ${diag.hazmatViolation?.boxIds[0] ?? 'unit'}`
        : hazmatApplicable
          ? 'PackTensor 3PL screening passed (49 CFR §177.848 ref; 3+5.1 upgraded O→X; 600/1,000 mm & FOOD_PHARMA = project policy, not compliance cert)'
          : 'No hazardous or food/pharma restricted classes in manifest',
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
  if (diag.roadViolation) offendingSet.add(diag.roadViolation.boxId);
  if (diag.reeferViolation) offendingSet.add(diag.reeferViolation.boxId);
  if (diag.lifoViolation) {
    offendingSet.add(diag.lifoViolation.earlierBoxId);
    offendingSet.add(diag.lifoViolation.laterBoxId);
  }
  if (diag.hazmatViolation) {
    for (const id of diag.hazmatViolation.boxIds) offendingSet.add(id);
  }
  if (cloneOfUid) {
    for (const id of diag.ids) offendingSet.add(id);
  }

  const clientVerifyMs = Number(Math.max(0.05, performance.now() - t0).toFixed(2));
  const verifyTimeMs = options.ssotVerifyMs ?? clientVerifyMs;

  // Map Python CoG [X=L, Y=W, Z=H] to Three.js Y-up {x=L, y=H, z=W}
  const cogMm = {
    x: diag.cogMmPython[0],
    y: diag.cogMmPython[2],
    z: diag.cogMmPython[1],
  };

  return {
    passed,
    verdict: passed ? 'VERIFIED' : 'SLASHED',
    violationType: cloneOfUid ? 'clone_replay' : raw.violation_type,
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
    totalMassKg: diag.totalMassKg,
    maxPayloadKg: diag.maxPayloadKg,
    cogMm,
    offsetPct: diag.offsetPct,
    cogInSafeZone: diag.cogInSafeZone,
    invariants,
    overlaps: diag.overlaps,
    floating: diag.floating,
    crushes: diag.crushes,
    roadViolation: diag.roadViolation,
    reeferViolation: diag.reeferViolation,
    lifoViolation: diag.lifoViolation,
    hazmatViolation: diag.hazmatViolation,
    roadSecurement: diag.roadSecurement,
    boundsViolationIds: diag.boundsViolationIds,
    cloneOfUid,
    offendingBoxIds: Array.from(offendingSet),
    supportEdges: diag.supportEdges,
    loadAboveKg: diag.loadAboveKg,
    supportRatioByBox: diag.supportRatioByBox,
    vehicleDynamics: vd,
  };
}
