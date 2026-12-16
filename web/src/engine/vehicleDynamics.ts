import type {
  AerodynamicsReport,
  AxleLimitsKg,
  AxleWeightsReport,
  BridgeGroupReport,
  BridgeReport,
  CabType,
  CarbonSavingsReport,
  CrosswindReport,
  DriveCycleReport,
  EquipmentPresetId,
  FloorBearingReport,
  FuelPct,
  FuelStateReport,
  GradeProfileId,
  GradeProfileSpec,
  InertiaBoxForces,
  InertiaReport,
  LashingReport,
  RawManifest,
  RawPlacement,
  RawVerificationResult,
  SuspensionProfileReport,
  SuspensionSpectrum,
  SuspensionType,
  TireGroupReport,
  TiresReport,
  VehicleDynamicsReport,
} from '../data/schema';

/**
 * Exact Python-TS parity port of `subnet/packtensor/vehicle_dynamics.py` & `carbon.py`.
 * Class-8 screening model: two-beam FHWA 23 CFR §658.17 axles, 23 U.S.C. §127 10-group
 * Federal Bridge Formula B, Interstate mountain corridor grades (0% / 6.0% / 7.0% / 7.5%),
 * EPA SmartWay & GLEC WTW diesel/CO2 accounting, Double Coin 295/75R22.5 Load Range G tires,
 * ASTM D4169-16 PSD (air-ride vs leaf-spring), ISO 1496-1 floor bearing & lashing rings,
 * parallel-axis inertia tensor, SAE J1252 cruise drag, and 50 mph crosswind SRT screening.
 */

export const G = 9.80665;
export const WB = 4826;
export const FIFTH = 305;
export const KINGPIN = 762;
export const REAR = 10668;
export const SPAN = REAR - KINGPIN;
export const TRACK = 1.83; // m
export const DECK = 1.22; // m

export interface EquipmentPresetPhysics {
  dimensions: readonly [number, number, number];
  payload: number;
  tare: number;
  rear: number;
  red_line: number | null;
}

export const EQUIPMENT_PRESETS: Record<EquipmentPresetId, EquipmentPresetPhysics> = {
  '20ft_std': {
    dimensions: [5898, 2352, 2393],
    payload: 28200,
    tare: 2200,
    rear: 4750,
    red_line: null,
  },
  '40ft_std': {
    dimensions: [12032, 2352, 2393],
    payload: 26700,
    tare: 3750,
    rear: 10668,
    red_line: null,
  },
  '40ft_hc': {
    dimensions: [12032, 2352, 2698],
    payload: 26480,
    tare: 3900,
    rear: 10668,
    red_line: null,
  },
  '40ft_reefer': {
    dimensions: [11583, 2286, 2544],
    payload: 26480,
    tare: 4500,
    rear: 10200,
    red_line: 2420,
  },
  '53ft_van': {
    dimensions: [16002, 2500, 2743],
    payload: 20412,
    tare: 6800,
    rear: 13250,
    red_line: null,
  },
};

/** Explicit fields override presets. With neither, preserve legacy inference. */
export function vehicleInputs(manifest: RawManifest): {
  cold: boolean;
  tare: number;
  rear: number | undefined;
} {
  const preset = manifest.equipment_preset ? EQUIPMENT_PRESETS[manifest.equipment_preset] : undefined;
  const defaultCold = preset
    ? preset.red_line !== null
    : manifest.reefer_max_load_height_mm !== undefined ||
      manifest.scenario_id === 'insulated_pharma';
  const cold = manifest.is_reefer !== undefined ? manifest.is_reefer : defaultCold;
  const tare = manifest.container_tare_kg ?? (preset ? preset.tare : cold ? 4500 : 3900);
  const rear =
    manifest.trailer_axle_x_mm ??
    manifest.trailer_rear_mm ??
    (preset ? preset.rear : undefined);
  return { cold, tare, rear };
}

export function effectiveSpan(rear?: number): number {
  return rear === undefined ? SPAN : Math.max(2000, rear - KINGPIN);
}

export function payloadLimit(manifest: RawManifest): number {
  const preset = manifest.equipment_preset ? EQUIPMENT_PRESETS[manifest.equipment_preset] : undefined;
  return manifest.max_payload_kg ?? (preset ? preset.payload : 26480);
}

export function loadLine(manifest: RawManifest): number | null {
  const preset = manifest.equipment_preset ? EQUIPMENT_PRESETS[manifest.equipment_preset] : undefined;
  const defaultLine = preset && (manifest.is_reefer ?? true) ? preset.red_line : null;
  return manifest.reefer_max_load_height_mm ?? defaultLine;
}

export const AXLE_LIMITS_KG: AxleLimitsKg = {
  steer_kg: 5443,
  drive_tandem_kg: 15422,
  trailer_tandem_kg: 15422,
  gvw_kg: 36287,
};

const CABS: Record<CabType, readonly [number, number, number, number]> = {
  day_cab: [3960, 3297, 110, 0],
  sleeper_cab: [4450, 3941, 85, 95],
};

const PROFILES: Record<SuspensionType, readonly [number, number, number]> = {
  air_ride: [1.5, 0.25, 1.85e6],
  leaf_spring: [3.5, 0.15, 2.4e6],
};

