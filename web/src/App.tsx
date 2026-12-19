import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  Boxes,
  ScanLine,
  PanelsTopLeft,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Columns2,
  Fuel,
  Layers,
  Magnet,
  Move,
  MoveHorizontal,
  Pause,
  Play,
  Redo2,
  RotateCcw,
  RotateCw,
  Scale,
  Truck,
  Undo2,
  Wand2,
  Wind,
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
  LoadingStep,
  MinerId,
  PlacedBox,
  RawPlacement,
  RawVerificationResult,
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
import {
  AXLE_LIMITS_KG,
  axleWeights,
  computeManeuverAxleLoads,
  computePayloadFuelComparison,
  computeWeightDependentFuelEconomy,
  evaluateDriveCycle,
  SUSPENSION_SPECTRA,
} from './engine/vehicleDynamics';
import { fetchFinneyHead, FinneyLiveState, shortHash } from './engine/finneyRpc';
import {
  AxleForceSnapshot,
  CameraPreset,
  CompareLaneData,
  ContainerArena3D,
  DriveLayerFlags,
  DriveManeuverId,
  DriveSimConfig,
  LiveSafetyTelemetry,
  SafetyAlertTier,
  SafetyFocusZone,
  StructuralStressSnapshot,
} from './components/ContainerArena3D';
import { CompanionCard, CompanionMode } from './components/CompanionCard';
import { ContributionReplay } from './components/ContributionReplay';
import { EpochProofDrawer } from './components/EpochProofDrawer';
import { ErpPlanDrawer } from './components/ErpPlanDrawer';
import {
  repackManifestForPreset,
  type SandboxPackOutput,
} from './engine/sandboxPacker';
import {
  applyContainerPresetToManifest,
  buildContainerSpecFromPreset,
  buildLoadingSequenceFromLayout,
  CONTAINER_PRESET_ORDER,
  CONTAINER_PRESETS,
  ContainerPresetId,
  detectContainerPresetId,
} from './engine/containerPresets';
import {
  buildPlacedBoxesFromRaw,
  rotateCrate90,
  SNAP_THRESHOLD_MM,
  snapAndSeatCrate,
} from './engine/cadEdit';
import {
  formatCargoBadgeDetail,
  formatZeroMaxLoadTag,
} from './engine/cargoSafety';

const DISPLAY_MINER_ORDER: MinerId[] = [
  'beam_lns',
  'sa_ep',
  'baseline_ffd',
  'cheater',
];

const CAMERA_LABELS: Array<{ id: CameraPreset; label: string }> = [
  { id: 'iso', label: 'ISO' },
  { id: 'top', label: 'Top' },
];

const BLOCKING_DIRS: BlockingDirection[] = ['-x', '+x', '-y', '+y'];

const DRIVE_MANEUVERS: Array<{ id: DriveManeuverId; label: string }> = [
  { id: 'cruise', label: 'Cruise' },
  { id: 'uphill', label: 'Uphill +6%' },
  { id: 'brake_downhill', label: 'Brake -7%' },
  { id: 'corner_wind', label: 'Corner 0.5g' },
  { id: 'rough_road', label: 'Bump / Curb' },
];

type TrafficTone = 'emerald' | 'amber' | 'crimson';

function ratioToTrafficTone(ratio: number): TrafficTone {
  if (ratio >= 1.0) return 'crimson';
  if (ratio >= 0.8) return 'amber';
  return 'emerald';
}

function alertTierToTrafficTone(tier: SafetyAlertTier): TrafficTone {
  if (tier === 'critical' || tier === 'danger') return 'crimson';
  if (tier === 'caution') return 'amber';
  return 'emerald';
}

const DRIVE_LAYERS: Array<{ id: keyof DriveLayerFlags; label: string }> = [
  { id: 'rig', label: 'Rig' },
  { id: 'aeroWind', label: 'Aero & Wind' },
  { id: 'weightAxles', label: 'Weight & Axles' },
  { id: 'inertia', label: 'Inertia' },
];

const DEFAULT_DRIVE_LAYERS: DriveLayerFlags = {
  rig: true,
  aeroWind: true,
  weightAxles: true,
  inertia: true,
};

