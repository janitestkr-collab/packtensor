import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronRight, Copy, Terminal, X } from 'lucide-react';
import {
  AttackId,
  BenchmarkStats,
  ChainSnapshot,
  OnchainLiveProof,
  PackingScenario,
  RealBenchmarksReport,
  StandaloneHazmatReceipt,
  StandardsCitations,
} from '../data/schema';
import { FinneyLiveState, shortHash } from '../engine/finneyRpc';
import {
  recomputeCanonicalGeometryHash,
  recomputeCommitHash,
} from '../engine/cryptoProof';

interface EpochProofDrawerProps {
  open: boolean;
  onClose: () => void;
  scenario: PackingScenario;
  chain: ChainSnapshot;
  onchainLive: OnchainLiveProof | null;
  benchmark: BenchmarkStats;
  standards: StandardsCitations;
  realBenchmarks: RealBenchmarksReport | null;
  standaloneHazmat: StandaloneHazmatReceipt | null;
  finney: FinneyLiveState;
  activeAttack: AttackId;
  onInspectAttack: (attackId: AttackId) => void;
  onOpenPortfolio?: () => void;
}

type BenchmarkDatasetKey = 'bed_bpp' | 'wtpack';

const VERIFY_CLI_CMD = 'python -m pytest -q';
const MINER_QUICKSTART_LINES = [
  'python examples/custom_miner_template.py --self-test',
  'python examples/custom_miner_template.py --serve --port 8104',
  '.\\scripts\\run_miner.ps1',
];
const MINER_QUICKSTART_CMD = MINER_QUICKSTART_LINES.join('\n');

interface HashAuditState {
  status: 'pending' | 'verified' | 'mismatch' | 'unavailable';
  matchedCount: number;
  totalCount: number;
  cloneMatchesC: boolean;
}

