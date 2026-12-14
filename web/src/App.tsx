import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Layers,
  Pause,
  Play,
  X,
  XCircle,
} from 'lucide-react';
import {
  DEFAULT_DATASET,
  MINER_ORDER,
  SCENARIO_ORDER,
} from './data/scenarios';
import {
  AttackId,
  BlockingDirection,
  CabType,
  FuelPct,
  GradeComparisonEntry,
  GradeProfileId,
  MinerId,
  PlacedBox,
  ScenarioId,
  SuspensionType,
  VehicleDynamicsReport,
} from './data/schema';
import {
  evaluateGradeProfiles,
  formatCrushRatio,
  formatLoadKg,
  formatMaterialLabel,
  verifyPacking,
  verifyRawLayout,
} from './engine/verifier';
import { evaluateDriveCycle, SUSPENSION_SPECTRA } from './engine/vehicleDynamics';
import { fetchFinneyHead, FinneyLiveState, shortHash } from './engine/finneyRpc';
import {
  CameraPreset,
  ContainerArena3D,
  DriveManeuverId,
  DriveSimConfig,
} from './components/ContainerArena3D';
import { CompanionCard, CompanionMode } from './components/CompanionCard';
import { EpochProofDrawer } from './components/EpochProofDrawer';
import { ErpPlanDrawer } from './components/ErpPlanDrawer';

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

const BLOCKING_DIRS: BlockingDirection[] = ['-x', '+x', '-y', '+y'];

