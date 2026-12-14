import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Eye,
  FileCheck2,
  Layers,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Truck,
  X,
  XCircle,
} from 'lucide-react';
import {
  ATTACK_ORDER,
  DEFAULT_DATASET,
  MINER_ORDER,
  SCENARIO_ORDER,
} from './data/scenarios';
import { AttackId, MinerId, PlacedBox, ScenarioId } from './data/schema';
import { formatLoadKg, verifyPacking } from './engine/verifier';
import { fetchFinneyHead, FinneyLiveState, shortHash } from './engine/finneyRpc';
import { CameraPreset, ContainerArena3D } from './components/ContainerArena3D';
import { EpochProofDrawer } from './components/EpochProofDrawer';

export const App: React.FC = () => {
  const [scenarioId, setScenarioId] = useState<ScenarioId>('freight_40ft');
  const [activeMiner, setActiveMiner] = useState<MinerId>('baseline_ffd');
  const [activeAttack, setActiveAttack] = useState<AttackId>('crush_fragile');
  const [xrayMode, setXrayMode] = useState<boolean>(false);
  const [explodeAmount, setExplodeAmount] = useState<number>(0);
  const [cameraPreset, setCameraPreset] = useState<CameraPreset>('iso');
  const [cameraResetNonce, setCameraResetNonce] = useState<number>(0);
  const [selectedBox, setSelectedBox] = useState<PlacedBox | null>(null);
  const [hoveredBox, setHoveredBox] = useState<PlacedBox | null>(null);
  const [proofOpen, setProofOpen] = useState<boolean>(false);
  const [mobileVerifierOpen, setMobileVerifierOpen] = useState<boolean>(false);

  // Live Bittensor test.finney JSON-RPC head pulse (separate from local replay proof)
  const [finney, setFinney] = useState<FinneyLiveState>({
    status: 'connecting',
    blockNumber: null,
    parentHash: null,
    snapshotBlockHash: DEFAULT_DATASET.chain.blockHash,
    endpoint: DEFAULT_DATASET.chain.endpoint,
    lastUpdatedIso: null,
  });

  // Animated local replay of 4 pre-recorded solutions (1.62s playback timer != solver runtime)
  const [isRacing, setIsRacing] = useState<boolean>(false);
  const [raceProgress, setRaceProgress] = useState<Record<MinerId, number>>({
    baseline_ffd: 100,
    sa_ep: 0,
    beam_lns: 0,
    cheater: 0,
  });
  const [hasDispatchedOnce, setHasDispatchedOnce] = useState<boolean>(false);
  const raceTimersRef = useRef<number[]>([]);

  const scenario = DEFAULT_DATASET.scenarios[scenarioId];

  // Poll live head header from https://test.finney.opentensor.ai (never fabricated)
  useEffect(() => {
    let active = true;
    const poll = () => {
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 6500);
      fetchFinneyHead(DEFAULT_DATASET.chain, controller.signal)
        .then((next) => {
          if (active) setFinney(next);
        })
        .finally(() => window.clearTimeout(timeout));
    };

    poll();
    const interval = window.setInterval(poll, 15000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, []);

  // Exact Python-parity live verification of all 4 local solutions against raw manifest
  const verifications = useMemo(() => {
    const out = {} as Record<MinerId, ReturnType<typeof verifyPacking>>;
    for (const mid of MINER_ORDER) {
      if (mid === 'cheater') {
        const atk = scenario.attacks[activeAttack];
        out[mid] = verifyPacking(scenario.container, scenario.manifest, atk.rawLayout, {
          ssotScore: 0,
          yumaWeight: 0,
          ssotVerifyMs: atk.ssotVerifyMs,
          cloneOfUid: atk.firstUid,
          forcedOffendingIds: atk.offendingBoxIds,
        });
      } else {
        const sub = scenario.miners[mid];
        out[mid] = verifyPacking(scenario.container, scenario.manifest, sub.rawLayout, {
          ssotScore: sub.ssotScore,
          yumaWeight: sub.yumaWeight,
          ssotVerifyMs: sub.ssotVerifyMs,
        });
      }
    }
    return out;
  }, [scenario, activeAttack]);

  const activeAttackData = scenario.attacks[activeAttack];
  const activePlacements =
    activeMiner === 'cheater'
      ? activeAttackData.placements
      : scenario.miners[activeMiner].placements;
  const activeVerification = verifications[activeMiner];
  const baselineStranded = verifications.baseline_ffd.strandedCount;
  const inspectedBox = selectedBox ?? hoveredBox;

  const clearRaceTimers = () => {
    for (const t of raceTimersRef.current) {
      window.clearTimeout(t);
    }
    raceTimersRef.current = [];
  };

  useEffect(() => () => clearRaceTimers(), []);

  const handleScenarioChange = (nextId: ScenarioId) => {
    clearRaceTimers();
    setIsRacing(false);
    setScenarioId(nextId);
    setActiveMiner('baseline_ffd');
    setSelectedBox(null);
    setHoveredBox(null);
    setExplodeAmount(0);
    setHasDispatchedOnce(false);
    setRaceProgress({ baseline_ffd: 100, sa_ep: 0, beam_lns: 0, cheater: 0 });
  };

  const handleSelectMiner = (mid: MinerId) => {
    if (isRacing) return;
    setActiveMiner(mid);
    setSelectedBox(null);
    setHoveredBox(null);
  };

  const handleInspectAttackFromDrawer = (aid: AttackId) => {
    clearRaceTimers();
    setIsRacing(false);
    setActiveAttack(aid);
    setActiveMiner('cheater');
    setSelectedBox(null);
    setProofOpen(false);
  };

  const handleReplaySolutions = () => {
    clearRaceTimers();

    if (activeMiner === 'beam_lns' && !isRacing && hasDispatchedOnce) {
      setActiveMiner('baseline_ffd');
      setHasDispatchedOnce(false);
      setRaceProgress({ baseline_ffd: 100, sa_ep: 0, beam_lns: 0, cheater: 0 });
      return;
    }

    setIsRacing(true);
    setSelectedBox(null);
    setActiveMiner('baseline_ffd');
    setRaceProgress({ baseline_ffd: 100, sa_ep: 28, beam_lns: 18, cheater: 45 });

    const schedule = (ms: number, fn: () => void) => {
      const id = window.setTimeout(fn, ms);
      raceTimersRef.current.push(id);
    };

    // Animated playback sequence (1.62s visual replay — recorded solve/verify ms shown on cards)
    schedule(360, () => {
      setRaceProgress({ baseline_ffd: 100, sa_ep: 68, beam_lns: 48, cheater: 100 });
      setActiveMiner('cheater');
    });

    schedule(980, () => {
      setRaceProgress({ baseline_ffd: 100, sa_ep: 100, beam_lns: 84, cheater: 100 });
      setActiveMiner('sa_ep');
    });

    schedule(1620, () => {
      setRaceProgress({ baseline_ffd: 100, sa_ep: 100, beam_lns: 100, cheater: 100 });
      setActiveMiner('beam_lns');
      setIsRacing(false);
      setHasDispatchedOnce(true);
    });
  };

  const handleCameraPreset = (preset: CameraPreset) => {
    setCameraPreset(preset);
    setCameraResetNonce((n) => n + 1);
  };

  const isSlashed = !activeVerification.passed;
  const isOneTruck = !isSlashed && activeVerification.trucksRequired === 1;
  const fillPct = (activeVerification.fillRatio * 100).toFixed(2);

  const finneyLabel =
    finney.status === 'live' && finney.blockNumber
      ? `${DEFAULT_DATASET.chain.source} #${finney.blockNumber.toLocaleString()}`
      : finney.status === 'connecting'
        ? `${DEFAULT_DATASET.chain.source} connecting…`
        : 'Offline Snapshot';

  const finneyDotClass =
    finney.status === 'live'
      ? 'rpc-dot--live'
      : finney.status === 'connecting'
        ? 'rpc-dot--connecting'
        : 'rpc-dot--offline';

  const finneyTitle =
    finney.status === 'live' && finney.blockNumber
      ? `Live ${DEFAULT_DATASET.chain.source} head #${finney.blockNumber.toLocaleString()} (RPC header pulse only) · Click for Local Replay Proof`
      : finney.status === 'connecting'
        ? `Connecting to ${DEFAULT_DATASET.chain.source} RPC… · Click for Local Replay Proof`
        : `Offline local replay snapshot (${shortHash(DEFAULT_DATASET.chain.blockHash, 8, 6)}) · Click for Local Replay Proof`;

  return (
    <div className="app-shell">
      {/* ---------------- Minimal Authoritative Top Header ---------------- */}
      <header className="top-bar">
        <div className="brand-block">
          <div className="brand-mark">
            <Box size={15} strokeWidth={2.2} aria-hidden="true" />
            <span>PACKTENSOR</span>
          </div>
          <h1 className="hero-title">
            <span className="hero-title__full">
              Pack two trucks into one — verified to the millimeter.
            </span>
            <span className="hero-title__compact">2 trucks → 1 · mm-verified</span>
          </h1>
        </div>

        <div className="top-controls">
          <div className="scenario-pills" role="group" aria-label="Synthetic freight manifests">
            {SCENARIO_ORDER.map((id) => (
              <button
                key={id}
                type="button"
                className="scenario-pill"
                aria-pressed={scenarioId === id}
                onClick={() => handleScenarioChange(id)}
              >
                {DEFAULT_DATASET.scenarios[id].shortLabel}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="rpc-pulse rpc-pulse--btn"
            aria-expanded={proofOpen}
            title={finneyTitle}
            onClick={() => setProofOpen(true)}
          >
            <span className={`rpc-dot ${finneyDotClass}`} aria-hidden="true" />
            <span className="rpc-pulse__text">{finneyLabel}</span>
            <span className="rpc-proof-tag">LOCAL PROOF</span>
          </button>
        </div>
      </header>

      {/* ---------------- Full-Viewport Live 3D WebGL Arena ---------------- */}
      <main className="arena-stage">
        <ContainerArena3D
          container={scenario.container}
          placements={activePlacements}
          verification={activeVerification}
          activeMiner={activeMiner}
          activeAttack={activeAttack}
          xrayMode={xrayMode}
          explodeAmount={explodeAmount}
          cameraPreset={cameraPreset}
          cameraResetNonce={cameraResetNonce}
          selectedBoxId={selectedBox?.id ?? null}
          onSelectBox={setSelectedBox}
          onHoverBox={setHoveredBox}
        />
      </main>

      {/* ---------------- Floating Top-Left Precision Telemetry Strip ---------------- */}
      <section className="hero-telemetry" aria-label="Local verification verdict">
        <div className="telemetry-bar">
          <div
            className={`truck-badge ${
              isSlashed
                ? 'truck-badge--slashed'
                : isOneTruck
                  ? 'truck-badge--pass'
                  : 'truck-badge--alert'
            }`}
          >
            <Truck size={15} aria-hidden="true" />
            <span>
              {isSlashed
                ? 'DISQUALIFIED'
                : isOneTruck
                  ? '2 → 1 TRUCK'
                  : '2 TRUCKS REQUIRED'}
            </span>
          </div>

          <div className="metric-sep" />

          <div className="metric-inline">
            <span className="metric-inline__label">
              {isSlashed ? 'Reward Status' : 'Stranded Cargo'}
            </span>
            <span
              className={`metric-inline__value ${
                isSlashed
                  ? 'metric-inline__value--crimson'
                  : isOneTruck
                    ? 'metric-inline__value--emerald'
                    : 'metric-inline__value--crimson'
              }`}
            >
              {isSlashed
                ? '0.000 Reward'
                : isOneTruck
                  ? `${baselineStranded} → 0 Stranded`
                  : `${activeVerification.strandedCount} Stranded`}
            </span>
          </div>

          <div className="metric-sep metric-sep--hide-sm" />

          <div className="metric-inline metric-inline--hide-sm">
            <span className="metric-inline__label">
              {isSlashed ? 'Geometric Fill' : 'Container Fill'}
            </span>
            <span
              className={`metric-inline__value ${
                isSlashed
                  ? 'metric-inline__value--crimson'
                  : isOneTruck
                    ? 'metric-inline__value--emerald'
                    : ''
              }`}
            >
              {isSlashed ? 'Disqualified' : `${fillPct}%`}
            </span>
          </div>

          <div className="metric-sep metric-sep--hide-md" />

          <div className="metric-inline metric-inline--hide-md">
            <span className="metric-inline__label">Center of Gravity</span>
            <span
              className={`metric-inline__value ${
                activeVerification.cogInSafeZone && !isSlashed
                  ? 'metric-inline__value--emerald'
                  : 'metric-inline__value--amber'
              }`}
            >
              {((activeVerification.cogMm.x / scenario.container.lengthMm) * 100).toFixed(1)}% L ·{' '}
              {((activeVerification.cogMm.z / scenario.container.widthMm) * 100).toFixed(1)}% W
            </span>
          </div>
        </div>

        <div className="route-caption">
          <span className="route-caption__meta">{scenario.manifestTag}</span>
          <span className="route-caption__meta">·</span>
          <span>
            {activeVerification.packedCount} packed / {activeVerification.strandedCount} stranded
          </span>
          <span className="route-caption__meta">·</span>
          <span className="route-caption__meta">
            {activeVerification.verifyTimeMs.toFixed(2)} ms verify
          </span>

          {/* Collapsible Verifier Summary visible on mobile/tablet (<= 1120px) */}
          <button
            type="button"
            className={`mobile-verifier-toggle ${
              isSlashed
                ? 'mobile-verifier-toggle--fail'
                : 'mobile-verifier-toggle--pass'
            }`}
            aria-expanded={mobileVerifierOpen}
            aria-controls="mobile-verifier-drawer"
            onClick={() => setMobileVerifierOpen((v) => !v)}
          >
            {isSlashed ? <ShieldAlert size={12} /> : <ShieldCheck size={12} />}
            <span>
              {activeVerification.passedInvariantCount}/{activeVerification.totalInvariantCount}{' '}
              {isSlashed ? 'REJECTED' : 'PASS'} · {activeVerification.verifyTimeMs.toFixed(2)} ms
            </span>
            {mobileVerifierOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>
        </div>

        {mobileVerifierOpen && (
          <div
            id="mobile-verifier-drawer"
            className={`mobile-verifier-sheet ${
              isSlashed ? 'mobile-verifier-sheet--fail' : 'mobile-verifier-sheet--pass'
            }`}
          >
            <div className="invariant-grid">
              {activeVerification.invariants.map((inv) => (
                <div
                  key={inv.key}
                  className={`inv-chip ${inv.passed ? 'inv-chip--pass' : 'inv-chip--fail'}`}
                  title={inv.detail}
                >
                  {inv.passed ? <CheckCircle2 size={11} /> : <XCircle size={11} />}
                  <span>{inv.label}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {activeMiner === 'cheater' && (
          <div
            className="attack-switcher"
            role="group"
            aria-label="Local invalid adversarial cases"
          >
            {ATTACK_ORDER.map((aid) => {
              const atk = scenario.attacks[aid];
              return (
                <button
                  key={aid}
                  type="button"
                  className="attack-pill"
                  aria-pressed={activeAttack === aid}
                  onClick={() => {
                    setActiveAttack(aid);
                    setSelectedBox(null);
                  }}
                >
                  {atk.shortLabel}
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* ---------------- Floating Right CAD Inspection Controls ---------------- */}
      <aside className="cad-rail" aria-label="3D container inspection controls">
        <div className="cad-panel">
          <button
            type="button"
            className="cad-toggle"
            aria-pressed={xrayMode}
            onClick={() => setXrayMode((v) => !v)}
          >
            <span className="cad-toggle__left">
              <Eye size={14} aria-hidden="true" />
              <span>X-Ray / Support-DAG</span>
            </span>
            <span className="cad-toggle__state">{xrayMode ? 'ON' : 'OFF'}</span>
          </button>

          <div className="slider-block">
            <label className="slider-header" htmlFor="explode-slider">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <Layers size={13} aria-hidden="true" />
                Explode Layers
              </span>
              <span className="mono">{Math.round(explodeAmount * 100)}%</span>
            </label>
            <input
              id="explode-slider"
              className="slider-input"
              type="range"
              min={0}
              max={100}
              value={Math.round(explodeAmount * 100)}
              onChange={(e) => setExplodeAmount(Number(e.target.value) / 100)}
            />
          </div>

          <div className="cam-grid" role="group" aria-label="Camera views">
            {(['iso', 'side', 'top', 'dock'] as CameraPreset[]).map((preset) => (
              <button
                key={preset}
                type="button"
                className="cam-btn"
                aria-pressed={cameraPreset === preset}
                onClick={() => handleCameraPreset(preset)}
              >
                {preset.toUpperCase()}
              </button>
            ))}
          </div>
        </div>

        {inspectedBox && (
          <div className="box-inspector" role="status" aria-live="polite">
            <div className="box-inspector__head">
              <span className="box-inspector__sku">
                {inspectedBox.id} · {inspectedBox.itemClass.toUpperCase()}
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <span className="mono box-inspector__wt-tag">
                  {inspectedBox.stranded ? 'ON DOCK' : `${inspectedBox.weightKg} kg`}
                </span>
                {selectedBox && (
                  <button
                    type="button"
                    className="inspector-close"
                    aria-label="Close crate inspector"
                    onClick={() => setSelectedBox(null)}
                  >
                    <X size={12} />
                  </button>
                )}
              </span>
            </div>
            <div className="box-inspector__name">{inspectedBox.label}</div>
            <div className="box-inspector__grid">
              <span>WT {inspectedBox.weightKg} kg</span>
              <span>ROT {inspectedBox.uprightOnly ? 'Upright' : '6-Way'}</span>
              <span>
                DIM {inspectedBox.lx}×{inspectedBox.lz}×{inspectedBox.ly}
              </span>
              <span>
                SUPP{' '}
                {inspectedBox.stranded
                  ? 'DOCK'
                  : `${Math.round(
                      (activeVerification.supportRatioByBox[inspectedBox.id] ?? 1) * 100,
                    )}%`}
              </span>
              <span>
                {inspectedBox.stranded
                  ? 'LOAD Uncomputed (Dock)'
                  : `LOAD ${formatLoadKg(activeVerification.loadAboveKg[inspectedBox.id] ?? 0)}/${inspectedBox.maxLoadKg} kg`}
              </span>
              <span>
                {inspectedBox.stranded && inspectedBox.truck2PosMm
                  ? `T2 POS ${inspectedBox.truck2PosMm[0]},${inspectedBox.truck2PosMm[1]},${inspectedBox.truck2PosMm[2]}`
                  : `POS ${inspectedBox.x},${inspectedBox.z},${inspectedBox.y}`}
              </span>
            </div>
          </div>
        )}
      </aside>

      {/* ---------------- Bottom Floating Arena Command Deck ---------------- */}
      <footer className="bottom-dock">
        <div className="dock-inner">
          {/* Single Primary Accent CTA */}
          <button
            type="button"
            className="dispatch-cta"
            disabled={isRacing}
            onClick={handleReplaySolutions}
          >
            <span className="dispatch-cta__row">
              {activeMiner === 'beam_lns' && hasDispatchedOnce && !isRacing ? (
                <>
                  <RotateCcw size={16} strokeWidth={2.4} aria-hidden="true" />
                  <span>Reset to Baseline</span>
                </>
              ) : (
                <>
                  <Play size={16} fill="currentColor" aria-hidden="true" />
                  <span>
                    {isRacing ? 'Replaying 4 Solutions…' : 'Replay 4 Local Solutions'}
                  </span>
                </>
              )}
            </span>
            <span className="dispatch-cta__sub">
              {isRacing
                ? '1.6S REPLAY TIMER · RECORDED SOLVES'
                : activeMiner === 'beam_lns' && hasDispatchedOnce
                  ? 'REPLAY 2 → 1 TRUCK CONSOLIDATION'
                  : `LOCAL REPLAY · ${DEFAULT_DATASET.benchmark.medianMs.toFixed(2)} MS MEDIAN VERIFY`}
            </span>
          </button>

          {/* 4-Solution Direct Comparison Strip */}
          <div className="miner-strip" role="group" aria-label="Local replay solutions">
            {MINER_ORDER.map((mid) => {
              const sub = scenario.miners[mid];
              const ver = verifications[mid];
              const isSelected = activeMiner === mid;
              const isWinner = mid === 'beam_lns' && ver.passed;
              const isCheater = mid === 'cheater' || !ver.passed;
              const progress = raceProgress[mid];

              return (
                <button
                  key={mid}
                  type="button"
                  disabled={isRacing}
                  className={`miner-btn ${
                    isWinner
                      ? 'miner-btn--winner'
                      : isCheater
                        ? 'miner-btn--cheater'
                        : ''
                  }`}
                  aria-pressed={isSelected}
                  onClick={() => handleSelectMiner(mid)}
                >
                  <div className="miner-btn__top">
                    <span className="miner-btn__name">{sub.name}</span>
                    {isWinner ? (
                      <span className="miner-tag miner-tag--winner">LOCAL #1</span>
                    ) : isCheater ? (
                      <span className="miner-tag miner-tag--slashed">REJECTED</span>
                    ) : (
                      <span className="miner-tag miner-tag--uid">UID {sub.localUid}</span>
                    )}
                  </div>

                  <div className="miner-btn__metrics">
                    <span
                      className={`miner-btn__fill ${
                        isWinner
                          ? 'miner-btn__fill--winner'
                          : isCheater
                            ? 'miner-btn__fill--slashed'
                            : ''
                      }`}
                    >
                      {isCheater ? 'Disqualified' : `${(ver.fillRatio * 100).toFixed(2)}%`}
                    </span>
                    <span
                      className={`miner-btn__score ${
                        isCheater
                          ? 'miner-btn__score--slashed'
                          : isWinner
                            ? 'miner-btn__score--winner'
                            : ''
                      }`}
                    >
                      {isCheater
                        ? '0.000 Reward'
                        : ver.yumaWeight > 0
                          ? `Local ${(ver.yumaWeight * 100).toFixed(1)}%`
                          : 'Baseline 0.0%'}
                    </span>
                  </div>

                  <div className="miner-btn__sub">
                    {isCheater
                      ? activeAttackData.summary
                      : ver.strandedCount === 0
                        ? `1 truck · ${baselineStranded}→0 stranded · ${sub.solveTimeMs} ms solve`
                        : `2 trucks · ${ver.strandedCount} stranded · ${sub.solveTimeMs} ms solve`}
                  </div>

                  {isRacing && progress > 0 && progress < 100 && (
                    <span
                      className="miner-btn__progress"
                      style={{ width: `${progress}%` }}
                    />
                  )}
                </button>
              );
            })}
          </div>

          {/* 6-Invariant Micro-Verifier Seal */}
          <div
            className={`verifier-panel ${
              isSlashed ? 'verifier-panel--slashed' : 'verifier-panel--passed'
            }`}
          >
            <div className="verifier-head">
              <span
                className={`verifier-head__seal ${
                  isSlashed ? 'verifier-head__seal--fail' : 'verifier-head__seal--pass'
                }`}
              >
                {isSlashed ? (
                  <ShieldAlert size={14} aria-hidden="true" />
                ) : (
                  <ShieldCheck size={14} aria-hidden="true" />
                )}
                <span>
                  {isSlashed
                    ? `REJECTED (${activeVerification.passedInvariantCount}/${activeVerification.totalInvariantCount}) · 0.000`
                    : `${activeVerification.passedInvariantCount}/${activeVerification.totalInvariantCount} INVARIANTS PASS`}
                </span>
              </span>
              <span className="verifier-head__ms">
                {activeVerification.verifyTimeMs.toFixed(2)} ms
              </span>
            </div>

            <div className="invariant-grid">
              {activeVerification.invariants.map((inv) => (
                <div
                  key={inv.key}
                  className={`inv-chip ${inv.passed ? 'inv-chip--pass' : 'inv-chip--fail'}`}
                  title={inv.detail}
                >
                  {inv.passed ? (
                    <CheckCircle2 size={11} aria-hidden="true" />
                  ) : (
                    <XCircle size={11} aria-hidden="true" />
                  )}
                  <span>{inv.label}</span>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="scope-line">
          <span className="scope-line__left">
            <span>
              {scenario.container.name} ({scenario.container.lengthMm.toLocaleString()} ×{' '}
              {scenario.container.widthMm.toLocaleString()} ×{' '}
              {scenario.container.heightMm.toLocaleString()} mm)
            </span>
            <span className="legend-item">
              <span className="legend-swatch" style={{ background: '#495468' }} />
              Heavy
            </span>
            <span className="legend-item">
              <span className="legend-swatch" style={{ background: '#9e7d54' }} />
              Standard
            </span>
            <span className="legend-item">
              <span className="legend-swatch" style={{ background: '#386e92' }} />
              Fragile
            </span>
            <span className="legend-item">
              <span className="legend-swatch" style={{ background: '#2a8283' }} />
              Insulated
            </span>
          </span>
          <span className="scope-line__right">
            <span>
              Local Replay · Seed{' '}
              {DEFAULT_DATASET.chain.seedBlockHeight
                ? `#${DEFAULT_DATASET.chain.seedBlockHeight}`
                : shortHash(scenario.blockHash, 6, 4)}{' '}
              · Drag to Orbit · Click Crate
            </span>
            <button
              type="button"
              className="scope-proof-link"
              onClick={() => setProofOpen(true)}
            >
              <FileCheck2 size={11} aria-hidden="true" />
              <span>Local Replay Proof</span>
            </button>
          </span>
        </div>
      </footer>

      {/* ---------------- Local Replay & Commit-Reveal Proof Dialog ---------------- */}
      <EpochProofDrawer
        open={proofOpen}
        onClose={() => setProofOpen(false)}
        scenario={scenario}
        chain={DEFAULT_DATASET.chain}
        benchmark={DEFAULT_DATASET.benchmark}
        finney={finney}
        activeAttack={activeAttack}
        onInspectAttack={handleInspectAttackFromDrawer}
      />
    </div>
  );
};