const PSD: ReadonlyArray<readonly [number, number]> = [
  [1, 0.00072],
  [3, 0.018],
  [4, 0.018],
  [6, 0.00072],
  [12, 0.00072],
  [16, 0.0036],
  [25, 0.0036],
  [30, 0.00072],
  [40, 0.0036],
  [80, 0.0036],
  [100, 0.00036],
  [200, 0.000018],
];

const SPEED = 100 / 3.6;
const DRAG = 0.5 * 1.225 * 0.62 * 10.2 * SPEED * SPEED;
const WIND = 0.5 * 1.225 * 1.25 * 35.31 * 22.4 * 22.4;
const WIND_MOMENT = WIND * 2.67;

// Positive downhill slope is rise/run. 7.5% is an additional stress scenario.
export const GRADES: Record<GradeProfileId, number> = {
  flat_interstate: 0.0,
  i80_donner_pass: 6.0,
  i80_donner_pass_east: 7.5,
  i70_eisenhower: 7.0,
};

export const GRADE_ORDER: GradeProfileId[] = [
  'flat_interstate',
  'i80_donner_pass',
  'i70_eisenhower',
  'i80_donner_pass_east',
];

function buildGrade(percent: number): GradeProfileSpec {
  const slope = percent / 100;
  const normal = 1 / Math.sqrt(1 + slope * slope);
  return {
    grade_pct: percent,
    cos_theta: normal,
    sin_theta: slope * normal,
    braking_g: 0.8 + slope * normal,
  };
}

export const GRADE_PROFILES: Record<GradeProfileId, GradeProfileSpec> = {
  flat_interstate: buildGrade(GRADES.flat_interstate),
  i80_donner_pass: buildGrade(GRADES.i80_donner_pass),
  i80_donner_pass_east: buildGrade(GRADES.i80_donner_pass_east),
  i70_eisenhower: buildGrade(GRADES.i70_eisenhower),
};

export function bridgeLimitLb(lengthFt: number, n: number): number {
  if (!(lengthFt > 0) || !Number.isInteger(n) || n < 2) {
    throw new Error('Invalid axle group');
  }
  // FHWA Bridge Formula Table p. 4 rounds exact halfway values down.
  return 500 * (Math.ceil((lengthFt * n) / (n - 1) - 0.5) + 12 * n + 36);
}

interface BridgeGroupGeometry {
  i: number;
  end: number;
  key: string;
  limits: {
    L_ft: number;
    N: number;
    formula_lb: number;
    bridge_limit_lb: number;
    bridge_limit_kg: number;
  };
}

function buildBridgeGeometry(spanMm: number = SPAN): BridgeGroupGeometry[] {
  // Axle positions in tenths of mm. WB and REAR locate tandem centers.
  const drive = WB * 10;
  const trailer = (WB - FIFTH + spanMm) * 10;
  const half = 6477; // 4.25 ft / 2
  const positions = [0, drive - half, drive + half, trailer - half, trailer + half];
  const out: BridgeGroupGeometry[] = [];
  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 5; j++) {
      const length = (positions[j] - positions[i]) / 3048;
      const n = j - i + 1;
      const formula = bridgeLimitLb(length, n);
      let limit = Math.min(formula, 80000);
      if ((i === 1 && j === 2) || (i === 3 && j === 4)) {
        limit = 34000;
      }
      if (i === 1 && j === 4 && length >= 36) {
        limit = Math.max(limit, 68000);
      }
      out.push({
        i,
        end: j + 1,
        key: `${i + 1}-${j + 1}`,
        limits: {
          L_ft: length,
          N: n,
          formula_lb: formula,
          bridge_limit_lb: limit,
          bridge_limit_kg: (limit * 45359237) / 100000000,
        },
      });
    }
  }
  return out;
}

const BRIDGE_GEOMETRY = buildBridgeGeometry();

export const BRIDGE_GROUP_ORDER: string[] = BRIDGE_GEOMETRY.map((g) => g.key);

export function bridgeGroups(
  axles: AxleWeightsReport,
  trailerAxleXMm?: number,
): BridgeReport {
  const effSpan = effectiveSpan(trailerAxleXMm);
  const geom = effSpan !== SPAN ? buildBridgeGeometry(effSpan) : BRIDGE_GEOMETRY;
  const d = axles.drive_tandem_kg / 2;
  const t = axles.trailer_tandem_kg / 2;
  const loads = [axles.steer_kg, d, d, t, t];
  const groups: Record<string, BridgeGroupReport> = {};
  let passed = true;
  for (const g of geom) {
    let kg = 0;
    for (let k = g.i; k < g.end; k++) {
      kg += loads[k];
    }
    const ok = kg <= g.limits.bridge_limit_kg;
    if (!ok) passed = false;
    groups[g.key] = {
      ...g.limits,
      actual_kg: kg,
      pass: ok,
    };
  }
  return { groups, passed };
}

// EPA SmartWay ULSD Diesel (TTW) + illustrative GLEC-style WTW reference (1.20x)
export const EPA_TTW_KG_PER_GAL = 10.18;
export const GLEC_WTW_KG_PER_GAL = 12.216;
export const CARBON_LABEL =
  'Modeled from EPA 10.180 kg CO2/US gal and illustrative GLEC-style WTW reference (1.20x). Assumed MPG and distance, not a carrier-audited Scope 3 certificate.';

