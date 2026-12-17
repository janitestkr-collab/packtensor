/**
 * PackTensor portfolio-v1 BigInt & Parity Test Suite
 *
 * Pure browser/Node-compatible TypeScript (no node:* imports so `tsc --noEmit` stays clean).
 * Invoked automatically by `npm run test:parity` via `web/scripts/test-verifier-parity.mjs`.
 */

import type { RawManifest } from '../data/schema.ts';
import {
  addRat,
  canonicalAsciiJson,
  ceilDivBig,
  cmpRat,
  computeLowerBoundBigInt,
  computeShapleyBigInt,
  coverBigInt,
  divRat,
  evaluateCounterfactualSubset,
  factorialBig,
  formatDeclaredBundleTagNotice,
  formatOrderSelectorOptionLabel,
  formatPortfolioHeaderBadge,
  formatRat,
  gridPlaneHitsBig,
  makeRat,
  mulRat,
  portfolioHash,
  quantizeRoundWeightsBigInt,
  recomputeCaseDigest,
  recomputeRoundRoot,
  roundHalfToEvenBig,
  verifyBoundWitnessBigInt,
  verifyPortfolioRoundInBrowser,
  type PortfolioRoundDoc,
} from './portfolio.ts';

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    throw new Error(`portfolio.test.ts ASSERTION FAILED: ${msg}`);
  }
}

function assertThrows(fn: () => void, msg: string): void {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  if (!threw) {
    throw new Error(`portfolio.test.ts EXPECTED THROW: ${msg}`);
  }
}

export interface PortfolioTestSummary {
  passed: number;
  failed: number;
  checks: string[];
}

