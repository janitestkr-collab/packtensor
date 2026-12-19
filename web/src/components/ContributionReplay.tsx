import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronRight, Copy, Lock, RotateCcw, Truck, MinusCircle, X } from 'lucide-react';
import fixture6BoxRaw from '../data/portfolio_v1/fixture_6box.json';
import pilotSummaryRaw from '../data/portfolio_v1/pilot_summary.json';
import round08Raw from '../data/portfolio_v1/rounds/round_08.json';
import round00Raw from '../data/portfolio_v1/rounds/round_00.json';
import round28Raw from '../data/portfolio_v1/rounds/round_28.json';
import type { OnchainLiveProof } from '../data/schema';
import {
  evaluateCounterfactualSubset,
  formatDeclaredBundleTagNotice,
  formatOrderSelectorOptionLabel,
  formatPortfolioHeaderBadge,
  formatRat,
  verifyPortfolioRoundInBrowser,
  type BrowserAuditResult,
  type PortfolioRoundDoc,
  type PortfolioTruckLayout,
} from '../lib/portfolio';

type PresetKey = 'pilot_round08' | 'fixture_6box' | 'pilot_round28_win' | 'pilot_round00_abstain';

interface PilotSummaryDoc {
  evidence_tag: string;
  policy_hash: string;
  num_seeds: number;
  cases_per_round: number;
  total_orders: number;
  comparable_orders: number;
  comparable_rate: number;
  rounds_with_positive_savings: number;
  abstained_rounds: number;
  positive_saving_orders: number;
  cooperative_multi_pattern_orders: number;
  proven_minimum_orders: number;
  totals: {
    p0_trucks: number;
    portfolio_trucks: number;
    trucks_saved_vs_p0: number;
    best_single_solver_trucks: number;
    single_host_union_trucks: number;
    portfolio_matches_single_host_orders: number;
  };
  baseline_failures: Record<string, number>;
  gates_3d1: {
    comparable_rate_ge_90pct: boolean;
    positive_rounds_ge_3: boolean;
    cooperative_multi_pattern_ge_1: boolean;
    all_passed: boolean;
    status: string;
  };
}

interface ContributionReplayProps {
  open: boolean;
  onClose: () => void;
  onchainLive: OnchainLiveProof | null;
}

const FIXTURE_6BOX = fixture6BoxRaw as unknown as PortfolioRoundDoc;
const ROUND_28 = round28Raw as unknown as PortfolioRoundDoc;
const ROUND_00 = round00Raw as unknown as PortfolioRoundDoc;
const PILOT_SUMMARY = pilotSummaryRaw as unknown as PilotSummaryDoc;

const REPLAY_CLI_CMD =
  'python -m packtensor.replay_portfolio --check exports/portfolio_v1/index.json';
const GUEST_CLI_CMD = 'python examples/portfolio_guest.py --self-test';

const PRESET_LIST: Array<{
  key: PresetKey;
  label: string;
  doc: PortfolioRoundDoc;
  defaultCase: number;
  isExample: boolean;
}> = [
  {
    key: 'pilot_round08',
    label: 'Pilot Round 08',
    doc: round08Raw as unknown as PortfolioRoundDoc,
    defaultCase: round08Raw.cases.findIndex(({ data }) => data.case_j === 5),
    isExample: false,
  },
  {
    key: 'fixture_6box',
    label: '6-Box Cooperative (Example)',
    doc: FIXTURE_6BOX,
    defaultCase: 0,
    isExample: true,
  },
  {
    key: 'pilot_round28_win',
    label: 'Pilot Round 28 (Proven Min)',
    doc: ROUND_28,
    defaultCase: 0,
    isExample: false,
  },
  {
    key: 'pilot_round00_abstain',
    label: 'Pilot Round 00 (Abstain)',
    doc: ROUND_00,
    defaultCase: 0,
    isExample: false,
  },
];

const TRUCK_BOX_TONES = [
  'portfolio-plan__box--a',
  'portfolio-plan__box--b',
  'portfolio-plan__box--c',
  'portfolio-plan__box--d',
];

function shortDigest(hex: string): string {
  if (!hex || hex.length < 16) return hex || 'none';
  return `${hex.slice(0, 10)}...${hex.slice(-6)}`;
}