export function validateCarbonLane(laneKm: number, mpg: number): void {
  if (
    typeof laneKm !== 'number' ||
    typeof mpg !== 'number' ||
    !Number.isFinite(laneKm) ||
    !Number.isFinite(mpg) ||
    laneKm <= 0 ||
    mpg <= 0
  ) {
    throw new Error('Expected positive finite km and MPG');
  }
  const gals = laneKm / 1.609344 / mpg;
  if (!(gals > 0 && gals < 1e290) || mpg < 1e-290) {
    throw new Error('Unsupported lane scale');
  }
}

export function carbonSavings(
  baselineTrucks: number | null,
  trucks: number,
  payloadKg: number,
  laneKm = 1000,
  mpg = 7,
): CarbonSavingsReport {
  validateCarbonLane(laneKm, mpg);
  if (
    !Number.isInteger(trucks) ||
    trucks < 1 ||
    (baselineTrucks !== null && (!Number.isInteger(baselineTrucks) || baselineTrucks < 1)) ||
    typeof payloadKg !== 'number' ||
    !Number.isFinite(payloadKg) ||
    payloadKg <= 0
  ) {
    throw new Error('Invalid fleet');
  }
  const gallons = laneKm / 1.609344 / mpg;
  const intensity = 10180 / mpg / (payloadKg / 907.18474);
  const base: CarbonSavingsReport = {
    label: CARBON_LABEL,
    modeled: true,
    lane_km: laneKm,
    mpg,
    ttw_kg_per_gal: EPA_TTW_KG_PER_GAL,
    wtw_kg_per_gal: GLEC_WTW_KG_PER_GAL,
    payload_kg: payloadKg,
    baseline_trucks: baselineTrucks,
    trucks,
    gallons_used: trucks * gallons,
    intensity_g_co2_per_ton_mile: trucks * intensity,
    comparison_available: false,
  };
  if (baselineTrucks === null) {
    return { ...base, comparison_available: false, reason: 'FFD baseline failed verification' };
  }
  const delta = baselineTrucks - trucks;
  const saved = delta * gallons;
  return {
    ...base,
    comparison_available: true,
    trucks_saved: delta,
    baseline_intensity_g_co2_per_ton_mile: baselineTrucks * intensity,
    gallons_saved: saved,
    liters_saved: saved * 3.785411784,
    co2_ttw_kg_saved: saved * EPA_TTW_KG_PER_GAL,
    co2e_wtw_kg_saved: saved * GLEC_WTW_KG_PER_GAL,
  };
}

// Double Coin 295/75R22.5 load table, 90..110 psi. Project metric Load Range G endpoints.
const TIRE_TABLES: Record<1 | 4, readonly number[]> = {
  1: [2440, 2500, 2620, 2710, 2800],
  4: [2220, 2300, 2390, 2470, 2575],
};

const VEHICLE_SCENARIOS = new Set([
  '40ft_freight',
  'mixed_ecommerce',
  'insulated_pharma',
]);

export function vehicleEnabled(manifest: RawManifest): boolean {
  return Boolean(
    manifest.vehicle_profile ||
      manifest.equipment_preset !== undefined ||
      (manifest.scenario_id !== undefined && VEHICLE_SCENARIOS.has(manifest.scenario_id)),
  );
}

export function transferSquared(f: number, suspension: SuspensionType): number {
  const [fn, damping] = PROFILES[suspension];
  const r = f / fn;
  const d = (2 * damping * r) ** 2;
  return (1 + d) / ((1 - r * r) ** 2 + d);
}

function integrateSpectrum(name: SuspensionType): SuspensionSpectrum {
  const [fn, damping, stiffness] = PROFILES[name];
  const steps = 4096;
  let raw = 0;
  let sprung = 0;
  let band = 0;

  for (let s = 0; s < PSD.length - 1; s++) {
    const [lo, a] = PSD[s];
    const [hi, b] = PSD[s + 1];
    const ratioF = hi / lo;
    const ratioD = b / a;

    let prevHz = lo;
    let prevDensity = a;
    let prevOut = a * transferSquared(lo, name);
    let segRaw = 0;
    let segPower = 0;

    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const hz = i === steps ? hi : lo * Math.pow(ratioF, t);
      const density = i === steps ? b : a * Math.pow(ratioD, t);
      const out = density * transferSquared(hz, name);
      const halfWidth = (hz - prevHz) / 2;
      segRaw += halfWidth * (density + prevDensity);
      segPower += halfWidth * (out + prevOut);
      prevHz = hz;
      prevDensity = density;
      prevOut = out;
    }

    raw += segRaw;
    sprung += segPower;
    if (lo === 3) {
      band = segPower;
    }
  }

  const grmsSprung = Math.sqrt(sprung);
  return {
    f_n_hz: fn,
    damping_ratio: damping,
    roll_stiffness_Nm_rad: stiffness,
    grms_input: Math.sqrt(raw),
    grms_sprung: grmsSprung,
    grms_3_4_hz: Math.sqrt(band),
    peak_vertical_g: 3 * grmsSprung,
    k_dyn_vertical: 1 + 3 * grmsSprung,
    static_deflection_mm: (1000 * G) / (2 * Math.PI * fn) ** 2,
  };
}

export const SUSPENSION_SPECTRA: Record<SuspensionType, SuspensionSpectrum> = {
  air_ride: integrateSpectrum('air_ride'),
  leaf_spring: integrateSpectrum('leaf_spring'),
};

export function stackFactor(manifest: RawManifest): number {
  if (!vehicleEnabled(manifest)) return 1;
  const susp: SuspensionType = manifest.suspension ?? 'air_ride';
  return SUSPENSION_SPECTRA[susp].k_dyn_vertical;
}