const DRIVE_MANEUVERS: Array<{ id: DriveManeuverId; label: string }> = [
  { id: 'cruise', label: 'Cruise' },
  { id: 'uphill', label: 'Uphill +6%' },
  { id: 'brake_downhill', label: 'Brake -7%' },
  { id: 'corner_wind', label: 'Corner 0.5g' },
  { id: 'rough_road', label: 'Rough Road' },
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
  const [erpPlanOpen, setErpPlanOpen] = useState<boolean>(false);
  const [loadingStepLimit, setLoadingStepLimit] = useState<number | null>(null);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState<boolean>(false);
  const [companionOverride, setCompanionOverride] = useState<CompanionMode | null>(null);

  // Lifted Vehicle & Physics + Interactive 3D Drive Sim state (calm static CAD on cold load)
  const [cabType, setCabType] = useState<CabType>('day_cab');
  const [fuelPct, setFuelPct] = useState<FuelPct>(100);
  const [suspensionType, setSuspensionType] = useState<SuspensionType>('air_ride');
  const [gradeProfile, setGradeProfile] = useState<GradeProfileId>('flat_interstate');
  const [driveSimActive, setDriveSimActive] = useState<boolean>(false);
  const [driveSimPlaying, setDriveSimPlaying] = useState<boolean>(true);
  const [driveManeuver, setDriveManeuver] = useState<DriveManeuverId>('cruise');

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
  const resolvedAttack: AttackId = scenario.attacks[activeAttack]
    ? activeAttack
    : 'crush_fragile';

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

  // Exact Python-parity 9-law live verification of all 4 local solutions against raw manifest
  const verifications = useMemo(() => {
    const out = {} as Record<MinerId, ReturnType<typeof verifyPacking>>;
    for (const mid of MINER_ORDER) {
      if (mid === 'cheater') {
        const atk = scenario.attacks[resolvedAttack] ?? scenario.attacks.crush_fragile!;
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
  }, [scenario, resolvedAttack]);

  const activeAttackData = scenario.attacks[resolvedAttack] ?? scenario.attacks.crush_fragile!;
  const activeVerification = verifications[activeMiner];
  const baselineVerification = verifications.baseline_ffd;

  // Shared SSOT Vehicle Dynamics & Corridor Grade physics (drives both 3D scene & Vehicle sheet)
  const effectiveVehicleMinerId: MinerId = activeMiner === 'cheater' ? 'beam_lns' : activeMiner;
  const activeVehicleSubmission = scenario.miners[effectiveVehicleMinerId];

  const vehicleReport: VehicleDynamicsReport | null = useMemo(() => {
    const ssotVd = activeVehicleSubmission.vehicleDynamics ?? scenario.vehicleDynamics;
    if (
      cabType === 'day_cab' &&
      suspensionType === (scenario.manifest.suspension ?? 'air_ride') &&
      ssotVd
    ) {
      return ssotVd;
    }
    const rawRes = verifyRawLayout(scenario.manifest, activeVehicleSubmission.rawLayout);
    if (!rawRes.valid && !rawRes.vehicle_dynamics) {
      return ssotVd;
    }
    return evaluateDriveCycle(
      scenario.manifest,
      activeVehicleSubmission.rawLayout,
      rawRes,
      suspensionType,
      cabType,
    );
  }, [activeVehicleSubmission, scenario, cabType, suspensionType]);

  const activeFuelState = vehicleReport
    ? fuelPct === 100
      ? vehicleReport.fuel_states.departure
      : vehicleReport.fuel_states.arrival
    : null;

  const gradeProfilesMap: Record<GradeProfileId, GradeComparisonEntry> = useMemo(() => {
    if (effectiveVehicleMinerId === 'beam_lns' && scenario.gradeProfiles) {
      return scenario.gradeProfiles;
    }
    return evaluateGradeProfiles(scenario.manifest, activeVehicleSubmission.rawLayout);
  }, [effectiveVehicleMinerId, scenario, activeVehicleSubmission.rawLayout]);

  const activeGrade = gradeProfilesMap[gradeProfile];
  const activeSuspensionReport =
    vehicleReport?.suspensions[suspensionType] ?? SUSPENSION_SPECTRA[suspensionType];

  const driveSimConfig: DriveSimConfig = useMemo(() => {
    const brakeGradeEntry =
      driveSimActive && driveManeuver === 'brake_downhill' && gradeProfile === 'flat_interstate'
        ? gradeProfilesMap.i70_eisenhower
        : activeGrade;
    const suspProfile = vehicleReport?.suspensions[suspensionType];
    const cw = activeFuelState?.crosswind ?? vehicleReport?.crosswind;
    const brakeState = vehicleReport?.drive_cycle.emergency_brake_08g;
    return {
      active: driveSimActive,
      playing: driveSimPlaying,
      maneuver: driveManeuver,
      suspension: suspensionType,
      gradeProfile,
      gradePct:
        driveSimActive && driveManeuver === 'brake_downhill'
          ? brakeGradeEntry.grade_pct
          : activeGrade.grade_pct,
      brakingG: brakeGradeEntry.braking_g,
      gradeOffendingBoxIds: brakeGradeEntry.offending_box_ids,
      rollAngleDeg05g: suspProfile?.roll_angle_deg_05g ?? 2.4,
      srtG: cw?.SRT_g ?? 0.37,
      srtStillG: cw?.SRT_still_g ?? 0.49,
      grmsSprung: activeSuspensionReport.grms_sprung,
      suspensionFnHz: activeSuspensionReport.f_n_hz,
      kDynVertical: activeSuspensionReport.k_dyn_vertical,
      pitchTransferKg: brakeState?.pitch_transfer_kg ?? 3200,
      gvwKg: activeFuelState?.axles.gvw_kg ?? 31213,
    };
  }, [
    driveSimActive,
    driveSimPlaying,
    driveManeuver,
    suspensionType,
    gradeProfile,
    gradeProfilesMap,
    activeGrade,
    vehicleReport,
    activeFuelState,
    activeSuspensionReport,
  ]);

  const handleToggleDriveSim = () => {
    setDriveSimActive((prev) => {
      const next = !prev;
      if (next) {
        setDriveSimPlaying(true);
        setExplodeOpen(false);
        if (gradeProfile !== 'flat_interstate') {
          setDriveManeuver('brake_downhill');
        }
      }
      return next;
    });
  };

  const handleSelectDriveManeuver = (m: DriveManeuverId) => {
    setDriveManeuver(m);
    setDriveSimPlaying(true);
    if (m === 'brake_downhill' && gradeProfile === 'flat_interstate') {
      setGradeProfile('i70_eisenhower');
    } else if (m === 'cruise' || m === 'corner_wind' || m === 'rough_road') {
      if (gradeProfile !== 'flat_interstate') {
        setGradeProfile('flat_interstate');
      }
    }
  };

  const handleGradeProfileChange = (nextGrade: GradeProfileId) => {
    setGradeProfile(nextGrade);
    if (driveSimActive && nextGrade !== 'flat_interstate') {
      setDriveManeuver('brake_downhill');
    }
  };

  // Compact 1-line live physics telemetry for Drive Sim floating pill
  const driveSimReadout = useMemo(() => {
    const suspName = suspensionType === 'air_ride' ? 'Air-Ride 1.5Hz' : 'Leaf-Spring 3.5Hz';
    const kDynStr = `${activeSuspensionReport.k_dyn_vertical.toFixed(2)}× K_dyn`;
    if (driveManeuver === 'brake_downhill') {
      const deg = (Math.atan(driveSimConfig.gradePct / 100) * 180) / Math.PI;
      const tipId = driveSimConfig.gradeOffendingBoxIds[0];
      return {
        gText: `${driveSimConfig.brakingG.toFixed(2)}g brake`,
        angleText: `-${deg.toFixed(1)}° pitch`,
        suspText: `${suspName} (${kDynStr})`,
        advisoryText: tipId ? `${tipId} Restraint Advisory` : 'All Units Locked',
        advisoryTone: tipId ? ('amber' as const) : ('emerald' as const),
      };
    }
    if (driveManeuver === 'uphill') {
      return {
        gText: '-0.35g climb',
        angleText: '+3.4° pitch',
        suspText: `${suspName} (${kDynStr})`,
        advisoryText: 'Rear Axle Weight Shift',
        advisoryTone: 'emerald' as const,
      };
    }
    if (driveManeuver === 'corner_wind') {
      const srtAmp = driveSimConfig.srtStillG / Math.max(0.28, driveSimConfig.srtG);
      const rollDeg = Math.min(7.8, Math.max(2.6, driveSimConfig.rollAngleDeg05g * srtAmp * 1.45));
      return {
        gText: '0.50g + 50mph wind',
        angleText: `${rollDeg.toFixed(1)}° roll`,
        suspText: `SRT ${driveSimConfig.srtG.toFixed(3)}g`,
        advisoryText: 'SRT Speed Advisory',
        advisoryTone: 'amber' as const,
      };
    }
    if (driveManeuver === 'rough_road') {
      return {
        gText: `${activeSuspensionReport.grms_sprung.toFixed(3)}g rms`,
        angleText: 'ASTM D4169 PSD',
        suspText: `${suspName} (${kDynStr})`,
        advisoryText:
          suspensionType === 'air_ride' ? 'Damped Low-Freq' : 'High-Freq Shock',
        advisoryTone: suspensionType === 'air_ride' ? ('emerald' as const) : ('amber' as const),
      };
    }
    return {
      gText: '100 km/h cruise',
      angleText: '0.0° grade',
      suspText: `${suspName} (${kDynStr})`,
      advisoryText: `${(vehicleReport?.aerodynamics.P_drag_kW ?? 83.02).toFixed(1)} kW drag avoided`,
      advisoryTone: 'emerald' as const,
    };
  }, [driveManeuver, driveSimConfig, suspensionType, activeSuspensionReport, vehicleReport]);

  // Step-by-step Forklift Loading Sequence build-up in 3D when stepper is active
  const { visiblePlacements, activeStepBoxId } = useMemo(() => {
    if (activeMiner === 'cheater') {
      return { visiblePlacements: activeAttackData.placements, activeStepBoxId: null };
    }
    const sub = scenario.miners[activeMiner];
    if (loadingStepLimit === null || sub.loadingSequence.length === 0) {
      return { visiblePlacements: sub.placements, activeStepBoxId: null };
    }
    const clamped = Math.max(1, Math.min(sub.loadingSequence.length, loadingStepLimit));
    const allowedIds = new Set(
      sub.loadingSequence.slice(0, clamped).map((step) => step.box_id),
    );
    const newestId = sub.loadingSequence[clamped - 1]?.box_id ?? null;
    return {
      visiblePlacements: sub.placements.filter((b) => !b.stranded && allowedIds.has(b.id)),
      activeStepBoxId: newestId,
    };
  }, [activeMiner, activeAttackData, scenario, loadingStepLimit]);

  // In Cheater mode, surface the offending crate telemetry automatically unless user clicked another crate
  const autoOffendingBox = useMemo(() => {
    if (activeMiner !== 'cheater' || activeVerification.offendingBoxIds.length === 0) {
      return null;
    }
    const targetId = activeVerification.offendingBoxIds[0];
    return visiblePlacements.find((b) => b.id === targetId) ?? null;
  }, [activeMiner, activeVerification.offendingBoxIds, visiblePlacements]);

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
    if (!DEFAULT_DATASET.scenarios[nextId].attacks[activeAttack]) {
      setActiveAttack('crush_fragile');
    }
    setSelectedBox(null);
    setHoveredBox(null);
    setExplodeAmount(0);
    setExplodeOpen(false);
    setLoadingStepLimit(null);
    setCompanionOverride(null);
    setRaceProgress({ baseline_ffd: 100, sa_ep: 100, beam_lns: 100, cheater: 100 });
  };

  const handleSelectMiner = (mid: MinerId) => {
    if (isRacing) return;
    setActiveMiner(mid);
    setSelectedBox(null);
    setHoveredBox(null);
    setLoadingStepLimit(null);
    setCompanionOverride(null);
  };

  const handleInspectAttackFromDrawer = (aid: AttackId) => {
    clearRaceTimers();
    setIsRacing(false);
    setActiveAttack(aid);
    setActiveMiner('cheater');
    setSelectedBox(null);
    setLoadingStepLimit(null);
    setCompanionOverride(null);
    setProofOpen(false);
  };

  const handleReplaySolutions = () => {
    clearRaceTimers();
    setIsRacing(true);
    setSelectedBox(null);
    setHoveredBox(null);
    setLoadingStepLimit(null);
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
    setLoadingStepLimit(null);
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

  // Telemetry metrics for the inspected crate (load ratio + road_securement mu/blocking/daN)
  const inspectedLoadKg =
    inspectedBox && !inspectedBox.stranded
      ? (activeVerification.loadAboveKg[inspectedBox.id] ?? 0)
      : 0;
  const inspectedSupportPct =
    inspectedBox && !inspectedBox.stranded
      ? Math.round((activeVerification.supportRatioByBox[inspectedBox.id] ?? 1) * 100)
      : null;
  const inspectedRoadUnit =
    inspectedBox && !inspectedBox.stranded
      ? (activeVerification.roadSecurement.units[inspectedBox.id] ?? null)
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
            className="erp-plan-btn"
            aria-expanded={erpPlanOpen}
            title="Open step-by-step Forklift Loading Plan and Real ERP Sandbox"
            onClick={() => setErpPlanOpen(true)}
          >
            <Layers size={13} aria-hidden="true" />
            <span>ERP / Plan</span>
          </button>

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
          placements={visiblePlacements}
          verification={activeVerification}
          activeMiner={activeMiner}
          activeAttack={resolvedAttack}
          xrayMode={xrayMode}
          explodeAmount={explodeAmount}
          cameraPreset={cameraPreset}
          cameraResetNonce={cameraResetNonce}
          proofOpen={proofOpen || erpPlanOpen}
          selectedBoxId={selectedBox?.id ?? null}
          activeStepBoxId={activeStepBoxId}
          driveSim={driveSimConfig}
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
                  {loadingStepLimit !== null
                    ? `Step ${loadingStepLimit}/${activeVerification.packedCount}`
                    : `${activeVerification.packedCount}/${scenario.manifestCount}`}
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
                      {ver.yumaWeight > 0 && <span>{(ver.yumaWeight * 100).toFixed(1)}%</span>}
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
              {scenario.attackOrder.map((aid) => {
                const atk = scenario.attacks[aid];
                if (!atk) return null;
                return (
                  <button
                    key={aid}
                    type="button"
                    className="attack-pill"
                    aria-pressed={resolvedAttack === aid}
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

        {/* Crate Telemetry + Road Securement Friction/Blocking/Lashing */}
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
              <span>Stop {inspectedBox.stopSeq}</span>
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

            {/* Per-Box FMCSA Road Securement: Friction mu, Blocking (-x/+x/-y/+y), Lashing daN */}
            {!inspectedBox.stranded && inspectedRoadUnit && (
              <div className="box-inspector__road">
                <div className="box-inspector__road-row mono">
                  <span>{formatMaterialLabel(inspectedBox.material)}</span>
                  <span className="box-inspector__lashing">
                    {inspectedRoadUnit.lashing_daN} daN lash
                  </span>
                </div>
                <div className="box-inspector__road-row">
                  <span className="box-inspector__road-label">Blocking</span>
                  <span className="blocking-chip-group mono">
                    {BLOCKING_DIRS.map((dir) => (
                      <span
                        key={dir}
                        className={`blocking-chip ${
                          inspectedRoadUnit.blocking[dir]
                            ? 'blocking-chip--locked'
                            : 'blocking-chip--open'
                        }`}
                      >
                        {dir}
                      </span>
                    ))}
                  </span>
                </div>
              </div>
            )}

            <div className="box-inspector__pos mono">
              {inspectedBox.stranded && inspectedBox.truck2PosMm
                ? `T2 POS ${inspectedBox.truck2PosMm[0]}, ${inspectedBox.truck2PosMm[1]}, ${inspectedBox.truck2PosMm[2]} mm`
                : `POS ${inspectedBox.x}, ${inspectedBox.z}, ${inspectedBox.y} mm`}
            </div>
          </div>
        )}

        {/* Expandable 9/9 Physics Invariants Disclosure */}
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
              <div className="invariant-list">
                {activeVerification.invariants.map((inv) => (
                  <div
                    key={inv.key}
                    className={`inv-row ${inv.passed ? 'inv-row--pass' : 'inv-row--fail'}`}
                    title={inv.detail}
                  >
                    <span className="inv-row__left">
                      {inv.passed ? (
                        <CheckCircle2 size={13} aria-hidden="true" />
                      ) : (
                        <XCircle size={13} aria-hidden="true" />
                      )}
                      <span>{inv.label}</span>
                    </span>
                    <span className="inv-row__tag mono">
                      {inv.applicable ? inv.standardTag : (inv.naLabel ?? 'Dry N/A')}
                    </span>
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
        {driveSimActive && (
          <div className="drivesim-popover" role="region" aria-label="Live 3D road-stress drive simulation">
            <div className="drivesim-popover__controls">
              <div className="drivesim-seg" role="group" aria-label="Drive simulation maneuvers">
                {DRIVE_MANEUVERS.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className="drivesim-pill-btn"
                    aria-pressed={driveManeuver === m.id}
                    onClick={() => handleSelectDriveManeuver(m.id)}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              <span className="cad-divider" aria-hidden="true" />

              <button
                type="button"
                className="drivesim-icon-btn"
                aria-label={driveSimPlaying ? 'Pause simulation' : 'Play simulation'}
                aria-pressed={driveSimPlaying}
                onClick={() => setDriveSimPlaying((p) => !p)}
              >
                {driveSimPlaying ? <Pause size={12} aria-hidden="true" /> : <Play size={12} aria-hidden="true" />}
              </button>

              <button
                type="button"
                className="drivesim-susp-btn mono"
                aria-label="Toggle Air-Ride or Leaf-Spring suspension"
                onClick={() =>
                  setSuspensionType((s) => (s === 'air_ride' ? 'leaf_spring' : 'air_ride'))
                }
              >
                {suspensionType === 'air_ride' ? 'Air 1.5Hz' : 'Leaf 3.5Hz'}
              </button>
            </div>

            <div className="drivesim-readout mono" role="status" aria-live="polite">
              <span>{driveSimReadout.gText}</span>
              <span>{driveSimReadout.angleText}</span>
              <span>{driveSimReadout.suspText}</span>
              <span
                className={`drivesim-readout__chip drivesim-readout__chip--${driveSimReadout.advisoryTone}`}
              >
                {driveSimReadout.advisoryText}
              </span>
            </div>
          </div>
        )}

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
              onClick={() => {
                setExplodeOpen((v) => !v);
                if (!explodeOpen) setDriveSimActive(false);
              }}
            >
              Explode{explodeAmount > 0 ? ` ${Math.round(explodeAmount * 100)}%` : ''}
            </button>
            <button
              type="button"
              className="cad-pill-btn cad-pill-btn--toggle"
              aria-expanded={driveSimActive}
              aria-pressed={driveSimActive}
              onClick={handleToggleDriveSim}
            >
              Drive Sim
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
        standards={DEFAULT_DATASET.standardsCitations}
        realBenchmarks={DEFAULT_DATASET.realBenchmarks}
        standaloneHazmat={DEFAULT_DATASET.standaloneHazmatSegregation}
        finney={finney}
        activeAttack={resolvedAttack}
        onInspectAttack={handleInspectAttackFromDrawer}
      />

      {/* Native <dialog> Forklift Loading Plan, Vehicle & Physics, & Real ERP Sandbox Sheet */}
      <ErpPlanDrawer
        open={erpPlanOpen}
        onClose={() => setErpPlanOpen(false)}
        scenario={scenario}
        activeMiner={activeMiner}
        referenceRates={DEFAULT_DATASET.referenceFreightRates}
        standaloneAxleOverload={DEFAULT_DATASET.standaloneAxleOverload}
        standaloneHazmat={DEFAULT_DATASET.standaloneHazmatSegregation}
        loadingStepLimit={loadingStepLimit}
        onLoadingStepLimitChange={setLoadingStepLimit}
        cabType={cabType}
        onCabTypeChange={setCabType}
        fuelPct={fuelPct}
        onFuelPctChange={setFuelPct}
        suspensionType={suspensionType}
        onSuspensionTypeChange={setSuspensionType}
        gradeProfile={gradeProfile}
        onGradeProfileChange={handleGradeProfileChange}
        vehicleReport={vehicleReport}
        gradeProfilesMap={gradeProfilesMap}
        driveSimActive={driveSimActive}
        onToggleDriveSim={handleToggleDriveSim}
      />
    </div>
  );
};