const ScaledTruckPlanSvg: React.FC<{
  container: [number, number, number];
  truck: PortfolioTruckLayout;
  index: number;
}> = ({ container, truck, index }) => {
  const [L, W, H] = container;
  const vbW = 340;
  const padX = 12;
  const padY = 12;
  const innerW = vbW - padX * 2;
  const aspect = Math.max(0.2, Math.min(0.65, W / Math.max(1, L)));
  const innerH = Math.round(innerW * aspect);
  const vbH = innerH + padY * 2;
  const scaleX = innerW / Math.max(1, L);
  const scaleY = innerH / Math.max(1, W);

  return (
    <div className="portfolio-truck-card">
      <div className="portfolio-truck-card__head">
        <span className="portfolio-truck-card__title">
          Truck {index + 1}
        </span>
        <span className="portfolio-truck-card__source mono">
          {truck.source}
        </span>
        <span className="portfolio-truck-card__dims mono">
          {L.toLocaleString()} x {W.toLocaleString()} x {H.toLocaleString()} mm
        </span>
      </div>

      <svg
        viewBox={`0 0 ${vbW} ${vbH}`}
        className="portfolio-plan-svg"
        role="img"
        aria-label={`Scaled top-down plan for truck ${index + 1} containing ${truck.box_ids.join(', ')}`}
      >
        <rect
          x={padX}
          y={padY}
          width={innerW}
          height={innerH}
          rx={3}
          className="portfolio-plan__frame"
        />
        {truck.layout.map((pl, bIdx) => {
          const rx = padX + pl.pos[0] * scaleX;
          const ry = padY + pl.pos[1] * scaleY;
          const rw = Math.max(4, pl.size[0] * scaleX);
          const rh = Math.max(4, pl.size[1] * scaleY);
          const tone = TRUCK_BOX_TONES[bIdx % TRUCK_BOX_TONES.length];
          const showLabel = rw >= 26 && rh >= 14;
          return (
            <g key={pl.id}>
              <rect
                x={rx + 0.5}
                y={ry + 0.5}
                width={Math.max(2, rw - 1)}
                height={Math.max(2, rh - 1)}
                rx={2}
                className={`portfolio-plan__box ${tone}`}
              >
                <title>
                  {`${pl.id}: pos [${pl.pos.join(', ')}] mm, size [${pl.size.join(', ')}] mm`}
                </title>
              </rect>
              {showLabel && (
                <text
                  x={rx + rw / 2}
                  y={ry + rh / 2 + 3.5}
                  textAnchor="middle"
                  className="portfolio-plan__label mono"
                >
                  {pl.id}
                </text>
              )}
            </g>
          );
        })}
      </svg>

      <div className="portfolio-truck-card__footer mono">
        <span>Boxes ({truck.box_ids.length}): {truck.box_ids.join(', ')}</span>
        <span>{truck.payload_kg.toLocaleString()} kg</span>
      </div>
    </div>
  );
};