export function axleWeights(
  payloadKg: number,
  xMm: number,
  lengthMm: number,
  reefer = false,
  fuelPct: FuelPct = 100,
  cabType: CabType = 'day_cab',
  tareOverrideKg?: number,
  rearMmOverride?: number,
): AxleWeightsReport {
  const fuel = fuelPct === 100 ? 643 : 64;
  const [front, rear, seat, berth] = CABS[cabType];
  const tare = tareOverrideKg ?? (reefer ? 4500 : 3900);
  const aux = reefer ? 161 : 0;
  const chassisArmMm = rearMmOverride !== undefined ? lengthMm * 0.5 : 6000;
  const effSpan = rearMmOverride !== undefined ? Math.max(2000, rearMmOverride - KINGPIN) : SPAN;
  const trailer = 3040 + tare + aux + payloadKg;
  const tractor = front + rear + seat + berth + fuel;
  const moment =
    3040 * chassisArmMm + tare * lengthMm * (reefer ? 0.44 : 0.5) + aux * 500 + payloadKg * xMm;
  const tandem = (moment - KINGPIN * trailer) / effSpan;
  const pin = trailer - tandem;
  const driveAdd = (fuel * 2100 + seat * 600 + berth * 1550) / WB;
  const steer = front + fuel + seat + berth - driveAdd + (pin * FIFTH) / WB;
  const driveTandem = rear + driveAdd + (pin * (WB - FIFTH)) / WB;
  const gvw = tractor + trailer;

  const weights = {
    steer_kg: steer,
    drive_tandem_kg: driveTandem,
    trailer_tandem_kg: tandem,
    gvw_kg: gvw,
  };

  const violations: string[] = [];
  for (const key of ['steer_kg', 'drive_tandem_kg', 'trailer_tandem_kg', 'gvw_kg'] as const) {
    const val = weights[key];
    if (!(val >= 0 && val <= AXLE_LIMITS_KG[key])) {
      violations.push(key);
    }
  }
  if (pin < 0) {
    violations.push('kingpin_kg');
  }

  return {
    ...weights,
    kingpin_kg: pin,
    trailer_kg: trailer,
    tractor_kg: tractor,
    combined_x_mm: moment / trailer,
    cab_type: cabType,
    dry_curb_kg: front + rear,
    cabin_kg: seat + berth,
    seat_kg: seat,
    berth_kg: berth,
    fuel_pct: fuelPct,
    diesel_kg: fuel,
    reefer_diesel_kg: aux,
    container_kg: tare,
    limits_kg: { ...AXLE_LIMITS_KG },
    violations,
    passed: violations.length === 0,
  };
}

function recommendColdPsi(load: number, table: readonly number[]): number | null {
  if (load <= table[0]) return 90;
  for (let i = 0; i < table.length - 1; i++) {
    const lo = table[i];
    const hi = table[i + 1];
    if (load <= hi) {
      return 90 + 5 * i + Math.ceil((5 * (load - lo)) / (hi - lo));
    }
  }
  return null;
}

function evaluateTires(
  axles: AxleWeightsReport,
  cargoLateral: number,
  height: number,
  rollShift: number,
): TiresReport {
  const total = axles.gvw_kg;
  const transfer = (0.5 * height) / TRACK;
  const gust = (WIND_MOMENT / (total * G) + rollShift) / TRACK;

  const evalGroup = (
    weight: number,
    n: 1 | 4,
    seatShare: number,
  ): TireGroupReport => {
    const delta = ((weight * cargoLateral) / total - 0.6 * axles.seat_kg * seatShare) / TRACK;
    const left = (weight / 2 - delta) / n;
    const right = (weight / 2 + delta) / n;
    const load = Math.max(left, right);
    const table = TIRE_TABLES[n];
    const rating = table[table.length - 1];
    const peak = load + (weight * transfer) / n;
    const windy = peak + (weight * gust) / n;
    const psi = recommendColdPsi(load, table);

    return {
      tires: 2 * n,
      left_kg: left,
      right_kg: right,
      static_kg: load,
      rating_kg: rating,
      static_margin_kg: rating - load,
      static_margin_pct: 100 * (1 - load / rating),
      recommended_cold_psi: psi,
      pressure_margin_psi: psi === null ? null : 110 - psi,
      outer_peak_kg: peak,
      outer_margin_pct: 100 * (1 - peak / rating),
      outer_crosswind_kg: windy,
      crosswind_margin_pct: 100 * (1 - windy / rating),
      inner_unloaded_05g: peak >= weight / n,
      inner_unloaded_crosswind: windy >= weight / n,
      passed: psi !== null && Math.min(left, right) >= 0,
    };
  };

  const steer = evalGroup(axles.steer_kg, 1, 1 - 600 / WB);
  const drive_tandem = evalGroup(axles.drive_tandem_kg, 4, 600 / WB);
  const trailer_tandem = evalGroup(axles.trailer_tandem_kg, 4, 0);

  return {
    size: '295/75R22.5',
    load_range: 'G',
    cold_psi: 110,
    steer,
    drive_tandem,
    trailer_tandem,
    passed: steer.passed && drive_tandem.passed && trailer_tandem.passed,
  };
}

