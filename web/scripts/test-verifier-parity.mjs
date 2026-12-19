import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyRawLayout, verifyPacking, evaluateGradeProfiles } from '../src/engine/verifier.ts';
import {
  axleWeights,
  bridgeLimitLb,
  carbonSavings,
  computeManeuverAxleLoads,
  computePayloadFuelComparison,
  computeWeightDependentFuelEconomy,
  SUSPENSION_SPECTRA,
} from '../src/engine/vehicleDynamics.ts';
import { applyContainerPresetToManifest } from '../src/engine/containerPresets.ts';
import {
  buildPlacedBoxesFromRaw,
  SNAP_THRESHOLD_MM,
  snapAndSeatCrate,
} from '../src/engine/cadEdit.ts';
import assert from 'node:assert/strict';
import { ERP_SAMPLES, parseErpPayload, cartonLimitError, reconcileDispatch, dispatchQuote } from '../src/engine/erp.ts';
import { evaluateCounterfactualSubset, verifyPortfolioRoundInBrowser } from '../src/lib/portfolio.ts';
import { packSandboxManifest } from '../src/engine/sandboxPacker.ts';
import {
  evaluateCargoSafety,
  formatBumpShockCallout,
  formatCargoBadgeDetail,
} from '../src/engine/cargoSafety.ts';
import { recomputeCommitHash, recomputeCanonicalGeometryHash } from '../src/engine/cryptoProof.ts';
import { runPortfolioParityTests } from '../src/lib/portfolio.test.ts';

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
  // 3. Smart Collision-Free Magnetic 3D Docking (240mm radius, push-out flush docking, fragile 0kg avoidance, reefer guard, zero-move & resting-above guards)
  const container = [500, 500, 300];
  const stack = [
    { id: 'a', pos: [100, 100, 0], size: [100, 100, 100] },
    { id: 'b', pos: [100, 100, 100], size: [100, 100, 100] },
    { id: 'c', pos: [300, 300, 0], size: [100, 100, 100] },
  ];
  const zeroMove = snapAndSeatCrate('a', 100, 100, [100, 100, 100], stack, container, true);
  const partialSlide = snapAndSeatCrate('a', 120, 100, [100, 100, 100], stack, container, true);
  const wideCont = [2000, 2000, 1000];
  const singleBox = [{ id: 'a', pos: [800, 800, 0], size: [200, 200, 200] }];
  const wallSnap240 = snapAndSeatCrate('a', 240, 800, [200, 200, 200], singleBox, wideCont, true);
  const wallNoSnap241 = snapAndSeatCrate('a', 241, 800, [200, 200, 200], singleBox, wideCont, true);
  const seatOnOther = snapAndSeatCrate('a', 300, 300, [100, 100, 100], stack, container, true);

  // Isolated collision push-out & 0kg fragile avoidance vs legal stackable base + reefer guard
  const dockCont = [4000, 2352, 2698];
  const dockLayout = [
    { id: 'FRAG-0', pos: [0, 0, 0], size: [1200, 800, 960] },
    { id: 'STRONG-500', pos: [2000, 0, 0], size: [1200, 800, 960] },
    { id: 'DRAG-24', pos: [1200, 1200, 0], size: [600, 400, 380] },
  ];
  const dockSpecs = [
    { id: 'FRAG-0', size: [1200, 800, 960], kg: 275, max_load_kg: 0, rotations: 2, item_class: 'pallet' },
    { id: 'STRONG-500', size: [1200, 800, 960], kg: 400, max_load_kg: 500, rotations: 2, item_class: 'pallet' },
    { id: 'DRAG-24', size: [600, 400, 380], kg: 24, max_load_kg: 40, rotations: 2, item_class: 'carton' },
  ];
  // Drag directly over fragile 0kg box -> MUST NOT stack on FRAG-0; MUST push out flush on floor (0mm overlap, 0mm gap)
  const avoidFragile = snapAndSeatCrate(
    'DRAG-24',
    400,
    200,
    [600, 400, 380],
    dockLayout,
    dockCont,
    true,
    SNAP_THRESHOLD_MM,
    { manifestBoxes: dockSpecs },
  );
  // Drag directly over strong 500kg box -> legally docks on top (z=960, 100% support)
  const stackStrong = snapAndSeatCrate(
    'DRAG-24',
    2200,
    100,
    [600, 400, 380],
    dockLayout,
    dockCont,
    true,
    SNAP_THRESHOLD_MM,
    { manifestBoxes: dockSpecs },
  );
  // Same strong box with reefer red-line at 1200mm (960+380=1340 > 1200) -> avoids stack, pushes out flush to floor
  const reeferGuard = snapAndSeatCrate(
    'DRAG-24',
    2200,
    100,
    [600, 400, 380],
    dockLayout,
    dockCont,
    true,
    SNAP_THRESHOLD_MM,
    { manifestBoxes: dockSpecs, reeferMaxLoadHeightMm: 1200 },
  );

  let ok = true;
  ok = assertEq('cad_snap_threshold', 'SNAP_THRESHOLD_MM', SNAP_THRESHOLD_MM, 240) && ok;
  ok = assertEq('cad_snap_zero_move', 'pos', zeroMove.pos, [100, 100, 0]) && ok;
  ok = assertEq('cad_snap_zero_move', 'seatedOnBoxId', zeroMove.seatedOnBoxId, null) && ok;
  ok = assertEq('cad_snap_bottom_slide', 'pos[2]', partialSlide.pos[2], 0) && ok;
  ok = assertEq('cad_snap_bottom_slide', 'seatedOnBoxId', partialSlide.seatedOnBoxId, null) && ok;
  ok = assertEq('cad_snap_wall_240', 'pos[0]', wallSnap240.pos[0], 0) && ok;
  ok = assertEq('cad_snap_wall_241', 'pos[0]', wallNoSnap241.pos[0], 241) && ok;
  ok = assertEq('cad_snap_seat_other', 'pos', seatOnOther.pos, [300, 300, 100]) && ok;
  ok = assertEq('cad_snap_seat_other', 'seatedOnBoxId', seatOnOther.seatedOnBoxId, 'c') && ok;
  ok = assertEq('cad_snap_avoid_fragile', 'valid', avoidFragile.valid, true) && ok;
  ok = assertEq('cad_snap_avoid_fragile', 'pushedOut', avoidFragile.pushedOut, true) && ok;
  ok = assertEq('cad_snap_avoid_fragile', 'pos[2]', avoidFragile.pos[2], 0) && ok;
  ok = assertEq('cad_snap_avoid_fragile', 'seatedOnBoxId', avoidFragile.seatedOnBoxId, null) && ok;
  ok = assertEq('cad_snap_avoid_fragile', 'flush_y_800', avoidFragile.pos[1], 800) && ok;
  ok = assertEq('cad_snap_stack_strong', 'valid', stackStrong.valid, true) && ok;
  ok = assertEq('cad_snap_stack_strong', 'pos[2]', stackStrong.pos[2], 960) && ok;
  ok = assertEq('cad_snap_stack_strong', 'seatedOnBoxId', stackStrong.seatedOnBoxId, 'STRONG-500') && ok;
  ok = assertEq('cad_snap_reefer_guard', 'valid', reeferGuard.valid, true) && ok;
  ok = assertEq('cad_snap_reefer_guard', 'pos[2]', reeferGuard.pos[2], 0) && ok;
  ok = assertEq('cad_snap_reefer_guard', 'seatedOnBoxId', reeferGuard.seatedOnBoxId, null) && ok;
  if (ok) stage6Passed++;
  else stage6Failed++;
}
{
  // 4. WMS CSV Snap-ON fragile 0kg avoidance vs Snap-OFF/Free intentional fragile stacking (24/0 N/A crush/alert separation across Air-Ride & Leaf-Spring)
  const parsedCsv = parseErpPayload('csv', ERP_SAMPLES.csv.payload);
  const packedCsv = packSandboxManifest(parsedCsv, parsedCsv.boxes, '40ft_hc');
  const eur001 = packedCsv.rawLayout.find((p) => p.id === 'EUR-RETAIL-001');
  const case001 = packedCsv.rawLayout.find((p) => p.id === 'CASE-DRY-001');

  // (a) Snap ON: dragging CASE-DRY-001 onto fragile 0kg EUR-RETAIL-001 MUST avoid stacking on EUR-RETAIL-001
  const snapOnAvoid = snapAndSeatCrate(
    'CASE-DRY-001',
    eur001.pos[0],
    eur001.pos[1],
    case001.size,
    packedCsv.rawLayout,
    packedCsv.manifest.container,
    true,
    SNAP_THRESHOLD_MM,
    { manifestBoxes: packedCsv.manifest.boxes },
  );
  const snapOnLayout = packedCsv.rawLayout.map((p) =>
    p.id === 'CASE-DRY-001' ? { ...p, pos: snapOnAvoid.pos, size: snapOnAvoid.size } : p,
  );
  const snapOnVer = verifyPacking(packedCsv.container, packedCsv.manifest, snapOnLayout);

  // Dragging onto the +X half of EUR-RETAIL-001 pushes out flush (0mm overlap, 0mm gap) on floor at x=6978
  const snapOnFlushFloor = snapAndSeatCrate(
    'CASE-DRY-001',
    eur001.pos[0] + 400,
    eur001.pos[1],
    case001.size,
    packedCsv.rawLayout,
    packedCsv.manifest.container,
    true,
    SNAP_THRESHOLD_MM,
    { manifestBoxes: packedCsv.manifest.boxes },
  );
  const snapOnFloorLayout = packedCsv.rawLayout.map((p) =>
    p.id === 'CASE-DRY-001'
      ? { ...p, pos: snapOnFlushFloor.pos, size: snapOnFlushFloor.size }
      : p,
  );
  const snapOnFloorVer = verifyPacking(packedCsv.container, packedCsv.manifest, snapOnFloorLayout);

  // (b) Snap OFF (Free mode / Alt-drag): intentionally allows stacking CASE-DRY-001 onto EUR-RETAIL-001 (24 kg / 0 kg max N/A test)
  const snappedCase = snapAndSeatCrate(
    'CASE-DRY-001',
    eur001.pos[0],
    eur001.pos[1],
    case001.size,
    packedCsv.rawLayout,
    packedCsv.manifest.container,
    false,
    SNAP_THRESHOLD_MM,
    { manifestBoxes: packedCsv.manifest.boxes },
  );
  const draggedLayout = packedCsv.rawLayout.map((p) =>
    p.id === 'CASE-DRY-001' ? { ...p, pos: snappedCase.pos } : p,
  );
  const draggedVer = verifyPacking(packedCsv.container, packedCsv.manifest, draggedLayout);
  const draggedBoxes = buildPlacedBoxesFromRaw(
    draggedLayout,
    packedCsv.manifest,
    packedCsv.container,
    packedCsv.placements,
  );

  // Positive-limit scenario: 100 kg stacked on 200 kg max (static 0.50 -> 69% Air / 126% Leaf), valid 10/10 layout
  const posManifest = {
    name: 'pos_limit_test',
    container: [12032, 2352, 2698],
    max_payload_kg: 26480,
    boxes: [
      { id: 'BASE-200', size: [1200, 800, 500], kg: 300, max_load_kg: 200, rotations: 2, stop_seq: 1, material: 'anti_slip_mat', item_class: 'pallet' },
      { id: 'TOP-100', size: [1000, 700, 300], kg: 100, max_load_kg: 50, rotations: 2, stop_seq: 1, material: 'anti_slip_mat', item_class: 'crate' },
    ],
  };
  const posContainer = packedCsv.container;
  const posLayout = [
    { id: 'BASE-200', pos: [5416, 776, 0], size: [1200, 800, 500] },
    { id: 'TOP-100', pos: [5516, 826, 500], size: [1000, 700, 300] },
  ];
  const posVer = verifyPacking(posContainer, posManifest, posLayout);
  const posBoxes = buildPlacedBoxesFromRaw(posLayout, posManifest, posContainer);

  // Zero-load hazmat-only violation: Class 3 + Class 5.1 side-by-side on floor (0 kg stacked load)
  const hazManifest = {
    name: 'hazmat_only_test',
    container: [12032, 2352, 2698],
    max_payload_kg: 26480,
    boxes: [
      { id: 'HAZ-3', size: [1200, 1000, 900], kg: 200, max_load_kg: 0, rotations: 2, stop_seq: 1, material: 'wood_on_wood', item_class: 'pallet', hazmat_class: '3' },
      { id: 'HAZ-51', size: [1200, 1000, 900], kg: 200, max_load_kg: 0, rotations: 2, stop_seq: 1, material: 'wood_on_wood', item_class: 'pallet', hazmat_class: '5.1' },
    ],
  };
  const hazLayout = [
    { id: 'HAZ-3', pos: [0, 0, 0], size: [1200, 1000, 900] },
    { id: 'HAZ-51', pos: [1200, 0, 0], size: [1200, 1000, 900] },
  ];
  const hazVer = verifyPacking(posContainer, hazManifest, hazLayout);
  const hazBoxes = buildPlacedBoxesFromRaw(hazLayout, hazManifest, posContainer);

  // Compound case: BOTH a 50/100 kg finite stack AND a 24/0 kg zero-max-load violation
  const compoundManifest = {
    name: 'compound_zero_and_finite',
    container: [12032, 2352, 2698],
    max_payload_kg: 26480,
    boxes: [
      { id: 'FIN-100', size: [1200, 800, 800], kg: 200, max_load_kg: 100, rotations: 2, stop_seq: 1, material: 'wood_on_wood', item_class: 'pallet' },
      { id: 'FIN-TOP-50', size: [600, 400, 400], kg: 50, max_load_kg: 50, rotations: 2, stop_seq: 1, material: 'wood_on_wood', item_class: 'crate' },
      { id: 'ZERO-0', size: [1200, 800, 960], kg: 275, max_load_kg: 0, rotations: 2, stop_seq: 1, material: 'metal_on_wood', item_class: 'crate' },
      { id: 'ZERO-TOP-24', size: [600, 400, 380], kg: 24, max_load_kg: 40, rotations: 2, stop_seq: 1, material: 'carton_on_plywood', item_class: 'carton' },
    ],
  };
  const compoundLayout = [
    { id: 'FIN-100', pos: [0, 0, 0], size: [1200, 800, 800] },
    { id: 'FIN-TOP-50', pos: [0, 0, 800], size: [600, 400, 400] },
    { id: 'ZERO-0', pos: [2000, 0, 0], size: [1200, 800, 960] },
    { id: 'ZERO-TOP-24', pos: [2000, 0, 960], size: [600, 400, 380] },
  ];
  const compoundVer = verifyPacking(posContainer, compoundManifest, compoundLayout);
  const compoundBoxes = buildPlacedBoxesFromRaw(compoundLayout, compoundManifest, posContainer);

  let ok = true;
  ok = assertEq('wms_snap_on_avoid_fragile', 'valid', snapOnAvoid.valid, true) && ok;
  ok = assertEq('wms_snap_on_avoid_fragile', 'not_on_eur001', snapOnAvoid.seatedOnBoxId !== 'EUR-RETAIL-001', true) && ok;
  ok = assertEq('wms_snap_on_avoid_fragile', 'overlaps', snapOnVer.overlaps.length, 0) && ok;
  ok = assertEq('wms_snap_on_avoid_fragile', 'crushes', snapOnVer.crushes.length, 0) && ok;
  ok = assertEq('wms_snap_on_avoid_fragile', 'passed', snapOnVer.passed, true) && ok;
  ok = assertEq('wms_snap_on_flush_floor', 'valid', snapOnFlushFloor.valid, true) && ok;
  ok = assertEq('wms_snap_on_flush_floor', 'pushedOut', snapOnFlushFloor.pushedOut, true) && ok;
  ok = assertEq('wms_snap_on_flush_floor', 'pos_x_flush', snapOnFlushFloor.pos[0], eur001.pos[0] + eur001.size[0]) && ok;
  ok = assertEq('wms_snap_on_flush_floor', 'pos_z_floor', snapOnFlushFloor.pos[2], 0) && ok;
  ok = assertEq('wms_snap_on_flush_floor', 'passed', snapOnFloorVer.passed, true) && ok;
  ok = assertEq('wms_snap_off_24_on_0', 'seatedOnBoxId', snappedCase.seatedOnBoxId, 'EUR-RETAIL-001') && ok;
  ok = assertEq('wms_snap_off_24_on_0', 'pos[2]', snappedCase.pos[2], 960) && ok;
  ok = assertEq('wms_snap_off_24_on_0', 'valid', snappedCase.valid, false) && ok;
  ok = assertEq('wms_24_on_0_verifier', 'passed', draggedVer.passed, false) && ok;
  ok = assertEq('wms_24_on_0_verifier', 'violationType', draggedVer.violationType, 'crush_fragile') && ok;
  ok = assertEq('wms_24_on_0_verifier', 'crushRatio', draggedVer.crushes[0]?.crushRatio, null) && ok;
  ok = assertEq('wms_24_on_0_verifier', 'appliedLoadKg', draggedVer.crushes[0]?.appliedLoadKg, 24) && ok;
  ok = assertEq('wms_24_on_0_verifier', 'maxLoadKg', draggedVer.crushes[0]?.maxLoadKg, 0) && ok;

  for (const susp of ['air_ride', 'leaf_spring']) {
    const kDyn = SUSPENSION_SPECTRA[susp].k_dyn_vertical;
    const isLeaf = susp === 'leaf_spring';
    const evalCase = (boxes, ver) =>
      evaluateCargoSafety({
        boxes,
        verification: ver,
        offendingSet: new Set(ver.offendingBoxIds),
        gradeAdvisorySet: new Set(),
        stressActiveMode: true,
        isBrakeManeuver: false,
        isCornerManeuver: false,
        inertiaLayerOn: true,
        contHeightMm: posContainer.heightMm,
        getKDynEff: () => kDyn,
      });

    // Case 1: 0 / 0 kg (default valid WMS CSV has EUR-RETAIL with max_load_kg=0 and loadAbove=0)
    const s00 = evalCase(packedCsv.placements, packedCsv.verification);
    const badge00 = formatCargoBadgeDetail({
      tier: s00.maxCargoAlertTier,
      reason: s00.maxCargoAlertReason,
      cargoRatio: s00.cargoRatio,
      isZeroMaxLoadViolation: s00.isZeroMaxLoadViolation,
      appliedKg: s00.cargoAppliedKg,
      maxLoadKg: s00.cargoMaxLoadKg,
    });
    const bump00 = formatBumpShockCallout({
      isLeafSusp: isLeaf,
      kDynVertical: kDyn,
      maxFinitePhysicalCrush: s00.maxFinitePhysicalCrush,
      worstFiniteCrushCrateId: s00.worstFiniteCrushCrateId,
      zeroMaxLoadViolation: s00.zeroMaxLoadViolation,
    });
    ok = assertEq(`zero_maxload_0_0.${susp}`, 'isZeroMaxLoadViolation', s00.isZeroMaxLoadViolation, false) && ok;
    ok = assertEq(`zero_maxload_0_0.${susp}`, 'cargoRatio', s00.cargoRatio, 0) && ok;
    ok = assertEq(`zero_maxload_0_0.${susp}`, 'tier', s00.maxCargoAlertTier, 'pass') && ok;
    ok = assertEq(`zero_maxload_0_0.${susp}`, 'badge', badge00, 'Pass · 0% crush') && ok;
    ok = assertEq(`zero_maxload_0_0.${susp}`, 'bump_tone', bump00.tone, 'emerald') && ok;

    // Case 2: 24 / 0 kg (CASE-DRY-001 on EUR-RETAIL-001) — NEVER 207% / 378% / 150%!
    const s24 = evalCase(draggedBoxes, draggedVer);
    const badge24 = formatCargoBadgeDetail({
      tier: s24.maxCargoAlertTier,
      reason: s24.maxCargoAlertReason,
      cargoRatio: s24.cargoRatio,
      isZeroMaxLoadViolation: s24.isZeroMaxLoadViolation,
      appliedKg: s24.cargoAppliedKg,
      maxLoadKg: s24.cargoMaxLoadKg,
    });
    const bump24 = formatBumpShockCallout({
      isLeafSusp: isLeaf,
      kDynVertical: kDyn,
      maxFinitePhysicalCrush: s24.maxFinitePhysicalCrush,
      worstFiniteCrushCrateId: s24.worstFiniteCrushCrateId,
      zeroMaxLoadViolation: s24.zeroMaxLoadViolation,
    });
    ok = assertEq(`zero_maxload_24_0.${susp}`, 'isZeroMaxLoadViolation', s24.isZeroMaxLoadViolation, true) && ok;
    ok = assertEq(`zero_maxload_24_0.${susp}`, 'cargoRatio', s24.cargoRatio, null) && ok;
    ok = assertEq(`zero_maxload_24_0.${susp}`, 'maxFinitePhysicalCrush', s24.maxFinitePhysicalCrush, 0) && ok;
    ok = assertEq(`zero_maxload_24_0.${susp}`, 'cargoAppliedKg', s24.cargoAppliedKg, 24) && ok;
    ok = assertEq(`zero_maxload_24_0.${susp}`, 'cargoMaxLoadKg', s24.cargoMaxLoadKg, 0) && ok;
    ok = assertEq(`zero_maxload_24_0.${susp}`, 'tier', s24.maxCargoAlertTier, 'critical') && ok;
    ok = assertEq(`zero_maxload_24_0.${susp}`, 'worstCrateId', s24.worstCrateId, 'EUR-RETAIL-001') && ok;
    ok = assertEq(`zero_maxload_24_0.${susp}`, 'badge_has_na_24_0', badge24.includes('N/A · 24 kg / 0 kg max') && !/207%|378%|150%/.test(badge24), true) && ok;
    ok = assertEq(`zero_maxload_24_0.${susp}`, 'bump_has_na_24_0', bump24.detail.includes('EUR-RETAIL-001 N/A · 24 kg / 0 kg max') && !/207%|378%|150%/.test(bump24.detail), true) && ok;
    ok = assertEq(`zero_maxload_24_0.${susp}`, 'bump_tone', bump24.tone, 'crimson') && ok;

    // Case 3: Positive limit (100 / 200 kg -> 0.5 * kDyn)
    const sPos = evalCase(posBoxes, posVer);
    const expectedPosRatio = 0.5 * kDyn;
    const expectedPosPct = Math.round(expectedPosRatio * 100);
    const badgePos = formatCargoBadgeDetail({
      tier: sPos.maxCargoAlertTier,
      reason: sPos.maxCargoAlertReason,
      cargoRatio: sPos.cargoRatio,
      isZeroMaxLoadViolation: sPos.isZeroMaxLoadViolation,
      appliedKg: sPos.cargoAppliedKg,
      maxLoadKg: sPos.cargoMaxLoadKg,
    });
    ok = assertEq(`positive_limit.${susp}`, 'isZeroMaxLoadViolation', sPos.isZeroMaxLoadViolation, false) && ok;
    ok = assertApprox(`positive_limit.${susp}`, 'cargoRatio', sPos.cargoRatio, expectedPosRatio, 1e-9) && ok;
    ok = assertEq(`positive_limit.${susp}`, 'tier', sPos.maxCargoAlertTier, isLeaf ? 'critical' : 'pass') && ok;
    ok = assertEq(`positive_limit.${susp}`, 'badge_has_pct', badgePos.includes(`${expectedPosPct}% crush`), true) && ok;

    // Case 4: Zero-load hazmat-only violation (critical + 0% physical load)
    const sHaz = evalCase(hazBoxes, hazVer);
    const badgeHaz = formatCargoBadgeDetail({
      tier: sHaz.maxCargoAlertTier,
      reason: sHaz.maxCargoAlertReason,
      cargoRatio: sHaz.cargoRatio,
      isZeroMaxLoadViolation: sHaz.isZeroMaxLoadViolation,
      appliedKg: sHaz.cargoAppliedKg,
      maxLoadKg: sHaz.cargoMaxLoadKg,
    });
    ok = assertEq(`hazmat_only.${susp}`, 'isZeroMaxLoadViolation', sHaz.isZeroMaxLoadViolation, false) && ok;
    ok = assertEq(`hazmat_only.${susp}`, 'cargoRatio', sHaz.cargoRatio, 0) && ok;
    ok = assertEq(`hazmat_only.${susp}`, 'tier', sHaz.maxCargoAlertTier, 'critical') && ok;
    ok = assertEq(`hazmat_only.${susp}`, 'badge', badgeHaz, 'Critical (3PL Hazmat Policy) · 0% crush') && ok;

    // Case 5 (Compound): Finite 50/100 kg + Zero-max-load 24/0 kg -> maxFinite stays 0.5*kDyn, cargoRatio is null
    const sComp = evalCase(compoundBoxes, compoundVer);
    ok = assertEq(`compound_zero_finite.${susp}`, 'isZeroMaxLoadViolation', sComp.isZeroMaxLoadViolation, true) && ok;
    ok = assertEq(`compound_zero_finite.${susp}`, 'cargoRatio', sComp.cargoRatio, null) && ok;
    ok = assertApprox(`compound_zero_finite.${susp}`, 'maxFinitePhysicalCrush', sComp.maxFinitePhysicalCrush, 0.5 * kDyn, 1e-9) && ok;
    ok = assertEq(`compound_zero_finite.${susp}`, 'cargoAppliedKg', sComp.cargoAppliedKg, 24) && ok;
    ok = assertEq(`compound_zero_finite.${susp}`, 'cargoMaxLoadKg', sComp.cargoMaxLoadKg, 0) && ok;
  }

  if (ok) stage6Passed++;
  else stage6Failed++;
}
{
  // 5. Weight-proportional fuel economy monotonic decrease from empty rig to heavy payload (km/L & MPG)
  const emptyGvwKg = axleWeights(0, 6016, 12032, false, 100, 'day_cab', 3900, 10668).gvw_kg;
  const payloads = [0, 4000, 10000, 16263, 21337];
  const samples = payloads.map((payloadKg) =>
    computePayloadFuelComparison({
      payloadKg,
      emptyGvwKg,
      baselineMpg: 7.0,
      uphillGradePct: 0,
    }),
  );
  const flatRef = computeWeightDependentFuelEconomy(31213, 7.0, 0);
  const uphillRef = computeWeightDependentFuelEconomy(31213, 7.0, 6.0);
  let ok = true;
  ok = assertApprox('fuel_empty_baseline', 'penalty_pct', samples[0].penalty_pct, 0, 1e-12) && ok;
  ok = assertApprox('fuel_empty_baseline', 'extra_liters_per_1000km', samples[0].extra_liters_per_1000km, 0, 1e-12) && ok;
  ok = assertApprox('fuel_ref_calibration', 'effective_mpg', flatRef.effective_mpg, 7.0, 1e-9) && ok;
  ok = assertApprox('fuel_ref_calibration', 'km_per_liter', flatRef.km_per_liter, 7.0 * (1.609344 / 3.785411784), 1e-9) && ok;
  ok = assertEq('fuel_uphill_penalty', 'kmL_drop', uphillRef.km_per_liter < flatRef.km_per_liter && uphillRef.effective_mpg < flatRef.effective_mpg, true) && ok;
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1];
    const curr = samples[i];
    ok = assertEq(
      `fuel_monotonic_${payloads[i - 1]}_to_${payloads[i]}`,
      'strict_decrease_mpg_and_kmL',
      curr.loaded.effective_mpg < prev.loaded.effective_mpg &&
        curr.loaded.km_per_liter < prev.loaded.km_per_liter &&
        curr.loaded.liters_per_100km > prev.loaded.liters_per_100km &&
        curr.extra_liters_per_1000km > prev.extra_liters_per_1000km &&
        curr.penalty_pct < prev.penalty_pct,
      true,
    ) && ok;
  }
  if (ok) stage6Passed++;
  else stage6Failed++;
}
console.log(`Stage 6 Regression Checks (Equipment Switch, Axle Conservation, Smart Magnetic Docking, Zero-MaxLoad Crush, Weight Fuel Economy): ${stage6Passed}/${stage6Passed + stage6Failed} PASS`);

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