export const App: React.FC = () => {
  const [scenarioId, setScenarioId] = useState<ScenarioId>('freight_40ft');
  const [activeMiner, setActiveMiner] = useState<MinerId>('beam_lns');
  const [activeAttack, setActiveAttack] = useState<AttackId>('crush_fragile');
  const [xrayMode, setXrayMode] = useState<boolean>(false);
  const [explodeAmount, setExplodeAmount] = useState<number>(0);
  const [explodeOpen, setExplodeOpen] = useState<boolean>(false);
  const [cameraPreset, setCameraPreset] = useState<CameraPreset>('iso');
  const [cameraResetNonce, setCameraResetNonce] = useState<number>(0);
  const [cameraFocusZone, setCameraFocusZone] = useState<SafetyFocusZone | null>(null);
  const [cameraFocusNonce, setCameraFocusNonce] = useState<number>(0);
  const [safetyZones, setSafetyZones] = useState<{
    frameTone: TrafficTone;
    framePct: number;
    axleTone: TrafficTone;
    axlePct: number;
    cargoTone: TrafficTone;
    cargoRatio: number | null;
    cargoPct: number | null;
    cargoIsZeroMaxLoad: boolean;
    cargoAppliedKg: number | null;
    cargoMaxLoadKg: number | null;
    cargoTier: SafetyAlertTier;
    cargoReason: string | null;
  }>({
    frameTone: 'emerald',
    framePct: 35,
    axleTone: 'emerald',
    axlePct: 68,
    cargoTone: 'emerald',
    cargoRatio: 0.5,
    cargoPct: 50,
    cargoIsZeroMaxLoad: false,
    cargoAppliedKg: null,
    cargoMaxLoadKg: null,
    cargoTier: 'pass',
    cargoReason: null,
  });
  const [selectedBox, setSelectedBox] = useState<PlacedBox | null>(null);
  const [hoveredBox, setHoveredBox] = useState<PlacedBox | null>(null);
  const [proofOpen, setProofOpen] = useState<boolean>(false);
  const [erpPlanOpen, setErpPlanOpen] = useState<boolean>(false);
  const [portfolioOpen, setPortfolioOpen] = useState<boolean>(true);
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
  const [driveLayers, setDriveLayers] = useState<DriveLayerFlags>(DEFAULT_DRIVE_LAYERS);
  const [compareMode, setCompareMode] = useState<boolean>(false);
  const [sandboxData, setSandboxData] = useState<SandboxPackOutput | null>(null);

  // Stage 5.13: Direct 3D Mouse Crate Edit Mode, CAD Snap, Undo/Redo, & ISO 5-Container Selector
  const [editMode, setEditMode] = useState<boolean>(false);
  const [snapEnabled, setSnapEnabled] = useState<boolean>(true);
  const [containerPresetOverride, setContainerPresetOverride] =
    useState<ContainerPresetId | null>(null);
  const [editedLayout, setEditedLayout] = useState<RawPlacement[] | null>(null);
  const [undoStack, setUndoStack] = useState<RawPlacement[][]>([]);
  const [redoStack, setRedoStack] = useState<RawPlacement[][]>([]);
  const [editStatusMsg, setEditStatusMsg] = useState<string>('');
  const [dragFeedback, setDragFeedback] = useState<{
    valid: boolean;
    docked: boolean;
    pushedOut: boolean;
    autoRotated: boolean;
  } | null>(null);
  const lastDragResultRef = useRef<{
    dockKind: string;
    pushedOut: boolean;
    autoRotated: boolean;
    freeOverride: boolean;
  } | null>(null);
  const dragSnapshotRef = useRef<RawPlacement[] | null>(null);
  const editedLayoutRef = useRef<RawPlacement[] | null>(null);
  editedLayoutRef.current = editedLayout;

  // The offline pilot never starts a chain lookup by default.
  const showLiveHead = new URLSearchParams(window.location.search).get('liveHead') === '1';
  const [finney, setFinney] = useState<FinneyLiveState>({
    status: showLiveHead ? 'connecting' : 'offline',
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
    if (!showLiveHead) return;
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
  }, [showLiveHead]);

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
  const nativeContainerPresetId: ContainerPresetId = useMemo(
    () => detectContainerPresetId(sandboxData ? sandboxData.container : scenario.container),
    [sandboxData, scenario.container],
  );
  const activeContainerPresetId: ContainerPresetId =
    containerPresetOverride ?? nativeContainerPresetId;

  // Stable memoized container spec (never changes object identity while dragging crates!)
  const activeContainer = useMemo(() => {
    if (containerPresetOverride !== null) {
      return buildContainerSpecFromPreset(containerPresetOverride);
    }
    return sandboxData ? sandboxData.container : scenario.container;
  }, [containerPresetOverride, sandboxData, scenario.container]);

  const activeManifest = useMemo(() => {
    const base = sandboxData ? sandboxData.manifest : scenario.manifest;
    if (containerPresetOverride !== null) {
      return applyContainerPresetToManifest(base, containerPresetOverride);
    }
    return base;
  }, [containerPresetOverride, sandboxData, scenario.manifest]);

  const isHandEdited = editedLayout !== null || containerPresetOverride !== null;

  const baseEditableRawLayout: RawPlacement[] = useMemo(() => {
    if (sandboxData) return sandboxData.rawLayout;
    const mid: MinerId = activeMiner === 'cheater' ? 'beam_lns' : activeMiner;
    return scenario.miners[mid].rawLayout;
  }, [sandboxData, activeMiner, scenario]);

  const effectiveRawLayout: RawPlacement[] = useMemo(() => {
    if (editedLayout !== null) return editedLayout;
    if (sandboxData) return sandboxData.rawLayout;
    if (activeMiner === 'cheater') return activeAttackData.rawLayout;
    return scenario.miners[activeMiner].rawLayout;
  }, [editedLayout, sandboxData, activeMiner, activeAttackData, scenario]);

  const liveEditedVerification = useMemo(() => {
    if (!isHandEdited) return null;
    return verifyPacking(activeContainer, activeManifest, effectiveRawLayout);
  }, [isHandEdited, activeContainer, activeManifest, effectiveRawLayout]);

  const activeVerification = liveEditedVerification
    ? liveEditedVerification
    : sandboxData
      ? sandboxData.verification
      : verifications[activeMiner];
  const baselineVerification = verifications.baseline_ffd;

  // Shared SSOT Vehicle Dynamics & Corridor Grade physics (drives both 3D scene & Vehicle sheet)
  const effectiveVehicleMinerId: MinerId = activeMiner === 'cheater' ? 'beam_lns' : activeMiner;
  const activeVehicleSubmission = scenario.miners[effectiveVehicleMinerId];

  const vehicleReport: VehicleDynamicsReport | null = useMemo(() => {
    if (isHandEdited || sandboxData) {
      const rawRes = verifyRawLayout(activeManifest, effectiveRawLayout);
      const mergedRaw: RawVerificationResult = {
        ...rawRes,
        cog_mm: rawRes.cog_mm ?? [
          activeVerification.cogMm.x,
          activeVerification.cogMm.z,
          activeVerification.cogMm.y,
        ],
        payload_kg: rawRes.payload_kg ?? activeVerification.totalMassKg,
        load_kg:
          rawRes.load_kg && typeof rawRes.load_kg === 'object'
            ? rawRes.load_kg
            : activeVerification.loadAboveKg,
        road_securement: rawRes.road_securement ?? activeVerification.roadSecurement,
      };
      return evaluateDriveCycle(
        activeManifest,
        effectiveRawLayout,
        mergedRaw,
        suspensionType,
        cabType,
      );
    }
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
  }, [
    isHandEdited,
    sandboxData,
    activeManifest,
    effectiveRawLayout,
    activeVerification,
    activeVehicleSubmission,
    scenario,
    cabType,
    suspensionType,
  ]);

  const activeFuelState = vehicleReport
    ? fuelPct === 100
      ? vehicleReport.fuel_states.departure
      : vehicleReport.fuel_states.arrival
    : null;

  const gradeProfilesMap: Record<GradeProfileId, GradeComparisonEntry> = useMemo(() => {
    if (isHandEdited || sandboxData) {
      return evaluateGradeProfiles(activeManifest, effectiveRawLayout);
    }
    if (effectiveVehicleMinerId === 'beam_lns' && scenario.gradeProfiles) {
      return scenario.gradeProfiles;
    }
    return evaluateGradeProfiles(scenario.manifest, activeVehicleSubmission.rawLayout);
  }, [
    isHandEdited,
    sandboxData,
    activeManifest,
    effectiveRawLayout,
    effectiveVehicleMinerId,
    scenario,
    activeVehicleSubmission.rawLayout,
  ]);

  const activeLoadingSequence: LoadingStep[] = useMemo(() => {
    if (isHandEdited || sandboxData) {
      return buildLoadingSequenceFromLayout(activeManifest, effectiveRawLayout, activeVerification);
    }
    return activeVehicleSubmission.loadingSequence;
  }, [
    isHandEdited,
    sandboxData,
    activeManifest,
    effectiveRawLayout,
    activeVerification,
    activeVehicleSubmission.loadingSequence,
  ]);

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
    const baseAx = activeFuelState?.axles ?? vehicleReport?.axles;

    // Live 5-axle load calculation directly from vehicleDynamics.ts (strictly mass-conserving transfer)
    const staticSteer = baseAx?.steer_kg ?? 4650;
    const staticDriveTotal = baseAx?.drive_tandem_kg ?? 13200;
    const staticTrailerTotal = baseAx?.trailer_tandem_kg ?? 13360;

    let steerKg = staticSteer;
    let driveFrontKg = staticDriveTotal * 0.5;
    let driveRearKg = staticDriveTotal * 0.5;
    let trailerFrontKg = staticTrailerTotal * 0.5;
    let trailerRearKg = staticTrailerTotal * 0.5;

    if (driveSimActive && (driveManeuver === 'brake_downhill' || driveManeuver === 'uphill')) {
      const conserved = computeManeuverAxleLoads({
        staticSteerKg: staticSteer,
        staticDriveTandemKg: staticDriveTotal,
        staticTrailerTandemKg: staticTrailerTotal,
        maneuver: driveManeuver,
        pitchTransferKg: brakeState?.pitch_transfer_kg ?? 3200,
        steerTransferKg: brakeState?.steer_transfer_kg ?? 820,
        brakingG: brakeGradeEntry.braking_g,
        baseBrakingG: vehicleReport?.grade?.braking_g ?? 0.8,
        gradePct: driveManeuver === 'uphill' ? 6 : brakeGradeEntry.grade_pct,
      });
      steerKg = conserved.steerKg;
      driveFrontKg = conserved.driveFrontKg;
      driveRearKg = conserved.driveRearKg;
      trailerFrontKg = conserved.trailerFrontKg;
      trailerRearKg = conserved.trailerRearKg;
    } else if (driveSimActive && driveManeuver === 'corner_wind') {
      // Map actual outer-tire crosswind utilization (outer_crosswind_kg / rating_kg) from vehicleDynamics.ts
      const tires = activeFuelState?.tires ?? vehicleReport?.tires;
      if (tires) {
        steerKg = (tires.steer.outer_crosswind_kg / Math.max(1, tires.steer.rating_kg)) * AXLE_LIMITS_KG.steer_kg;
        const driveUtil =
          (tires.drive_tandem.outer_crosswind_kg / Math.max(1, tires.drive_tandem.rating_kg)) *
          (AXLE_LIMITS_KG.drive_tandem_kg * 0.5);
        driveFrontKg = driveUtil * 1.02;
        driveRearKg = driveUtil * 0.98;
        const trailerUtil =
          (tires.trailer_tandem.outer_crosswind_kg / Math.max(1, tires.trailer_tandem.rating_kg)) *
          (AXLE_LIMITS_KG.trailer_tandem_kg * 0.5);
        trailerFrontKg = trailerUtil * 1.03;
        trailerRearKg = trailerUtil * 0.97;
      }
    }

    const axleLoads: AxleForceSnapshot = {
      steerKg,
      driveFrontKg,
      driveRearKg,
      trailerFrontKg,
      trailerRearKg,
      steerLimitKg: AXLE_LIMITS_KG.steer_kg,
      tandemAxleLimitKg: AXLE_LIMITS_KG.drive_tandem_kg * 0.5,
    };

    const tires = activeFuelState?.tires ?? vehicleReport?.tires;
    const steerTireRatio = tires
      ? (driveManeuver === 'corner_wind' ? tires.steer.outer_crosswind_kg : tires.steer.static_kg) /
        Math.max(1, tires.steer.rating_kg)
      : steerKg / Math.max(1, AXLE_LIMITS_KG.steer_kg);
    const driveTireRatio = tires
      ? (driveManeuver === 'corner_wind'
          ? tires.drive_tandem.outer_crosswind_kg
          : tires.drive_tandem.static_kg) / Math.max(1, tires.drive_tandem.rating_kg)
      : (driveFrontKg + driveRearKg) / Math.max(1, AXLE_LIMITS_KG.drive_tandem_kg);
    const trailerTireRatio = tires
      ? (driveManeuver === 'corner_wind'
          ? tires.trailer_tandem.outer_crosswind_kg
          : tires.trailer_tandem.static_kg) / Math.max(1, tires.trailer_tandem.rating_kg)
      : (trailerFrontKg + trailerRearKg) / Math.max(1, AXLE_LIMITS_KG.trailer_tandem_kg);

    // Real equation-driven Front Cab Bulkhead slam tonnage (0.87g forward braking minus friction on front bay + unblocked units)
    const boxesMap = new Map(activeManifest.boxes.map((b) => [b.id, b]));
    const secUnits = activeVerification.roadSecurement.units;
    let frontSlamMassKg = 0;
    for (const p of effectiveRawLayout) {
      const b = boxesMap.get(p.id);
      if (!b) continue;
      const u = secUnits[p.id];
      const nearFront = p.pos[0] < 2600;
      const unblockedFront = u ? !u.blocking['-x'] : false;
      if (nearFront || unblockedFront) {
        frontSlamMassKg += b.kg * (nearFront && unblockedFront ? 1.0 : nearFront ? 0.65 : 0.45);
      }
    }
    const netBrakeG = Math.max(0.25, brakeGradeEntry.braking_g - 0.3);
    const bulkheadImpactTons = Math.max(
      0.8,
      (frontSlamMassKg * netBrakeG) / 1000,
    );
    const maxPay = Math.max(10000, activeContainer.maxPayloadKg);
    const bulkheadRatio =
      driveManeuver === 'brake_downhill'
        ? Math.max(1.06, (bulkheadImpactTons * 1000) / (0.095 * maxPay))
        : 0.22;
    const peakFloorKgM2 = vehicleReport?.floor.peak_kg_m2 ?? 1000;
    const frameRatio = Math.max(
      (peakFloorKgM2 * activeSuspensionReport.k_dyn_vertical) / 4500,
      (baseAx?.gvw_kg ?? 31213) / Math.max(1, AXLE_LIMITS_KG.gvw_kg) * 0.72,
    );
    const kingpinRatio = (baseAx?.kingpin_kg ?? 10901) / 14500;

    const structuralStress: StructuralStressSnapshot = {
      bulkheadRatio,
      frameRatio,
      kingpinRatio,
      tireLoadRatios: [
        steerTireRatio,
        driveTireRatio * 1.02,
        driveTireRatio * 0.98,
        trailerTireRatio * 1.02,
        trailerTireRatio * 0.98,
      ],
    };

    return {
      active: driveSimActive,
      playing: driveSimPlaying,
      maneuver: driveManeuver,
      cabType,
      fuelPct,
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
      gvwKg: baseAx?.gvw_kg ?? 31213,
      bulkheadImpactTons,
      structuralStress,
      layers: driveLayers,
      axleLoads,
    };
  }, [
    driveSimActive,
    driveSimPlaying,
    driveManeuver,
    cabType,
    fuelPct,
    suspensionType,
    gradeProfile,
    gradeProfilesMap,
    activeGrade,
    vehicleReport,
    activeFuelState,
    activeSuspensionReport,
    activeManifest.boxes,
    activeVerification.roadSecurement.units,
    effectiveRawLayout,
    activeContainer.maxPayloadKg,
    driveLayers,
  ]);

  const handleToggleDriveSim = () => {
    setDriveSimActive((prev) => {
      const next = !prev;
      if (next) {
        setEditMode(false);
        setDriveSimPlaying(true);
        setDriveLayers(DEFAULT_DRIVE_LAYERS);
        setExplodeOpen(false);
        setCameraFocusZone(null);
        if (gradeProfile !== 'flat_interstate') {
          setDriveManeuver('brake_downhill');
        }
      } else {
        setCompareMode(false);
        setCameraFocusZone(null);
      }
      return next;
    });
  };

  const handleToggleCompare = () => {
    if (isRacing) return;
    setCompareMode((prev) => {
      const next = !prev;
      if (next) {
        setEditMode(false);
        setSandboxData(null);
        setEditedLayout(null);
        setContainerPresetOverride(null);
        setUndoStack([]);
        setRedoStack([]);
        setActiveMiner('beam_lns');
        setSelectedBox(null);
        setHoveredBox(null);
        setLoadingStepLimit(null);
        setExplodeOpen(false);
        setExplodeAmount(0);
        setCameraFocusZone(null);
        setDriveSimActive(true);
        setDriveSimPlaying(true);
        setDriveLayers(DEFAULT_DRIVE_LAYERS);
      } else {
        setDriveSimActive(false);
        setCameraFocusZone(null);
      }
      return next;
    });
  };

  const handleLoadSandbox = (output: SandboxPackOutput) => {
    clearRaceTimers();
    setIsRacing(false);
    setCompareMode(false);
    setGradeProfile('flat_interstate');
    setSandboxData(output);
    setEditedLayout(null);
    setContainerPresetOverride(null);
    setUndoStack([]);
    setRedoStack([]);
    setSelectedBox(null);
    setHoveredBox(null);
    setLoadingStepLimit(null);
    setErpPlanOpen(false);
    if (!output.verification.passed) {
      setDiagnosticsOpen(true);
    }
  };

  const handleExitSandbox = () => {
    setSandboxData(null);
    setEditedLayout(null);
    setContainerPresetOverride(null);
    setUndoStack([]);
    setRedoStack([]);
    setEditStatusMsg('');
    setSelectedBox(null);
    setHoveredBox(null);
    setLoadingStepLimit(null);
  };

  const handleToggleEditMode = () => {
    if (isRacing) return;
    setEditMode((prev) => {
      const next = !prev;
      if (next) {
        setDriveSimActive(false);
        setCompareMode(false);
        setExplodeOpen(false);
        setExplodeAmount(0);
        setCameraFocusZone(null);
        setLoadingStepLimit(null);
        if (activeMiner === 'cheater' && !sandboxData) {
          setActiveMiner('beam_lns');
        }
        setCompanionOverride(null);
      }
      return next;
    });
  };

  const handleSafetyTelemetry = useCallback((t: LiveSafetyTelemetry) => {
    const fPct = Math.round(t.frameRatio * 100);
    const aPct = Math.round(t.axleRatio * 100);
    const cPct = t.cargoRatio === null ? null : Math.round(t.cargoRatio * 100);
    const fTone = ratioToTrafficTone(t.frameRatio);
    const aTone = ratioToTrafficTone(t.axleRatio);
    const cTone = alertTierToTrafficTone(t.cargoAlertTier);
    setSafetyZones((prev) => {
      const sameCargoPct =
        prev.cargoPct === null && cPct === null
          ? true
          : prev.cargoPct !== null && cPct !== null && Math.abs(prev.cargoPct - cPct) < 4;
      if (
        prev.frameTone === fTone &&
        prev.axleTone === aTone &&
        prev.cargoTone === cTone &&
        prev.cargoTier === t.cargoAlertTier &&
        prev.cargoReason === t.cargoAlertReason &&
        prev.cargoIsZeroMaxLoad === t.isZeroMaxLoadViolation &&
        prev.cargoAppliedKg === t.cargoAppliedKg &&
        prev.cargoMaxLoadKg === t.cargoMaxLoadKg &&
        Math.abs(prev.framePct - fPct) < 4 &&
        Math.abs(prev.axlePct - aPct) < 4 &&
        sameCargoPct
      ) {
        return prev;
      }
      return {
        frameTone: fTone,
        framePct: fPct,
        axleTone: aTone,
        axlePct: aPct,
        cargoTone: cTone,
        cargoRatio: t.cargoRatio,
        cargoPct: cPct,
        cargoIsZeroMaxLoad: t.isZeroMaxLoadViolation,
        cargoAppliedKg: t.cargoAppliedKg,
        cargoMaxLoadKg: t.cargoMaxLoadKg,
        cargoTier: t.cargoAlertTier,
        cargoReason: t.cargoAlertReason,
      };
    });
  }, []);

  const handleFocusSafetyZone = (zone: SafetyFocusZone) => {
    if (cameraFocusZone === zone) {
      setCameraFocusZone(null);
      setCameraPreset('iso');
      setCameraResetNonce((n) => n + 1);
      return;
    }
    setCameraFocusZone(zone);
    setCameraFocusNonce((n) => n + 1);
  };

  const clonePlacements = (list: RawPlacement[]): RawPlacement[] =>
    list.map((p) => ({
      id: p.id,
      pos: [p.pos[0], p.pos[1], p.pos[2]],
      size: [p.size[0], p.size[1], p.size[2]],
    }));

  const handleCrateDragStart = useCallback(
    (_boxId: string) => {
      const current = editedLayoutRef.current ?? baseEditableRawLayout;
      dragSnapshotRef.current = clonePlacements(current);
      lastDragResultRef.current = null;
      setDragFeedback(null);
    },
    [baseEditableRawLayout],
  );

  const handleCrateDragMove = useCallback(
    (boxId: string, rawXMm: number, rawYMm: number, freeOverride = false) => {
      const effectiveSnap = snapEnabled && !freeOverride;
      setEditedLayout((prev) => {
        const list = prev ?? clonePlacements(baseEditableRawLayout);
        const target = list.find((p) => p.id === boxId);
        if (!target) return list;
        const snapped = snapAndSeatCrate(
          boxId,
          rawXMm,
          rawYMm,
          target.size,
          list,
          activeManifest.container,
          effectiveSnap,
          SNAP_THRESHOLD_MM,
          {
            manifestBoxes: activeManifest.boxes,
            reeferMaxLoadHeightMm: activeContainer.reeferMaxLoadHeightMm,
          },
        );
        const docked =
          effectiveSnap &&
          snapped.valid &&
          (snapped.snappedX ||
            snapped.snappedY ||
            snapped.seatedOnBoxId !== null ||
            snapped.pushedOut);
        lastDragResultRef.current = {
          dockKind: snapped.dockKind,
          pushedOut: snapped.pushedOut,
          autoRotated: snapped.autoRotated,
          freeOverride,
        };
        setDragFeedback((prevFb) =>
          prevFb &&
          prevFb.valid === snapped.valid &&
          prevFb.docked === docked &&
          prevFb.pushedOut === snapped.pushedOut &&
          prevFb.autoRotated === snapped.autoRotated
            ? prevFb
            : {
                valid: snapped.valid,
                docked,
                pushedOut: snapped.pushedOut,
                autoRotated: snapped.autoRotated,
              },
        );
        if (
          target.pos[0] === snapped.pos[0] &&
          target.pos[1] === snapped.pos[1] &&
          target.pos[2] === snapped.pos[2] &&
          target.size[0] === snapped.size[0] &&
          target.size[1] === snapped.size[1] &&
          target.size[2] === snapped.size[2]
        ) {
          return list;
        }
        return list.map((p) =>
          p.id === boxId ? { ...p, pos: snapped.pos, size: snapped.size } : p,
        );
      });
    },
    [
      baseEditableRawLayout,
      activeManifest.container,
      activeManifest.boxes,
      activeContainer.reeferMaxLoadHeightMm,
      snapEnabled,
    ],
  );

  const handleCrateDragEnd = useCallback(
    (boxId: string) => {
      const snapBefore = dragSnapshotRef.current;
      const lastRes = lastDragResultRef.current;
      dragSnapshotRef.current = null;
      lastDragResultRef.current = null;
      setDragFeedback(null);
      const after = editedLayoutRef.current;
      if (!snapBefore || !after) return;
      const beforeItem = snapBefore.find((p) => p.id === boxId);
      const afterItem = after.find((p) => p.id === boxId);
      if (
        beforeItem &&
        afterItem &&
        (beforeItem.pos[0] !== afterItem.pos[0] ||
          beforeItem.pos[1] !== afterItem.pos[1] ||
          beforeItem.pos[2] !== afterItem.pos[2] ||
          beforeItem.size[0] !== afterItem.size[0] ||
          beforeItem.size[1] !== afterItem.size[1] ||
          beforeItem.size[2] !== afterItem.size[2])
      ) {
        setUndoStack((prev) => [...prev.slice(-49), snapBefore]);
        setRedoStack([]);
        if (lastRes?.autoRotated) {
          setEditStatusMsg(`Docked ${boxId} (auto-rotated 90°)`);
        } else if (lastRes?.pushedOut) {
          setEditStatusMsg(`Docked ${boxId} flush (${afterItem.pos.join(', ')} mm)`);
        } else if (lastRes?.freeOverride || !snapEnabled) {
          setEditStatusMsg(`Free drop ${boxId} (${afterItem.pos.join(', ')} mm)`);
        } else {
          setEditStatusMsg(`Docked ${boxId} (${afterItem.pos.join(', ')} mm)`);
        }
      }
    },
    [snapEnabled],
  );

  const handleRotateSelectedCrate = useCallback(() => {
    const targetId = selectedBox?.id;
    if (!targetId) return;
    const current = editedLayoutRef.current ?? baseEditableRawLayout;
    const item = current.find((p) => p.id === targetId);
    if (!item) return;
    const before = clonePlacements(current);
    const next = rotateCrate90(targetId, current, activeManifest, snapEnabled);
    setUndoStack((prev) => [...prev.slice(-49), before]);
    setRedoStack([]);
    setEditedLayout(next);
    setEditStatusMsg(`Rotated ${targetId} 90°`);
  }, [selectedBox?.id, baseEditableRawLayout, activeManifest, snapEnabled]);

  const handleUndo = useCallback(() => {
    setUndoStack((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      const current = clonePlacements(editedLayoutRef.current ?? baseEditableRawLayout);
      setRedoStack((r) => [...r.slice(-49), current]);
      setEditedLayout(last);
      setEditStatusMsg('Undid last edit');
      return prev.slice(0, -1);
    });
  }, [baseEditableRawLayout]);

  const handleRedo = useCallback(() => {
    setRedoStack((prev) => {
      if (prev.length === 0) return prev;
      const next = prev[prev.length - 1];
      const current = clonePlacements(editedLayoutRef.current ?? baseEditableRawLayout);
      setUndoStack((u) => [...u.slice(-49), current]);
      setEditedLayout(next);
      setEditStatusMsg('Redid edit');
      return prev.slice(0, -1);
    });
  }, [baseEditableRawLayout]);

  const handleResetEdits = useCallback(() => {
    if (!isHandEdited) return;
    const current = clonePlacements(editedLayoutRef.current ?? baseEditableRawLayout);
    setUndoStack((prev) => [...prev.slice(-49), current]);
    setRedoStack([]);
    setEditedLayout(null);
    setContainerPresetOverride(null);
    setEditStatusMsg('Reset to verified layout');
  }, [isHandEdited, baseEditableRawLayout]);

  const handleAutoFix = useCallback(() => {
    const current = clonePlacements(editedLayoutRef.current ?? baseEditableRawLayout);
    setUndoStack((prev) => [...prev.slice(-49), current]);
    setRedoStack([]);
    const packed = repackManifestForPreset(activeManifest, activeContainerPresetId);
    setEditedLayout(packed.rawLayout);
    setEditStatusMsg(
      packed.verification.passed
        ? `Auto-Fixed (${packed.verification.packedCount}/${activeManifest.boxes.length} in ${packed.solveMs.toFixed(1)} ms)`
        : `Repacked (${packed.verification.passedInvariantCount}/10 invariants)`,
    );
  }, [baseEditableRawLayout, activeManifest, activeContainerPresetId]);

  const handleSelectContainerPreset = useCallback(
    (presetId: ContainerPresetId) => {
      if (presetId === activeContainerPresetId && editedLayoutRef.current !== null) {
        return;
      }
      setCompareMode(false);
      setExplodeOpen(false);
      setExplodeAmount(0);
      setLoadingStepLimit(null);
      setSelectedBox(null);
      setHoveredBox(null);
      setUndoStack([]);
      setRedoStack([]);

      if (presetId === nativeContainerPresetId && !sandboxData) {
        setContainerPresetOverride(null);
        setEditedLayout(null);
        setEditStatusMsg(`Restored ${CONTAINER_PRESETS[presetId].shortLabel}`);
        return;
      }

      const base = sandboxData ? sandboxData.manifest : scenario.manifest;
      const nextManifest = applyContainerPresetToManifest(base, presetId);
      const packed = repackManifestForPreset(nextManifest, presetId);
      setContainerPresetOverride(presetId);
      setEditedLayout(packed.rawLayout);
      setEditStatusMsg(
        `${CONTAINER_PRESETS[presetId].shortLabel} (${packed.verification.packedCount}/${nextManifest.boxes.length} packed)`,
      );
    },
    [activeContainerPresetId, nativeContainerPresetId, sandboxData, scenario.manifest],
  );

  // Keyboard shortcuts while Edit Crates is ON: R (Rotate 90 deg), Ctrl+Z (Undo), Ctrl+Y / Ctrl+Shift+Z (Redo)
  useEffect(() => {
    if (!editMode || proofOpen || erpPlanOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && key === 'z' && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      } else if ((e.ctrlKey || e.metaKey) && (key === 'y' || (key === 'z' && e.shiftKey))) {
        e.preventDefault();
        handleRedo();
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && key === 'r') {
        e.preventDefault();
        handleRotateSelectedCrate();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editMode, proofOpen, erpPlanOpen, handleUndo, handleRedo, handleRotateSelectedCrate]);

  // Synchronized Dual-Lane Compare Data (Baseline FFD vs PackTensor Beam+LNS Winner)
  const compareLaneData: CompareLaneData = useMemo(() => {
    const baseSub = scenario.miners.baseline_ffd;
    const baseGrades = compareMode
      ? evaluateGradeProfiles(scenario.manifest, baseSub.rawLayout)
      : null;
    const baseTrucks = baseSub.ssotTrucks;
    const winTrucks = scenario.miners.beam_lns.ssotTrucks;
    const co2SavedPct =
      baseTrucks > winTrucks && baseTrucks > 0
        ? Math.round(((baseTrucks - winTrucks) / baseTrucks) * 100)
        : 0;
    const baseAx = baseSub.vehicleDynamics?.axles;
    const baseSteer = baseAx?.steer_kg ?? 4800;
    const baseDriveHalf = (baseAx?.drive_tandem_kg ?? 13600) * 0.5;
    const baseTrailerHalf = (baseAx?.trailer_tandem_kg ?? 12900) * 0.5;
    const isBrake = driveSimActive && driveManeuver === 'brake_downhill';
    const baselineAxleLoads: AxleForceSnapshot = {
      steerKg: isBrake ? baseSteer + 1150 : baseSteer,
      driveFrontKg: isBrake ? baseDriveHalf * 1.24 : baseDriveHalf,
      driveRearKg: isBrake ? baseDriveHalf * 1.12 : baseDriveHalf,
      trailerFrontKg: isBrake ? baseTrailerHalf * 0.78 : baseTrailerHalf,
      trailerRearKg: isBrake ? baseTrailerHalf * 0.74 : baseTrailerHalf,
      steerLimitKg: AXLE_LIMITS_KG.steer_kg,
      tandemAxleLimitKg: AXLE_LIMITS_KG.drive_tandem_kg * 0.5,
    };
    return {
      enabled: compareMode && !sandboxData,
      baselinePlacements: baseSub.placements,
      baselineVerification,
      baselineGradeOffendingIds: baseGrades?.i70_eisenhower.offending_box_ids ?? [],
      baselineAxleLoads,
      co2SavedPct,
      baselineTrucks: baseTrucks,
      winnerTrucks: winTrucks,
    };
  }, [compareMode, sandboxData, scenario, baselineVerification, driveSimActive, driveManeuver]);

  const handleToggleDriveLayer = (layer: keyof DriveLayerFlags) => {
    setDriveLayers((prev) => ({
      ...prev,
      [layer]: !prev[layer],
    }));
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

  // Live GVW- & Grade-Dependent Fuel Economy (always visible in Main HUD + Drive Sim)
  const activeEmptyGvwKg = useMemo(() => {
    const ax = activeFuelState?.axles ?? vehicleReport?.axles;
    if (ax) {
      return ax.tractor_kg + 3040 + ax.container_kg + ax.reefer_diesel_kg;
    }
    return axleWeights(
      0,
      activeContainer.lengthMm * 0.5,
      activeContainer.lengthMm,
      activeContainer.reeferMaxLoadHeightMm !== null,
      fuelPct,
      cabType,
      activeContainer.tareKg,
      activeContainer.trailerRearMm,
    ).gvw_kg;
  }, [activeFuelState, vehicleReport, activeContainer, fuelPct, cabType]);

  const effectiveClimbGradePct = driveSimActive
    ? driveManeuver === 'uphill'
      ? 6.0
      : 0
    : activeGrade.grade_pct;

  const liveFuelComparison = useMemo(
    () =>
      computePayloadFuelComparison({
        payloadKg: activeVerification.totalMassKg,
        emptyGvwKg: activeEmptyGvwKg,
        baselineMpg: 7.0,
        uphillGradePct: effectiveClimbGradePct,
      }),
    [activeVerification.totalMassKg, activeEmptyGvwKg, effectiveClimbGradePct],
  );

  const driveFuelEconomy = useMemo(
    () =>
      computeWeightDependentFuelEconomy(
        driveSimConfig.gvwKg,
        7.0,
        driveManeuver === 'uphill' ? 6.0 : 0,
      ),
    [driveSimConfig.gvwKg, driveManeuver],
  );

  // Compact 1-line live physics telemetry for Drive Sim floating pill
  const driveSimReadout = useMemo(() => {
    const suspName = suspensionType === 'air_ride' ? 'Air 1.5Hz' : 'Leaf 3.5Hz';
    const kDynStr = `${activeSuspensionReport.k_dyn_vertical.toFixed(2)}×`;
    const mpgStr = `${driveFuelEconomy.km_per_liter.toFixed(2)} km/L / ${driveFuelEconomy.effective_mpg.toFixed(1)} MPG (${driveFuelEconomy.liters_per_100km.toFixed(1)} L/100km)`;
    if (driveManeuver === 'brake_downhill') {
      const deg = (Math.atan(driveSimConfig.gradePct / 100) * 180) / Math.PI;
      const tipId = driveSimConfig.gradeOffendingBoxIds[0];
      return {
        gText: `${driveSimConfig.brakingG.toFixed(2)}g brake`,
        angleText: `-${deg.toFixed(1)}° pitch`,
        suspText: `Bulkhead ${driveSimConfig.bulkheadImpactTons.toFixed(1)}t`,
        mpgText: mpgStr,
        advisoryText: tipId ? `${tipId} Forward Shift` : 'All Units Locked',
        advisoryTone: tipId ? ('amber' as const) : ('emerald' as const),
      };
    }
    if (driveManeuver === 'uphill') {
      const cos6 = 1 / Math.sqrt(1 + 0.06 * 0.06);
      const normalKgf = Math.round(driveSimConfig.gvwKg * cos6);
      return {
        gText: `+6% climb · cosθ ${cos6.toFixed(3)}`,
        angleText: `+3.4° · ${normalKgf.toLocaleString()} kgf N`,
        suspText: `${suspName} (${kDynStr})`,
        mpgText: mpgStr,
        advisoryText: `+${Math.round(driveFuelEconomy.p_grade_kw)} kW Grade Load`,
        advisoryTone: 'amber' as const,
      };
    }
    if (driveManeuver === 'corner_wind') {
      const srtAmp = driveSimConfig.srtStillG / Math.max(0.28, driveSimConfig.srtG);
      const rollDeg = Math.min(7.8, Math.max(2.6, driveSimConfig.rollAngleDeg05g * srtAmp * 1.45));
      return {
        gText: '0.50g + 50mph wind',
        angleText: `${rollDeg.toFixed(1)}° roll`,
        suspText: `SRT ${driveSimConfig.srtG.toFixed(3)}g`,
        mpgText: mpgStr,
        advisoryText: 'SRT Speed Advisory',
        advisoryTone: 'amber' as const,
      };
    }
    if (driveManeuver === 'rough_road') {
      const zeroLoadTag = safetyZones.cargoIsZeroMaxLoad
        ? formatZeroMaxLoadTag(safetyZones.cargoAppliedKg ?? 0, safetyZones.cargoMaxLoadKg ?? 0)
        : null;
      return {
        gText: `${activeSuspensionReport.grms_sprung.toFixed(3)}g rms`,
        angleText: `${kDynStr} ${suspensionType === 'air_ride' ? 'Damped' : 'Harsh'}`,
        suspText: `${suspName} (${kDynStr})`,
        mpgText: mpgStr,
        advisoryText:
          zeroLoadTag ??
          (suspensionType === 'air_ride' ? 'Bump Damped' : 'Bottom-Crate Shock'),
        advisoryTone: zeroLoadTag
          ? ('crimson' as const)
          : suspensionType === 'air_ride'
            ? ('emerald' as const)
            : ('amber' as const),
      };
    }
    const zeroLoadCruiseTag = safetyZones.cargoIsZeroMaxLoad
      ? formatZeroMaxLoadTag(safetyZones.cargoAppliedKg ?? 0, safetyZones.cargoMaxLoadKg ?? 0)
      : null;
    return {
      gText: '100 km/h cruise',
      angleText: `${(vehicleReport?.aerodynamics.P_drag_kW ?? 83.02).toFixed(1)} kW Aero`,
      suspText: `${suspName} (${kDynStr})`,
      mpgText: mpgStr,
      advisoryText: zeroLoadCruiseTag ?? `${Math.round(driveSimConfig.gvwKg).toLocaleString()} kg GVW`,
      advisoryTone: zeroLoadCruiseTag ? ('crimson' as const) : ('emerald' as const),
    };
  }, [
    driveManeuver,
    driveSimConfig,
    suspensionType,
    activeSuspensionReport,
    vehicleReport,
    driveFuelEconomy,
    safetyZones.cargoIsZeroMaxLoad,
    safetyZones.cargoAppliedKg,
    safetyZones.cargoMaxLoadKg,
  ]);

  // Step-by-step Forklift Loading Sequence build-up in 3D when stepper is active
  const { visiblePlacements, activeStepBoxId } = useMemo(() => {
    if (isHandEdited) {
      const allBoxes = buildPlacedBoxesFromRaw(
        effectiveRawLayout,
        activeManifest,
        activeContainer,
        sandboxData ? sandboxData.placements : scenario.miners.beam_lns.placements,
      );
      if (loadingStepLimit === null || activeLoadingSequence.length === 0) {
        return { visiblePlacements: allBoxes, activeStepBoxId: null };
      }
      const clamped = Math.max(1, Math.min(activeLoadingSequence.length, loadingStepLimit));
      const allowedIds = new Set(
        activeLoadingSequence.slice(0, clamped).map((step) => step.box_id),
      );
      const newestId = activeLoadingSequence[clamped - 1]?.box_id ?? null;
      return {
        visiblePlacements: allBoxes.filter((b) => !b.stranded && allowedIds.has(b.id)),
        activeStepBoxId: newestId,
      };
    }
    if (sandboxData) {
      return { visiblePlacements: sandboxData.placements, activeStepBoxId: null };
    }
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
  }, [
    isHandEdited,
    effectiveRawLayout,
    activeManifest,
    activeContainer,
    activeLoadingSequence,
    sandboxData,
    activeMiner,
    activeAttackData,
    scenario,
    loadingStepLimit,
  ]);

  // Keep selectedBox coordinates synchronized live during 3D drag, rotate, undo/redo, & Auto-Fix
  const liveSelectedBox = useMemo(() => {
    if (!selectedBox) return null;
    return visiblePlacements.find((b) => b.id === selectedBox.id) ?? selectedBox;
  }, [selectedBox, visiblePlacements]);

  // In Cheater mode, surface the offending crate telemetry automatically unless user clicked another crate
  const autoOffendingBox = useMemo(() => {
    if (activeMiner !== 'cheater' || activeVerification.offendingBoxIds.length === 0) {
      return null;
    }
    const targetId = activeVerification.offendingBoxIds[0];
    return visiblePlacements.find((b) => b.id === targetId) ?? null;
  }, [activeMiner, activeVerification.offendingBoxIds, visiblePlacements]);

  const inspectedBox = liveSelectedBox ?? hoveredBox ?? autoOffendingBox;
  const isManualBoxPin = Boolean(liveSelectedBox);

  // Bottom-left companion card automatically shows CoG reticle in Cheater/X-Ray/Edit mode and Baseline PiP otherwise
  const effectiveCompanionMode: CompanionMode =
    companionOverride ?? (activeMiner === 'cheater' || xrayMode || editMode ? 'cog' : 'baseline');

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
    setSandboxData(null);
    setEditedLayout(null);
    setContainerPresetOverride(null);
    setUndoStack([]);
    setRedoStack([]);
    setEditStatusMsg('');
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
    setSandboxData(null);
    setEditedLayout(null);
    setContainerPresetOverride(null);
    setUndoStack([]);
    setRedoStack([]);
    setEditStatusMsg('');
    if (mid !== 'beam_lns') setCompareMode(false);
    if (mid === 'cheater') setEditMode(false);
    setActiveMiner(mid);
    setSelectedBox(null);
    setHoveredBox(null);
    setLoadingStepLimit(null);
    setCompanionOverride(null);
  };

  const handleInspectAttackFromDrawer = (aid: AttackId) => {
    clearRaceTimers();
    setIsRacing(false);
    setSandboxData(null);
    setEditedLayout(null);
    setContainerPresetOverride(null);
    setUndoStack([]);
    setRedoStack([]);
    setEditMode(false);
    setCompareMode(false);
    setActiveAttack(aid);
    setActiveMiner('cheater');
    setSelectedBox(null);
    setLoadingStepLimit(null);
    setCompanionOverride(null);
    setProofOpen(false);
  };

  const handleReplaySolutions = () => {
    clearRaceTimers();
    setSandboxData(null);
    setEditedLayout(null);
    setContainerPresetOverride(null);
    setUndoStack([]);
    setRedoStack([]);
    setEditMode(false);
    setCompareMode(false);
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
    setCameraFocusZone(null);
    setCameraPreset(preset);
    setCameraResetNonce((n) => n + 1);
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
      ? DEFAULT_DATASET.onchainLive
        ? `Live ${DEFAULT_DATASET.chain.source} head #${finney.blockNumber.toLocaleString()} · NetUID ${DEFAULT_DATASET.onchainLive.netuid} finalized #${DEFAULT_DATASET.onchainLive.finalized_block.toLocaleString()}. Click for Verification Proof.`
        : `Live ${DEFAULT_DATASET.chain.source} head #${finney.blockNumber.toLocaleString()} (RPC head only). Click for Verification Proof.`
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
            <Box size={28} strokeWidth={2} aria-hidden="true" />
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
            className="portfolio-btn"
            aria-expanded={portfolioOpen}
            title="Open Portfolio Counterfactual Replay and Lower-Bound Proof"
            onClick={() => setPortfolioOpen(true)}
          >
            <Scale size={13} aria-hidden="true" />
            <span>Portfolio</span>
          </button>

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
            <Play size={14} aria-hidden="true" />
            {isRacing ? 'Replaying 4 Miners…' : 'Replay 4 Miners'}
          </button>
        </div>
      </header>

      {/* Studio 3D stage */}
      <main className="arena-stage">
        <div className="view-caption">
          <h2>{driveSimActive ? 'Drive simulation' : compareMode ? 'Layout comparison' : editMode ? 'Edit load' : 'Cargo layout'}</h2>
          <span>{activeContainer.name}</span>
        </div>
        <ContainerArena3D
          container={activeContainer}
          placements={visiblePlacements}
          verification={activeVerification}
          activeMiner={sandboxData || isHandEdited ? 'beam_lns' : activeMiner}
          activeAttack={resolvedAttack}
          xrayMode={xrayMode}
          explodeAmount={explodeAmount}
          cameraPreset={cameraPreset}
          cameraResetNonce={cameraResetNonce}
          cameraFocusZone={cameraFocusZone}
          cameraFocusNonce={cameraFocusNonce}
          proofOpen={proofOpen || erpPlanOpen || portfolioOpen}
          selectedBoxId={liveSelectedBox?.id ?? null}
          activeStepBoxId={activeStepBoxId}
          driveSim={driveSimConfig}
          compareLane={compareLaneData}
          editMode={editMode}
          snapEnabled={snapEnabled}
          dragFeedback={dragFeedback}
          onCrateDragStart={handleCrateDragStart}
          onCrateDragMove={handleCrateDragMove}
          onCrateDragEnd={handleCrateDragEnd}
          onSafetyTelemetry={handleSafetyTelemetry}
          onSelectBox={setSelectedBox}
          onHoverBox={setHoveredBox}
        />
      </main>

      {/* Island 2: Top-Right Compact Floating Inspector Card */}
      <div className="analysis-rail">
      <section className="inspector-card" aria-label="Solver summary and physics verification">
        {(sandboxData || isHandEdited) && (
          <div className="sandbox-banner" role="status">
            <span className="sandbox-banner__label">
              {sandboxData
                ? `Live Sandbox — ${sandboxData.name}`
                : containerPresetOverride
                  ? `${CONTAINER_PRESETS[containerPresetOverride].name} (Custom CAD)`
                  : 'Hand-Edited 3D Layout'}
            </span>
            <button
              type="button"
              className="sandbox-return-btn"
              onClick={handleExitSandbox}
            >
              <RotateCcw size={11} aria-hidden="true" />
              <span>Return to Verified Epoch</span>
            </button>
          </div>
        )}

        <div className="inspector-card__header">
          <div className="inspector-card__headline-row">
            <h2 className="inspector-card__headline">
              {sandboxData && !isHandEdited
                ? isSlashed
                  ? 'Sandbox Rejected'
                  : 'Sandbox Verified'
                : isHandEdited
                  ? isSlashed
                    ? 'Layout Violation'
                    : isOneTruck
                      ? 'Hand-Edited Pass'
                      : '2 Trucks Required'
                  : isSlashed
                    ? 'Disqualified'
                    : isOneTruck
                      ? '2 Trucks → 1 Truck'
                      : '2 Trucks Required'}
            </h2>
            {isSlashed && <span className="verdict-pill verdict-pill--fail">Fail</span>}
            {!isSlashed && (isOneTruck || Boolean(sandboxData) || isHandEdited) && (
              <span className="verdict-pill verdict-pill--pass">
                {sandboxData || isHandEdited ? '10/10 Pass' : 'Verified'}
              </span>
            )}
          </div>
          <div className="inspector-card__sub">
            {sandboxData || isHandEdited ? (
              isSlashed ? (
                <span className="mono inspector-card__sub-danger">
                  {activeVerification.hazmatViolation
                    ? `Law 10 3PL Hazmat (${activeVerification.hazmatViolation.boxIds.join(' & ')})`
                    : `${failedInvariants[0]?.label ?? activeVerification.violationType ?? 'Violation'} (${activeVerification.verifyTimeMs.toFixed(2)} ms)`}
                </span>
              ) : (
                <>
                  <span>{activeContainer.name}</span>
                  <span className="mono">
                    {activeContainer.lengthMm.toLocaleString()} ×{' '}
                    {activeContainer.widthMm.toLocaleString()} ×{' '}
                    {activeContainer.heightMm.toLocaleString()} mm
                  </span>
                  <span className="mono">
                    {(activeVerification.fillRatio * 100).toFixed(1)}% ·{' '}
                    {activeVerification.packedCount}/{activeManifest.boxes.length}
                  </span>
                </>
              )
            ) : isSlashed ? (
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
        <div className="solver-heading">
          <span>Solver</span><span>Fill / Result / Weight</span>
        </div>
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

        {/* Always-Visible Live Weight-Proportional Fuel Economy HUD */}
        <div
          className="fuel-hud"
          role="status"
          aria-live="polite"
          aria-label="Live weight-proportional fuel economy"
        >
          <div className="fuel-hud__head">
            <span className="fuel-hud__title">
              <Fuel size={12} aria-hidden="true" />
              <span>Fuel Economy</span>
              {effectiveClimbGradePct > 0 && (
                <span className="fuel-hud__grade mono">
                  +{effectiveClimbGradePct.toFixed(1)}%
                </span>
              )}
            </span>
            <span className="fuel-hud__gvw mono">
              {Math.round(liveFuelComparison.loaded_gvw_kg).toLocaleString()} kg GVW
            </span>
          </div>

          <div className="fuel-hud__metrics mono">
            <strong className="fuel-hud__kml">
              {liveFuelComparison.loaded.km_per_liter.toFixed(2)} km/L
            </strong>
            <span className="fuel-hud__mpg">
              {liveFuelComparison.loaded.effective_mpg.toFixed(2)} MPG
            </span>
            <span className="fuel-hud__l100">
              {liveFuelComparison.loaded.liters_per_100km.toFixed(1)} L/100km
            </span>
          </div>

          <div className="fuel-hud__delta mono">
            <span>
              Empty {liveFuelComparison.empty.km_per_liter.toFixed(2)} →{' '}
              {liveFuelComparison.loaded.km_per_liter.toFixed(2)} km/L (
              {liveFuelComparison.penalty_pct.toFixed(1)}%)
            </span>
            <span className="fuel-hud__penalty">
              +{Math.round(liveFuelComparison.extra_liters_per_1000km)} L/1000km
            </span>
          </div>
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

      {/* Island 3: Companion Card (auto-hidden when Drive Sim, Compare, or Edit is active) */}
      {!driveSimActive && !compareMode && !editMode && (
        <CompanionCard
          mode={effectiveCompanionMode}
          onModeChange={(next) => setCompanionOverride(next)}
          container={activeContainer}
          activeMiner={activeMiner}
          activeVerification={activeVerification}
          baselineVerification={baselineVerification}
          isRacing={isRacing}
          compareMode={compareMode}
          onToggleCompare={handleToggleCompare}
        />
      )}

      </div>

      {/* Camera and inspection controls */}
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

            <div className="drivesim-layers" role="group" aria-label="3D physics visualization layers and safety zoom">
              {DRIVE_LAYERS.map((layer) => (
                <button
                  key={layer.id}
                  type="button"
                  className="drivesim-layer-chip"
                  aria-pressed={driveLayers[layer.id]}
                  onClick={() => handleToggleDriveLayer(layer.id)}
                >
                  {layer.id === 'rig' && <Truck size={11} aria-hidden="true" />}
                  {layer.id === 'aeroWind' && <Wind size={11} aria-hidden="true" />}
                  {layer.id === 'weightAxles' && <Scale size={11} aria-hidden="true" />}
                  {layer.id === 'inertia' && <MoveHorizontal size={11} aria-hidden="true" />}
                  <span>{layer.label}</span>
                </button>
              ))}

              <span className="cad-divider" role="separator" aria-orientation="vertical" />

              <div className="safety-zone-strip" role="group" aria-label="3-zone structural safety zoom">
                {(
                  [
                    {
                      zone: 'frame' as SafetyFocusZone,
                      label: 'Frame',
                      tone: safetyZones.frameTone,
                      detail: `${safetyZones.framePct}% load`,
                    },
                    {
                      zone: 'axles' as SafetyFocusZone,
                      label: 'Axles',
                      tone: safetyZones.axleTone,
                      detail: `${safetyZones.axlePct}% load`,
                    },
                    {
                      zone: 'cargo' as SafetyFocusZone,
                      label: 'Cargo',
                      tone: safetyZones.cargoTone,
                      detail: formatCargoBadgeDetail({
                        tier: safetyZones.cargoTier,
                        reason: safetyZones.cargoReason,
                        cargoRatio: safetyZones.cargoRatio,
                        isZeroMaxLoadViolation: safetyZones.cargoIsZeroMaxLoad,
                        appliedKg: safetyZones.cargoAppliedKg,
                        maxLoadKg: safetyZones.cargoMaxLoadKg,
                      }),
                    },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.zone}
                    type="button"
                    className="safety-zone-btn"
                    aria-pressed={cameraFocusZone === item.zone}
                    aria-label={`Zoom camera to ${item.label} zone (${item.detail})`}
                    title={`Click to glide camera to ${item.label} (${item.detail})`}
                    onClick={() => handleFocusSafetyZone(item.zone)}
                  >
                    <span>{item.label}</span>
                    <span
                      className={`safety-dot safety-dot--${item.tone}`}
                      aria-hidden="true"
                    />
                  </button>
                ))}
              </div>
            </div>

            <div className="drivesim-readout mono" role="status" aria-live="polite">
              <span>{driveSimReadout.gText}</span>
              <span>{driveSimReadout.angleText}</span>
              <span>{driveSimReadout.suspText}</span>
              <span className="drivesim-readout__mpg">{driveSimReadout.mpgText}</span>
              <span
                className={`drivesim-readout__chip drivesim-readout__chip--${driveSimReadout.advisoryTone}`}
              >
                {driveSimReadout.advisoryText}
              </span>
            </div>
          </div>
        )}

        {editMode && (
          <div
            className="edit-popover"
            role="toolbar"
            aria-label="Direct 3D crate editing and ISO container selector"
          >
            <div className="edit-popover__row">
              <div className="edit-group" role="group" aria-label="Snap and transform controls">
                <button
                  type="button"
                  className="edit-tool-btn"
                  aria-pressed={snapEnabled}
                  title="Smart 240 mm collision-free magnetic docking (hold Alt while dragging for Free mode)"
                  onClick={() => setSnapEnabled((s) => !s)}
                >
                  <Magnet size={12} aria-hidden="true" />
                  <span>{snapEnabled ? 'Snap' : 'Snap Off'}</span>
                </button>
                <button
                  type="button"
                  className="edit-tool-btn"
                  aria-disabled={!liveSelectedBox || Boolean(liveSelectedBox.stranded)}
                  title="Rotate selected crate 90 degrees (R)"
                  onClick={() => {
                    if (liveSelectedBox && !liveSelectedBox.stranded) {
                      handleRotateSelectedCrate();
                    }
                  }}
                >
                  <RotateCw size={12} aria-hidden="true" />
                  <span>Rotate 90°</span>
                </button>
              </div>

              <span className="cad-divider" role="separator" aria-orientation="vertical" />

              <div className="edit-group" role="group" aria-label="History and repack controls">
                <button
                  type="button"
                  className="edit-tool-btn"
                  aria-disabled={undoStack.length === 0}
                  title="Undo (Ctrl+Z)"
                  onClick={() => {
                    if (undoStack.length > 0) handleUndo();
                  }}
                >
                  <Undo2 size={12} aria-hidden="true" />
                  <span>Undo</span>
                </button>
                <button
                  type="button"
                  className="edit-tool-btn"
                  aria-disabled={redoStack.length === 0}
                  title="Redo (Ctrl+Y)"
                  onClick={() => {
                    if (redoStack.length > 0) handleRedo();
                  }}
                >
                  <Redo2 size={12} aria-hidden="true" />
                  <span>Redo</span>
                </button>
                <button
                  type="button"
                  className="edit-tool-btn"
                  aria-disabled={!isHandEdited}
                  title="Revert hand edits to verified layout"
                  onClick={() => {
                    if (isHandEdited) handleResetEdits();
                  }}
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  <span>Reset</span>
                </button>
                <button
                  type="button"
                  className="edit-tool-btn edit-tool-btn--accent"
                  title="One-click deterministic Auto-Fix repack"
                  onClick={handleAutoFix}
                >
                  <Wand2 size={12} aria-hidden="true" />
                  <span>Auto-Fix</span>
                </button>
              </div>
            </div>

            <div className="edit-popover__row edit-popover__row--containers">
              <div
                className="container-size-seg"
                role="group"
                aria-label="ISO and US container size"
              >
                {CONTAINER_PRESET_ORDER.map((pid) => {
                  const p = CONTAINER_PRESETS[pid];
                  return (
                    <button
                      key={pid}
                      type="button"
                      className="container-size-btn"
                      aria-pressed={activeContainerPresetId === pid}
                      title={`${p.name}: ${p.lengthMm.toLocaleString()} × ${p.widthMm.toLocaleString()} × ${p.heightMm.toLocaleString()} mm, max payload ${p.maxPayloadKg.toLocaleString()} kg, tare ${p.tareKg.toLocaleString()} kg`}
                      onClick={() => handleSelectContainerPreset(pid)}
                    >
                      {p.shortLabel}
                    </button>
                  );
                })}
              </div>

              <span className="edit-live-status mono" role="status" aria-live="polite">
                {activeFuelState && !activeFuelState.axles.passed
                  ? `Axle Overload (${Math.round(activeFuelState.axles.drive_tandem_kg).toLocaleString()} kg)`
                  : isSlashed
                    ? `${failedInvariants[0]?.label ?? activeVerification.violationType ?? 'Violation'}`
                    : editStatusMsg ||
                      (liveSelectedBox
                        ? `${liveSelectedBox.id} (${liveSelectedBox.x}, ${liveSelectedBox.z}, ${liveSelectedBox.y} mm)`
                        : 'Drag to dock (Alt = Free), R to rotate')}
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
                {preset.label === 'ISO' ? <Box size={15} /> : <PanelsTopLeft size={15} />}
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
              <ScanLine size={15} aria-hidden="true" />
              X-Ray
            </button>
            <button
              type="button"
              className="cad-pill-btn cad-pill-btn--toggle"
              aria-expanded={explodeOpen}
              aria-pressed={explodeOpen || explodeAmount > 0}
              onClick={() => {
                setExplodeOpen((v) => {
                  const next = !v;
                  if (next) {
                    setDriveSimActive(false);
                    setCompareMode(false);
                    setEditMode(false);
                  }
                  return next;
                });
              }}
            >
              <Boxes size={15} aria-hidden="true" />
              Explode{explodeAmount > 0 ? ` ${Math.round(explodeAmount * 100)}%` : ''}
            </button>
            <button
              type="button"
              className="cad-pill-btn cad-pill-btn--toggle"
              aria-expanded={editMode}
              aria-pressed={editMode}
              aria-label="Edit crates in 3D"
              onClick={handleToggleEditMode}
            >
              <Move size={15} aria-hidden="true" />
              <span>Edit</span>
            </button>
            <button
              type="button"
              className="cad-pill-btn cad-pill-btn--toggle"
              aria-expanded={driveSimActive}
              aria-pressed={driveSimActive}
              onClick={handleToggleDriveSim}
            >
              <Truck size={15} aria-hidden="true" />
              Drive Sim
            </button>
            <button
              type="button"
              className="cad-pill-btn cad-pill-btn--toggle"
              aria-pressed={compareMode}
              onClick={handleToggleCompare}
            >
              <Columns2 size={15} aria-hidden="true" />
              <span>Compare</span>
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
        onchainLive={DEFAULT_DATASET.onchainLive}
        benchmark={DEFAULT_DATASET.benchmark}
        standards={DEFAULT_DATASET.standardsCitations}
        realBenchmarks={DEFAULT_DATASET.realBenchmarks}
        standaloneHazmat={DEFAULT_DATASET.standaloneHazmatSegregation}
        finney={finney}
        activeAttack={resolvedAttack}
        onInspectAttack={handleInspectAttackFromDrawer}
        onOpenPortfolio={() => {
          setProofOpen(false);
          setPortfolioOpen(true);
        }}
      />

      {/* Native <dialog> Portfolio-v1 Counterfactual & Dual-Grid Lower-Bound Replay */}
      <ContributionReplay
        open={portfolioOpen}
        onClose={() => setPortfolioOpen(false)}
        onchainLive={DEFAULT_DATASET.onchainLive}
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
        driveManeuver={driveManeuver}
        onToggleDriveSim={handleToggleDriveSim}
        sandboxActive={Boolean(sandboxData)}
        onLoadSandbox={handleLoadSandbox}
        onExitSandbox={handleExitSandbox}
        activeContainer={activeContainer}
        activeLoadingSequence={activeLoadingSequence}
        activeTotalLashingDaN={activeVerification.roadSecurement.lashing_daN}
        isHandEdited={isHandEdited}
        activeContainerPresetId={activeContainerPresetId}
        onSelectContainerPreset={handleSelectContainerPreset}
      />
    </div>
  );
};