function evaluateCargo(
  manifest: RawManifest,
  layout: RawPlacement[],
  verifiedResult: RawVerificationResult,
): {
  inertia: InertiaReport;
  floor: FloorBearingReport;
  lashing: LashingReport;
  worstRatio: number;
  criticalBox: string | null;
} {
  const boxes = new Map(manifest.boxes.map((b) => [b.id, b]));
  const [cx, cy, cz] = verifiedResult.cog_mm ?? [0, 0, 0];
  const units = verifiedResult.road_securement?.units ?? {};
  const braking = verifiedResult.road_securement?.grade?.braking_g ?? 0.8;
  const length = manifest.container[0];
  const loads =
    verifiedResult.load_kg && typeof verifiedResult.load_kg === 'object'
      ? verifiedResult.load_kg
      : {};

  const bays = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  let bearing = 0;
  let foot: string | null = null;
  const forces: Record<string, InertiaBoxForces> = {};
  let worst = 0;
  let critical: string | null = null;
  let ixx = 0;
  let iyy = 0;
  let izz = 0;
  let ixy = 0;
  let ixz = 0;
  let iyz = 0;

  const sorted = [...layout].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  for (const p of sorted) {
    const key = p.id;
    const b = boxes.get(key)!;
    const kg = b.kg;
    const [x, y, z] = p.pos;
    const [a, d, h] = p.size;
    const stack = loads[key] ?? 0;

    if (z === 0) {
      const pressure = ((kg + stack) * 1e6) / (a * d);
      if (pressure > bearing) {
        bearing = pressure;
        foot = key;
      }
    }
    if (stack && b.max_load_kg > 0 && stack / b.max_load_kg > worst) {
      worst = stack / b.max_load_kg;
      critical = key;
    }

    const bayIdx = Math.floor(((2 * x + a) * 5) / length);
    if (bayIdx >= 0 && bayIdx < 10) {
      bays[bayIdx] += units[key]?.lashing_daN ?? 0;
    }

    const rx = (x + a / 2 - cx) / 1000;
    const ry = (y + d / 2 - cy) / 1000;
    const rz = (z + h / 2 - cz) / 1000;
    const xx = kg * ((a * a) / 12e6 + rx * rx);
    const yy = kg * ((d * d) / 12e6 + ry * ry);
    const zz = kg * ((h * h) / 12e6 + rz * rz);

    ixx += yy + zz;
    iyy += xx + zz;
    izz += xx + yy;
    ixy -= kg * rx * ry;
    ixz -= kg * rx * rz;
    iyz -= kg * ry * rz;

    forces[key] = {
      I_xx: yy + zz,
      I_yy: xx + zz,
      I_zz: xx + yy,
      F_brake_N: braking * G * kg,
      F_lat_N: 0.5 * G * kg,
      M_tip_brake_Nm: (braking * G * kg * h) / 2000,
      M_tip_lat_Nm: (0.5 * G * kg * h) / 2000,
    };
  }

  const totalDemand = bays.reduce((acc, v) => acc + v, 0);
  const maxBay = Math.max(...bays);

  const inertia: InertiaReport = {
    units: 'kg*m^2',
    I_xx: ixx,
    I_yy: iyy,
    I_zz: izz,
    I_xy: ixy,
    I_xz: ixz,
    I_yz: iyz,
    boxes: forces,
  };

  const floor: FloorBearingReport = {
    peak_kg_m2: bearing,
    limit_kg_m2: 4500,
    critical_box: foot,
    passed: bearing <= 4500,
  };

  const lashing: LashingReport = {
    rings: 20,
    ring_wll_daN: 1500,
    total_capacity_daN: 30000,
    corner_posts_daN: 4000,
    demand_daN: totalDemand,
    bay_demand_daN: bays,
    bay_utilization_pct: bays.map((v) => v / 30),
    utilization_pct: totalDemand / 300,
    passed: maxBay <= 3000 && totalDemand <= 30000,
  };

  return { inertia, floor, lashing, worstRatio: worst, criticalBox: critical };
}