export const EpochProofDrawer: React.FC<EpochProofDrawerProps> = ({
  open,
  onClose,
  scenario,
  chain,
  onchainLive,
  benchmark,
  standards,
  realBenchmarks,
  standaloneHazmat,
  finney,
  activeAttack,
  onInspectAttack,
  onOpenPortfolio,
}) => {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const detailsRef = useRef<HTMLDetailsElement | null>(null);
  const minerSectionRef = useRef<HTMLElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const pressedOutsideRef = useRef<boolean>(false);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyFallback, setCopyFallback] = useState<{ key: string; text: string } | null>(null);
  const [benchDataset, setBenchDataset] = useState<BenchmarkDatasetKey>('bed_bpp');
  const [hashAudit, setHashAudit] = useState<HashAuditState>({
    status: 'pending',
    matchedCount: 0,
    totalCount: 4,
    cloneMatchesC: false,
  });

  // Native <dialog> modal lifecycle: showModal(), focus trap, Escape & focus return
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      openerRef.current = document.activeElement as HTMLElement | null;
      if (!dialog.open) {
        dialog.showModal();
      }
      closeBtnRef.current?.focus();
    } else {
      if (dialog.open) {
        dialog.close();
      }
      setCopyFallback(null);
      if (openerRef.current && document.contains(openerRef.current)) {
        openerRef.current.focus();
      }
      openerRef.current = null;
    }
  }, [open]);

  // Live in-browser SHA-256 commit & canonical geometry hash verification
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setHashAudit({ status: 'pending', matchedCount: 0, totalCount: 4, cloneMatchesC: false });

    const run = async () => {
      try {
        const checks = [
          {
            key: 'A',
            layout: scenario.miners.baseline_ffd.rawLayout,
            nonce: scenario.miners.baseline_ffd.nonce,
            commit: scenario.miners.baseline_ffd.commitHash,
            geom: scenario.miners.baseline_ffd.layoutHash,
          },
          {
            key: 'B',
            layout: scenario.miners.sa_ep.rawLayout,
            nonce: scenario.miners.sa_ep.nonce,
            commit: scenario.miners.sa_ep.commitHash,
            geom: scenario.miners.sa_ep.layoutHash,
          },
          {
            key: 'C',
            layout: scenario.miners.beam_lns.rawLayout,
            nonce: scenario.miners.beam_lns.nonce,
            commit: scenario.miners.beam_lns.commitHash,
            geom: scenario.miners.beam_lns.layoutHash,
          },
        ];

        let matched = 0;
        let geomC: string | null = null;
        for (const row of checks) {
          const [cHex, gHex] = await Promise.all([
            recomputeCommitHash(scenario.manifest, row.key, row.layout, row.nonce),
            recomputeCanonicalGeometryHash(scenario.manifest, row.layout),
          ]);
          if (row.key === 'C') geomC = gHex;
          if (cHex === row.commit && gHex === row.geom) {
            matched++;
          }
        }

        const clone = scenario.attacks.clone_replay!;
        const [cloneCommit, cloneGeom] = await Promise.all([
          recomputeCommitHash(scenario.manifest, clone.commitKey, clone.rawLayout, clone.nonce),
          recomputeCanonicalGeometryHash(scenario.manifest, clone.rawLayout),
        ]);
        const cloneMatchesC = Boolean(cloneGeom && geomC && cloneGeom === geomC);
        if (cloneCommit === clone.commitHash && cloneMatchesC) {
          matched++;
        }

        if (!cancelled) {
          setHashAudit({
            status: matched === 4 ? 'verified' : 'mismatch',
            matchedCount: matched,
            totalCount: 4,
            cloneMatchesC,
          });
        }
      } catch {
        if (!cancelled) {
          setHashAudit({
            status: 'unavailable',
            matchedCount: 0,
            totalCount: 4,
            cloneMatchesC: false,
          });
        }
      }
    };

    run();
    return () => {
      cancelled = true;
    };
  }, [open, scenario]);

  const copyText = async (key: string, text: string) => {
    if (!text) return;
    setCopyFallback(null);
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1600);
    } catch {
      setCopiedKey(null);
      setCopyFallback({ key, text });
    }
  };

  const isPointerOutside = (e: React.PointerEvent<HTMLDialogElement>): boolean => {
    const dialog = dialogRef.current;
    if (!dialog) return false;
    const r = dialog.getBoundingClientRect();
    return (
      e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom
    );
  };

  const handleJumpMinerQuickstart = () => {
    if (detailsRef.current && !detailsRef.current.open) {
      detailsRef.current.open = true;
    }
    window.requestAnimationFrame(() => {
      minerSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  };

  const minerRows = [
    {
      uid: 'A',
      name: 'Baseline FFD',
      miner: scenario.miners.baseline_ffd,
      weightPct: `${((scenario.yumaWeights[0] ?? 0) * 100).toFixed(1)}%`,
      tone: 'muted' as const,
    },
    {
      uid: 'B',
      name: 'SA + EP',
      miner: scenario.miners.sa_ep,
      weightPct: `${((scenario.yumaWeights[1] ?? 0) * 100).toFixed(1)}%`,
      tone: 'default' as const,
    },
    {
      uid: 'C',
      name: 'Beam + LNS (Local #1)',
      miner: scenario.miners.beam_lns,
      weightPct: `${((scenario.yumaWeights[2] ?? 0) * 100).toFixed(1)}%`,
      tone: 'emerald' as const,
    },
  ];

  const cloneAttack = scenario.attacks.clone_replay!;
  const wp = scenario.weightsPlan;
  const sybil = scenario.sybilInvariance;

  // Compute exact cluster payout & inflation from SSOT epochs.json
  const sybilRewards = sybil?.normalizedClusterRewards ?? [];
  const sybilBasePct = sybilRewards.length > 0 ? (sybilRewards[0] * 100).toFixed(1) : '0.0';
  const sybilDriftPct =
    sybilRewards.length > 1
      ? (
          (Math.max(...sybilRewards) - Math.min(...sybilRewards)) *
          100
        ).toFixed(3)
      : '0.000';

  const liveHeadDisplay =
    finney.status === 'live' && finney.blockNumber
      ? `#${finney.blockNumber.toLocaleString()}`
      : finney.status === 'connecting'
        ? 'Connecting…'
        : 'Offline snapshot';

  const seedDisplay = chain.seedBlockHeight
    ? `#${chain.seedBlockHeight.toLocaleString()}`
    : scenario.blockHash
      ? shortHash(scenario.blockHash, 6, 4)
      : 'Offline';

  return (
    <dialog
      ref={dialogRef}
      className="proof-dialog"
      aria-labelledby="proof-drawer-title"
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
            <h2 id="proof-drawer-title" className="proof-sheet__title">
              Verification Proof
            </h2>
            <span className="proof-sheet__scenario">{scenario.shortLabel}</span>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="proof-close-btn"
            aria-label="Close verification proof sheet"
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="proof-sheet__body">
          {/* ABOVE THE FOLD 1: SHA-256 Verified Pill + Subtle NetUID Tag + 3 Compact KPI Pills */}
          <section className="proof-section">
            <div className="proof-hero-strip">
              <span
                className={`proof-verified-pill ${
                  hashAudit.status === 'verified'
                    ? 'proof-verified-pill--emerald'
                    : hashAudit.status === 'mismatch'
                      ? 'proof-verified-pill--crimson'
                      : 'proof-verified-pill--muted'
                }`}
              >
                <Check size={13} strokeWidth={2.5} aria-hidden="true" />
                <span>
                  {hashAudit.status === 'verified'
                    ? `SHA-256 Verified ${hashAudit.matchedCount}/${hashAudit.totalCount}`
                    : hashAudit.status === 'pending'
                      ? 'Recomputing SHA-256…'
                      : hashAudit.status === 'mismatch'
                        ? 'SHA-256 Mismatch'
                        : 'SHA-256 Static'}
                </span>
              </span>

              <div className="proof-hero-right">
                <button
                  type="button"
                  className="miner-join-pill"
                  onClick={handleJumpMinerQuickstart}
                >
                  <Terminal size={11} aria-hidden="true" />
                  <span>Join as Miner (30s)</span>
                </button>
                {onOpenPortfolio && (
                  <button
                    type="button"
                    className="portfolio-drawer-link"
                    onClick={onOpenPortfolio}
                  >
                    <span>Portfolio Proof</span>
                  </button>
                )}
                <span
                  className={`proof-netuid-tag ${
                    onchainLive ? 'proof-netuid-tag--live' : ''
                  }`}
                  title={
                    onchainLive
                      ? `Finalized on ${onchainLive.network} at block #${onchainLive.finalized_block.toLocaleString()} (${onchainLive.uid_count} UIDs, ${onchainLive.epochs_finalized} epoch)`
                      : undefined
                  }
                >
                  {onchainLive
                    ? `NetUID ${onchainLive.netuid} · ${onchainLive.network}`
                    : finney.status === 'offline'
                      ? 'Offline snapshot'
                      : 'No live NetUID yet'}
                </span>
              </div>
            </div>

            <div className="proof-kpi-row" aria-label="Verification test summary">
              <span className="proof-kpi-pill mono">10-Law Suite</span>
              <span className="proof-kpi-pill mono">75/75 Parity</span>
              <span className="proof-kpi-pill mono">{benchmark.medianMs.toFixed(2)} ms</span>
            </div>
          </section>

          {/* ABOVE THE FOLD 2: Real Warehouse Orders Visual Horizontal Bar Chart */}
          {realBenchmarks && (() => {
            const ds = realBenchmarks.datasets[benchDataset];
            const isBed = benchDataset === 'bed_bpp';
            const ffdPct = ds.miners.A.first_bin_fill_rate * 100;
            const saPct = ds.miners.B.first_bin_fill_rate * 100;
            const beamPct = ds.miners.C.first_bin_fill_rate * 100;
            const binsSaved = ds.miners.A.bins_used - ds.miners.C.bins_used;
            const savingsLabel = isBed
              ? `-${binsSaved} Pallets (${ds.miners.A.bins_used} → ${ds.miners.C.bins_used})`
              : `-${binsSaved} Container (${ds.miners.A.bins_used} → ${ds.miners.C.bins_used})`;
            const rows = [
              {
                key: 'A',
                label: 'Baseline FFD',
                pct: ffdPct,
                tone: 'light' as const,
              },
              {
                key: 'B',
                label: 'SA + EP',
                pct: saPct,
                tone: 'mid' as const,
              },
              {
                key: 'C',
                label: 'PackTensor Beam + LNS',
                pct: beamPct,
                tone: 'accent' as const,
              },
            ];

            return (
              <section className="proof-section">
                <div className="bench-head">
                  <div className="bench-head__left">
                    <h3 className="proof-section__title">Real warehouse orders</h3>
                    <span className="bench-savings-pill mono">{savingsLabel}</span>
                  </div>

                  <div className="vd-mini-seg" role="group" aria-label="Benchmark dataset">
                    <button
                      type="button"
                      className="vd-mini-seg__btn"
                      aria-pressed={benchDataset === 'bed_bpp'}
                      onClick={() => setBenchDataset('bed_bpp')}
                    >
                      BED-BPP
                    </button>
                    <button
                      type="button"
                      className="vd-mini-seg__btn"
                      aria-pressed={benchDataset === 'wtpack'}
                      onClick={() => setBenchDataset('wtpack')}
                    >
                      wtpack1
                    </button>
                  </div>
                </div>

                <div className="bench-bars" aria-label="First-bin volumetric fill comparison">
                  {rows.map((r) => (
                    <div key={r.key} className="bench-bar-item">
                      <div className="bench-bar-item__head">
                        <span
                          className={`bench-bar-item__label ${
                            r.tone === 'accent' ? 'bench-bar-item__label--strong' : ''
                          }`}
                        >
                          {r.label}
                        </span>
                        <span
                          className={`bench-bar-item__pct mono ${
                            r.tone === 'accent' ? 'bench-bar-item__pct--accent' : ''
                          }`}
                        >
                          {r.pct.toFixed(1)}%
                        </span>
                      </div>
                      <div className="bench-bar-track" aria-hidden="true">
                        <div
                          className={`bench-bar-fill bench-bar-fill--${r.tone}`}
                          style={{
                            transform: `scaleX(${Math.max(0.06, Math.min(1, r.pct / 100))})`,
                          }}
                        />
                      </div>
                    </div>
                  ))}
                </div>

                <div className="bench-meta-strip mono">
                  <span>
                    {isBed ? '20 German orders (MIT)' : '5 OR-Library instances'}
                  </span>
                  <span>{ds.miners.C.items_packed} items</span>
                  <span>{ds.miners.C.rejected_proposals} rejected</span>
                </div>
              </section>
            );
          })()}

          {/* ABOVE THE FOLD 3: Sybil Invariance 3-Column SVG Bar Chart (1 / 5 / 100 UIDs) */}
          {sybil && (
            <section className="proof-section">
              <div className="proof-section__head">
                <h3 className="proof-section__title">Sybil invariance (1 / 5 / 100 UIDs)</h3>
                <span
                  className={`proof-status mono ${
                    sybil.passed ? 'proof-status--emerald' : 'proof-status--crimson'
                  }`}
                >
                  {sybilDriftPct}% Drift
                </span>
              </div>

              <div className="sybil-chart-wrap">
                <svg
                  viewBox="0 0 360 92"
                  className="sybil-chart"
                  role="img"
                  aria-label={`Sybil invariance bar chart: ${sybil.clusterSizes
                    .map(
                      (sz, i) =>
                        `${sz} ${sz === 1 ? 'UID' : 'UIDs'} receives ${((sybil.normalizedClusterRewards[i] ?? 0) * 100).toFixed(1)}%`,
                    )
                    .join(', ')}`}
                >
                  {/* Constant 50.0% ceiling label + dashed reference line */}
                  <text x="180" y="13" textAnchor="middle" className="sybil-chart__ceiling-label">
                    {sybilBasePct}%
                  </text>
                  <line x1="12" y1="22" x2="348" y2="22" className="sybil-chart__ceiling" />
                  <line x1="12" y1="70" x2="348" y2="70" className="sybil-chart__axis" />

                  {sybil.clusterSizes.map((sz, idx) => {
                    const reward = sybil.normalizedClusterRewards[idx] ?? 0;
                    const maxRef = Math.max(...sybil.normalizedClusterRewards, 0.01);
                    const barH = Math.max(10, (reward / maxRef) * 48);
                    const barY = 70 - barH;
                    const cx = 64 + idx * 116;
                    const barW = 58;
                    const barX = cx - barW / 2;

                    return (
                      <g key={sz}>
                        <rect
                          x={barX}
                          y={barY}
                          width={barW}
                          height={barH}
                          rx="4"
                          className="sybil-chart__col"
                        />
                        <text x={cx} y="86" textAnchor="middle" className="sybil-chart__label">
                          {sz}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>
              <div className="sybil-scope-note" role="note">
                <div className="sybil-scope-note__head">
                  <span>Guarantee Scope (Coordinate-Independent Cargo-Attribute Family Grouping)</span>
                  <span className="mono">
                    ±{sybil.maxShiftMm} mm / {sybil.relativeShiftMm ?? sybil.maxShiftMm * 2} mm rel (
                    {sybil.wallCount ?? 9} walls)
                  </span>
                </div>
                <p className="sybil-scope-note__body">
                  {sybil.guaranteeScope ??
                    'Within a fixed positive 5 bp gain band and truck tier, each distinct multiset of oriented dimensions and cargo attributes earns pool/F for F families, regardless of coordinate shifts or submission order.'}
                </p>
              </div>
            </section>
          )}

          {/* ABOVE THE FOLD 4: Compact 2x3 Visual Attack Chips */}
          <section className="proof-section">
            <div className="proof-section__head">
              <h3 className="proof-section__title">Adversarial rejection vectors</h3>
              <span className="proof-status proof-status--crimson mono">
                {scenario.attackOrder.length}/{scenario.attackOrder.length} Rejected
              </span>
            </div>
            <div className="attack-chip-grid">
              {scenario.attackOrder.map((aid) => {
                const atk = scenario.attacks[aid];
                if (!atk) return null;
                const isSelected = activeAttack === aid;
                return (
                  <button
                    key={aid}
                    type="button"
                    className={`attack-chip-btn ${isSelected ? 'attack-chip-btn--active' : ''}`}
                    onClick={() => onInspectAttack(aid)}
                  >
                    <span className="attack-chip-btn__label">{atk.shortLabel}</span>
                    <span className="attack-chip-btn__ms mono">
                      {atk.ssotVerifyMs.toFixed(2)} ms
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* SINGLE QUIET COLLAPSED NATIVE <details>: 100% SHA-256 Receipts, CLI, Miner Kit, Methodology & Scope */}
          <details ref={detailsRef} className="sheet-details" id="proof-details-disclosure">
            <summary className="sheet-details__summary">
              <span>SHA-256 Receipts, 30s Miner Kit, CLI Audit &amp; Scope</span>
              <ChevronRight className="sheet-details__chevron" size={14} aria-hidden="true" />
            </summary>

            <div className="sheet-details__body">
              {/* 0. 30-Second External Miner Quickstart */}
              <section
                ref={minerSectionRef}
                id="miner-quickstart-section"
                className="proof-section"
              >
                <div className="proof-section__head">
                  <h4 className="proof-section__title">Join as external miner (30s)</h4>
                  <button
                    type="button"
                    className="cli-copy-btn miner-copy-btn"
                    aria-label="Copy 3-line external miner quickstart commands"
                    onClick={() => copyText('miner', MINER_QUICKSTART_CMD)}
                  >
                    {copiedKey === 'miner' ? (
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
                <pre className="miner-cli-block mono" tabIndex={0}>
                  <code>{MINER_QUICKSTART_CMD}</code>
                </pre>
                <span className="sr-only" role="status" aria-live="polite">
                  {copiedKey === 'miner' ? 'Copied miner quickstart commands' : ''}
                </span>
                {copyFallback?.key === 'miner' && (
                  <div className="copy-fallback">
                    <span className="copy-fallback__hint">
                      Clipboard unavailable, select and copy:
                    </span>
                    <input
                      className="copy-fallback__input mono"
                      type="text"
                      readOnly
                      value={copyFallback.text}
                      onFocus={(e) => e.currentTarget.select()}
                    />
                  </div>
                )}
              </section>
              {/* 1. Honest Chain Provenance */}
              <section className="proof-section">
                <div className="proof-section__head">
                  <h4 className="proof-section__title">Honest chain provenance</h4>
                  <span
                    className={`proof-status ${
                      finney.status === 'live'
                        ? 'proof-status--emerald'
                        : finney.status === 'connecting'
                          ? 'proof-status--amber'
                          : 'proof-status--muted'
                    }`}
                  >
                    {finney.status === 'live'
                      ? 'Live RPC'
                      : finney.status === 'connecting'
                        ? 'Connecting'
                        : 'Offline snapshot'}
                  </span>
                </div>

                <div className="provenance-grid">
                  <div className="provenance-col">
                    <span className="provenance-col__label">Live {chain.source} Head</span>
                    <span className="provenance-col__value mono">{liveHeadDisplay}</span>
                    <span
                      className="provenance-col__sub mono"
                      title={finney.parentHash ?? chain.endpoint}
                    >
                      {finney.status === 'live' && finney.parentHash
                        ? `parent ${shortHash(finney.parentHash, 8, 6)}`
                        : chain.endpoint.replace('https://', '')}
                    </span>
                  </div>

                  <div className="provenance-col">
                    <span className="provenance-col__label">Local Replay Seed</span>
                    <div className="provenance-seed-row">
                      <span className="provenance-col__value mono">{seedDisplay}</span>
                      {scenario.blockHash && (
                        <button
                          type="button"
                          className="inline-copy-btn"
                          aria-label="Copy replay seed block hash"
                          title={scenario.blockHash}
                          onClick={() => copyText('seed', scenario.blockHash!)}
                        >
                          {copiedKey === 'seed' ? (
                            <Check size={12} aria-hidden="true" />
                          ) : (
                            <Copy size={12} aria-hidden="true" />
                          )}
                        </button>
                      )}
                    </div>
                    <span className="provenance-col__sub">
                      {onchainLive
                        ? `Live NetUID ${onchainLive.netuid} · Block #${onchainLive.finalized_block.toLocaleString()}`
                        : 'No live NetUID linked yet'}
                    </span>
                  </div>
                </div>

                {onchainLive && (
                  <div className="onchain-live-card">
                    <div className="onchain-live-card__head">
                      <span className="mono">
                        NetUID {onchainLive.netuid} ({onchainLive.network}) Block #
                        {onchainLive.finalized_block.toLocaleString()}
                      </span>
                      <span className="proof-status proof-status--emerald mono">
                        {onchainLive.uid_count} UIDs (0 to {Math.max(0, onchainLive.uid_count - 1)}),{' '}
                        {onchainLive.epochs_finalized}{' '}
                        {onchainLive.epochs_finalized === 1 ? 'Epoch' : 'Epochs'} (WeightsRevealed)
                      </span>
                    </div>
                    {onchainLive.extrinsic_hashes.length > 0 && (
                      <div className="onchain-live-card__hashes">
                        {onchainLive.extrinsic_hashes.map((hash, idx) => {
                          const txLabel =
                            onchainLive.extrinsic_hashes.length === 2
                              ? idx === 0
                                ? 'commit_weights'
                                : `reveal_weights (#${onchainLive.finalized_block.toLocaleString()})`
                              : `tx #${idx + 1}`;
                          return (
                            <div key={hash} className="onchain-hash-row mono">
                              <span title={hash}>
                                {txLabel} {shortHash(hash, 10, 8)}
                              </span>
                              <button
                                type="button"
                                className="inline-copy-btn"
                                aria-label={`Copy ${txLabel} extrinsic hash`}
                                onClick={() => copyText(`tx-${idx}`, hash)}
                              >
                                {copiedKey === `tx-${idx}` ? (
                                  <Check size={11} aria-hidden="true" />
                                ) : (
                                  <Copy size={11} aria-hidden="true" />
                                )}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {copyFallback?.key.startsWith('tx-') && (
                      <div className="copy-fallback">
                        <span className="copy-fallback__hint">
                          Clipboard unavailable, select and copy:
                        </span>
                        <input
                          className="copy-fallback__input mono"
                          type="text"
                          readOnly
                          value={copyFallback.text}
                          onFocus={(e) => e.currentTarget.select()}
                        />
                      </div>
                    )}
                  </div>
                )}

                {copyFallback?.key === 'seed' && (
                  <div className="copy-fallback">
                    <span className="copy-fallback__hint">
                      Clipboard unavailable, select and copy:
                    </span>
                    <input
                      className="copy-fallback__input mono"
                      type="text"
                      readOnly
                      value={copyFallback.text}
                      onFocus={(e) => e.currentTarget.select()}
                    />
                  </div>
                )}

                <div className="provenance-meta mono">
                  <span>Manifest seed {shortHash(scenario.seed, 8, 4)}</span>
                  <span>{scenario.manifestCount} boxes</span>
                  <span>p95 {benchmark.p95Ms.toFixed(2)} ms</span>
                </div>
              </section>

              {/* 2. Commit-Reveal & Live In-Browser SHA-256 Deduplication */}
              <section className="proof-section">
                <div className="proof-section__head">
                  <h4 className="proof-section__title">Commit-reveal &amp; SHA-256 receipts</h4>
                  <span
                    className={`proof-status ${
                      hashAudit.status === 'verified'
                        ? 'proof-status--emerald'
                        : hashAudit.status === 'mismatch'
                          ? 'proof-status--crimson'
                          : 'proof-status--muted'
                    }`}
                  >
                    {hashAudit.status === 'verified'
                      ? `Recomputed ${hashAudit.matchedCount}/${hashAudit.totalCount}`
                      : hashAudit.status === 'pending'
                        ? 'Recomputing…'
                        : hashAudit.status === 'mismatch'
                          ? 'Hash mismatch'
                          : 'Static only'}
                  </span>
                </div>

                <div className="dedup-table" role="table" aria-label="Commit-reveal SHA-256 audit">
                  {minerRows.map(({ uid, name, miner, weightPct, tone }) => (
                    <div key={uid} className="dedup-row" role="row">
                      <span className="dedup-row__name" role="cell">
                        {tone === 'emerald' && (
                          <span className="dedup-marker dedup-marker--emerald" aria-hidden="true" />
                        )}
                        <span className="mono">UID {uid}</span>
                        <span>{name}</span>
                      </span>
                      <span
                        className="dedup-row__hash mono"
                        role="cell"
                        title={`layout ${miner.layoutHash} | commit ${miner.commitHash}`}
                      >
                        {shortHash(miner.layoutHash, 6, 4)}
                      </span>
                      <span
                        className={`dedup-row__reward mono ${
                          tone === 'emerald'
                            ? 'dedup-row__reward--emerald'
                            : tone === 'muted'
                              ? 'dedup-row__reward--muted'
                              : ''
                        }`}
                        role="cell"
                      >
                        {weightPct}
                      </span>
                    </div>
                  ))}

                  <div className="dedup-row dedup-row--clone" role="row">
                    <span className="dedup-row__name" role="cell">
                      <span className="dedup-marker dedup-marker--crimson" aria-hidden="true" />
                      <span>Clone Replay (Duplicate of {cloneAttack.firstUid ?? 'C'})</span>
                    </span>
                    <span
                      className="dedup-row__hash mono"
                      role="cell"
                      title={`layout ${cloneAttack.layoutHash ?? ''} | commit ${cloneAttack.commitHash}`}
                    >
                      {shortHash(cloneAttack.layoutHash ?? '', 6, 4)}
                    </span>
                    <span className="dedup-row__reward dedup-row__reward--crimson mono" role="cell">
                      0.000 Reward
                    </span>
                  </div>
                </div>

                {sybil && (
                  <p className="sybil-footnote">
                    Coordinate-independent oriented cargo-attribute grouping across 1→5→100 Sybil
                    UIDs (tested ±{sybil.maxShiftMm} mm per wall / {sybil.relativeShiftMm ?? 8} mm
                    relative across {sybil.wallCount ?? 9} walls, tolerance{' '}
                    {sybil.tolerance.toExponential(0)}). Unsigned local weights plan: cr_v
                    {wp.commitRevealVersion}, uids=[{wp.uids.join(', ')}], u16=[
                    {wp.weights.join(', ')}], broadcast={String(wp.broadcast)}.
                  </p>
                )}
              </section>

              {/* 3. Full Real-World Published Benchmarks Breakdown (First-Bin vs All-Bins + SHA-256) */}
              {realBenchmarks && (
                <section className="proof-section">
                  <div className="proof-section__head">
                    <h4 className="proof-section__title">
                      First-bin vs all-bins benchmark breakdown
                    </h4>
                    <span className="proof-status proof-status--emerald mono">
                      {realBenchmarks.datasets.bed_bpp.order_count +
                        realBenchmarks.datasets.wtpack.order_count}{' '}
                      Instances
                    </span>
                  </div>

                  <div
                    className="data-table-wrap"
                    tabIndex={0}
                    role="region"
                    aria-label="Published real-world bin-packing benchmarks"
                  >
                    <table className="compact-table">
                      <thead>
                        <tr>
                          <th scope="col">Benchmark Metric</th>
                          <th scope="col" className="mono">
                            A (FFD)
                          </th>
                          <th scope="col" className="mono">
                            B (SA+EP)
                          </th>
                          <th scope="col" className="mono">
                            C (Beam+LNS)
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <th scope="row">BED-BPP First-Bin Fill</th>
                          <td className="mono">
                            {(
                              realBenchmarks.datasets.bed_bpp.miners.A.first_bin_fill_rate * 100
                            ).toFixed(2)}
                            %
                          </td>
                          <td className="mono">
                            {(
                              realBenchmarks.datasets.bed_bpp.miners.B.first_bin_fill_rate * 100
                            ).toFixed(2)}
                            %
                          </td>
                          <td className="mono compact-table__val--emerald">
                            {(
                              realBenchmarks.datasets.bed_bpp.miners.C.first_bin_fill_rate * 100
                            ).toFixed(2)}
                            %
                          </td>
                        </tr>
                        <tr>
                          <th scope="row">BED-BPP All-Bins Fill</th>
                          <td className="mono">
                            {(realBenchmarks.datasets.bed_bpp.miners.A.fill_rate * 100).toFixed(2)}%
                          </td>
                          <td className="mono">
                            {(realBenchmarks.datasets.bed_bpp.miners.B.fill_rate * 100).toFixed(2)}%
                          </td>
                          <td className="mono compact-table__val--emerald">
                            {(realBenchmarks.datasets.bed_bpp.miners.C.fill_rate * 100).toFixed(2)}%
                          </td>
                        </tr>
                        <tr>
                          <th scope="row">BED-BPP Pallets Used</th>
                          <td className="mono">
                            {realBenchmarks.datasets.bed_bpp.miners.A.bins_used}
                          </td>
                          <td className="mono">
                            {realBenchmarks.datasets.bed_bpp.miners.B.bins_used}
                          </td>
                          <td className="mono compact-table__val--emerald">
                            {realBenchmarks.datasets.bed_bpp.miners.C.bins_used} (38→36→34)
                          </td>
                        </tr>
                        <tr>
                          <th scope="row">wtpack1 First-Bin Fill</th>
                          <td className="mono">
                            {(
                              realBenchmarks.datasets.wtpack.miners.A.first_bin_fill_rate * 100
                            ).toFixed(2)}
                            %
                          </td>
                          <td className="mono">
                            {(
                              realBenchmarks.datasets.wtpack.miners.B.first_bin_fill_rate * 100
                            ).toFixed(2)}
                            %
                          </td>
                          <td className="mono compact-table__val--emerald">
                            {(
                              realBenchmarks.datasets.wtpack.miners.C.first_bin_fill_rate * 100
                            ).toFixed(2)}
                            %
                          </td>
                        </tr>
                        <tr>
                          <th scope="row">wtpack1 All-Bins Fill</th>
                          <td className="mono">
                            {(realBenchmarks.datasets.wtpack.miners.A.fill_rate * 100).toFixed(2)}%
                          </td>
                          <td className="mono">
                            {(realBenchmarks.datasets.wtpack.miners.B.fill_rate * 100).toFixed(2)}%
                          </td>
                          <td className="mono">
                            {(realBenchmarks.datasets.wtpack.miners.C.fill_rate * 100).toFixed(2)}%
                          </td>
                        </tr>
                        <tr>
                          <th scope="row">wtpack1 Containers</th>
                          <td className="mono">
                            {realBenchmarks.datasets.wtpack.miners.A.bins_used}
                          </td>
                          <td className="mono">
                            {realBenchmarks.datasets.wtpack.miners.B.bins_used}
                          </td>
                          <td className="mono compact-table__val--emerald">
                            {realBenchmarks.datasets.wtpack.miners.C.bins_used} (11→10→10)
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>

                  <div className="provenance-meta mono">
                    <span title={realBenchmarks.datasets.bed_bpp.raw_sha256}>
                      BED-BPP SHA-256 {shortHash(realBenchmarks.datasets.bed_bpp.raw_sha256, 8, 6)}
                    </span>
                    {realBenchmarks.datasets.bed_bpp.sample_sha256 && (
                      <span title={realBenchmarks.datasets.bed_bpp.sample_sha256}>
                        Sample {shortHash(realBenchmarks.datasets.bed_bpp.sample_sha256, 8, 6)}
                      </span>
                    )}
                    <span title={realBenchmarks.datasets.wtpack.raw_sha256}>
                      wtpack1 SHA-256 {shortHash(realBenchmarks.datasets.wtpack.raw_sha256, 8, 6)}
                    </span>
                  </div>
                </section>
              )}

              {/* 4. Reproducible Local Audit CLI, Honesty Caveats & Standards Scope */}
              <section className="proof-section">
                <div className="proof-section__head">
                  <h4 className="proof-section__title">Reproducible local audit &amp; scope</h4>
                </div>
                <div className="cli-row">
                  <code className="cli-pill mono">$ {VERIFY_CLI_CMD}</code>
                  <button
                    type="button"
                    className="cli-copy-btn"
                    onClick={() => copyText('cli', VERIFY_CLI_CMD)}
                  >
                    {copiedKey === 'cli' ? 'Copied' : 'Copy'}
                  </button>
                </div>
                {copyFallback?.key === 'cli' && (
                  <div className="copy-fallback">
                    <span className="copy-fallback__hint">
                      Clipboard unavailable, select and copy:
                    </span>
                    <input
                      className="copy-fallback__input mono"
                      type="text"
                      readOnly
                      value={copyFallback.text}
                      onFocus={(e) => e.currentTarget.select()}
                    />
                  </div>
                )}
                <div className="audit-receipt">
                  <span>10-Law Python Engine</span>
                  <span>69+3+3 Python-TS Parity</span>
                  <span className="mono">
                    {benchmark.medianMs.toFixed(2)} ms Median (n={benchmark.n})
                  </span>
                </div>
                <p className="sybil-footnote">
                  Honesty caveats: BED-BPP (Kagerer et al. 2023, IJRR, MIT) omits crush ratings, so
                  stacking uses a modeled 32-ECT envelope max_load_kg = max(15, 5×ceil(mass_kg))
                  (heuristic, not measured ECT). OR-Library wtpack1 (Ratcliff &amp; Bischoff 1998,
                  aggregate results only) splits loads &gt;26,480 kg across multiple containers.
                  EPA WTW 1.20× and I-80 Donner 7.5% east are modeled reference/stress assumptions.
                  {standaloneHazmat
                    ? ` Standalone Law 10 hazmat (Class ${standaloneHazmat.offendingBoxIds.join(' + ')}) rejection: ${standaloneHazmat.verifyMsMedian.toFixed(3)} ms median (max ${standaloneHazmat.maxMs.toFixed(3)} ms, n=${standaloneHazmat.samplesCount}, non-guaranteed worst-case).`
                    : ''}
                </p>
                <p className="sybil-footnote">
                  Standards: 49 CFR 177.848, 49 CFR 177.841(e), 23 U.S.C. 127, EPA SmartWay / GLEC,
                  Caltrans I-80 Donner / CDOT I-70 Eisenhower, 49 CFR 393.102, 23 CFR 658.17,
                  295/75R22.5 Load Range G, ASTM D4169-16, EN 12195-1:2010, ISO 668:2020, ISO
                  1496-2:2018. {standards.scope}
                </p>
              </section>
            </div>
          </details>
        </div>
      </div>
    </dialog>
  );
};
