import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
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
import { formatCrushRatio, formatLoadKg, verifyPacking } from './engine/verifier';
import { fetchFinneyHead, FinneyLiveState, shortHash } from './engine/finneyRpc';
import { CameraPreset, ContainerArena3D } from './components/ContainerArena3D';
import { CompanionCard, CompanionMode } from './components/CompanionCard';
import { EpochProofDrawer } from './components/EpochProofDrawer';

const DISPLAY_MINER_ORDER: MinerId[] = [
  'beam_lns',
  'sa_ep',
  'baseline_ffd',
  'cheater',
];

const CAMERA_LABELS: Array<{ id: CameraPreset; label: string }> = [
  { id: 'iso', label: 'ISO' },
  { id: 'side', label: 'Side' },
  { id: 'top', label: 'Top' },
  { id: 'dock', label: 'Dock' },
];

export const App: React.FC = () => {
  const [scenarioId, setScenarioId] = useState<ScenarioId>('freight_40ft');
  const [activeMiner, setActiveMiner] = useState<MinerId>('beam_lns');
  const [activeAttack, setActiveAttack] = useState<AttackId>('crush_fragile');
  const [xrayMode, setXrayMode] = useState<boolean>(false);
  const [explodeAmount, setExplodeAmount] = useState<number>(0);
  const [explodeOpen, setExplodeOpen] = useState<boolean>(false);
  const [cameraPreset, setCameraPreset] = useState<CameraPreset>('iso');
  const [cameraResetNonce, setCameraResetNonce] = useState<number>(0);
  const [selectedBox, setSelectedBox] = useState<PlacedBox | null>(null);
  const [hoveredBox, setHoveredBox] = useState<PlacedBox | null>(null);
  const [proofOpen, setProofOpen] = useState<boolean>(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState<boolean>(false);
  const [companionOverride, setCompanionOverride] = useState<CompanionMode | null>(null);

  // Live Bittensor test.finney JSON-RPC head pulse (honest: never fabricated)
  const [finney, setFinney] = useState<FinneyLiveState>({
    status: 'connecting',
    blockNumber: null,
    parentHash: null,
    snapshotBlockHash: DEFAULT_DATASET.chain.blockHash,
    endpoint: DEFAULT_DATASET.chain.endpoint,
    lastUpdatedIso: null,
  });

  // Animated 4-miner local replay
  const [isRacing, setIsRacing] = useState<boolean>(false);
  const [raceProgress, setRaceProgress] = useState<Record<MinerId, number>>({
    baseline_ffd: 100,
    sa_ep: 100,
    beam_lns: 100,
    cheater: 100,
  });
  const raceTimersRef = useRef<number[]>([]);

  const scenario = DEFAULT_DATASET.scenarios[scenarioId];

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
  const baselineVerification = verifications.baseline_ffd;

  // In Cheater mode, surface the offending crate telemetry automatically unless user clicked another crate
  const autoOffendingBox = useMemo(() => {
    if (activeMiner !== 'cheater' || activeVerification.offendingBoxIds.length === 0) {
      return null;
    }
    const targetId = activeVerification.offendingBoxIds[0];
    return activePlacements.find((b) => b.id === targetId) ?? null;
  }, [activeMiner, activeVerification.offendingBoxIds, activePlacements]);

  const inspectedBox = selectedBox ?? hoveredBox ?? autoOffendingBox;
  const isManualBoxPin = Boolean(selectedBox);

  // Bottom-left companion card automatically shows CoG reticle in Cheater/X-Ray mode and Baseline PiP otherwise
  const effectiveCompanionMode: CompanionMode =
    companionOverride ?? (activeMiner === 'cheater' || xrayMode ? 'cog' : 'baseline');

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
    setActiveMiner('beam_lns');
    setSelectedBox(null);
    setHoveredBox(null);
    setExplodeAmount(0);
    setExplodeOpen(false);
    setCompanionOverride(null);
    setRaceProgress({ baseline_ffd: 100, sa_ep: 100, beam_lns: 100, cheater: 100 });
  };

  const handleSelectMiner = (mid: MinerId) => {
    if (isRacing) return;
    setActiveMiner(mid);
    setSelectedBox(null);
    setHoveredBox(null);
    setCompanionOverride(null);
  };

  const handleInspectAttackFromDrawer = (aid: AttackId) => {
    clearRaceTimers();
    setIsRacing(false);
    setActiveAttack(aid);
    setActiveMiner('cheater');
    setSelectedBox(null);
    setCompanionOverride(null);
    setProofOpen(false);
  };

  const handleReplaySolutions = () => {
    clearRaceTimers();
    setIsRacing(true);
    setSelectedBox(null);
    setHoveredBox(null);
    setCompanionOverride(null);
    setActiveMiner('baseline_ffd');
    setRaceProgress({ baseline_ffd: 100, sa_ep: 28, beam_lns: 18, cheater: 45 });

    const schedule = (ms: number, fn: () => void) => {
      const id = window.setTimeout(fn, ms);
      raceTimersRef.current.push(id);
    };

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
    });
  };

  const handleCameraPreset = (preset: CameraPreset) => {
    setCameraPreset(preset);
    setCameraResetNonce((n) => n + 1);
  };

  const handleJumpBaseline = () => {
    if (isRacing) return;
    const nextMiner = activeMiner === 'baseline_ffd' ? 'beam_lns' : 'baseline_ffd';
    setActiveMiner(nextMiner);
    setSelectedBox(null);
    setHoveredBox(null);
  };

  const isSlashed = !activeVerification.passed;
  const isOneTruck = !isSlashed && activeVerification.trucksRequired === 1;
  const failedInvariants = activeVerification.invariants.filter((inv) => !inv.passed);

  const finneyLabel =
    finney.status === 'live' && finney.blockNumber
      ? `${DEFAULT_DATASET.chain.source} #${finney.blockNumber.toLocaleString()}`
      : finney.status === 'connecting'
        ? `${DEFAULT_DATASET.chain.source} connecting…`
        : 'Offline snapshot';

  const finneyDotClass =
    finney.status === 'live'
      ? 'rpc-dot--live'
      : finney.status === 'connecting'
        ? 'rpc-dot--connecting'
        : 'rpc-dot--offline';

  const finneyTitle =
    finney.status === 'live' && finney.blockNumber
      ? `Live ${DEFAULT_DATASET.chain.source} head #${finney.blockNumber.toLocaleString()} (RPC head only). Click for Verification Proof.`
      : finney.status === 'connecting'
        ? `Connecting to ${DEFAULT_DATASET.chain.source} RPC… Click for Verification Proof.`
        : `Offline local replay snapshot (${shortHash(DEFAULT_DATASET.chain.blockHash, 8, 6)}). Click for Verification Proof.`;

  // Telemetry metrics for the inspected crate (including crush load ratio bar)
  const inspectedLoadKg =
    inspectedBox && !inspectedBox.stranded
      ? (activeVerification.loadAboveKg[inspectedBox.id] ?? 0)
      : 0;
  const inspectedSupportPct =
    inspectedBox && !inspectedBox.stranded
      ? Math.round((activeVerification.supportRatioByBox[inspectedBox.id] ?? 1) * 100)
      : null;
  const inspectedOverloaded =
    Boolean(inspectedBox) &&
    !inspectedBox!.stranded &&
    inspectedLoadKg > inspectedBox!.maxLoadKg;
  const inspectedLoadRatio =
    inspectedBox && !inspectedBox.stranded
      ? inspectedBox.maxLoadKg > 0
        ? Math.min(1, inspectedLoadKg / inspectedBox.maxLoadKg)
        : inspectedLoadKg > 0
          ? 1
          : 0
      : 0;
  const activeCrushRecord =
    inspectedBox
      ? activeVerification.crushes.find((c) => c.crushedBoxId === inspectedBox.id)
      : undefined;

  return (
    <div className="app-shell">
      {/* Island 1: Floating Top Studio Bar */}
      <header className="top-bar">
        <div className="top-bar__left">
          <h1 className="brand-mark">
            <Box size={16} strokeWidth={2.1} aria-hidden="true" />
            <span>PackTensor</span>
          </h1>

          <div className="scenario-track" role="group" aria-label="Freight manifest scenarios">
            {SCENARIO_ORDER.map((id) => (
              <button
                key={id}
                type="button"
                className="scenario-tab"
                aria-pressed={scenarioId === id}
                onClick={() => handleScenarioChange(id)}
              >
                {DEFAULT_DATASET.scenarios[id].shortLabel}
              </button>
            ))}
          </div>
        </div>

        <div className="top-bar__right">
          <button
            type="button"
            className="rpc-proof-btn"
            aria-expanded={proofOpen}
            title={finneyTitle}
            onClick={() => setProofOpen(true)}
          >
            <span className={`rpc-dot ${finneyDotClass}`} aria-hidden="true" />
            <span className="rpc-proof-btn__text mono">{finneyLabel}</span>
          </button>

          <button
            type="button"
            className="primary-cta"
            disabled={isRacing}
            onClick={handleReplaySolutions}
          >
            {isRacing ? 'Replaying 4 Miners…' : 'Replay 4 Miners'}
          </button>
        </div>
      </header>

      {/* Full-Viewport #f5f5f7 Studio 3D Stage */}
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
          proofOpen={proofOpen}
          selectedBoxId={selectedBox?.id ?? null}
          onSelectBox={setSelectedBox}
          onHoverBox={setHoveredBox}
        />
      </main>

      {/* Island 2: Top-Right Compact Floating Inspector Card */}
      <section className="inspector-card" aria-label="Solver summary and physics verification">
        <div className="inspector-card__header">
          <div className="inspector-card__headline-row">
            <h2 className="inspector-card__headline">
              {isSlashed
                ? 'Disqualified'
                : isOneTruck
                  ? '2 Trucks → 1 Truck'
                  : '2 Trucks Required'}
            </h2>
            {isSlashed && <span className="verdict-pill verdict-pill--fail">Fail</span>}
            {!isSlashed && isOneTruck && (
              <span className="verdict-pill verdict-pill--pass">Verified</span>
            )}
          </div>
          <div className="inspector-card__sub">
            {isSlashed ? (
              <span className="mono inspector-card__sub-danger">
                0.000 Reward ({activeVerification.verifyTimeMs.toFixed(2)} ms verify)
              </span>
            ) : (
              <>
                <span>{scenario.container.name}</span>
                <span className="mono">
                  {scenario.container.lengthMm.toLocaleString()} ×{' '}
                  {scenario.container.widthMm.toLocaleString()} ×{' '}
                  {scenario.container.heightMm.toLocaleString()} mm
                </span>
                <span className="mono">
                  {activeVerification.packedCount}/{scenario.manifestCount}
                </span>
              </>
            )}
          </div>
        </div>

        {/* Clean 4-Row Clickable Solver Selector */}
        <div className="miner-list" role="group" aria-label="Local replay solvers">
          {DISPLAY_MINER_ORDER.map((mid) => {
            const sub = scenario.miners[mid];
            const ver = verifications[mid];
            const isSelected = activeMiner === mid;
            const isWinner = mid === 'beam_lns' && ver.passed;
            const isCheater = mid === 'cheater' || !ver.passed;
            const progress = raceProgress[mid];
            const displayName = mid === 'sa_ep' ? 'SA + EP' : sub.name;

            return (
              <button
                key={mid}
                type="button"
                disabled={isRacing}
                className="miner-btn"
                aria-pressed={isSelected}
                onClick={() => handleSelectMiner(mid)}
              >
                <span className="miner-btn__name">{displayName}</span>
                <span
                  className={`miner-btn__metrics mono ${
                    isWinner
                      ? 'miner-btn__metrics--emerald'
                      : isCheater
                        ? 'miner-btn__metrics--crimson'
                        : ''
                  }`}
                >
                  {isCheater ? (
                    <span>Disqualified 0.000</span>
                  ) : isWinner ? (
                    <>
                      <span>{(ver.fillRatio * 100).toFixed(2)}%</span>
                      <span>1 Truck</span>
                      <span>{(ver.yumaWeight * 100).toFixed(1)}%</span>
                    </>
                  ) : (
                    <>
                      <span>{(ver.fillRatio * 100).toFixed(2)}%</span>
                      <span>
                        {ver.strandedCount > 0 ? `${ver.strandedCount} Stranded` : '1 Truck'}
                      </span>
                    </>
                  )}
                </span>
                {isRacing && progress > 0 && progress < 100 && (
                  <span
                    className="miner-btn__progress"
                    style={{ transform: `scaleX(${progress / 100})` }}
                  />
                )}
              </button>
            );
          })}
        </div>

        {/* Adversarial Attack-Vector Switcher (visible when Cheater is active) */}
        {activeMiner === 'cheater' && (
          <div className="inspector-section">
            <div className="attack-switcher" role="group" aria-label="Adversarial attack vectors">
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
            <p className="attack-summary">{activeAttackData.summary}</p>
          </div>
        )}

        {/* Crate Telemetry + Load Ratio Bar (on click/hover or auto-selected offending crate) */}
        {inspectedBox && (
          <div className="box-inspector" role="status" aria-live="polite">
            <div className="box-inspector__head">
              <div className="box-inspector__id-group">
                <strong className="box-inspector__sku mono">{inspectedBox.id}</strong>
                <span className="box-inspector__label">{inspectedBox.label}</span>
              </div>
              {isManualBoxPin && (
                <button
                  type="button"
                  className="inspector-close"
                  aria-label="Close crate inspector"
                  onClick={() => {
                    setSelectedBox(null);
                    setHoveredBox(null);
                  }}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              )}
            </div>

            <div className="box-inspector__meta mono">
              <span>
                {inspectedBox.lx}×{inspectedBox.lz}×{inspectedBox.ly} mm
              </span>
              <span>{inspectedBox.weightKg} kg</span>
              <span>{inspectedBox.uprightOnly ? 'Upright' : '6-Way'}</span>
            </div>

            <div className="box-inspector__load-row mono">
              <span>
                {inspectedBox.stranded
                  ? 'Staging Dock'
                  : `${formatLoadKg(inspectedLoadKg)} / ${inspectedBox.maxLoadKg} kg max`}
                {activeCrushRecord ? ` (${formatCrushRatio(activeCrushRecord.crushRatio)})` : ''}
              </span>
              <span>
                {inspectedBox.stranded ? 'Dock' : `${inspectedSupportPct ?? 100}% Support`}
              </span>
            </div>

            {!inspectedBox.stranded && (
              <div className="load-bar-track" aria-hidden="true">
                <div
                  className={`load-bar-fill ${
                    inspectedOverloaded ? 'load-bar-fill--danger' : 'load-bar-fill--safe'
                  }`}
                  style={{ transform: `scaleX(${Math.max(0.04, inspectedLoadRatio)})` }}
                />
              </div>
            )}

            <div className="box-inspector__pos mono">
              {inspectedBox.stranded && inspectedBox.truck2PosMm
                ? `T2 POS ${inspectedBox.truck2PosMm[0]}, ${inspectedBox.truck2PosMm[1]}, ${inspectedBox.truck2PosMm[2]} mm`
                : `POS ${inspectedBox.x}, ${inspectedBox.z}, ${inspectedBox.y} mm`}
            </div>
          </div>
        )}

        {/* Expandable 6/6 Physics Invariants Disclosure */}
        <div className="inspector-footer">
          <button
            type="button"
            className="diagnostics-toggle"
            aria-expanded={diagnosticsOpen}
            aria-controls="verifier-diagnostics-tray"
            onClick={() => setDiagnosticsOpen((v) => !v)}
          >
            <span
              className={`diagnostics-toggle__label ${
                isSlashed ? 'diagnostics-toggle__label--fail' : 'diagnostics-toggle__label--pass'
              }`}
            >
              {isSlashed
                ? `${activeVerification.passedInvariantCount} Pass, ${failedInvariants.length} ${failedInvariants[0]?.label ?? 'Fail'}`
                : `${activeVerification.passedInvariantCount}/${activeVerification.totalInvariantCount} Invariants Pass`}
            </span>
            <span className="diagnostics-toggle__right">
              <span className="mono">{activeVerification.verifyTimeMs.toFixed(2)} ms</span>
              {diagnosticsOpen ? (
                <ChevronUp size={14} aria-hidden="true" />
              ) : (
                <ChevronDown size={14} aria-hidden="true" />
              )}
            </span>
          </button>

          {diagnosticsOpen && (
            <div id="verifier-diagnostics-tray" className="diagnostics-tray">
              <div className="invariant-grid">
                {activeVerification.invariants.map((inv) => (
                  <div
                    key={inv.key}
                    className={`inv-row ${inv.passed ? 'inv-row--pass' : 'inv-row--fail'}`}
                    title={inv.detail}
                  >
                    {inv.passed ? (
                      <CheckCircle2 size={13} aria-hidden="true" />
                    ) : (
                      <XCircle size={13} aria-hidden="true" />
                    )}
                    <span>{inv.label}</span>
                  </div>
                ))}
              </div>

              <div className="cargo-legend" aria-label="Cargo material classes">
                <span className="legend-item">
                  <span className="legend-swatch legend-swatch--heavy" aria-hidden="true" />
                  Heavy
                </span>
                <span className="legend-item">
                  <span className="legend-swatch legend-swatch--standard" aria-hidden="true" />
                  Wood
                </span>
                <span className="legend-item">
                  <span className="legend-swatch legend-swatch--fragile" aria-hidden="true" />
                  Fragile
                </span>
                <span className="legend-item">
                  <span className="legend-swatch legend-swatch--insulated" aria-hidden="true" />
                  Pharma
                </span>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Island 3: Bottom-Left Floating Companion Card (Baseline FFD PiP <-> 2D CoG Reticle) */}
      <CompanionCard
        mode={effectiveCompanionMode}
        onModeChange={(next) => setCompanionOverride(next)}
        container={scenario.container}
        activeMiner={activeMiner}
        activeVerification={activeVerification}
        baselineVerification={baselineVerification}
        isRacing={isRacing}
        onJumpBaseline={handleJumpBaseline}
      />

      {/* Island 4: Bottom-Center Floating Shapr3D Pill Toolbar */}
      <footer className="cad-toolbar-wrap" aria-label="3D camera and inspection controls">
        {explodeOpen && (
          <div className="explode-popover">
            <label className="explode-popover__label" htmlFor="explode-slider">
              <span>Explode Layers</span>
              <span className="mono">{Math.round(explodeAmount * 100)}%</span>
            </label>
            <input
              id="explode-slider"
              className="explode-slider"
              type="range"
              min={0}
              max={100}
              value={Math.round(explodeAmount * 100)}
              onChange={(e) => setExplodeAmount(Number(e.target.value) / 100)}
            />
          </div>
        )}

        <div className="cad-toolbar">
          <div className="cad-group" role="group" aria-label="Camera views">
            {CAMERA_LABELS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="cad-pill-btn"
                aria-pressed={cameraPreset === preset.id}
                onClick={() => handleCameraPreset(preset.id)}
              >
                {preset.label}
              </button>
            ))}
          </div>

          <span className="cad-divider" aria-hidden="true" />

          <div className="cad-group" role="group" aria-label="Inspection overlays">
            <button
              type="button"
              className="cad-pill-btn cad-pill-btn--toggle"
              aria-pressed={xrayMode}
              onClick={() => {
                setXrayMode((v) => !v);
                setCompanionOverride(null);
              }}
            >
              X-Ray
            </button>
            <button
              type="button"
              className="cad-pill-btn cad-pill-btn--toggle"
              aria-expanded={explodeOpen}
              aria-pressed={explodeOpen || explodeAmount > 0}
              onClick={() => setExplodeOpen((v) => !v)}
            >
              Explode{explodeAmount > 0 ? ` ${Math.round(explodeAmount * 100)}%` : ''}
            </button>
          </div>
        </div>
      </footer>

      {/* Native <dialog> Verification Proof & Sybil-Invariance Sheet */}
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