export function evaluateDriveCycle(
  manifest: RawManifest,
  layout: RawPlacement[],
  verifiedResult: RawVerificationResult,
  suspension: SuspensionType = 'air_ride',
  cabOverride?: CabType,
): VehicleDynamicsReport {
  const [length, width, boxHeight] = manifest.container;
  const [x, y, z] = verifiedResult.cog_mm ?? [length / 2, width / 2, 0];
  const mass = verifiedResult.payload_kg ?? 0;
  const cab: CabType = cabOverride ?? manifest.cab_type ?? 'day_cab';
  const { cold, tare: effTare, rear: rearMmOverride } = vehicleInputs(manifest);
  const effSpan = effectiveSpan(rearMmOverride);

  const { inertia, floor, lashing, worstRatio, criticalBox } = evaluateCargo(
    manifest,
    layout,
    verifiedResult,
  );

  const lateral = (mass * (y - width / 2)) / 1000;
  const sprungMoment = (mass * z + effTare * (boxHeight / 2)) / 1000;

  const buildProfile = (name: SuspensionType): SuspensionProfileReport => {
    const spectrum = SUSPENSION_SPECTRA[name];
    const rollRad = (0.5 * G * sprungMoment) / spectrum.roll_stiffness_Nm_rad;
    const factor = spectrum.k_dyn_vertical;
    const dynRatio = worstRatio * factor;
    return {
      ...spectrum,
      roll_angle_deg_05g: (rollRad * 180) / Math.PI,
      critical_box: criticalBox,
      dynamic_crush_ratio: dynRatio,
      crush_safety_factor: worstRatio ? 1 / dynRatio : null,
      crush_margin_pct: 100 * (1 - dynRatio),
      passed: dynRatio <= 1,
    };
  };

  const profiles: Record<SuspensionType, SuspensionProfileReport> = {
    air_ride: buildProfile('air_ride'),
    leaf_spring: buildProfile('leaf_spring'),
  };
  const selected = profiles[suspension];

  const evalPhase = (pct: FuelPct): FuelStateReport => {
    const ax = axleWeights(mass, x, length, cold, pct, cab, effTare, rearMmOverride);
    const total = ax.gvw_kg;
    const height = DECK + sprungMoment / total;
    const offset = (lateral - 0.6 * ax.seat_kg) / total;
    const shift =
      (sprungMoment * Math.sin((selected.roll_angle_deg_05g * Math.PI) / 180)) / total;
    const tires = evaluateTires(ax, lateral, height, shift);
    const rigid = (TRACK / 2 - WIND_MOMENT / (total * G)) / height;
    const effective = rigid - (Math.abs(offset) + shift) / height;

    const crosswind: CrosswindReport = {
      speed_m_s: 22.4,
      F_wind_N: WIND,
      M_wind_Nm: WIND_MOMENT,
      h_cg_total_m: height,
      lateral_cg_m: offset,
      cg_shift_m: shift,
      SRT_still_g: TRACK / (2 * height),
      SRT_rigid_g: rigid,
      SRT_g: effective,
      wheel_lift_risk: effective <= 0.5,
    };

    const bridge = bridgeGroups(ax, rearMmOverride);

    return {
      axles: ax,
      tires,
      bridge,
      crosswind,
      passed: ax.passed && tires.passed && bridge.passed,
    };
  };

  const departure = evalPhase(100);
  const arrival = evalPhase(10);
  const fuel_states = { departure, arrival };

  const ax = departure.axles;
  const tires = departure.tires;
  const crosswind = departure.crosswind;

  const demand = verifiedResult.road_securement?.grade?.braking_g ?? 0.8;
  const transfer = (demand * (ax.trailer_kg * DECK + sprungMoment) * 1000) / effSpan;
  const steerGain = (demand * ax.tractor_kg * DECK * 1000) / WB + (transfer * FIFTH) / WB;

  const braking = {
    pitch_transfer_kg: transfer,
    steer_transfer_kg: steerGain,
    steer_kg: ax.steer_kg + steerGain,
    drive_tandem_kg: ax.drive_tandem_kg + transfer - steerGain,
    trailer_tandem_kg: ax.trailer_tandem_kg - transfer,
    lashing_utilization_pct: lashing.utilization_pct,
  };

  const aero: AerodynamicsReport = {
    speed_kmh: 100,
    F_drag_N: DRAG,
    P_drag_kW: (DRAG * SPEED) / 1000,
  };

  const rawLoads =
    verifiedResult.load_kg && typeof verifiedResult.load_kg === 'object'
      ? verifiedResult.load_kg
      : {};
  const dynamicLoads: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawLoads)) {
    dynamicLoads[k] = v * selected.k_dyn_vertical;
  }

  const drive_cycle: DriveCycleReport = {
    highway_cruise: {
      ...SUSPENSION_SPECTRA[suspension],
      ...aero,
    },
    emergency_brake_08g: braking,
    highway_curve_05g: {
      ...crosswind,
      roll_angle_deg: selected.roll_angle_deg_05g,
      lateral_transfer_kg: (0.5 * ax.gvw_kg * crosswind.h_cg_total_m) / TRACK,
      tires,
    },
    bridge_joint_shock: {
      k_dyn_vertical: selected.k_dyn_vertical,
      dynamic_load_kg: dynamicLoads,
      critical_box: selected.critical_box,
      dynamic_crush_ratio: selected.dynamic_crush_ratio,
      crush_safety_factor: selected.crush_safety_factor,
      crush_margin_pct: selected.crush_margin_pct,
      passed: selected.passed,
    },
  };

  const axleOk = departure.axles.passed && arrival.axles.passed;
  const tireOk = departure.tires.passed && arrival.tires.passed;
  const bridgeOk = departure.bridge.passed && arrival.bridge.passed;

  let violationType: string | null = null;
  if (!axleOk) violationType = 'axle_overload';
  else if (!bridgeOk) violationType = 'bridge_overload';
  else if (!tireOk) violationType = 'tire_overload';
  else if (!floor.passed) violationType = 'floor_bearing';
  else if (!lashing.passed) violationType = 'lashing_overload';
  else if (!selected.passed) violationType = 'dynamic_crush';

  const hasStressWarning = [departure, arrival].some(
    (s) =>
      s.crosswind.wheel_lift_risk ||
      s.tires.steer.crosswind_margin_pct < 0 ||
      s.tires.drive_tandem.crosswind_margin_pct < 0 ||
      s.tires.trailer_tandem.crosswind_margin_pct < 0,
  );

  return {
    axle_weights_verified: axleOk && bridgeOk,
    bridge: departure.bridge,
    axles: ax,
    tires,
    fuel_states,
    grade: verifiedResult.road_securement?.grade,
    suspension,
    suspensions: profiles,
    drive_cycle,
    floor,
    lashing,
    inertia,
    aerodynamics: aero,
    crosswind,
    violation_type: violationType,
    stress_warning: hasStressWarning,
  };
}