export const ContributionReplay: React.FC<ContributionReplayProps> = ({
  open,
  onClose,
  onchainLive,
}) => {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const pressedOutsideRef = useRef<boolean>(false);

  const [presetKey, setPresetKey] = useState<PresetKey>(PRESET_LIST[0].key);
  const [caseIndex, setCaseIndex] = useState(PRESET_LIST[0].defaultCase);
  const [removedUids, setRemovedUids] = useState<Set<number>>(() => new Set());
  const [auditState, setAuditState] = useState<{
    bundleId: string;
    caseId: number;
    result: BrowserAuditResult;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const activePreset = useMemo(
    () => PRESET_LIST.find((p) => p.key === presetKey) ?? PRESET_LIST[0],
    [presetKey],
  );
  const activeDoc = activePreset.doc;
  const clampedCaseIdx = Math.max(0, Math.min(activeDoc.cases.length - 1, caseIndex));
  const activeCaseWrap = activeDoc.cases[clampedCaseIdx];
  const activeCase = activeCaseWrap.data;
  const isPilotProof = presetKey === 'pilot_round08' && activeCase.case_j === 5;
  const currentBundleId = `${presetKey}:${activeDoc.root}:${activeDoc.policy_hash}`;
  const audit =
    auditState &&
    auditState.bundleId === currentBundleId &&
    auditState.caseId === clampedCaseIdx
      ? auditState.result
      : null;

  // Native <dialog> modal lifecycle
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      openerRef.current = document.activeElement as HTMLElement | null;
      if (!dialog.open) dialog.showModal();
      closeBtnRef.current?.focus();
    } else {
      if (dialog.open) dialog.close();
      if (openerRef.current && document.contains(openerRef.current)) {
        openerRef.current.focus();
      }
      openerRef.current = null;
    }
  }, [open]);

  // Live BigInt browser verification keyed strictly to (bundleId, caseId) so stale results never display
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const targetBundleId = currentBundleId;
    const targetCaseId = clampedCaseIdx;
    setAuditState((prev) =>
      prev && prev.bundleId === targetBundleId && prev.caseId === targetCaseId ? prev : null,
    );
    verifyPortfolioRoundInBrowser(activeDoc, targetCaseId).then((res) => {
      if (!cancelled) {
        setAuditState({ bundleId: targetBundleId, caseId: targetCaseId, result: res });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, activeDoc, currentBundleId, clampedCaseIdx]);

  const handleSelectPreset = (nextKey: PresetKey) => {
    const found = PRESET_LIST.find((p) => p.key === nextKey) ?? PRESET_LIST[0];
    setPresetKey(nextKey);
    setCaseIndex(found.defaultCase);
    setRemovedUids(new Set());
  };

  const handleToggleRemoveUid = (uid: number) => {
    setRemovedUids((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) next.delete(uid);
      else next.add(uid);
      return next;
    });
  };

  const rosterUids = useMemo(
    () => activeDoc.roster.map((r) => r.uid),
    [activeDoc.roster],
  );

  const counterfactual = useMemo(
    () => evaluateCounterfactualSubset(activeCase, removedUids, rosterUids),
    [activeCase, removedUids, rosterUids],
  );

  const isVerified = Boolean(audit?.ok);
  const isCounterfactualActive = removedUids.size > 0;
  const baseB = audit?.recomputedB ?? activeCase.b;
  const fullU = audit?.recomputedU ?? activeCase.u;
  const activeTrucks = isCounterfactualActive ? counterfactual.trucks : (fullU ?? 0);
  const lowerBound = audit?.recomputedLb ?? activeCase.bound.lb;
  const isMinimumProvenNow =
    isVerified &&
    lowerBound !== null &&
    activeTrucks === lowerBound &&
    activeCase.optimality.proven_minimum &&
    !isCounterfactualActive;

  const assignedBoxIds = useMemo(() => {
    const ids = new Set<string>();
    for (const tr of counterfactual.layouts) {
      for (const id of tr.box_ids) ids.add(id);
    }
    return ids;
  }, [counterfactual.layouts]);

  const remainingUnassignedIds = useMemo(
    () => activeCase.manifest.boxes.map((b) => b.id).filter((id) => !assignedBoxIds.has(id)),
    [activeCase.manifest.boxes, assignedBoxIds],
  );

  const copyCommand = async (key: string, text: string) => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1600);
    } catch {
      setCopiedKey(null);
    }
  };

  const isPointerOutside = (e: React.PointerEvent<HTMLDialogElement>): boolean => {
    const dialog = dialogRef.current;
    if (!dialog) return false;
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  return (
    <dialog
      ref={dialogRef}
      className="proof-dialog portfolio-dialog"
      aria-labelledby="portfolio-replay-title"
      {...({ closedby: 'any' } as Record<string, string>)}
      onClose={() => {
        if (open) onClose();
      }}
      onPointerDown={(e) => {
        pressedOutsideRef.current = isPointerOutside(e);
      }}
      onPointerUp={(e) => {
        if (pressedOutsideRef.current && isPointerOutside(e)) {
          onClose();
        }
        pressedOutsideRef.current = false;
      }}
    >
      <div className="proof-sheet">
        <header className="proof-sheet__header">
          <div className="proof-sheet__heading">
            <h2 id="portfolio-replay-title" className="proof-sheet__title">
              Counterfactual replay
            </h2>
            <span className="portfolio-mode-tag mono">
              {formatPortfolioHeaderBadge(audit, activePreset.isExample)}
            </span>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="proof-close-btn"
            aria-label="Close portfolio counterfactual replay"
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="proof-sheet__body">
          {isPilotProof && audit?.ok && (
            <section className="pilot-proof" aria-label="Pilot Round 08">
              <span className="pilot-label">Pilot round 08 / Case 5 / {activeCase.manifest.boxes.length} cartons</span>
              <div className="pilot-action">
                <strong aria-live="polite"><Truck size={30} aria-hidden="true" />{activeTrucks} {activeTrucks === 1 ? 'truck' : 'trucks'}</strong>
                <button type="button" className="pilot-toggle" onClick={() => handleToggleRemoveUid(2)}>
                  {removedUids.has(2) ? <RotateCcw size={15} /> : <MinusCircle size={15} />}
                  {removedUids.has(2) ? 'Restore UID 2' : 'Remove UID 2'}
                </button>
              </div>
              <div className="pilot-impact" aria-live="polite">
                {counterfactual.deltaFromFull > 0
                  ? `The fleet needs ${counterfactual.deltaFromFull} more truck${counterfactual.deltaFromFull === 1 ? '' : 's'} after removal.`
                  : 'The active fleet matches the original truck count.'}
              </div>
              <div className="credit-caption">Original contribution <span>UID 2 q={activeDoc.q.weights[activeDoc.q.uids.indexOf(2)]}</span></div>
              <div className="pilot-credit">
                {rosterUids.map(uid => (
                  <span key={uid} className={uid === 2 ? 'pilot-winner' : undefined}>
                    UID {uid}<b>{audit.recomputedDeltaByUid[uid]} {audit.recomputedDeltaByUid[uid] === 1 ? 'truck' : 'trucks'}</b>
                  </span>
                ))}
              </div>
              <span>Offline, unsigned and unbroadcast. A single solver also fits this order in one truck.</span>
            </section>
          )}
          {onchainLive && (
            <aside className="pilot-history">
              <Lock size={15} aria-hidden="true" />
              <b>Separate chain record</b>
              <span>v1 NetUID {onchainLive.netuid}</span>
              <span>Finalized block #{onchainLive.finalized_block.toLocaleString('en-US')}</span>
            </aside>
          )}
          <details className="proof-section pilot-options">
            <summary>Other orders &amp; synthetic 6-box example</summary>
            <div className="portfolio-preset-row" role="group" aria-label="Portfolio order presets">
              {PRESET_LIST.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  className="portfolio-preset-btn"
                  aria-pressed={presetKey === preset.key}
                  onClick={() => handleSelectPreset(preset.key)}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            {activeDoc.cases.length > 1 && (
              <div className="portfolio-case-strip">
                <label className="portfolio-case-label" htmlFor="portfolio-case-select">
                  Drawn order in round (12 orders total)
                </label>
                <select
                  id="portfolio-case-select"
                  className="portfolio-case-select mono"
                  value={clampedCaseIdx}
                  onChange={(e) => {
                    setCaseIndex(Number(e.target.value));
                    setRemovedUids(new Set());
                  }}
                >
                  {activeDoc.cases.map((cw, idx) => (
                    <option key={`${cw.case_digest}-${idx}`} value={idx}>
                      {formatOrderSelectorOptionLabel(cw.data, isVerified)}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {activePreset.isExample && (
              <p className="portfolio-example-notice" role="note">
                Synthetic 6-box fixture for cooperative Shapley verification. Excluded from pilot and on-chain statistics.
              </p>
            )}
          </details>

          {/* 2. Verification Gate: Hide all unverified metrics & layouts while pending or failed */}
          {!audit ? (
            <section className="proof-section">
              <div className="portfolio-audit-bar" role="status">
                <span className="proof-verified-pill proof-verified-pill--muted">
                  <span>Recomputing BigInt DP, dual-grid LB, Shapley phi, and SHA-256…</span>
                </span>
              </div>
            </section>
          ) : !audit.ok ? (
            <section className="proof-section">
              <div className="portfolio-error-box" role="alert">
                <strong>Verification failed:</strong> {audit.error ?? 'Corrupted or inconsistent bundle'}.
                Unverified metrics, Shapley values, and truck layouts are hidden.
              </div>
            </section>
          ) : (
            <>
              <details className="proof-section pilot-options" key={currentBundleId + clampedCaseIdx} open={!isPilotProof}>
                <summary>Baseline, contributions &amp; formulas</summary>
              <section className="proof-section">
                <div className="portfolio-hero-grid">
                  <div className="portfolio-metric-block">
                    <span className="portfolio-metric-label">Baseline P0 to active fleet</span>
                    <strong className="portfolio-metric-value mono">
                      {baseB !== null ? `${baseB} to ${activeTrucks} ${activeTrucks === 1 ? 'Truck' : 'Trucks'}` : 'Incomparable'}
                    </strong>
                    <span className="portfolio-metric-sub">
                      {isCounterfactualActive
                        ? counterfactual.deltaFromFull > 0
                          ? `+${counterfactual.deltaFromFull} truck returned after removal`
                          : 'No truck increase (substitute or zero margin)'
                        : fullU !== null && baseB !== null && baseB > fullU
                          ? `-${baseB - fullU} truck cut vs combined FFD, BFD, EP-Greedy`
                          : 'Tied with combined P0 baseline'}
                    </span>
                  </div>

                  <div className="portfolio-metric-block">
                    <span className="portfolio-metric-label">Exact lower bound</span>
                    <strong className="portfolio-metric-value mono">
                      {lowerBound !== null ? `LB = ${lowerBound}` : 'Infeasible'}
                    </strong>
                    <span
                      className={`portfolio-bound-pill ${
                        isMinimumProvenNow
                          ? 'portfolio-bound-pill--emerald'
                          : 'portfolio-bound-pill--amber'
                      }`}
                    >
                      {isMinimumProvenNow
                        ? 'Minimum proven under this model'
                        : lowerBound !== null
                          ? `Proven range [${lowerBound}, ${activeTrucks}] (gap ${Math.max(0, activeTrucks - lowerBound)})`
                          : 'Unbounded'}
                    </span>
                  </div>
                </div>

                <div className="portfolio-audit-bar">
                  <span className="proof-verified-pill proof-verified-pill--emerald">
                    <Check size={13} strokeWidth={2.5} aria-hidden="true" />
                    <span>{audit.scopeLabel}</span>
                  </span>
                  {isCounterfactualActive && (
                    <button
                      type="button"
                      className="portfolio-restore-all-btn"
                      onClick={() => setRemovedUids(new Set())}
                    >
                      <RotateCcw size={12} aria-hidden="true" />
                      <span>Restore all</span>
                    </button>
                  )}
                </div>
              </section>

              {/* 3. Remove / Restore Counterfactual Controls (Real Roster UIDs 1, 2, 3 only) */}
              <section className="proof-section">
                <div className="proof-section__head">
                  <h3 className="proof-section__title">Counterfactual miner removal</h3>
                  <span className="portfolio-subtle-meta mono">
                    {counterfactual.witnessAvailable
                      ? `Remaining unassigned: ${remainingUnassignedIds.length}`
                      : 'Subset witness unavailable'}
                  </span>
                </div>
                {isCounterfactualActive && (
                  <p className="portfolio-subtle-meta">
                    Active residual coalition recomputed dynamically (original full-coalition values shown in parentheses).
                  </p>
                )}

                <div className="portfolio-miner-list" role="group" aria-label="Remove or restore individual miners">
                  {activeDoc.roster.map((member) => {
                    const uid = member.uid;
                    const key = String(uid);
                    const removed = removedUids.has(uid);
                    const origPhiRat = audit.recomputedPhiByUid[key] ?? counterfactual.originalPhiByUid[key];
                    const origPhiLabel = origPhiRat ? formatRat(origPhiRat) : '0';
                    const origDeltaVal = audit.recomputedDeltaByUid[key] ?? counterfactual.originalDeltaByUid[key] ?? 0;
                    const resPhiRat = counterfactual.residualPhiByUid[key];
                    const resPhiLabel = resPhiRat ? formatRat(resPhiRat) : '0';
                    const resDeltaVal = counterfactual.residualDeltaByUid[key] ?? 0;
                    const mp = activeCase.miner_patterns[key];

                    return (
                      <div
                        key={uid}
                        className={`portfolio-miner-row ${removed ? 'portfolio-miner-row--removed' : ''}`}
                      >
                        <div className="portfolio-miner-row__info">
                          <span className="portfolio-miner-row__uid mono">UID {uid}</span>
                          <span className="portfolio-miner-row__role">
                            {member.label ?? member.role}
                          </span>
                          <span className="portfolio-miner-row__status mono">
                            {mp?.novel ? 'Novel pattern' : mp?.valid ? 'In P0' : 'Invalid'}
                          </span>
                        </div>

                        <div className="portfolio-miner-row__metrics mono">
                          {isCounterfactualActive ? (
                            removed ? (
                              <span
                                className="portfolio-subtle-meta"
                                title="Removed from active coalition; original full-coalition contribution"
                              >
                                Removed (Full phi {origPhiLabel}, Delta +{origDeltaVal})
                              </span>
                            ) : (
                              <>
                                <span title="Active residual coalition truck increase if removed">
                                  Active Delta +{resDeltaVal}
                                </span>
                                <span title="Active residual coalition Shapley contribution">
                                  Active phi {resPhiLabel}
                                </span>
                                <span
                                  className="portfolio-subtle-meta"
                                  title="Original full-coalition Shapley contribution"
                                >
                                  (Full phi {origPhiLabel})
                                </span>
                              </>
                            )
                          ) : (
                            <>
                              <span title="Counterfactual truck increase if removed">
                                Delta +{origDeltaVal}
                              </span>
                              <span title="Exact rational Shapley contribution">
                                phi {origPhiLabel}
                              </span>
                            </>
                          )}
                          <button
                            type="button"
                            className={`portfolio-toggle-btn ${removed ? 'portfolio-toggle-btn--restore' : ''}`}
                            aria-pressed={removed}
                            onClick={() => handleToggleRemoveUid(uid)}
                          >
                            {removed ? 'Restore' : 'Remove'}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              </details>

              {/* 4. Scaled Concrete Truck Layouts (Witness-Only Geometry, Never Substitutes Baseline) */}
              <section className="proof-section">
                <div className="proof-section__head">
                  <h3 className="proof-section__title">
                    Active fleet witness ({counterfactual.witnessAvailable ? counterfactual.layouts.length : activeTrucks}{' '}
                    {(counterfactual.witnessAvailable ? counterfactual.layouts.length : activeTrucks) === 1 ? 'truck' : 'trucks'})
                  </h3>
                  <span className="portfolio-subtle-meta mono">
                    Scaled plan view ({activeCase.manifest.boxes.length} boxes)
                  </span>
                </div>

                {counterfactual.witnessAvailable ? (
                  <div className="portfolio-trucks-grid">
                    {counterfactual.layouts.map((truck, idx) => (
                      <ScaledTruckPlanSvg
                        key={`${truck.witness_digest}-${idx}`}
                        container={activeCase.manifest.container}
                        truck={truck}
                        index={idx}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="portfolio-error-box" role="status">
                    {counterfactual.missingWitnessReason ??
                      'No verified concrete truck layout witness bundled for this counterfactual subset.'}
                  </div>
                )}
              </section>

              {/* 5. Locked Historical Round q & Chain Record (Immutable During Counterfactuals) */}
              <section className="proof-section">
                <div className="portfolio-locked-strip" role="note">
                  <div className="portfolio-locked-strip__head">
                    <span className="portfolio-locked-strip__title">
                      <Lock size={12} aria-hidden="true" />
                      <span>Original offline weights · unchanged during replay</span>
                    </span>
                    <span
                      className={`proof-status mono ${
                        activeDoc.decision === 'SET_WEIGHTS'
                          ? 'proof-status--emerald'
                          : 'proof-status--muted'
                      }`}
                    >
                      {activeDoc.decision === 'SET_WEIGHTS' ? 'Offline proposal' : activeDoc.decision}
                    </span>
                  </div>
                  <div className="portfolio-locked-strip__row mono">
                    <span>
                      {activeDoc.q.uids.length > 0
                        ? activeDoc.q.uids
                            .map((u, idx) => `UID ${u}: ${activeDoc.q.weights[idx]}`)
                            .join(', ')
                        : 'No weights broadcast (ABSTAIN)'}
                    </span>
                    <span>Root {shortDigest(activeDoc.root)}</span>
                  </div>
                  <p className="portfolio-locked-strip__scope">
                    {formatDeclaredBundleTagNotice(activeDoc)} Browser verification scope: Local match only.
                  </p>
                </div>
              </section>

              {/* 6. Collapsed Technical Disclosure: Dual-Grid Witness, Subset Lattice, 30-Seed Pilot & CLI */}
              <details className="sheet-details" id="portfolio-details-disclosure">
                <summary className="sheet-details__summary">
                  <span>Dual-Grid Witness, 30-Seed Pilot Summary &amp; Python CLI Audit</span>
                  <ChevronRight className="sheet-details__chevron" size={14} aria-hidden="true" />
                </summary>

                <div className="sheet-details__body">
                  {/* Dual-Grid Bound Witness */}
                  {activeCase.bound.feasible && activeCase.bound.grid_bound && (
                    <section className="proof-section">
                      <h4 className="proof-section__title">Dual-grid lower-bound witness</h4>
                      <div className="provenance-meta mono">
                        <span>
                          Effective [{activeCase.bound.effective_container.join(' x ')}] mm
                        </span>
                        <span>
                          Volume LB {activeCase.bound.volume_bound?.lb}
                        </span>
                        <span>
                          Weight LB {activeCase.bound.weight_bound?.lb}
                        </span>
                        <span>
                          Grid G({activeCase.bound.grid_bound.k.join(',')}) = ceil(
                          {activeCase.bound.grid_bound.num}/{activeCase.bound.grid_bound.den}) ={' '}
                          {activeCase.bound.grid_bound.lb}
                        </span>
                      </div>
                    </section>
                  )}

                  {/* 30-Seed Offline Pilot Aggregate */}
                  <section className="proof-section">
                    <div className="proof-section__head">
                      <h4 className="proof-section__title">30-seed offline pilot (360 drawn orders)</h4>
                      <span className="proof-status proof-status--muted mono">
                        {PILOT_SUMMARY.gates_3d1.status}
                      </span>
                    </div>
                    <div className="provenance-meta mono">
                      <span>
                        Comparable {PILOT_SUMMARY.comparable_orders}/{PILOT_SUMMARY.total_orders} (
                        {(PILOT_SUMMARY.comparable_rate * 100).toFixed(2)}%)
                      </span>
                      <span>
                        Proven minimum {PILOT_SUMMARY.proven_minimum_orders}/{PILOT_SUMMARY.comparable_orders}
                      </span>
                      <span>
                        P0 {PILOT_SUMMARY.totals.p0_trucks} to Portfolio {PILOT_SUMMARY.totals.portfolio_trucks} trucks
                      </span>
                      <span>
                        Single-host union match {PILOT_SUMMARY.totals.portfolio_matches_single_host_orders}/
                        {PILOT_SUMMARY.comparable_orders}
                      </span>
                      <span>
                        Positive rounds {PILOT_SUMMARY.rounds_with_positive_savings}/30 (abstained{' '}
                        {PILOT_SUMMARY.abstained_rounds})
                      </span>
                      <span>
                        Cooperative multi-pattern {PILOT_SUMMARY.cooperative_multi_pattern_orders}
                      </span>
                    </div>
                    <p className="sybil-footnote">
                      Pilot freeze policy: Section 3D.1 requires at least 3 positive rounds and at least 1
                      non-example cooperative multi-pattern order before live NetUID 730 review. Because the
                      current holdout generator produced {PILOT_SUMMARY.rounds_with_positive_savings} positive round
                      {PILOT_SUMMARY.rounds_with_positive_savings === 1 ? '' : 's'} and{' '}
                      {PILOT_SUMMARY.cooperative_multi_pattern_orders} cooperative multi-pattern
                      orders, portfolio-v1 remains frozen offline with full public receipts.
                    </p>
                  </section>

                  {/* Python Read-Only Verification & Guest Commands */}
                  <section className="proof-section">
                    <h4 className="proof-section__title">Independent Python verification &amp; local guest</h4>
                    <div className="cli-row">
                      <code className="cli-pill mono">$ {REPLAY_CLI_CMD}</code>
                      <button
                        type="button"
                        className="cli-copy-btn"
                        onClick={() => copyCommand('replay', REPLAY_CLI_CMD)}
                      >
                        {copiedKey === 'replay' ? (
                          <>
                            <Check size={11} aria-hidden="true" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy size={11} aria-hidden="true" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                    <div className="cli-row">
                      <code className="cli-pill mono">$ {GUEST_CLI_CMD}</code>
                      <button
                        type="button"
                        className="cli-copy-btn"
                        onClick={() => copyCommand('guest', GUEST_CLI_CMD)}
                      >
                        {copiedKey === 'guest' ? (
                          <>
                            <Check size={11} aria-hidden="true" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy size={11} aria-hidden="true" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                    <p className="sybil-footnote">{audit.pythonOnlyNotice}</p>
                  </section>
                </div>
              </details>
            </>
          )}
        </div>
      </div>
    </dialog>
  );
};
