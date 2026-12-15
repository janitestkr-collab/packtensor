import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyRawLayout, verifyPacking, evaluateGradeProfiles } from '../src/engine/verifier.ts';
import {
  bridgeLimitLb,
  carbonSavings,
  computeManeuverAxleLoads,
} from '../src/engine/vehicleDynamics.ts';
import { applyContainerPresetToManifest } from '../src/engine/containerPresets.ts';
import { snapAndSeatCrate } from '../src/engine/cadEdit.ts';
import { recomputeCommitHash, recomputeCanonicalGeometryHash } from '../src/engine/cryptoProof.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const vectorsPath = resolve(__dirname, '../../subnet/exports/verifier_vectors.json');
const subnetEpochsPath = resolve(__dirname, '../../subnet/exports/epochs.json');
const epochsPath = resolve(__dirname, '../src/data/epochs.json');

const subnetEpochsRaw = readFileSync(subnetEpochsPath);
const webEpochsRaw = readFileSync(epochsPath);
const subnetSha = createHash('sha256').update(subnetEpochsRaw).digest('hex');
const webSha = createHash('sha256').update(webEpochsRaw).digest('hex');

const vectors = JSON.parse(readFileSync(vectorsPath, 'utf8'));
const epochs = JSON.parse(webEpochsRaw.toString('utf8'));

let passed = 0;
let failed = 0;