export const TIRE_CRR = 0.0055; // Double Coin 295/75R22.5 Load Range G highway rolling resistance
export const REFERENCE_GVW_KG = 31213; // Reference Class-8 40ft freight GVW at flat cruise calibration
const US_MPG_TO_L_PER_100KM = (3.785411784 / 1.609344) * 100; // 235.214583...
const US_MPG_TO_KM_PER_L = 1.609344 / 3.785411784; // 0.42514370743...

export interface WeightDependentFuelEconomy {
  gvw_kg: number;
  reference_gvw_kg: number;
  baseline_mpg: number;
  effective_mpg: number;
  km_per_liter: number;
  liters_per_100km: number;
  liters_per_1000km: number;
  delta_pct: number;
  uphill_grade_pct: number;
  c_rr: number;
  p_aero_kw: number;
  p_roll_kw: number;
  p_grade_kw: number;
  p_total_kw: number;
  p_ref_kw: number;
}

export interface PayloadFuelComparison {
  empty_gvw_kg: number;
  loaded_gvw_kg: number;
  payload_kg: number;
  empty: WeightDependentFuelEconomy;
  loaded: WeightDependentFuelEconomy;
  mpg_delta: number;
  km_per_liter_delta: number;
  penalty_pct: number;
  extra_liters_per_100km: number;
  extra_liters_per_1000km: number;
}

/**
 * Live physics-adjusted fuel economy (km/L, MPG & L/100km) from real GVW, SAE J1252
 * cruise aero drag (100 km/h), 295/75R22.5 rolling resistance (C_rr = 0.0055),
 * and uphill climb power, normalized to the user's baseline fleet MPG at
 * reference 31,213 kg flat interstate cruise.
 */
export function computeWeightDependentFuelEconomy(
  gvwKg: number,
  baselineMpg = 7,
  uphillGradePct = 0,
): WeightDependentFuelEconomy {
  const safeGvw = Number.isFinite(gvwKg) && gvwKg > 0 ? gvwKg : REFERENCE_GVW_KG;
  const safeBaseline = Number.isFinite(baselineMpg) && baselineMpg > 0 ? baselineMpg : 7;
  const safeGradePct = Number.isFinite(uphillGradePct) ? Math.max(0, uphillGradePct) : 0;

  const pAeroKw = (DRAG * SPEED) / 1000;
  const pRollRefKw = (TIRE_CRR * REFERENCE_GVW_KG * G * SPEED) / 1000;
  const pRefKw = pAeroKw + pRollRefKw;

  const pRollKw = (TIRE_CRR * safeGvw * G * SPEED) / 1000;
  const slope = safeGradePct / 100;
  const sinTheta = slope / Math.sqrt(1 + slope * slope);
  const pGradeKw = Math.max(0, (safeGvw * G * sinTheta * SPEED) / 1000);
  const pTotalKw = Math.max(1e-6, pAeroKw + pRollKw + pGradeKw);

  const effectiveMpg = safeBaseline * (pRefKw / pTotalKw);
  const kmPerLiter = effectiveMpg * US_MPG_TO_KM_PER_L;
  const litersPer100Km = US_MPG_TO_L_PER_100KM / Math.max(0.1, effectiveMpg);
  const litersPer1000Km = litersPer100Km * 10;
  const deltaPct = ((effectiveMpg - safeBaseline) / safeBaseline) * 100;

  return {
    gvw_kg: safeGvw,
    reference_gvw_kg: REFERENCE_GVW_KG,
    baseline_mpg: safeBaseline,
    effective_mpg: effectiveMpg,
    km_per_liter: kmPerLiter,
    liters_per_100km: litersPer100Km,
    liters_per_1000km: litersPer1000Km,
    delta_pct: deltaPct,
    uphill_grade_pct: safeGradePct,
    c_rr: TIRE_CRR,
    p_aero_kw: pAeroKw,
    p_roll_kw: pRollKw,
    p_grade_kw: pGradeKw,
    p_total_kw: pTotalKw,
    p_ref_kw: pRefKw,
  };
}

/**
 * Compares empty rig (0 kg payload) vs loaded rig (emptyGvwKg + payloadKg) fuel economy
 * using the exact rolling-resistance + SAE J1252 aero + grade physics model.
 */
export function computePayloadFuelComparison(params: {
  payloadKg: number;
  emptyGvwKg: number;
  baselineMpg?: number;
  uphillGradePct?: number;
}): PayloadFuelComparison {
  const safePayload = Number.isFinite(params.payloadKg) ? Math.max(0, params.payloadKg) : 0;
  const safeEmpty =
    Number.isFinite(params.emptyGvwKg) && params.emptyGvwKg > 0 ? params.emptyGvwKg : 14950;
  const baselineMpg = params.baselineMpg ?? 7;
  const uphillGradePct = params.uphillGradePct ?? 0;

  const empty = computeWeightDependentFuelEconomy(safeEmpty, baselineMpg, uphillGradePct);
  const loadedGvw = safeEmpty + safePayload;
  const loaded = computeWeightDependentFuelEconomy(loadedGvw, baselineMpg, uphillGradePct);

  const mpgDelta = loaded.effective_mpg - empty.effective_mpg;
  const kmPerLiterDelta = loaded.km_per_liter - empty.km_per_liter;
  const penaltyPct = empty.effective_mpg > 0 ? (mpgDelta / empty.effective_mpg) * 100 : 0;
  const extraLitersPer100Km = loaded.liters_per_100km - empty.liters_per_100km;
  const extraLitersPer1000Km = loaded.liters_per_1000km - empty.liters_per_1000km;

  return {
    empty_gvw_kg: safeEmpty,
    loaded_gvw_kg: loadedGvw,
    payload_kg: safePayload,
    empty,
    loaded,
    mpg_delta: mpgDelta,
    km_per_liter_delta: kmPerLiterDelta,
    penalty_pct: penaltyPct,
    extra_liters_per_100km: extraLitersPer100Km,
    extra_liters_per_1000km: extraLitersPer1000Km,
  };
}