// Portfolio-v1 BigInt DP, Dual-Grid Bounds, Shapley, Quantization, SHA-256 & Mirror Parity Checks
let portfolioFailed = 0;
let portfolioPassed = 0;
{
  const subnetPortDir = resolve(__dirname, '../../subnet/exports/portfolio_v1');
  const webPortDir = resolve(__dirname, '../src/data/portfolio_v1');
  const mirroredFiles = [
    'index.json',
    'policy.json',
    'fixture_6box.json',
    'pilot_summary.json',
    'rounds/round_00.json',
    'rounds/round_28.json',
  ];
  for (const rel of mirroredFiles) {
    const subRaw = readFileSync(resolve(subnetPortDir, rel));
    const webRaw = readFileSync(resolve(webPortDir, rel));
    const sSha = createHash('sha256').update(subRaw).digest('hex');
    const wSha = createHash('sha256').update(webRaw).digest('hex');
    if (sSha !== wSha) {
      console.error(`  [FAIL] portfolio_v1 mirror mismatch for ${rel}: subnet=${sSha} vs web=${wSha}`);
      portfolioFailed++;
    } else {
      portfolioPassed++;
    }
  }
  const fixture6Box = JSON.parse(readFileSync(resolve(webPortDir, 'fixture_6box.json'), 'utf8'));
  const round00 = JSON.parse(readFileSync(resolve(webPortDir, 'rounds/round_00.json'), 'utf8'));
  const round28 = JSON.parse(readFileSync(resolve(webPortDir, 'rounds/round_28.json'), 'utf8'));
  const summary = await runPortfolioParityTests({
    fixture6Box,
    pilotRounds: [round00, round28],
  });
  portfolioPassed += summary.passed;
  portfolioFailed += summary.failed;
  console.log(`Portfolio-v1 BigInt DP, Bounds, Shapley, Corrupt Rejection & Mirror Parity: ${portfolioPassed}/${portfolioPassed + portfolioFailed} PASS`);
}

