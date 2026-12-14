import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyRawLayout, verifyPacking } from '../src/engine/verifier.ts';
import { recomputeCommitHash, recomputeCanonicalGeometryHash } from '../src/engine/cryptoProof.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const vectorsPath = resolve(__dirname, '../../subnet/exports/verifier_vectors.json');
const epochsPath = resolve(__dirname, '../src/data/epochs.json');

const vectors = JSON.parse(readFileSync(vectorsPath, 'utf8'));
const epochs = JSON.parse(readFileSync(epochsPath, 'utf8'));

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

console.log(`Running PackTensor Python-TS Verifier Parity Suite (${vectors.cases.length} vectors)...`);

for (const tc of vectors.cases) {
  const actual = verifyRawLayout(tc.manifest, tc.layout);
  const exp = tc.expected;
  let ok = true;

  ok = assertEq(tc.name, 'valid', actual.valid, exp.valid) && ok;
  ok = assertEq(tc.name, 'violation_type', actual.violation_type ?? null, exp.violation_type ?? null) && ok;
  ok = assertEq(tc.name, 'offending_box_ids', actual.offending_box_ids, exp.offending_box_ids ?? []) && ok;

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
  } else {
    ok = assertApprox(tc.name, 'score', actual.score, exp.score, 1e-9) && ok;
    ok = assertEq(tc.name, 'volume_mm3', actual.volume_mm3, exp.volume_mm3) && ok;
    ok = assertEq(tc.name, 'stranded', actual.stranded, exp.stranded) && ok;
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

  // Also ensure UI wrapper verifyPacking never contradicts raw verdict or claims 6/6 on failure
  const [L, W, H] = tc.manifest.container;
  const uiSpec = {
    id: tc.name,
    name: tc.name,
    lengthMm: L,
    widthMm: W,
    heightMm: H,
    safeCogBox: { xMinRatio: 0.4, xMaxRatio: 0.6, zMinRatio: 0.35, zMaxRatio: 0.65 },
  };
  const uiRes = verifyPacking(uiSpec, tc.manifest, tc.layout, { ssotScore: 0.5, yumaWeight: 0.9 });
  ok = assertEq(tc.name, 'ui.passed', uiRes.passed, exp.valid) && ok;
  if (!exp.valid) {
    ok = assertEq(tc.name, 'ui.verdict', uiRes.verdict, 'SLASHED') && ok;
    ok = assertEq(tc.name, 'ui.score', uiRes.score, 0) && ok;
    ok = assertEq(tc.name, 'ui.yumaWeight', uiRes.yumaWeight, 0) && ok;
    if (uiRes.passedInvariantCount === uiRes.totalInvariantCount) {
      console.error(`  [FAIL] ${tc.name} :: ui reported ${uiRes.passedInvariantCount}/${uiRes.totalInvariantCount} on invalid layout`);
      ok = false;
    }
  }

  if (ok) {
    passed++;
  } else {
    failed++;
  }
}

console.log(`Parity Vectors: ${passed}/${vectors.cases.length} PASS`);

// Verify P2 floor-load conservation + live commit/geometry hash recomputation across all 3 epochs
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
    const commitHex = await recomputeCommitHash(ep.manifest, uid, m.layout, m.nonce);
    const geomHex = await recomputeCanonicalGeometryHash(ep.manifest, m.layout);
    const hashOk = commitHex === m.commit && geomHex === m.layout_hash;

    if (res.passed && massOk && hashOk) {
      epochChecksPassed++;
    } else {
      epochChecksFailed++;
      console.error(
        `  [FAIL] epoch[${ei}] Miner ${uid}: passed=${res.passed}, floorSum=${floorSum.toFixed(2)} vs mass=${res.totalMassKg}, commitMatch=${commitHex === m.commit}, geomMatch=${geomHex === m.layout_hash}`,
      );
    }
  }
}

console.log(`Epoch Floor-DAG & SHA-256 Recompute Checks: ${epochChecksPassed}/${epochChecksPassed + epochChecksFailed} PASS`);

if (failed > 0 || epochChecksFailed > 0) {
  process.exit(1);
}