export interface ConservedAxleLoads {
  steerKg: number;
  driveFrontKg: number;
  driveRearKg: number;
  trailerFrontKg: number;
  trailerRearKg: number;
  /** Conserved static mass sum across all 5 axles (equals static GVW in kg). */
  totalStaticMassKg: number;
  /** Road-normal reaction sum (totalStaticMassKg * cos(theta), in kgf equivalent). */
  normalForceKgf: number;
  /** Slope normal factor cos(theta). Equals 1.0 on flat ground. */
  slopeCosTheta: number;
}

/**
 * Strictly mass-conserving 5-axle load redistribution for braking and uphill climb maneuvers.
 * Static mass sum (steer + driveFront + driveRear + trailerFront + trailerRear) ALWAYS equals
 * static GVW exactly; slope normal force N = GVW * cos(theta) is tracked separately.
 */
export function computeManeuverAxleLoads(params: {
  staticSteerKg: number;
  staticDriveTandemKg: number;
  staticTrailerTandemKg: number;
  maneuver: 'static' | 'brake_downhill' | 'uphill';
  pitchTransferKg: number;
  steerTransferKg: number;
  brakingG?: number;
  baseBrakingG?: number;
  gradePct?: number;
}): ConservedAxleLoads {
  const {
    staticSteerKg,
    staticDriveTandemKg,
    staticTrailerTandemKg,
    maneuver,
    pitchTransferKg,
    steerTransferKg,
    brakingG = 0.8,
    baseBrakingG = 0.8,
    gradePct = 0,
  } = params;

  const totalStaticMassKg = staticSteerKg + staticDriveTandemKg + staticTrailerTandemKg;
  const slope = Math.abs(gradePct) / 100;
  const slopeCosTheta = 1 / Math.sqrt(1 + slope * slope);

  let steerKg = staticSteerKg;
  let driveFrontKg = staticDriveTandemKg * 0.5;
  let driveRearKg = staticDriveTandemKg * 0.5;
  let trailerFrontKg = staticTrailerTandemKg * 0.5;
  let trailerRearKg = staticTrailerTandemKg * 0.5;

  if (maneuver === 'brake_downhill') {
    const gScale = brakingG / Math.max(0.1, baseBrakingG);
    const rawTransfer = Math.max(0, pitchTransferKg * gScale);
    const rawSteerGain = Math.max(0, steerTransferKg * gScale);
    // Exact conservative clamp: trailer loses actualTransfer -> drive receives it; drive transfers actualSteerGain -> steer
    const actualTransfer = Math.min(rawTransfer, Math.max(0, staticTrailerTandemKg - 2000));
    const actualSteerGain = Math.min(
      rawSteerGain,
      Math.max(0, staticDriveTandemKg + actualTransfer - 2000),
    );
    steerKg = staticSteerKg + actualSteerGain;
    const driveTotal = staticDriveTandemKg + actualTransfer - actualSteerGain;
    const trailerTotal = staticTrailerTandemKg - actualTransfer;
    driveFrontKg = driveTotal * 0.525;
    driveRearKg = driveTotal * 0.475;
    trailerFrontKg = trailerTotal * 0.52;
    trailerRearKg = trailerTotal * 0.48;
  } else if (maneuver === 'uphill') {
    // Rearward weight transfer on +6% climb: steer loses actualSteerRelief -> drive; drive loses actualTrailerGain -> trailer.
    // Exact sum: (steer - s) + (drive + s - t) + (trailer + t) === staticSteer + staticDrive + staticTrailer === GVW.
    const climbScale = 0.42;
    const rawSteerRelief = Math.max(0, steerTransferKg * climbScale);
    const rawTrailerGain = Math.max(0, pitchTransferKg * climbScale);
    const actualSteerRelief = Math.min(rawSteerRelief, Math.max(0, staticSteerKg - 1200));
    const actualTrailerGain = Math.min(
      rawTrailerGain,
      Math.max(0, staticDriveTandemKg + actualSteerRelief - 2000),
    );
    steerKg = staticSteerKg - actualSteerRelief;
    const driveTotal = staticDriveTandemKg + actualSteerRelief - actualTrailerGain;
    const trailerTotal = staticTrailerTandemKg + actualTrailerGain;
    driveFrontKg = driveTotal * 0.48;
    driveRearKg = driveTotal * 0.52;
    trailerFrontKg = trailerTotal * 0.48;
    trailerRearKg = trailerTotal * 0.52;
  }

  return {
    steerKg,
    driveFrontKg,
    driveRearKg,
    trailerFrontKg,
    trailerRearKg,
    totalStaticMassKg,
    normalForceKgf: totalStaticMassKg * slopeCosTheta,
    slopeCosTheta,
  };
}