export async function runPortfolioParityTests(bundles?: {
  fixture6Box?: PortfolioRoundDoc;
  pilotRounds?: PortfolioRoundDoc[];
}): Promise<PortfolioTestSummary> {
  const checks: string[] = [];
  let passed = 0;

  const record = (name: string) => {
    checks.push(name);
    passed += 1;
  };

  // 1. Exact BigInt arithmetic & round-half-to-even
  assert(ceilDivBig(0n, 5n) === 0n, 'ceilDivBig(0, 5) === 0');
  assert(ceilDivBig(10n, 5n) === 2n, 'ceilDivBig(10, 5) === 2');
  assert(ceilDivBig(11n, 5n) === 3n, 'ceilDivBig(11, 5) === 3');
  assert(roundHalfToEvenBig(1n, 2n) === 0n, '1/2 -> 0 (even)');
  assert(roundHalfToEvenBig(3n, 2n) === 2n, '3/2 -> 2 (even)');
  assert(roundHalfToEvenBig(5n, 2n) === 2n, '5/2 -> 2 (even)');
  assert(roundHalfToEvenBig(7n, 2n) === 4n, '7/2 -> 4 (even)');
  assert(factorialBig(0) === 1n && factorialBig(4) === 24n, 'factorialBig');
  assert(
    formatRat(addRat(makeRat(1n, 6n), makeRat(1n, 3n))) === '1/2',
    '1/6 + 1/3 === 1/2',
  );
  assert(
    cmpRat(mulRat(makeRat(2n, 3n), makeRat(3n, 4n)), makeRat(1n, 2n)) === 0,
    '2/3 * 3/4 === 1/2',
  );
  assert(
    cmpRat(divRat(makeRat(1n, 2n), makeRat(2n, 1n)), makeRat(1n, 4n)) === 0,
    '(1/2) / 2 === 1/4',
  );
  record('bigint_rationals_and_round_even');

  // 2. Canonical ASCII JSON & SHA-256 (recursive sort, rejects floats/NaN/non-ASCII)
  const canon = canonicalAsciiJson({ z: 1, a: { c: [2, 3], b: 'ok' } });
  assert(canon === '{"a":{"b":"ok","c":[2,3]},"z":1}', `recursive key sort: ${canon}`);
  assertThrows(() => canonicalAsciiJson(1.5), 'float rejected');
  assertThrows(() => canonicalAsciiJson(Number.NaN), 'NaN rejected');
  assertThrows(() => canonicalAsciiJson('한글'), 'non-ASCII rejected');
  assertThrows(() => canonicalAsciiJson(Number.MAX_SAFE_INTEGER + 1), 'unsafe int rejected');
  const h1 = await portfolioHash('pt/pilot/1', 0);
  const h2 = await portfolioHash('pt/pilot/1', 0);
  assert(h1.length === 64 && h1 === h2, 'deterministic SHA-256');
  record('canonical_ascii_json_and_sha256');

  // 3. Dual-grid lower bound: +/-1mm boundaries, 510^3 > volume, 500^3 touching control, rotations, reefer load_line
  assert(gridPlaneHitsBig(500n, 1000n, 1n) === 0n, 'g(500,1000,1)=0');
  assert(gridPlaneHitsBig(501n, 1000n, 1n) === 1n, 'g(501,1000,1)=1');
  assert(gridPlaneHitsBig(333n, 1000n, 2n) === 0n, 'g(333,1000,2)=0');
  assert(gridPlaneHitsBig(334n, 1000n, 2n) === 1n, 'g(334,1000,2)=1');

  const m510: RawManifest = {
    name: 'grid-510',
    container: [1000, 1000, 1000],
    seed: 'grid-510',
    boxes: [
      { id: 'G1', size: [510, 510, 510], kg: 100, rotations: 6, max_load_kg: 0, item_class: 'cube' },
      { id: 'G2', size: [510, 510, 510], kg: 100, rotations: 6, max_load_kg: 0, item_class: 'cube' },
    ],
  };
  const b510 = computeLowerBoundBigInt(m510);
  assert(b510.feasible && b510.volume_bound?.lb === 1 && b510.grid_bound?.lb === 2 && b510.lb === 2, '510^3 grid beats volume');
  assert(JSON.stringify(b510.grid_bound?.k) === '[1,1,1]', '510^3 witness k=[1,1,1]');
  assert(verifyBoundWitnessBigInt(m510, b510).valid, '510^3 witness verifies');

  const m500: RawManifest = {
    ...m510,
    name: 'touch-500',
    boxes: [
      { id: 'T1', size: [500, 500, 500], kg: 100, rotations: 6, max_load_kg: 0, item_class: 'cube' },
      { id: 'T2', size: [500, 500, 500], kg: 100, rotations: 6, max_load_kg: 0, item_class: 'cube' },
    ],
  };
  const b500 = computeLowerBoundBigInt(m500);
  assert(b500.feasible && b500.lb === 1, '500^3 face contact cannot claim LB=2');

  const mReefer: RawManifest = {
    name: 'reefer-line',
    container: [1000, 1000, 2544],
    reefer_max_load_height_mm: 2420,
    seed: 'reefer-line',
    boxes: [
      { id: 'R1', size: [510, 510, 1211], kg: 50, rotations: 2, max_load_kg: 100, item_class: 'insulated' },
      { id: 'R2', size: [510, 510, 1211], kg: 50, rotations: 2, max_load_kg: 100, item_class: 'insulated' },
    ],
  };
  const bReefer = computeLowerBoundBigInt(mReefer);
  assert(bReefer.feasible && bReefer.lb === 2 && bReefer.effective_container[2] === 2420, 'reefer load_line caps height to 2420');
  record('dual_grid_bounds_and_reefer_line');

  // 4. Exact DP cover, Shapley, Counterfactual Delta_i, and uint16 quantization on 6-box example
  const demand6 = [3, 1, 1, 1]; // sorted types: 2000(x3), 3000(x1), 5000(x1), 6000(x1)
  const p0Entries = [
    { pattern: [0, 1, 0, 1], witnessDigest: 'p0:6_3' },
    { pattern: [2, 0, 1, 0], witnessDigest: 'p0:5_2_2' },
    { pattern: [1, 0, 0, 0], witnessDigest: 'p0:2' },
  ];
  const novelEntries = [
    { pattern: [2, 0, 0, 1], witnessDigest: 'uid:2:6_2_2', uids: [2] },
    { pattern: [1, 1, 1, 0], witnessDigest: 'uid:1:5_3_2', uids: [1] },
  ];
  const subsetCosts = new Map<number, number>();
  for (let mask = 0; mask < 4; mask++) {
    const entries = p0Entries.slice();
    for (let i = 0; i < 2; i++) {
      if (mask & (1 << i)) entries.push({ pattern: novelEntries[i].pattern, witnessDigest: novelEntries[i].witnessDigest });
    }
    const res = coverBigInt(demand6, entries, 4);
    assert(res !== null, `cover mask ${mask} finite`);
    subsetCosts.set(mask, res!.cost);
  }
  assert(
    subsetCosts.get(0) === 3 &&
      subsetCosts.get(1) === 3 &&
      subsetCosts.get(2) === 3 &&
      subsetCosts.get(3) === 2,
    '6-box subset costs: 3,3,3,2',
  );
  const shp = computeShapleyBigInt(subsetCosts, 2, [[2], [1]], [1, 2, 3]);
  assert(formatRat(shp.phiByUid['1']) === '1/2', 'phi_C === 1/2');
  assert(formatRat(shp.phiByUid['2']) === '1/2', 'phi_B === 1/2');
  assert(formatRat(shp.phiByUid['3']) === '0', 'phi_A === 0');
  assert(shp.deltaByUid['1'] === 1 && shp.deltaByUid['2'] === 1 && shp.deltaByUid['3'] === 0, 'Delta_C=1, Delta_B=1, Delta_A=0');

  const q6 = quantizeRoundWeightsBigInt(shp.phiByUid);
  assert(q6.decision === 'SET_WEIGHTS' && JSON.stringify(q6.uids) === '[1,2]' && JSON.stringify(q6.weights) === '[65535,65535]', '6-box quantization [65535, 65535]');

  // All-zero abstain, validator UID 0 rejection & positive rounding loss abort
  const qZero = quantizeRoundWeightsBigInt({ '1': makeRat(0n, 1n), '2': makeRat(0n, 1n) });
  assert(qZero.decision === 'ABSTAIN' && qZero.abstained && qZero.uids.length === 0, 'all-zero ABSTAIN');
  assertThrows(
    () => quantizeRoundWeightsBigInt({ '0': makeRat(1n, 1n), '1': makeRat(1n, 1n) }),
    'validator UID 0 rejected in quantizeRoundWeightsBigInt',
  );
  assertThrows(
    () => quantizeRoundWeightsBigInt({ '1': makeRat(1n, 1n), '2': makeRat(1n, 200000n) }),
    'positive rounding loss throws',
  );

  // Substitute case: two UIDs share same novel pattern -> Delta=0 while phi>0
  const shpSub = computeShapleyBigInt(subsetCosts, 2, [[2, 4], [1]], [1, 2, 3, 4]);
  assert(formatRat(shpSub.phiByUid['2']) === '1/4' && shpSub.deltaByUid['2'] === 0, 'substitute gives Delta=0, phi=1/4');
  record('six_box_dp_shapley_quantization_and_substitutes');

  // 5. Verify exported fixture_6box & pilot rounds in browser verifier + corrupt/tampered bundle rejection
  if (bundles?.fixture6Box) {
    const fxAudit = await verifyPortfolioRoundInBrowser(bundles.fixture6Box, 0);
    assert(fxAudit.ok, `fixture6Box browser verification failed: ${fxAudit.error}`);
    assert(fxAudit.evidenceTag === 'LOCAL_MATCH', 'fixture6Box browser evidenceTag is strictly LOCAL_MATCH');
    assert(fxAudit.declaredEvidenceTag === 'FIXTURE', 'fixture6Box declaredEvidenceTag is FIXTURE');
    assert(fxAudit.verifiedScope === 'LOCAL_MATCH', 'browser scope is LOCAL_MATCH only');
    assert(fxAudit.scopeLabel === 'Local match', `browser scopeLabel must be strictly 'Local match', got ${fxAudit.scopeLabel}`);
    assert(
      fxAudit.pythonOnlyNotice.includes('runtime commitment verifier') &&
        fxAudit.pythonOnlyNotice.includes('plain --check alone cannot verify live ANCHORED'),
      'pythonOnlyNotice must clarify plain --check cannot verify live ANCHORED',
    );
    const fxHeaderBadge = formatPortfolioHeaderBadge(fxAudit, true);
    assert(
      fxHeaderBadge === 'Local match — Browser Recompute · Synthetic Example' &&
        !/anchored/i.test(fxHeaderBadge) &&
        !fxHeaderBadge.includes('FIXTURE'),
      `header badge must stay strictly anchored to browser scope, got: ${fxHeaderBadge}`,
    );
    const fxDeclaredNotice = formatDeclaredBundleTagNotice(bundles.fixture6Box);
    assert(
      fxDeclaredNotice.includes('Declared tag: FIXTURE — unverified in browser; CLI --check required'),
      `declared tag notice must state unverified in browser, got: ${fxDeclaredNotice}`,
    );
    assert(fxAudit.caseDigestMatch && fxAudit.boundMatch && fxAudit.dpMatch && fxAudit.shapleyMatch && fxAudit.quantizationMatch && fxAudit.rootMatch, 'all 6 fixture checks pass');
    assert(fxAudit.recomputedB === 3 && fxAudit.recomputedU === 2 && fxAudit.recomputedLb === 2, 'fixture b=3, U=2, LB=2');

    // Counterfactual interactive removal check + dynamic residual-coalition phi & Delta (P1-5)
    const cData = bundles.fixture6Box.cases[0].data;
    const cfNone = evaluateCounterfactualSubset(cData, new Set(), [1, 2, 3]);
    const cfNoB = evaluateCounterfactualSubset(cData, new Set([2]), [1, 2, 3]);
    const cfNoC = evaluateCounterfactualSubset(cData, new Set([1]), [1, 2, 3]);
    const cfNoA = evaluateCounterfactualSubset(cData, new Set([3]), [1, 2, 3]);
    assert(cfNone.trucks === 2 && cfNoB.trucks === 3 && cfNoC.trucks === 3 && cfNoA.trucks === 2, 'interactive Remove/Restore truck counts');
    assert(cfNone.witnessAvailable && cfNoB.witnessAvailable && cfNoC.witnessAvailable && cfNoA.witnessAvailable, '6-box counterfactual witnesses available');

    // Removing B leaves C alone -> savings drop to 0, so C's ACTIVE residual phi=0 & Delta=0 (while full-coalition original remains 1/2 & 1)
    assert(formatRat(cfNoB.residualPhiByUid['1']) === '0', `expected active residual phi_C=0 after removing B, got ${formatRat(cfNoB.residualPhiByUid['1'])}`);
    assert(cfNoB.residualDeltaByUid['1'] === 0, `expected active residual Delta_C=0 after removing B, got ${cfNoB.residualDeltaByUid['1']}`);
    assert(formatRat(cfNoB.originalPhiByUid['1']) === '1/2', 'original full-coalition phi_C stays 1/2');
    assert(cfNoB.originalDeltaByUid['1'] === 1, 'original full-coalition Delta_C stays 1');

    // Removing A (null player in P0) preserves active residual phi_B=phi_C=1/2 & Delta=1
    assert(formatRat(cfNoA.residualPhiByUid['1']) === '1/2' && formatRat(cfNoA.residualPhiByUid['2']) === '1/2', 'removing null player A preserves residual phi=1/2');
    assert(cfNoA.residualDeltaByUid['1'] === 1 && cfNoA.residualDeltaByUid['2'] === 1, 'removing null player A preserves residual Delta=1');

    // Missing subset witness MUST NOT silently substitute baseline_trucks (P1-5)
    const missingWitnessCase = JSON.parse(JSON.stringify(cData));
    missingWitnessCase.counterfactual_covers = {};
    const cfMissing = evaluateCounterfactualSubset(missingWitnessCase, new Set([2]), [1, 2, 3]);
    assert(!cfMissing.witnessAvailable && cfMissing.layouts.length === 0 && cfMissing.missingWitnessReason !== null, 'missing subset witness returns witnessAvailable=false & empty layouts instead of baseline_trucks');
    record('fixture_6box_browser_verification_and_counterfactual_residual_phi');

    // P0-01: Tampering evidence_tag to ANCHORED or REPLAY on unsigned fixture MUST fail in browser!
    const forgedAnchored: PortfolioRoundDoc = JSON.parse(JSON.stringify(bundles.fixture6Box));
    forgedAnchored.evidence_tag = 'ANCHORED';
    const forgedAnchoredRes = await verifyPortfolioRoundInBrowser(forgedAnchored, 0);
    assert(!forgedAnchoredRes.ok && forgedAnchoredRes.evidenceTag === 'INVALID' && !/anchored/i.test(forgedAnchoredRes.scopeLabel), 'forged ANCHORED tag on unsigned fixture rejected');

    // P0-01 (R2 counterexample): Injecting empty anchor:{} and empty data.transcript:{} WITH recomputed hashes MUST STILL FAIL and NEVER show ANCHORED in header badge!
    const forgedEmptyAnchored: PortfolioRoundDoc = JSON.parse(JSON.stringify(bundles.fixture6Box));
    forgedEmptyAnchored.evidence_tag = 'ANCHORED';
    forgedEmptyAnchored.signed = true;
    forgedEmptyAnchored.broadcast = true;
    forgedEmptyAnchored.anchor = {};
    forgedEmptyAnchored.cases[0].data.transcript = {};
    const emptyCaseDig = await recomputeCaseDigest(forgedEmptyAnchored.cases[0].data);
    forgedEmptyAnchored.cases[0].case_digest = emptyCaseDig;
    forgedEmptyAnchored.ordered_case_digests = [emptyCaseDig];
    forgedEmptyAnchored.root = await recomputeRoundRoot(
      forgedEmptyAnchored.policy_hash,
      forgedEmptyAnchored.slot_e,
      forgedEmptyAnchored.prev_root,
      forgedEmptyAnchored.block,
      forgedEmptyAnchored.roster,
      forgedEmptyAnchored.ordered_case_digests,
      forgedEmptyAnchored.q,
      forgedEmptyAnchored.decision,
    );
    const forgedEmptyAnchoredRes = await verifyPortfolioRoundInBrowser(forgedEmptyAnchored, 0);
    assert(
      !forgedEmptyAnchoredRes.ok &&
        forgedEmptyAnchoredRes.evidenceTag === 'INVALID' &&
        forgedEmptyAnchoredRes.verifiedScope === 'INVALID' &&
        !/anchored/i.test(forgedEmptyAnchoredRes.scopeLabel),
      'empty anchor:{} + empty transcript:{} with recomputed hashes rejected',
    );
    const forgedBadge = formatPortfolioHeaderBadge(forgedEmptyAnchoredRes, true);
    assert(
      forgedBadge === 'Unverified bundle' && !/anchored/i.test(forgedBadge),
      `forged ANCHORED header badge must be Unverified bundle, got: ${forgedBadge}`,
    );

    // Also reject empty transcript:{} on REPLAY with recomputed hashes
    const forgedEmptyReplay: PortfolioRoundDoc = JSON.parse(JSON.stringify(bundles.fixture6Box));
    forgedEmptyReplay.evidence_tag = 'REPLAY';
    forgedEmptyReplay.signed = true;
    forgedEmptyReplay.broadcast = false;
    forgedEmptyReplay.cases[0].data.transcript = {};
    const emptyReplayDig = await recomputeCaseDigest(forgedEmptyReplay.cases[0].data);
    forgedEmptyReplay.cases[0].case_digest = emptyReplayDig;
    forgedEmptyReplay.ordered_case_digests = [emptyReplayDig];
    forgedEmptyReplay.root = await recomputeRoundRoot(
      forgedEmptyReplay.policy_hash,
      forgedEmptyReplay.slot_e,
      forgedEmptyReplay.prev_root,
      forgedEmptyReplay.block,
      forgedEmptyReplay.roster,
      forgedEmptyReplay.ordered_case_digests,
      forgedEmptyReplay.q,
      forgedEmptyReplay.decision,
    );
    const forgedEmptyReplayRes = await verifyPortfolioRoundInBrowser(forgedEmptyReplay, 0);
    assert(
      !forgedEmptyReplayRes.ok && forgedEmptyReplayRes.evidenceTag === 'INVALID',
      'empty transcript:{} on REPLAY with recomputed hashes rejected',
    );

    const forgedReplay: PortfolioRoundDoc = JSON.parse(JSON.stringify(bundles.fixture6Box));
    forgedReplay.evidence_tag = 'REPLAY';
    const forgedReplayRes = await verifyPortfolioRoundInBrowser(forgedReplay, 0);
    assert(!forgedReplayRes.ok && forgedReplayRes.evidenceTag === 'INVALID', 'forged REPLAY tag on unsigned fixture rejected');

    // Corrupt bundle rejection (tampered root, tampered bound, validator UID 0 in roster, null bundle)
    const badRoot: PortfolioRoundDoc = JSON.parse(JSON.stringify(bundles.fixture6Box));
    badRoot.root = (badRoot.root[0] === '0' ? '1' : '0') + badRoot.root.slice(1);
    const badRootRes = await verifyPortfolioRoundInBrowser(badRoot, 0);
    assert(!badRootRes.ok && !badRootRes.rootMatch && badRootRes.error !== null, 'tampered root rejected');

    const badBound: PortfolioRoundDoc = JSON.parse(JSON.stringify(bundles.fixture6Box));
    badBound.cases[0].data.bound.lb = 99;
    const badBoundRes = await verifyPortfolioRoundInBrowser(badBound, 0);
    assert(!badBoundRes.ok && badBoundRes.error !== null, 'tampered LB>U rejected with error');

    const badRoster: PortfolioRoundDoc = JSON.parse(JSON.stringify(bundles.fixture6Box));
    badRoster.roster[0].uid = 0;
    const badRosterRes = await verifyPortfolioRoundInBrowser(badRoster, 0);
    assert(!badRosterRes.ok && badRosterRes.error !== null, 'validator UID 0 in roster rejected');

    const badJson = await verifyPortfolioRoundInBrowser(null as unknown as PortfolioRoundDoc, 0);
    assert(!badJson.ok && badJson.error !== null, 'null/malformed bundle returns structured error');
    record('corrupt_and_forged_evidence_tag_rejection');
  }

  if (bundles?.pilotRounds && bundles.pilotRounds.length > 0) {
    for (let i = 0; i < bundles.pilotRounds.length; i++) {
      const rd = bundles.pilotRounds[i];
      const audit = await verifyPortfolioRoundInBrowser(rd, 0);
      assert(audit.ok, `pilot round ${i} browser verification failed: ${audit.error}`);
      assert(audit.evidenceTag === 'LOCAL_MATCH', `pilot round ${i} evidenceTag is LOCAL_MATCH`);
      assert(audit.declaredEvidenceTag === 'FIXTURE', `pilot round ${i} declaredEvidenceTag is FIXTURE`);
      assert(audit.scopeLabel === 'Local match', `pilot round ${i} scopeLabel is strictly Local match`);
    }

    // P1-5: Mutating b=98765 on case 0 MUST fail verification AND order selector MUST hide raw b/u while pending or failed!
    const tamperedRound: PortfolioRoundDoc = JSON.parse(JSON.stringify(bundles.pilotRounds[0]));
    tamperedRound.cases[0].data.b = 98765;
    const tamperedCase0Audit = await verifyPortfolioRoundInBrowser(tamperedRound, 0);
    const tamperedCase1Audit = await verifyPortfolioRoundInBrowser(tamperedRound, 1);
    assert(!tamperedCase0Audit.ok && !tamperedCase1Audit.ok, 'tampered b=98765 on case 0 fails verification on all selected cases');
    const pendingOpt = formatOrderSelectorOptionLabel(tamperedRound.cases[0].data, false);
    assert(
      !pendingOpt.includes('98765') && !pendingOpt.includes('trucks') && pendingOpt.startsWith('Case 0:'),
      `unverified/pending order selector must hide raw b/u truck counts, got: ${pendingOpt}`,
    );
    assert(formatPortfolioHeaderBadge(null, false) === 'Verifying', 'pending header badge is Verifying');
    assert(formatPortfolioHeaderBadge(tamperedCase0Audit, false) === 'Unverified bundle', 'failed header badge is Unverified bundle');
    const verifiedOpt = formatOrderSelectorOptionLabel(bundles.pilotRounds[0].cases[0].data, true);
    assert(verifiedOpt.includes('trucks'), `verified order selector shows verified trucks, got: ${verifiedOpt}`);

    record(`pilot_rounds_browser_verification_${bundles.pilotRounds.length}_and_p1_5_selector_guard`);
  }

  return { passed, failed: 0, checks };
}