if (failed > 0 || carbonFailed > 0 || bridgeFailed > 0 || stage6Failed > 0 || epochChecksFailed > 0 || portfolioFailed > 0) {
  process.exit(1);
}

// Same fleet shape as Gateway.pack, with exactly one full-container carton per truck.
const size = [100, 100, 100];
const order = {
  name: 'PO-0042', container: size, seed: 'local',
  boxes: ['A', 'B', 'C'].map(id => ({ id, size, kg: 30, max_load_kg: 0, rotations: 2, item_class: 'carton' })),
};
const fleet = {
  order_id: order.name, trucks_required: 3,
  verification: order.boxes.map(() => ({ valid: true })),
  loading_sequence: order.boxes.map(({id}) => [
    { step: 1, box_id: id, pos_mm: [0, 0, 0], size_mm: size, stop_seq: 1, cumulative_kg: 30 },
  ]),
  layout: order.boxes.map(({id}) => [{ id, size, pos: [0, 0, 0] }]),
  carbon: { comparison_available: true, trucks: 3, payload_kg: 90, baseline_trucks: 3, trucks_saved: 0 },
};
const readFleet = f => reconcileDispatch(order, JSON.stringify(f));
const utility = {
  'Block 41 cartons without truncating at 40'() {
    assert.equal(cartonLimitError([{qty:20}, {qty:20}]), null);
    assert.match(cartonLimitError([{qty:20}, {qty:20}, {qty:1}]), /41 cartons · 1 carton over/);
  },
  'Reconcile all truck steps and apply cents to the same-order baseline'() {
    const sheet = readFleet(fleet);
    assert.deepEqual(sheet.trucks.flat().map(s => s.box_id), ['A', 'B', 'C']);
    assert.equal(dispatchQuote(sheet, 125.55).total_usd, 376.65);
    assert.equal(dispatchQuote(sheet, 125.55).savings_vs_ffd_usd, 0);
    assert.equal(dispatchQuote({...sheet, baseline_trucks: 2}, 125.55).savings_vs_ffd_usd, -125.55);
  },
  'Reject mismatched orders and duplicate assignments'() {
    assert.throws(() => readFleet({...fleet, order_id:'PO-42'}), /Order ID/);
    assert.throws(() => readFleet({...fleet, loading_sequence: fleet.loading_sequence.with(2, fleet.loading_sequence[0])}), /duplicate/);
  },
  'Keep missing cartons visible and withhold incomplete or inconsistent quotes'() {
    const partial = readFleet({...fleet, trucks_required: 1, layout: fleet.layout[0],
      verification: fleet.verification[0], loading_sequence: fleet.loading_sequence[0]});
    assert.deepEqual(partial.unassigned.map(b => b.box_id), ['B','C']);
    assert.equal(dispatchQuote(partial, 100), null);
    assert.equal(dispatchQuote(readFleet({...fleet, carbon:{...fleet.carbon, trucks:2}}), 100), null);
  },
  async 'Replay round 08 case 5 with UID 2 removed and restored'() {
    const path = 'portfolio_v1/rounds/round_08.json';
    const bytes = readFileSync(resolve(__dirname, '../src/data', path));
    assert.ok(bytes.equals(readFileSync(resolve(__dirname, '../../subnet/exports', path))));
    const doc = JSON.parse(bytes);
    const audit = await verifyPortfolioRoundInBrowser(doc, 5);
    assert.ok(audit.ok, audit.error);
    const data = doc.cases[5].data;
    assert.deepEqual([data.case_j, data.single_host_comparison.best_single_bins, doc.signed, doc.broadcast], [5,1,false,false]);
    assert.deepEqual(audit.recomputedDeltaByUid, {1:0,2:1,3:0});
    assert.deepEqual([[], [2], []].map(ids => evaluateCounterfactualSubset(data, new Set(ids), [1,2,3]).trucks), [1,2,1]);
    assert.deepEqual(doc.q, {uids:[2], weights:[65535]});
  },
};
for (const test of Object.values(utility)) await test();
console.log('ERP dispatch and pilot replay: 5/5 PASS');
