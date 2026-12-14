import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Fingerprint,
  Link2,
  Scale,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  X,
} from 'lucide-react';
import {
  AttackId,
  BenchmarkStats,
  ChainSnapshot,
  PackingScenario,
} from '../data/schema';
import { ATTACK_ORDER } from '../data/scenarios';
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
  benchmark: BenchmarkStats;
  finney: FinneyLiveState;
  activeAttack: AttackId;
  onInspectAttack: (attackId: AttackId) => void;
}

const VERIFY_CLI_CMD = 'python -m pytest -q';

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
  benchmark,
  finney,
  activeAttack,
  onInspectAttack,
}) => {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const pressedOutsideRef = useRef<boolean>(false);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyFallback, setCopyFallback] = useState<{ key: string; text: string } | null>(null);
  const [hashAudit, setHashAudit] = useState<HashAuditState>({
    status: 'pending',
    matchedCount: 0,
    totalCount: 4,
    cloneMatchesC: false,
  });

  // Native <dialog> modal lifecycle: showModal(), focus management, Escape & focus return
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

  // Recompute real SHA-256 commit & canonical geometry hashes in-browser when drawer opens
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

        const clone = scenario.attacks.clone_replay;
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
          setHashAudit({ status: 'unavailable', matchedCount: 0, totalCount: 4, cloneMatchesC: false });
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

  const minerRows = [
    {
      uid: 'A',
      name: 'Baseline FFD',
      miner: scenario.miners.baseline_ffd,
      status: 'BASELINE',
    },
    {
      uid: 'B',
      name: 'SA + Extreme Points',
      miner: scenario.miners.sa_ep,
      status: 'VALID',
    },
    {
      uid: 'C',
      name: 'Beam + LNS',
      miner: scenario.miners.beam_lns,
      status: 'LOCAL RANK #1',
    },
  ];

  const cloneAttack = scenario.attacks.clone_replay;
  const wp = scenario.weightsPlan;
  const sybil = scenario.sybilInvariance;

  const seedHeaderText = chain.seedBlockHeight
    ? `LOCAL REPLAY · TESTNET SEED #${chain.seedBlockHeight}`
    : `LOCAL REPLAY · ${chain.blockHash ? 'SNAPSHOT SEED' : 'OFFLINE SNAPSHOT'}`;

  const rpcBadgeLabel =
    finney.status === 'live' && finney.blockNumber
      ? `LIVE HEAD #${finney.blockNumber.toLocaleString()}`
      : finney.status === 'connecting'
        ? 'CONNECTING…'
        : 'OFFLINE SNAPSHOT';

  const rpcBadgeClass =
    finney.status === 'live'
      ? 'proof-pill--emerald'
      : finney.status === 'connecting'
        ? 'proof-pill--amber'
        : 'proof-pill--muted';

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
      <div className="proof-drawer">
        <header className="proof-drawer__header">
          <div>
            <div className="proof-drawer__eyebrow">
              <span>{seedHeaderText}</span>
            </div>
            <h1 id="proof-drawer-title" className="proof-drawer__title">
              {scenario.label}
            </h1>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="proof-close-btn"
            aria-label="Close local replay proof drawer"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </header>

        <div className="proof-drawer__body">
          {/* 1. Separate Live test.finney Head Pulse vs Local Replay Seed */}
          <section className="proof-section">
            <div className="proof-section__head">
              <Link2 size={13} />
              <span>Live {chain.source} Head vs Local Replay</span>
              <span className={`proof-pill ${rpcBadgeClass}`}>{rpcBadgeLabel}</span>
            </div>

            <div className="proof-note">
              RPC checks live chain head only; packing solutions &amp; weights below are a
              deterministic <strong>local replay</strong> anchored to seed{' '}
              {chain.seedBlockHeight ? `#${chain.seedBlockHeight}` : 'snapshot'} (no live
              NetUID linked).
            </div>

            <div className="proof-kv-list">
              <div className="proof-kv">
                <span className="proof-kv__label">Live Head RPC</span>
                <span className="proof-kv__val mono">{chain.endpoint}</span>
              </div>
              {finney.status === 'live' && finney.parentHash && (
                <div className="proof-kv">
                  <span className="proof-kv__label">Live Head Parent</span>
                  <span className="proof-kv__val mono" title={finney.parentHash}>
                    {shortHash(finney.parentHash, 12, 8)}
                  </span>
                </div>
              )}
              <div className="proof-kv">
                <span className="proof-kv__label">Replay Seed Block</span>
                {scenario.blockHash ? (
                  <button
                    type="button"
                    className="proof-copy-inline mono"
                    title={scenario.blockHash}
                    onClick={() => copyText('seed', scenario.blockHash!)}
                  >
                    <span>
                      {chain.seedBlockHeight ? `#${chain.seedBlockHeight} · ` : ''}
                      {shortHash(scenario.blockHash, 10, 6)}
                    </span>
                    {copiedKey === 'seed' ? <Check size={11} /> : <Copy size={11} />}
                  </button>
                ) : (
                  <span className="proof-kv__val mono">Offline (null block_hash)</span>
                )}
              </div>
              {copyFallback?.key === 'seed' && (
                <div className="copy-fallback">
                  <span className="copy-fallback__hint">
                    Clipboard unavailable — select &amp; copy:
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
              <div className="proof-kv">
                <span className="proof-kv__label">Manifest Seed</span>
                <span className="proof-kv__val mono" title={scenario.seed}>
                  {shortHash(scenario.seed, 10, 6)} · {scenario.manifestCount} boxes
                </span>
              </div>
              <div className="proof-kv">
                <span className="proof-kv__label">Verifier Latency</span>
                <span className="proof-kv__val mono">
                  median {benchmark.medianMs.toFixed(2)} ms · p95 {benchmark.p95Ms.toFixed(2)} ms ·
                  max {benchmark.maxMs.toFixed(2)} ms (n={benchmark.n})
                </span>
              </div>
            </div>
          </section>

          {/* 2. Reproducible Validator CLI Command (accessible near top) */}
          <section className="proof-section">
            <div className="proof-section__head">
              <Terminal size={13} />
              <span>Reproducible Local Verification (in subnet/)</span>
            </div>

            <div className="cli-box">
              <code className="mono cli-code">{VERIFY_CLI_CMD}</code>
              <button
                type="button"
                className="cli-copy-btn"
                onClick={() => copyText('cli', VERIFY_CLI_CMD)}
              >
                {copiedKey === 'cli' ? (
                  <>
                    <Check size={12} />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy size={12} />
                    <span>Copy</span>
                  </>
                )}
              </button>
            </div>
            {copyFallback?.key === 'cli' && (
              <div className="copy-fallback">
                <span className="copy-fallback__hint">
                  Clipboard unavailable — select &amp; copy:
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

          {/* 3. Commit-Reveal & In-Browser Recomputed SHA-256 Hashes */}
          <section className="proof-section">
            <div className="proof-section__head">
              <Fingerprint size={13} />
              <span>Commit-Reveal &amp; SHA-256 Recompute</span>
              <span
                className={`proof-pill ${
                  hashAudit.status === 'verified'
                    ? 'proof-pill--emerald'
                    : hashAudit.status === 'mismatch'
                      ? 'proof-pill--crimson'
                      : 'proof-pill--muted'
                }`}
              >
                {hashAudit.status === 'verified'
                  ? `RECOMPUTED ${hashAudit.matchedCount}/${hashAudit.totalCount}`
                  : hashAudit.status === 'pending'
                    ? 'RECOMPUTING…'
                    : hashAudit.status === 'mismatch'
                      ? 'HASH MISMATCH'
                      : 'STATIC ONLY'}
              </span>
            </div>

            <div className="proof-hash-list">
              {minerRows.map(({ uid, name, miner, status }) => (
                <div key={uid} className="proof-hash-row">
                  <div className="proof-hash-row__top">
                    <span className="proof-hash-row__name">
                      <strong className="mono">UID {uid}</strong> · {name}
                    </span>
                    <span
                      className={`proof-pill ${
                        status === 'LOCAL RANK #1'
                          ? 'proof-pill--emerald'
                          : 'proof-pill--muted'
                      }`}
                    >
                      {status}
                    </span>
                  </div>
                  <div className="proof-hash-row__codes mono">
                    <span title={miner.commitHash}>
                      commit {shortHash(miner.commitHash, 10, 6)}
                    </span>
                    <span title={miner.layoutHash}>
                      sha256 {shortHash(miner.layoutHash, 10, 6)}
                    </span>
                  </div>
                </div>
              ))}

              {/* Duplicate Clone Rejection Proof */}
              <div className="proof-hash-row proof-hash-row--slashed">
                <div className="proof-hash-row__top">
                  <span className="proof-hash-row__name">
                    <strong className="mono">case: {cloneAttack.commitKey}</strong> · Clone Replay
                  </span>
                  <span className="proof-pill proof-pill--crimson">
                    0 REWARD · DUP OF {cloneAttack.firstUid ?? 'C'}
                  </span>
                </div>
                <div className="proof-hash-row__codes mono">
                  <span title={cloneAttack.commitHash}>
                    commit {shortHash(cloneAttack.commitHash, 10, 6)}
                  </span>
                  <span
                    className="proof-hash-match"
                    title={cloneAttack.layoutHash ?? ''}
                  >
                    sha256 {shortHash(cloneAttack.layoutHash ?? '', 10, 6)}{' '}
                    {hashAudit.cloneMatchesC ? '= UID C (recomputed)' : '= UID C'}
                  </span>
                </div>
              </div>
            </div>
          </section>

          {/* 4. Local Rank, Weights Plan & Sybil 1->100 Cluster Invariance */}
          <section className="proof-section">
            <div className="proof-section__head">
              <Scale size={13} />
              <span>Local Rank &amp; Sybil 1→100 Invariant</span>
              <span className="proof-pill proof-pill--muted">UNSIGNED · LOCAL</span>
            </div>

            <div className="yuma-bars">
              {[
                {
                  uid: 'C',
                  label: 'Beam + LNS (Local rank #1)',
                  score: scenario.miners.beam_lns.ssotScore,
                  weight: scenario.yumaWeights[2] ?? 0,
                  tone: 'emerald',
                },
                {
                  uid: 'B',
                  label: 'SA + EP (Local rank #2)',
                  score: scenario.miners.sa_ep.ssotScore,
                  weight: scenario.yumaWeights[1] ?? 0,
                  tone: 'amber',
                },
                {
                  uid: 'A',
                  label: 'Baseline FFD (Reference)',
                  score: scenario.miners.baseline_ffd.ssotScore,
                  weight: scenario.yumaWeights[0] ?? 0,
                  tone: 'muted',
                },
                {
                  uid: 'D',
                  label: '4 local cases rejected',
                  score: 0,
                  weight: scenario.yumaWeights[3] ?? 0,
                  tone: 'crimson',
                },
              ].map((row) => (
                <div key={row.uid} className="yuma-row">
                  <div className="yuma-row__meta">
                    <span>
                      <strong className="mono">UID {row.uid}</strong> {row.label}
                    </span>
                    <span className="mono">
                      score {row.score.toFixed(4)} ·{' '}
                      <strong>
                        {row.weight > 0 ? `${(row.weight * 100).toFixed(1)}%` : '0 reward'}
                      </strong>
                    </span>
                  </div>
                  <div className="yuma-track">
                    <div
                      className={`yuma-fill yuma-fill--${row.tone}`}
                      style={{
                        width: `${Math.max(row.weight * 100, row.weight > 0 ? 3 : 0)}%`,
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>

            {sybil && (
              <div className="sybil-box">
                <div className="sybil-box__head">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <ShieldCheck size={12} />
                    <span>Sybil 1→100 Cluster Invariant</span>
                  </span>
                  <span
                    className={`proof-pill ${
                      sybil.passed ? 'proof-pill--emerald' : 'proof-pill--crimson'
                    }`}
                  >
                    {sybil.passed ? 'INVARIANT PASS' : 'FAILED'}
                  </span>
                </div>
                <div className="sybil-box__grid mono">
                  {sybil.clusterSizes.map((sz, idx) => (
                    <span key={sz}>
                      {sz} ID{sz === 1 ? '' : 's'}:{' '}
                      <strong>
                        {((sybil.normalizedClusterRewards[idx] ?? 0) * 100).toFixed(2)}%
                      </strong>
                    </span>
                  ))}
                </div>
                <div className="sybil-box__foot">
                  Up to ±{sybil.maxShiftMm} mm wall shift across 1→5→100 Sybil UIDs keeps
                  cluster share invariant (tol {sybil.tolerance.toExponential(0)}).
                </div>
              </div>
            )}

            <div className="weights-plan-box mono">
              <span>
                Unsigned · Local Replay · encrypted={String(wp.encrypted)} · broadcast=
                {String(wp.broadcast)} · cr_v{wp.commitRevealVersion} · uids=[
                {wp.uids.join(', ')}] · u16=[{wp.weights.join(', ')}]
              </span>
            </div>
          </section>

          {/* 5. 4 Local Adversarial Cases */}
          <section className="proof-section">
            <div className="proof-section__head">
              <ShieldAlert size={13} />
              <span>Adversarial Cases (4 local cases rejected)</span>
            </div>

            <div className="attack-proof-grid">
              {ATTACK_ORDER.map((aid) => {
                const atk = scenario.attacks[aid];
                const isSelected = activeAttack === aid;
                return (
                  <button
                    key={aid}
                    type="button"
                    className={`attack-proof-card ${
                      isSelected ? 'attack-proof-card--active' : ''
                    }`}
                    onClick={() => onInspectAttack(aid)}
                  >
                    <div className="attack-proof-card__top">
                      <span>{atk.label}</span>
                      <span className="mono">0 reward · {atk.ssotVerifyMs.toFixed(2)} ms</span>
                    </div>
                    <div className="attack-proof-card__sub">{atk.summary}</div>
                  </button>
                );
              })}
            </div>
          </section>
        </div>
      </div>
    </dialog>
  );
};