function assertEq(caseName, field, actual, expected) {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  if (!same) {
    console.error(`  [FAIL] ${caseName} :: ${field}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    return false;
  }
  return true;
}

function assertApprox(caseName, field, actual, expected, eps = 1e-9) {
  if (actual === null && expected === null) return true;
  if (typeof actual !== 'number' || typeof expected !== 'number' || Math.abs(actual - expected) > eps) {
    console.error(`  [FAIL] ${caseName} :: ${field}: expected ~${expected}, got ${actual}`);
    return false;
  }
  return true;
}

function compareVehicleDynamics(caseName, actual, expected) {
  if (!actual || !expected) {
    console.error(`  [FAIL] ${caseName} :: vehicle_dynamics presence mismatch`);
    return false;
  }
  let ok = true;
  ok = assertEq(caseName, 'vd.violation_type', actual.violation_type, expected.violation_type) && ok;
  ok = assertEq(caseName, 'vd.axle_weights_verified', actual.axle_weights_verified, expected.axle_weights_verified) && ok;
  ok = assertEq(caseName, 'vd.stress_warning', actual.stress_warning, expected.stress_warning) && ok;
  ok = assertEq(caseName, 'vd.suspension', actual.suspension, expected.suspension) && ok;

  for (const phase of ['departure', 'arrival']) {
    const aPhase = actual.fuel_states?.[phase];
    const ePhase = expected.fuel_states?.[phase];
    if (!aPhase || !ePhase) {
      console.error(`  [FAIL] ${caseName} :: missing fuel_state ${phase}`);
      return false;
    }
    ok = assertEq(caseName, `vd.${phase}.passed`, aPhase.passed, ePhase.passed) && ok;
    ok = assertEq(caseName, `vd.${phase}.axles.passed`, aPhase.axles.passed, ePhase.axles.passed) && ok;
    ok = assertEq(caseName, `vd.${phase}.axles.violations`, aPhase.axles.violations, ePhase.axles.violations) && ok;
    for (const k of ['steer_kg', 'drive_tandem_kg', 'trailer_tandem_kg', 'gvw_kg', 'kingpin_kg', 'combined_x_mm']) {
      ok = assertApprox(caseName, `vd.${phase}.axles.${k}`, aPhase.axles[k], ePhase.axles[k], 1e-6) && ok;
    }
    ok = assertEq(caseName, `vd.${phase}.tires.passed`, aPhase.tires.passed, ePhase.tires.passed) && ok;
    for (const grp of ['steer', 'drive_tandem', 'trailer_tandem']) {
      const aG = aPhase.tires[grp];
      const eG = ePhase.tires[grp];
      ok = assertEq(caseName, `vd.${phase}.tires.${grp}.passed`, aG.passed, eG.passed) && ok;
      ok = assertEq(caseName, `vd.${phase}.tires.${grp}.recommended_cold_psi`, aG.recommended_cold_psi, eG.recommended_cold_psi) && ok;
      ok = assertApprox(caseName, `vd.${phase}.tires.${grp}.static_kg`, aG.static_kg, eG.static_kg, 1e-6) && ok;
      ok = assertApprox(caseName, `vd.${phase}.tires.${grp}.outer_peak_kg`, aG.outer_peak_kg, eG.outer_peak_kg, 1e-6) && ok;
      ok = assertApprox(caseName, `vd.${phase}.tires.${grp}.outer_crosswind_kg`, aG.outer_crosswind_kg, eG.outer_crosswind_kg, 1e-6) && ok;
    }
    ok = assertEq(caseName, `vd.${phase}.crosswind.wheel_lift_risk`, aPhase.crosswind.wheel_lift_risk, ePhase.crosswind.wheel_lift_risk) && ok;
    for (const k of ['h_cg_total_m', 'lateral_cg_m', 'cg_shift_m', 'SRT_still_g', 'SRT_rigid_g', 'SRT_g']) {
      ok = assertApprox(caseName, `vd.${phase}.crosswind.${k}`, aPhase.crosswind[k], ePhase.crosswind[k], 1e-6) && ok;
    }
    if (ePhase.bridge) {
      ok = assertEq(caseName, `vd.${phase}.bridge.passed`, aPhase.bridge?.passed, ePhase.bridge.passed) && ok;
      for (const [gk, eg] of Object.entries(ePhase.bridge.groups)) {
        const ag = aPhase.bridge?.groups?.[gk];
        ok = assertEq(caseName, `vd.${phase}.bridge.${gk}.pass`, ag?.pass, eg.pass) && ok;
        ok = assertEq(caseName, `vd.${phase}.bridge.${gk}.N`, ag?.N, eg.N) && ok;
        ok = assertEq(caseName, `vd.${phase}.bridge.${gk}.bridge_limit_lb`, ag?.bridge_limit_lb, eg.bridge_limit_lb) && ok;
        ok = assertApprox(caseName, `vd.${phase}.bridge.${gk}.L_ft`, ag?.L_ft, eg.L_ft, 1e-6) && ok;
        ok = assertApprox(caseName, `vd.${phase}.bridge.${gk}.bridge_limit_kg`, ag?.bridge_limit_kg, eg.bridge_limit_kg, 1e-6) && ok;
        ok = assertApprox(caseName, `vd.${phase}.bridge.${gk}.actual_kg`, ag?.actual_kg, eg.actual_kg, 1e-6) && ok;
      }
    }
  }

  for (const prof of ['air_ride', 'leaf_spring']) {
    const aP = actual.suspensions?.[prof];
    const eP = expected.suspensions?.[prof];
    ok = assertEq(caseName, `vd.susp.${prof}.passed`, aP?.passed, eP?.passed) && ok;
    ok = assertEq(caseName, `vd.susp.${prof}.critical_box`, aP?.critical_box, eP?.critical_box) && ok;
    for (const k of ['grms_sprung', 'k_dyn_vertical', 'static_deflection_mm', 'roll_angle_deg_05g', 'dynamic_crush_ratio']) {
      ok = assertApprox(caseName, `vd.susp.${prof}.${k}`, aP?.[k], eP?.[k], 1e-6) && ok;
    }
  }

  ok = assertEq(caseName, 'vd.floor.passed', actual.floor.passed, expected.floor.passed) && ok;
  ok = assertEq(caseName, 'vd.floor.critical_box', actual.floor.critical_box, expected.floor.critical_box) && ok;
  ok = assertApprox(caseName, 'vd.floor.peak_kg_m2', actual.floor.peak_kg_m2, expected.floor.peak_kg_m2, 1e-6) && ok;

  ok = assertEq(caseName, 'vd.lashing.passed', actual.lashing.passed, expected.lashing.passed) && ok;
  ok = assertEq(caseName, 'vd.lashing.demand_daN', actual.lashing.demand_daN, expected.lashing.demand_daN) && ok;
  ok = assertEq(caseName, 'vd.lashing.bay_demand_daN', actual.lashing.bay_demand_daN, expected.lashing.bay_demand_daN) && ok;
  ok = assertApprox(caseName, 'vd.lashing.utilization_pct', actual.lashing.utilization_pct, expected.lashing.utilization_pct, 1e-6) && ok;

  for (const k of ['I_xx', 'I_yy', 'I_zz', 'I_xy', 'I_xz', 'I_yz']) {
    ok = assertApprox(caseName, `vd.inertia.${k}`, actual.inertia[k], expected.inertia[k], 1e-5) && ok;
  }
  ok = assertApprox(caseName, 'vd.aero.P_drag_kW', actual.aerodynamics.P_drag_kW, expected.aerodynamics.P_drag_kW, 1e-6) && ok;

  return ok;
}

console.log(`Checking SSOT epochs.json SHA-256: ${webSha}`);
if (subnetSha !== webSha) {
  console.error(`  [FAIL] epochs.json SHA-256 mismatch: subnet=${subnetSha} vs web=${webSha}`);
  process.exit(1);
}
console.log('SSOT epochs.json SHA-256: EXACT MATCH');

console.log(`Running PackTensor Python-TS Verifier Parity Suite (${vectors.cases.length} vectors)...`);

for (const tc of vectors.cases) {
  const actual = verifyRawLayout(tc.manifest, tc.layout);
  const exp = tc.expected;
  let ok = true;

  ok = assertEq(tc.name, 'valid', actual.valid, exp.valid) && ok;
  ok = assertEq(tc.name, 'violation_type', actual.violation_type ?? null, exp.violation_type ?? null) && ok;
  ok = assertEq(tc.name, 'offending_box_ids', actual.offending_box_ids, exp.offending_box_ids ?? []) && ok;

  if (exp.axle_check !== undefined) {
    ok = assertEq(tc.name, 'axle_check', actual.axle_check, exp.axle_check) && ok;
  }
  if (exp.axle_weights_verified !== undefined) {
    ok = assertEq(tc.name, 'axle_weights_verified', actual.axle_weights_verified, exp.axle_weights_verified) && ok;
  }
  if (exp.vehicle_dynamics !== undefined) {
    ok = compareVehicleDynamics(tc.name, actual.vehicle_dynamics, exp.vehicle_dynamics) && ok;
  }

  if (!exp.valid) {
    ok = assertApprox(tc.name, 'score', actual.score, exp.score) && ok;
    if (exp.overlap_cm3 !== undefined) {
      ok = assertApprox(tc.name, 'overlap_cm3', actual.overlap_cm3, exp.overlap_cm3, 1e-6) && ok;
    }
    if (exp.support_pct !== undefined) {
      ok = assertApprox(tc.name, 'support_pct', actual.support_pct, exp.support_pct, 1e-6) && ok;
    }
    if (exp.crush_ratio !== undefined) {
      ok = assertApprox(tc.name, 'crush_ratio', actual.crush_ratio, exp.crush_ratio, 1e-6) && ok;
    }
    if (exp.load_kg !== undefined) {
      ok = assertApprox(tc.name, 'load_kg', actual.load_kg, exp.load_kg, 1e-9) && ok;
    }
    if (exp.cog_mm !== undefined) {
      for (let k = 0; k < 3; k++) {
        ok = assertApprox(tc.name, `cog_mm[${k}]`, actual.cog_mm?.[k], exp.cog_mm[k], 1e-6) && ok;
      }
    }
    if (exp.direction !== undefined) {
      ok = assertEq(tc.name, 'direction', actual.direction, exp.direction) && ok;
    }
    if (exp.lashing_daN !== undefined) {
      ok = assertEq(tc.name, 'lashing_daN', actual.lashing_daN, exp.lashing_daN) && ok;
    }
    if (exp.grade_profile !== undefined) {
      ok = assertEq(tc.name, 'grade_profile', actual.grade_profile, exp.grade_profile) && ok;
    }
    if (exp.slip_margin_daN !== undefined) {
      ok = assertEq(tc.name, 'slip_margin_daN', actual.slip_margin_daN, exp.slip_margin_daN) && ok;
    }
    if (exp.min_gap_mm !== undefined) {
      ok = assertEq(tc.name, 'min_gap_mm', actual.min_gap_mm, exp.min_gap_mm) && ok;
    }
    if (exp.horizontal_gap_squared_mm2 !== undefined) {
      ok = assertEq(tc.name, 'horizontal_gap_squared_mm2', actual.horizontal_gap_squared_mm2, exp.horizontal_gap_squared_mm2) && ok;
    }
    if (exp.top_mm !== undefined) {
      ok = assertEq(tc.name, 'top_mm', actual.top_mm, exp.top_mm) && ok;
    }
    if (exp.limit_mm !== undefined) {
      ok = assertEq(tc.name, 'limit_mm', actual.limit_mm, exp.limit_mm) && ok;
    }
    if (exp.obstruction !== undefined) {
      ok = assertEq(tc.name, 'obstruction', actual.obstruction, exp.obstruction) && ok;
    }
    if (exp.payload_kg !== undefined) {
      ok = assertEq(tc.name, 'payload_kg', actual.payload_kg, exp.payload_kg) && ok;
    }
    if (exp.max_payload_kg !== undefined) {
      ok = assertEq(tc.name, 'max_payload_kg', actual.max_payload_kg, exp.max_payload_kg) && ok;
    }
    if (exp.policy !== undefined) {
      ok = assertEq(tc.name, 'policy', actual.policy, exp.policy) && ok;
    }
    if (exp.federal_symbol !== undefined) {
      ok = assertEq(tc.name, 'federal_symbol', actual.federal_symbol, exp.federal_symbol) && ok;
    }
    if (exp.project_symbol !== undefined) {
      ok = assertEq(tc.name, 'project_symbol', actual.project_symbol, exp.project_symbol) && ok;
    }
  } else {
    ok = assertApprox(tc.name, 'score', actual.score, exp.score, 1e-9) && ok;
    ok = assertEq(tc.name, 'volume_mm3', actual.volume_mm3, exp.volume_mm3) && ok;
    ok = assertEq(tc.name, 'stranded', actual.stranded, exp.stranded) && ok;
    if (exp.payload_kg !== undefined) {
      ok = assertEq(tc.name, 'payload_kg', actual.payload_kg, exp.payload_kg) && ok;
    }
    if (exp.max_payload_kg !== undefined) {
      ok = assertEq(tc.name, 'max_payload_kg', actual.max_payload_kg, exp.max_payload_kg) && ok;
    }
    if (exp.road_securement !== undefined) {
      ok = assertEq(tc.name, 'road_securement.enabled', actual.road_securement?.enabled, exp.road_securement.enabled) && ok;
      ok = assertEq(tc.name, 'road_securement.lashing_daN', actual.road_securement?.lashing_daN, exp.road_securement.lashing_daN) && ok;
      if (exp.road_securement.grade) {
        ok = assertEq(tc.name, 'road_securement.grade.profile', actual.road_securement?.grade?.profile, exp.road_securement.grade.profile) && ok;
        ok = assertApprox(tc.name, 'road_securement.grade.cos_theta', actual.road_securement?.grade?.cos_theta, exp.road_securement.grade.cos_theta, 1e-9) && ok;
        ok = assertApprox(tc.name, 'road_securement.grade.braking_g', actual.road_securement?.grade?.braking_g, exp.road_securement.grade.braking_g, 1e-9) && ok;
      }
      for (const [uid, eu] of Object.entries(exp.road_securement.units)) {
        const au = actual.road_securement?.units?.[uid];
        ok = assertEq(tc.name, `road_securement.units[${uid}].blocking`, au?.blocking, eu.blocking) && ok;
        ok = assertEq(tc.name, `road_securement.units[${uid}].lashing_daN`, au?.lashing_daN, eu.lashing_daN) && ok;
        if (eu.longitudinal_slip_margin_g !== undefined) {
          ok = assertApprox(tc.name, `road_securement.units[${uid}].longitudinal_slip_margin_g`, au?.longitudinal_slip_margin_g, eu.longitudinal_slip_margin_g, 1e-9) && ok;
        }
        if (eu.forward_lashing_daN !== undefined) {
          ok = assertEq(tc.name, `road_securement.units[${uid}].forward_lashing_daN`, au?.forward_lashing_daN, eu.forward_lashing_daN) && ok;
        }
      }
    }
    for (let k = 0; k < 3; k++) {
      ok = assertApprox(tc.name, `cog_mm[${k}]`, actual.cog_mm?.[k], exp.cog_mm[k], 1e-6) && ok;
    }
    for (let k = 0; k < 2; k++) {
      ok = assertApprox(tc.name, `offset_pct[${k}]`, actual.offset_pct?.[k], exp.offset_pct[k], 1e-6) && ok;
    }
    for (const [id, kg] of Object.entries(exp.load_kg)) {
      ok = assertApprox(tc.name, `load_kg[${id}]`, actual.load_kg?.[id], kg, 1e-9) && ok;
    }
  }

  // Also ensure UI wrapper verifyPacking never contradicts raw verdict or claims 9/9 on failure
  const [L, W, H] = tc.manifest.container;
  const uiSpec = {
    id: tc.name,
    name: tc.name,
    lengthMm: L,
    widthMm: W,
    heightMm: H,
    maxPayloadKg: tc.manifest.max_payload_kg ?? 26480,
    reeferMaxLoadHeightMm: tc.manifest.reefer_max_load_height_mm ?? null,
    safeCogBox: { xMinRatio: 0.4, xMaxRatio: 0.6, zMinRatio: 0.35, zMaxRatio: 0.65 },
  };
  const uiRes = verifyPacking(uiSpec, tc.manifest, tc.layout, { ssotScore: 0.5, yumaWeight: 0.9 });
  ok = assertEq(tc.name, 'ui.passed', uiRes.passed, exp.valid) && ok;
  ok = assertEq(tc.name, 'ui.totalInvariantCount', uiRes.totalInvariantCount, 10) && ok;
  if (!exp.valid) {
    ok = assertEq(tc.name, 'ui.verdict', uiRes.verdict, 'SLASHED') && ok;
    ok = assertEq(tc.name, 'ui.score', uiRes.score, 0) && ok;
    ok = assertEq(tc.name, 'ui.yumaWeight', uiRes.yumaWeight, 0) && ok;
    if (uiRes.passedInvariantCount === uiRes.totalInvariantCount) {
      console.error(`  [FAIL] ${tc.name} :: ui reported ${uiRes.passedInvariantCount}/${uiRes.totalInvariantCount} on invalid layout`);
      ok = false;
    }
  } else {
    ok = assertEq(tc.name, 'ui.passedInvariantCount', uiRes.passedInvariantCount, 10) && ok;
  }

  if (ok) {
    passed++;
  } else {
    failed++;
  }
}

console.log(`Parity Vectors: ${passed}/${vectors.cases.length} PASS`);

// EPA SmartWay / GLEC CO2 parity vectors (3 cases)
let carbonPassed = 0;
let carbonFailed = 0;
for (const cc of vectors.carbon_cases ?? []) {
  const { baseline_trucks, trucks, payload_kg, lane_km, mpg } = cc.inputs;
  const actual = carbonSavings(baseline_trucks, trucks, payload_kg, lane_km, mpg);
  const exp = cc.expected;
  let ok = true;
  ok = assertEq(cc.name, 'label', actual.label, exp.label) && ok;
  ok = assertEq(cc.name, 'modeled', actual.modeled, exp.modeled) && ok;
  ok = assertEq(cc.name, 'comparison_available', actual.comparison_available, exp.comparison_available) && ok;
  ok = assertEq(cc.name, 'trucks_saved', actual.trucks_saved, exp.trucks_saved) && ok;
  for (const k of [
    'gallons_used',
    'intensity_g_co2_per_ton_mile',
    'baseline_intensity_g_co2_per_ton_mile',
    'gallons_saved',
    'liters_saved',
    'co2_ttw_kg_saved',
    'co2e_wtw_kg_saved',
  ]) {
    ok = assertApprox(cc.name, k, actual[k], exp[k], 1e-6) && ok;
  }
  if (ok) carbonPassed++;
  else carbonFailed++;
}
console.log(`Carbon Vectors: ${carbonPassed}/${(vectors.carbon_cases ?? []).length} PASS (Total ${passed + carbonPassed}/${vectors.cases.length + (vectors.carbon_cases ?? []).length})`);

// Bridge Formula B boundary rounding checks (FHWA Table p.4 rounds exact halves DOWN)
let bridgePassed = 0;
let bridgeFailed = 0;
for (const bc of vectors.bridge_cases ?? []) {
  const actual = bridgeLimitLb(bc.inputs.length_ft, bc.inputs.n);
  if (assertEq(bc.name, 'bridgeLimitLb', actual, bc.expected)) {
    bridgePassed++;
  } else {
    bridgeFailed++;
  }
}
console.log(`Bridge Formula Boundary Checks: ${bridgePassed}/${(vectors.bridge_cases ?? []).length} PASS`);

// Stage 6 Regression Checks: Reefer->Dry Preset Switch + Uphill 5-Axle Mass Conservation + CAD Snap
let stage6Passed = 0;
let stage6Failed = 0;
{
  // 1. insulated_pharma -> 20ft_std clears is_reefer & 161 kg reefer diesel (GVW = 14,250 kg)
  const pharmaBase = {
    name: 'pharma_switch_test',
    seed: 'x',
    scenario_id: 'insulated_pharma',
    vehicle_profile: 'class8_40ft',
    container: [11583, 2286, 2544],
    reefer_max_load_height_mm: 2420,
    max_payload_kg: 26480,
    boxes: [
      {
        id: 'a',
        item_class: 'crate',
        rotations: 2,
        kg: 1000,
        max_load_kg: 50,
        material: 'anti_slip_mat',
        size: [5800, 2200, 500],
      },
    ],
  };
  const switched = applyContainerPresetToManifest(pharmaBase, '20ft_std');
  const res = verifyRawLayout(switched, [{ id: 'a', pos: [49, 76, 0], size: [5800, 2200, 500] }]);
  let ok = true;
  ok = assertEq('preset_pharma_to_20ft', 'is_reefer', switched.is_reefer, false) && ok;
  ok = assertEq('preset_pharma_to_20ft', 'equipment_preset', switched.equipment_preset, '20ft_std') && ok;
  ok = assertEq('preset_pharma_to_20ft', 'valid', res.valid, true) && ok;
  ok = assertEq('preset_pharma_to_20ft', 'reefer_diesel_kg', res.vehicle_dynamics?.axles.reefer_diesel_kg, 0) && ok;
  ok = assertApprox('preset_pharma_to_20ft', 'gvw_kg', res.vehicle_dynamics?.axles.gvw_kg, 14250, 1e-6) && ok;
  if (ok) stage6Passed++;
  else stage6Failed++;
}
{
  // 2. Uphill +6% & downhill -7% 5-axle mass conservation (zero phantom mass gain)
  const ep0Ax = epochs.epochs[0].miners.C.vehicle_dynamics.axles;
  const ep0Brk = epochs.epochs[0].miners.C.vehicle_dynamics.drive_cycle.emergency_brake_08g;
  const uphill = computeManeuverAxleLoads({
    staticSteerKg: ep0Ax.steer_kg,
    staticDriveTandemKg: ep0Ax.drive_tandem_kg,
    staticTrailerTandemKg: ep0Ax.trailer_tandem_kg,
    maneuver: 'uphill',
    pitchTransferKg: ep0Brk.pitch_transfer_kg,
    steerTransferKg: ep0Brk.steer_transfer_kg,
    gradePct: 6,
  });
  const uphillSum =
    uphill.steerKg + uphill.driveFrontKg + uphill.driveRearKg + uphill.trailerFrontKg + uphill.trailerRearKg;
  const expectedCos6 = 1 / Math.sqrt(1 + 0.06 * 0.06);
  const downhill = computeManeuverAxleLoads({
    staticSteerKg: ep0Ax.steer_kg,
    staticDriveTandemKg: ep0Ax.drive_tandem_kg,
    staticTrailerTandemKg: ep0Ax.trailer_tandem_kg,
    maneuver: 'brake_downhill',
    pitchTransferKg: ep0Brk.pitch_transfer_kg,
    steerTransferKg: ep0Brk.steer_transfer_kg,
    brakingG: 0.87,
    baseBrakingG: 0.8,
    gradePct: 7,
  });
  const downhillSum =
    downhill.steerKg + downhill.driveFrontKg + downhill.driveRearKg + downhill.trailerFrontKg + downhill.trailerRearKg;
  let ok = true;
  ok = assertApprox('uphill_conservation', 'sum_5_axles', uphillSum, ep0Ax.gvw_kg, 1e-9) && ok;
  ok = assertApprox('uphill_conservation', 'normal_force_kgf', uphill.normalForceKgf, ep0Ax.gvw_kg * expectedCos6, 1e-6) && ok;
  ok = assertApprox('downhill_conservation', 'sum_5_axles', downhillSum, ep0Ax.gvw_kg, 1e-9) && ok;
  if (ok) stage6Passed++;
  else stage6Failed++;
}
{
  // 3. CAD snap: zero-movement preserves z=0; dragging bottom box never jumps onto upper box b
  const container = [500, 500, 300];
  const stack = [
    { id: 'a', pos: [100, 100, 0], size: [100, 100, 100] },
    { id: 'b', pos: [100, 100, 100], size: [100, 100, 100] },
    { id: 'c', pos: [300, 300, 0], size: [100, 100, 100] },
  ];
  const zeroMove = snapAndSeatCrate('a', 100, 100, [100, 100, 100], stack, container, true);
  const partialSlide = snapAndSeatCrate('a', 120, 100, [100, 100, 100], stack, container, true);
  const wallSnap = snapAndSeatCrate('a', 40, 100, [100, 100, 100], stack, container, true);
  const wallNoSnap = snapAndSeatCrate('a', 41, 100, [100, 100, 100], stack, container, true);
  const seatOnOther = snapAndSeatCrate('a', 300, 300, [100, 100, 100], stack, container, true);
  let ok = true;
  ok = assertEq('cad_snap_zero_move', 'pos', zeroMove.pos, [100, 100, 0]) && ok;
  ok = assertEq('cad_snap_zero_move', 'seatedOnBoxId', zeroMove.seatedOnBoxId, null) && ok;
  ok = assertEq('cad_snap_bottom_slide', 'pos[2]', partialSlide.pos[2], 0) && ok;
  ok = assertEq('cad_snap_bottom_slide', 'seatedOnBoxId', partialSlide.seatedOnBoxId, null) && ok;
  ok = assertEq('cad_snap_wall_40', 'pos[0]', wallSnap.pos[0], 0) && ok;
  ok = assertEq('cad_snap_wall_41', 'pos[0]', wallNoSnap.pos[0], 41) && ok;
  ok = assertEq('cad_snap_seat_other', 'pos', seatOnOther.pos, [300, 300, 100]) && ok;
  ok = assertEq('cad_snap_seat_other', 'seatedOnBoxId', seatOnOther.seatedOnBoxId, 'c') && ok;
  if (ok) stage6Passed++;
  else stage6Failed++;
}
console.log(`Stage 6 Regression Checks (Equipment Switch, Axle Conservation, CAD Snap): ${stage6Passed}/${stage6Passed + stage6Failed} PASS`);

// Verify floor-load conservation + road securement + vehicle dynamics + SHA-256 commit/geometry hash across all 3 epochs & attacks
let epochChecksPassed = 0;
let epochChecksFailed = 0;

for (let ei = 0; ei < epochs.epochs.length; ei++) {
  const ep = epochs.epochs[ei];
  const [L, W, H] = ep.manifest.container;
  const uiSpec = {
    id: `epoch-${ei}`,
    name: ep.manifest.name,
    lengthMm: L,
    widthMm: W,
    heightMm: H,
    maxPayloadKg: ep.manifest.max_payload_kg ?? 26480,
    reeferMaxLoadHeightMm: ep.manifest.reefer_max_load_height_mm ?? null,
    safeCogBox: { xMinRatio: 0.4, xMaxRatio: 0.6, zMinRatio: 0.35, zMaxRatio: 0.65 },
  };

  for (const uid of ['A', 'B', 'C']) {
    const m = ep.miners[uid];
    const res = verifyPacking(uiSpec, ep.manifest, m.layout, {
      ssotScore: m.score,
      yumaWeight: ep.yuma[uid === 'A' ? 0 : uid === 'B' ? 1 : 2],
    });
    const floorSum = res.supportEdges
      .filter((e) => e.lowerId === 'FLOOR')
      .reduce((acc, e) => acc + e.transferredKg, 0);

    const massOk = Math.abs(floorSum - res.totalMassKg) < 1e-6;
    const roadOk =
      res.roadSecurement.enabled === m.road_securement.enabled &&
      res.roadSecurement.lashing_daN === m.road_securement.lashing_daN &&
      Object.keys(res.roadSecurement.units).length === Object.keys(m.road_securement.units).length;
    const vdOk = compareVehicleDynamics(`epoch[${ei}].Miner_${uid}`, res.vehicleDynamics, m.vehicle_dynamics);
    const commitHex = await recomputeCommitHash(ep.manifest, uid, m.layout, m.nonce);
    const geomHex = await recomputeCanonicalGeometryHash(ep.manifest, m.layout);
    const hashOk = commitHex === m.commit && geomHex === m.layout_hash;

    if (res.passed && res.passedInvariantCount === 10 && massOk && roadOk && vdOk && hashOk) {
      epochChecksPassed++;
    } else {
      epochChecksFailed++;
      console.error(
        `  [FAIL] epoch[${ei}] Miner ${uid}: passed=${res.passed}, inv=${res.passedInvariantCount}/10, massOk=${massOk}, roadOk=${roadOk}, vdOk=${vdOk}, hashOk=${hashOk}`,
      );
    }
  }

  // Epoch corridor grade_profiles & EPA/GLEC carbon parity
  if (ep.grade_profiles) {
    const actualGrades = evaluateGradeProfiles(ep.manifest, ep.miners.C.layout);
    let gOk = true;
    for (const [gp, expG] of Object.entries(ep.grade_profiles)) {
      const actG = actualGrades[gp];
      gOk = assertEq(`epoch[${ei}].grade.${gp}`, 'valid', actG?.valid, expG.valid) && gOk;
      gOk = assertEq(`epoch[${ei}].grade.${gp}`, 'violation_type', actG?.violation_type, expG.violation_type) && gOk;
      gOk = assertEq(`epoch[${ei}].grade.${gp}`, 'forward_lashing_daN', actG?.forward_lashing_daN, expG.forward_lashing_daN) && gOk;
      gOk = assertApprox(`epoch[${ei}].grade.${gp}`, 'braking_g', actG?.braking_g, expG.braking_g, 1e-9) && gOk;
    }
    if (gOk) epochChecksPassed++;
    else epochChecksFailed++;
  }

  if (ep.carbon) {
    const totalPayload = ep.manifest.boxes.reduce((a, b) => a + b.kg, 0);
    const actC = carbonSavings(ep.miners.A.trucks, ep.miners.C.trucks, totalPayload, ep.carbon.lane_km, ep.carbon.mpg);
    let cOk = true;
    cOk = assertApprox(`epoch[${ei}].carbon`, 'co2_ttw_kg_saved', actC.co2_ttw_kg_saved, ep.carbon.co2_ttw_kg_saved, 1e-6) && cOk;
    cOk = assertApprox(`epoch[${ei}].carbon`, 'co2e_wtw_kg_saved', actC.co2e_wtw_kg_saved, ep.carbon.co2e_wtw_kg_saved, 1e-6) && cOk;
    if (cOk) epochChecksPassed++;
    else epochChecksFailed++;
  }

  for (const [atkKey, atk] of Object.entries(ep.attacks)) {
    const res = verifyPacking(uiSpec, ep.manifest, atk.layout, {
      ssotScore: 0,
      yumaWeight: 0,
      cloneOfUid: atk.first_uid ?? null,
      forcedOffendingIds: atk.offending_box_ids,
    });
    const commitHex = await recomputeCommitHash(ep.manifest, atkKey, atk.layout, atk.nonce);
    const ok =
      !res.passed &&
      res.violationType === atk.violation_type &&
      commitHex === atk.commit &&
      res.passedInvariantCount < 10;
    if (ok) {
      epochChecksPassed++;
    } else {
      epochChecksFailed++;
      console.error(
        `  [FAIL] epoch[${ei}] Attack ${atkKey}: passed=${res.passed}, vtype=${res.violationType} vs ${atk.violation_type}, commitOk=${commitHex === atk.commit}, inv=${res.passedInvariantCount}/10`,
      );
    }
  }
}

// Standalone 20t Front-Heavy Axle Overload rejection check
if (epochs.attacks?.axle_overload) {
  const atk = epochs.attacks.axle_overload;
  const raw = verifyRawLayout(atk.manifest, atk.layout);
  const vdOk = compareVehicleDynamics('standalone.axle_overload', raw.vehicle_dynamics, atk.vehicle_dynamics);
  const commitHex = await recomputeCommitHash(atk.manifest, 'axle_overload', atk.layout, atk.nonce);
  const ok = !raw.valid && raw.violation_type === 'axle_overload' && vdOk && commitHex === atk.commit;
  if (ok) {
    epochChecksPassed++;
  } else {
    epochChecksFailed++;
    console.error(`  [FAIL] standalone axle_overload: valid=${raw.valid}, vtype=${raw.violation_type}, vdOk=${vdOk}, commitOk=${commitHex === atk.commit}`);
  }
}

// Standalone Law 10 Hazmat Segregation rejection check
if (epochs.attacks?.hazmat_segregation) {
  const atk = epochs.attacks.hazmat_segregation;
  const raw = verifyRawLayout(atk.manifest, atk.layout);
  const commitHex = await recomputeCommitHash(atk.manifest, 'hazmat_segregation', atk.layout, atk.nonce);
  const ok =
    !raw.valid &&
    raw.violation_type === 'hazmat_segregation_prohibited' &&
    JSON.stringify(raw.offending_box_ids) === JSON.stringify(atk.offending_box_ids) &&
    commitHex === atk.commit;
  if (ok) {
    epochChecksPassed++;
  } else {
    epochChecksFailed++;
    console.error(`  [FAIL] standalone hazmat_segregation: valid=${raw.valid}, vtype=${raw.violation_type}, off=${JSON.stringify(raw.offending_box_ids)}, commitOk=${commitHex === atk.commit}`);
  }
}

console.log(`Epoch Floor-DAG, Road/Grade, Bridge, Carbon, Hazmat, Attack & SHA-256 Checks: ${epochChecksPassed}/${epochChecksPassed + epochChecksFailed} PASS`);

if (failed > 0 || carbonFailed > 0 || bridgeFailed > 0 || stage6Failed > 0 || epochChecksFailed > 0) {
  process.exit(1);
}
