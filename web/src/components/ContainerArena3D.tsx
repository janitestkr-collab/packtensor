import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  AttackId,
  CabType,
  ContainerSpec,
  FuelPct,
  GradeProfileId,
  MinerId,
  PlacedBox,
  SuspensionType,
  VerificationResult,
} from '../data/schema';
import {
  CARGO_PALETTE,
  createContactShadowTexture,
  createContainerFloorTexture,
  createLoadingDockTexture,
  getCargoTexture,
} from '../engine/boxTextures';
import { formatCrushRatio, formatLoadKg, FRICTION_MU } from '../engine/verifier';
import {
  evaluateCargoSafety,
  formatBumpShockCallout,
  SAFETY_ALERT_RANK,
} from '../engine/cargoSafety';
import {
  AxleForceSnapshot,
  createTruckRig3D,
  DriveLayerFlags,
  StructuralStressSnapshot,
  TruckRigController,
} from './TruckRig3D';

export type { AxleForceSnapshot, DriveLayerFlags };
export type { StructuralStressSnapshot };
export type SafetyAlertTier = 'pass' | 'caution' | 'danger' | 'critical';

export type CameraPreset = 'iso' | 'side' | 'top' | 'dock';
export type SafetyFocusZone = 'frame' | 'axles' | 'cargo';

export interface LiveSafetyTelemetry {
  frameRatio: number;
  axleRatio: number;
  /** Physical dynamic load/crush ratio (load_above * k_dyn / max_load_kg), or null when a 0-kg maxLoadKg violation occurs. */
  cargoRatio: number | null;
  /** Highest finite physical dynamic crush ratio across crates with maxLoadKg > 0 (never polluted by 0-kg violations). */
  maxFiniteCargoRatio: number;
  /** True when any crate with maxLoadKg <= 0 carries positive supported load (> 0 kg). */
  isZeroMaxLoadViolation: boolean;
  /** Static supported load (kg) on the governing cargo crush crate. */
  cargoAppliedKg: number | null;
  /** Allowed maxLoadKg on the governing cargo crush crate. */
  cargoMaxLoadKg: number | null;
  /** Separate regulatory/visual alert tier (Pass / Caution / Danger / Critical). */
  cargoAlertTier: SafetyAlertTier;
  cargoAlertReason: string | null;
  worstCrateId: string | null;
}

export type DriveManeuverId =
  | 'cruise'
  | 'uphill'
  | 'brake_downhill'
  | 'corner_wind'
  | 'rough_road';

export interface DriveSimConfig {
  active: boolean;
  playing: boolean;
  maneuver: DriveManeuverId;
  cabType: CabType;
  fuelPct: FuelPct;
  suspension: SuspensionType;
  gradeProfile: GradeProfileId;
  gradePct: number;
  brakingG: number;
  gradeOffendingBoxIds: string[];
  rollAngleDeg05g: number;
  srtG: number;
  srtStillG: number;
  grmsSprung: number;
  suspensionFnHz: number;
  kDynVertical: number;
  pitchTransferKg: number;
  gvwKg: number;
  bulkheadImpactTons: number;
  structuralStress: StructuralStressSnapshot;
  layers: DriveLayerFlags;
  axleLoads: AxleForceSnapshot;
}

interface ProjectedCallout {
  id: string;
  title: string;
  detail?: string;
  tone: 'crimson' | 'emerald' | 'amber';
  x: number;
  y: number;
  visible: boolean;
}

export interface CompareLaneData {
  enabled: boolean;
  baselinePlacements: PlacedBox[];
  baselineVerification: VerificationResult;
  baselineGradeOffendingIds: string[];
  baselineAxleLoads: AxleForceSnapshot;
  co2SavedPct: number;
  baselineTrucks: number;
  winnerTrucks: number;
}

interface ContainerArena3DProps {
  container: ContainerSpec;
  placements: PlacedBox[];
  verification: VerificationResult;
  activeMiner: MinerId;
  activeAttack: AttackId;
  xrayMode: boolean;
  explodeAmount: number;
  cameraPreset: CameraPreset;
  cameraResetNonce: number;
  cameraFocusZone?: SafetyFocusZone | null;
  cameraFocusNonce?: number;
  proofOpen: boolean;
  selectedBoxId: string | null;
  activeStepBoxId?: string | null;
  driveSim: DriveSimConfig;
  compareLane?: CompareLaneData;
  editMode?: boolean;
  snapEnabled?: boolean;
  dragFeedback?: {
    valid: boolean;
    docked: boolean;
    pushedOut: boolean;
    autoRotated: boolean;
  } | null;
  onCrateDragStart?: (boxId: string) => void;
  onCrateDragMove?: (
    boxId: string,
    rawXMm: number,
    rawYMm: number,
    freeOverride?: boolean,
  ) => void;
  onCrateDragEnd?: (boxId: string) => void;
  onSafetyTelemetry?: (telemetry: LiveSafetyTelemetry) => void;
  onSelectBox: (box: PlacedBox | null) => void;
  onHoverBox: (box: PlacedBox | null) => void;
}

interface CrateClearance {
  forwardGapMm: number;
  latPlusGapMm: number;
  latMinusGapMm: number;
  mu: number;
}

function computeCrateClearances(
  placements: PlacedBox[],
  container: ContainerSpec,
): Map<string, CrateClearance> {
  const out = new Map<string, CrateClearance>();
  const activeBoxes = placements.filter((b) => !b.stranded);

  for (const a of activeBoxes) {
    let forwardGap = Math.max(0, a.x);
    let latPlusGap = Math.max(0, container.widthMm - (a.z + a.lz));
    let latMinusGap = Math.max(0, a.z);

    for (const b of activeBoxes) {
      if (a.id === b.id) continue;
      const overlapY = a.y < b.y + b.ly && b.y < a.y + a.ly;
      if (!overlapY) continue;

      const overlapZ = a.z < b.z + b.lz && b.z < a.z + a.lz;
      if (overlapZ && b.x + b.lx <= a.x + 1) {
        forwardGap = Math.min(forwardGap, Math.max(0, a.x - (b.x + b.lx)));
      }

      const overlapX = a.x < b.x + b.lx && b.x < a.x + a.lx;
      if (overlapX) {
        if (b.z >= a.z + a.lz - 1) {
          latPlusGap = Math.min(latPlusGap, Math.max(0, b.z - (a.z + a.lz)));
        }
        if (b.z + b.lz <= a.z + 1) {
          latMinusGap = Math.min(latMinusGap, Math.max(0, a.z - (b.z + b.lz)));
        }
      }
    }

    const muRaw = FRICTION_MU[a.material] ?? 30;
    out.set(a.id, {
      forwardGapMm: forwardGap,
      latPlusGapMm: latPlusGap,
      latMinusGapMm: latMinusGap,
      mu: muRaw / 100,
    });
  }
  return out;
}

const MM = 0.001; // 1000 mm = 1 Three.js world unit

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function boxWorldCenter(
  box: PlacedBox,
  container: ContainerSpec,
  explodeAmount: number,
): THREE.Vector3 {
  const halfL = container.lengthMm * MM * 0.5;
  const halfW = container.widthMm * MM * 0.5;
  const cx = (box.x + box.lx * 0.5) * MM - halfL;
  const cy = (box.y + box.ly * 0.5) * MM;
  const cz = (box.z + box.lz * 0.5) * MM - halfW;

  if (explodeAmount <= 0.001 || box.stranded) {
    return new THREE.Vector3(cx, cy, cz);
  }

  // Smooth architectural CAD explode outward from container centerline
  const ex = cx * (1 + explodeAmount * 0.22);
  const ey = cy + (cy * 0.8 + 0.14) * explodeAmount;
  const ez = cz * (1 + explodeAmount * 0.68);
  return new THREE.Vector3(ex, ey, ez);
}

interface BoxAnimState {
  group: THREE.Group;
  mesh: THREE.Mesh;
  material: THREE.MeshStandardMaterial;
  edges: THREE.LineSegments;
  edgeMaterial: THREE.LineBasicMaterial;
  currentPos: THREE.Vector3;
  startPos: THREE.Vector3;
  targetPos: THREE.Vector3;
  currentScale: THREE.Vector3;
  targetScale: THREE.Vector3;
  arcHeight: number;
  animStartTime: number;
  animDuration: number;
  delayMs: number;
  data: PlacedBox;
}

function fitIsoCameraToBounds(
  container: ContainerSpec,
  aspect: number,
  fovDeg: number,
  includeDock: boolean,
  proofOpen: boolean,
  includeRig = false,
  compareMode = false,
): { pos: [number, number, number]; target: [number, number, number] } {
  const L = container.lengthMm * MM;
  const W = container.widthMm * MM;
  const H = container.heightMm * MM;
  const halfL = L * 0.5;
  const halfW = W * 0.5;

  const isPortrait = aspect < 0.85;
  const minX = includeRig ? -halfL - 5.5 : -halfL - 0.35;
  const maxX = compareMode
    ? halfL + 4.45
    : includeRig
      ? halfL + 1.45
      : includeDock
        ? halfL + 4.95
        : halfL + 0.55;
  const minY = includeRig ? -0.55 : -0.05;
  const maxY = includeRig ? H + 2.35 : H + 0.45;
  const minZ = compareMode ? -halfW - 4.4 : -halfW - (includeRig ? 0.9 : 0.45);
  const maxZ = compareMode ? halfW + 4.4 : halfW + (includeRig ? 0.9 : 0.45);

  // Classic Apple Pro / Shapr3D 3/4 architectural elevation (front-left wind-tunnel hero angle in Drive Sim)
  const dir = compareMode
    ? includeRig
      ? isPortrait
        ? new THREE.Vector3(-0.22, 0.5, 0.84).normalize()
        : new THREE.Vector3(-0.26, 0.48, 0.84).normalize()
      : isPortrait
        ? new THREE.Vector3(0.24, 0.52, 0.82).normalize()
        : new THREE.Vector3(0.3, 0.48, 0.82).normalize()
    : includeRig
      ? isPortrait
        ? new THREE.Vector3(-0.26, 0.3, 0.92).normalize()
        : new THREE.Vector3(-0.34, 0.24, 0.91).normalize()
      : isPortrait
        ? new THREE.Vector3(0.36, 0.44, 0.82).normalize()
        : new THREE.Vector3(0.56, 0.36, 0.75).normalize();

  // Gently offset right-target when proof sheet opens or to keep tractor+trailer clear of floating right inspector
  const proofOffsetX = proofOpen && !isPortrait ? L * 0.22 : 0;
  const rigOffsetX = compareMode
    ? !isPortrait && !proofOpen
      ? 1.5
      : 0
    : includeRig && !isPortrait && !proofOpen
      ? 1.35
      : 0;
  const centerX =
    (minX + maxX) * 0.5 + (compareMode || includeRig || includeDock ? 0 : 0.4) + rigOffsetX + proofOffsetX;
  const centerY = compareMode
    ? isPortrait
      ? H * 0.38
      : H * 0.48
    : includeRig
      ? isPortrait
        ? H * 0.52
        : H * 0.46
      : isPortrait
        ? -H * 0.08
        : H * 0.42;
  const target = new THREE.Vector3(centerX, centerY, 0);

  const forward = dir.clone().negate();
  const up = new THREE.Vector3(0, 1, 0);
  const right = new THREE.Vector3().crossVectors(forward, up).normalize();
  const camUp = new THREE.Vector3().crossVectors(right, forward).normalize();

  const halfFovRad = THREE.MathUtils.degToRad(fovDeg * 0.5);
  const tanV = Math.tan(halfFovRad);
  const tanH = tanV * Math.max(0.36, aspect);

  // Generous studio breathing room (keep tractor + 40ft container + CFD ribbons clear of floating islands)
  const fillX = compareMode
    ? isPortrait
      ? 0.9
      : proofOpen
        ? 0.62
        : 0.72
    : includeRig
      ? isPortrait
        ? 0.9
        : proofOpen
          ? 0.58
          : 0.7
      : isPortrait
        ? 0.84
        : proofOpen
          ? 0.62
          : includeDock
            ? 0.72
            : 0.66;
  const fillY = compareMode
    ? isPortrait
      ? 0.56
      : 0.62
    : includeRig
      ? isPortrait
        ? 0.56
        : 0.58
      : isPortrait
        ? 0.42
        : 0.64;

  const xs = [minX, maxX];
  const ys = [minY, maxY];
  const zs = [minZ, maxZ];
  let reqDist = 11.5;

  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const rel = new THREE.Vector3(x - target.x, y - target.y, z - target.z);
        const rx = Math.abs(rel.dot(right));
        const ry = Math.abs(rel.dot(camUp));
        const rz = rel.dot(dir);
        reqDist = Math.max(reqDist, rz + rx / (tanH * fillX), rz + ry / (tanV * fillY));
      }
    }
  }

  const camPos = target.clone().addScaledVector(dir, reqDist);
  return {
    pos: [camPos.x, camPos.y, camPos.z],
    target: [target.x, target.y, target.z],
  };
}

function getCameraViews(
  container: ContainerSpec,
  aspect = 1.6,
  fovDeg = 32,
  includeDock = false,
  proofOpen = false,
  includeRig = false,
  compareMode = false,
): Record<
  CameraPreset,
  { pos: [number, number, number]; target: [number, number, number] }
> {
  const L = container.lengthMm * MM;
  const halfL = L * 0.5;
  const baseScale =
    Math.max(0.76, L / 12.032) * (compareMode ? 1.38 : includeRig ? 1.24 : 1.0);
  const isPortrait = aspect < 0.85;
  const portraitBoost = isPortrait ? 1.0 / Math.max(0.38, aspect) : aspect < 1.15 ? 1.2 : 1.0;
  const scale = baseScale * portraitBoost;
  const centerX = compareMode
    ? includeRig
      ? -0.4
      : 1.4
    : includeRig
      ? -1.8
      : includeDock
        ? 1.8 * baseScale
        : 0.35 * baseScale;
  return {
    iso: fitIsoCameraToBounds(
      container,
      aspect,
      fovDeg,
      includeDock,
      proofOpen,
      includeRig,
      compareMode,
    ),
    side: {
      pos: [centerX, isPortrait ? 1.75 : 2.6, 18.2 * scale],
      target: [centerX, isPortrait ? 1.0 : 1.45, 0.0],
    },
    top: {
      pos: [centerX, 19.4 * scale, 0.14],
      target: [centerX, 1.0, 0.0],
    },
    dock: {
      pos: [
        halfL + 8.0 * (isPortrait ? 1.65 : 1),
        4.3 * (isPortrait ? 1.35 : 1),
        7.2 * (isPortrait ? 1.65 : 1),
      ],
      target: [halfL + 2.1, 1.05, compareMode ? -2.2 : 0.0],
    },
  };
}

export const ContainerArena3D: React.FC<ContainerArena3DProps> = ({
  container,
  placements,
  verification,
  activeMiner,
  activeAttack,
  xrayMode,
  explodeAmount,
  cameraPreset,
  cameraResetNonce,
  cameraFocusZone = null,
  cameraFocusNonce = 0,
  proofOpen,
  selectedBoxId,
  activeStepBoxId = null,
  driveSim,
  compareLane,
  editMode = false,
  snapEnabled = true,
  dragFeedback = null,
  onCrateDragStart,
  onCrateDragMove,
  onCrateDragEnd,
  onSafetyTelemetry,
  onSelectBox,
  onHoverBox,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [callouts, setCallouts] = useState<ProjectedCallout[]>([]);

  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const dockMeshRef = useRef<THREE.Mesh | null>(null);
  const studioFloorRef = useRef<THREE.Mesh | null>(null);
  const contactShadowRef = useRef<THREE.Mesh | null>(null);
  const rearDoorsGroupRef = useRef<THREE.Group | null>(null);
  const gradePivotRef = useRef<THREE.Group | null>(null);
  const rigPivotRef = useRef<THREE.Group | null>(null);
  const truckRigRef = useRef<TruckRigController | null>(null);
  // Synchronized Rear/Left Compare Lane (Baseline FFD · 2 Trucks)
  const compareGradePivotRef = useRef<THREE.Group | null>(null);
  const compareRigPivotRef = useRef<THREE.Group | null>(null);
  const compareTruckRigRef = useRef<TruckRigController | null>(null);
  const compareCargoGroupRef = useRef<THREE.Group | null>(null);
  const compareOverlayGroupRef = useRef<THREE.Group | null>(null);
  const compareDockMeshRef = useRef<THREE.Mesh | null>(null);
  const compareContactShadowRef = useRef<THREE.Mesh | null>(null);
  const compareBoxMapRef = useRef<Map<string, BoxAnimState>>(new Map());
  const compareLaneRef = useRef<CompareLaneData | undefined>(compareLane);
  const laneOffsetZRef = useRef<number>(0);
  const floorHeatmapGroupRef = useRef<THREE.Group | null>(null);
  const roadRefGroupRef = useRef<THREE.Group | null>(null);
  const roadDashMeshesRef = useRef<THREE.Mesh[]>([]);
  const slopeBaselineRef = useRef<THREE.Line | null>(null);
  const slopeAngleArcRef = useRef<THREE.Line | null>(null);
  const gradeOverlayGroupRef = useRef<THREE.Group | null>(null);
  const lashingGroupRef = useRef<THREE.Group | null>(null);
  const impactRippleGroupRef = useRef<THREE.Group | null>(null);
  const crateClearanceRef = useRef<Map<string, CrateClearance>>(new Map());
  const worstCrateRef = useRef<{
    id: string | null;
    ratio: number | null;
    pos: THREE.Vector3;
  }>({ id: null, ratio: 0, pos: new THREE.Vector3(0, 0.9, 0) });
  const boxMapRef = useRef<Map<string, BoxAnimState>>(new Map());
  const cargoGroupRef = useRef<THREE.Group | null>(null);
  const overlayGroupRef = useRef<THREE.Group | null>(null);
  const supportGroupRef = useRef<THREE.Group | null>(null);
  const editSelectionCageRef = useRef<THREE.LineSegments | null>(null);
  const ghostSnapGroupRef = useRef<THREE.Group | null>(null);
  const cogGroupRef = useRef<THREE.Group | null>(null);
  const cogTargetPosRef = useRef<THREE.Vector3>(new THREE.Vector3(0, 1.0, 0));
  const cogCurrentPosRef = useRef<THREE.Vector3>(new THREE.Vector3(0, 1.0, 0));
  const safeZoneMeshRef = useRef<THREE.LineSegments | null>(null);
  const reeferPlaneMatRef = useRef<THREE.MeshBasicMaterial | null>(null);
  const hoveredIdRef = useRef<string | null>(null);
  const selectedIdRef = useRef<string | null>(selectedBoxId);
  const activeStepIdRef = useRef<string | null>(activeStepBoxId);
  const xrayRef = useRef<boolean>(xrayMode);
  const explodeRef = useRef<number>(explodeAmount);
  const verificationRef = useRef<VerificationResult>(verification);
  const activeMinerRef = useRef<MinerId>(activeMiner);
  const activeAttackRef = useRef<AttackId>(activeAttack);
  const placementsRef = useRef<PlacedBox[]>(placements);
  const containerRef = useRef<ContainerSpec>(container);
  const proofOpenRef = useRef<boolean>(proofOpen);
  const driveSimRef = useRef<DriveSimConfig>(driveSim);
  const editModeRef = useRef<boolean>(editMode);
  const snapEnabledRef = useRef<boolean>(snapEnabled);
  const dragFeedbackRef = useRef(dragFeedback);
  const dragStateRef = useRef<{
    boxId: string;
    pointerId: number;
    planeY: number;
    offsetX: number;
    offsetZ: number;
    hasDragged: boolean;
  } | null>(null);
  const simClockRef = useRef<{ lastNow: number; phaseSec: number; roadOffset: number }>({
    lastNow: 0,
    phaseSec: 0,
    roadOffset: 0,
  });
  const rigPoseRef = useRef<{
    gradePitchZ: number;
    gradeLiftY: number;
    bodyPitchZ: number;
    rollX: number;
    heaveY: number;
  }>({
    gradePitchZ: 0,
    gradeLiftY: 0,
    bodyPitchZ: 0,
    rollX: 0,
    heaveY: 0,
  });
  const camTransitionRef = useRef<{
    active: boolean;
    startTime: number;
    duration: number;
    fromPos: THREE.Vector3;
    toPos: THREE.Vector3;
    fromTarget: THREE.Vector3;
    toTarget: THREE.Vector3;
  } | null>(null);

  selectedIdRef.current = selectedBoxId;
  activeStepIdRef.current = activeStepBoxId;
  xrayRef.current = xrayMode;
  explodeRef.current = explodeAmount;
  verificationRef.current = verification;
  activeMinerRef.current = activeMiner;
  activeAttackRef.current = activeAttack;
  placementsRef.current = placements;
  containerRef.current = container;
  proofOpenRef.current = proofOpen;
  driveSimRef.current = driveSim;
  compareLaneRef.current = compareLane;
  editModeRef.current = editMode;
  snapEnabledRef.current = snapEnabled;
  dragFeedbackRef.current = dragFeedback;

  const onSelectBoxRef = useRef(onSelectBox);
  const onHoverBoxRef = useRef(onHoverBox);
  const onCrateDragStartRef = useRef(onCrateDragStart);
  const onCrateDragMoveRef = useRef(onCrateDragMove);
  const onCrateDragEndRef = useRef(onCrateDragEnd);
  const onSafetyTelemetryRef = useRef(onSafetyTelemetry);
  onSelectBoxRef.current = onSelectBox;
  onHoverBoxRef.current = onHoverBox;
  onCrateDragStartRef.current = onCrateDragStart;
  onCrateDragMoveRef.current = onCrateDragMove;
  onCrateDragEndRef.current = onCrateDragEnd;
  onSafetyTelemetryRef.current = onSafetyTelemetry;

  const hasStranded = verification.strandedCount > 0;

  // ---------------------------------------------------------------------------
  // 1. Initialize Apple Pro x Shapr3D Daylight Studio Scene
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    const width = mount.clientWidth || 1280;
    const height = mount.clientHeight || 720;
    const initAspect = width / height;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0xf5f5f7);
    const fog = new THREE.FogExp2(0xf5f5f7, initAspect < 0.85 ? 0.0028 : 0.0068);
    scene.fog = fog;
    sceneRef.current = scene;

    const initialIncludeDock = verificationRef.current.strandedCount > 0;
    const initialViews = getCameraViews(
      container,
      initAspect,
      32,
      initialIncludeDock,
      proofOpenRef.current,
    );
    const camera = new THREE.PerspectiveCamera(32, initAspect, 0.1, 220);
    camera.position.set(...initialViews.iso.pos);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
    });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.03;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.domElement.setAttribute('role', 'img');
    renderer.domElement.setAttribute(
      'aria-label',
      'Interactive 3D cargo container packing arena',
    );
    mount.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.set(...initialViews.iso.target);
    controls.enableDamping = true;
    controls.dampingFactor = 0.075;
    controls.minDistance = 4.2;
    controls.maxDistance = 110;
    controls.maxPolarAngle = Math.PI * 0.488;
    controls.update();
    controlsRef.current = controls;

    const onControlStart = () => {
      if (camTransitionRef.current) camTransitionRef.current.active = false;
    };
    controls.addEventListener('start', onControlStart);

    // ---- Architectural Daylight Studio Lighting ----
    const hemi = new THREE.HemisphereLight(0xffffff, 0xe4e6eb, 1.38);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xfffdf8, 1.52);
    keyLight.position.set(11.5, 19.0, 12.0);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(2048, 2048);
    keyLight.shadow.camera.near = 2;
    keyLight.shadow.camera.far = 48;
    keyLight.shadow.camera.left = -13;
    keyLight.shadow.camera.right = 15;
    keyLight.shadow.camera.top = 10;
    keyLight.shadow.camera.bottom = -10;
    keyLight.shadow.bias = -0.00035;
    keyLight.shadow.radius = 4;
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xeef4ff, 0.72);
    fillLight.position.set(-12.0, 10.5, -10.0);
    scene.add(fillLight);

    const frontBounce = new THREE.DirectionalLight(0xfafbfc, 0.42);
    frontBounce.position.set(-7.5, 6.0, 13.0);
    scene.add(frontBounce);

    // ---- Seamless Pure #f5f5f7 Studio Sweep + Real Soft Cast Shadows ----
    const studioFloor = new THREE.Mesh(
      new THREE.PlaneGeometry(260, 260),
      new THREE.ShadowMaterial({
        color: 0x1d1d1f,
        opacity: 0.14,
      }),
    );
    studioFloor.rotation.x = -Math.PI / 2;
    studioFloor.position.y = -0.062;
    studioFloor.receiveShadow = true;
    scene.add(studioFloor);
    studioFloorRef.current = studioFloor;

    const L = container.lengthMm * MM;
    const W = container.widthMm * MM;
    const H = container.heightMm * MM;
    const halfL = L * 0.5;
    const halfW = W * 0.5;

    const contactTex = createContactShadowTexture();
    const contactShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(L * 1.34, W * 2.1),
      new THREE.MeshBasicMaterial({
        map: contactTex,
        transparent: true,
        depthWrite: false,
        opacity: 0.78,
      }),
    );
    contactShadow.rotation.x = -Math.PI / 2;
    contactShadow.position.set(0.22, -0.056, 0.14);
    scene.add(contactShadow);
    contactShadowRef.current = contactShadow;

    // ---- Road Grade Pivot + Sprung Rigid-Body Container & Class-8 Semi-Truck Rig ----
    const gradePivotGroup = new THREE.Group();
    scene.add(gradePivotGroup);
    gradePivotRef.current = gradePivotGroup;

    const rigPivotGroup = new THREE.Group();
    gradePivotGroup.add(rigPivotGroup);
    rigPivotRef.current = rigPivotGroup;

    const truckRig = createTruckRig3D(container);
    gradePivotGroup.add(truckRig.roadAndAxlesGroup);
    gradePivotGroup.add(truckRig.aeroGroup);
    rigPivotGroup.add(truckRig.tractorSprungGroup);
    truckRigRef.current = truckRig;

    // ---- Ground-Fixed Slope Reference Baseline & Moving Highway Reference Dashes ----
    const roadRefGroup = new THREE.Group();
    roadRefGroup.visible = false;
    scene.add(roadRefGroup);
    roadRefGroupRef.current = roadRefGroup;

    const baselinePts = [
      new THREE.Vector3(-halfL - 0.85, -0.025, halfW + 0.42),
      new THREE.Vector3(halfL + 0.85, -0.025, halfW + 0.42),
    ];
    const slopeBaseline = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(baselinePts),
      new THREE.LineDashedMaterial({
        color: 0x6e7684,
        dashSize: 0.34,
        gapSize: 0.18,
        transparent: true,
        opacity: 0.85,
      }),
    );
    slopeBaseline.computeLineDistances();
    roadRefGroup.add(slopeBaseline);
    slopeBaselineRef.current = slopeBaseline;

    const arcInitPts = [
      new THREE.Vector3(-halfL, -0.025, halfW + 0.42),
      new THREE.Vector3(halfL, -0.025, halfW + 0.42),
    ];
    const slopeAngleArc = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(arcInitPts),
      new THREE.LineBasicMaterial({
        color: 0x0066cc,
        transparent: true,
        opacity: 0.72,
      }),
    );
    roadRefGroup.add(slopeAngleArc);
    slopeAngleArcRef.current = slopeAngleArc;

    // Architectural road speed dashes (visible during active Drive Sim)
    const roadDashMeshes: THREE.Mesh[] = [];
    const dashGeom = new THREE.PlaneGeometry(1.15, 0.065);
    const dashMat = new THREE.MeshBasicMaterial({
      color: 0x8d95a3,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
    });
    for (let i = 0; i < 8; i++) {
      for (const zSide of [-halfW - 0.95, halfW + 0.95]) {
        const dash = new THREE.Mesh(dashGeom, dashMat);
        dash.rotation.x = -Math.PI / 2;
        dash.position.set(-halfL - 4 + i * 2.8, -0.048, zSide);
        dash.userData.baseIndex = i;
        dash.visible = false;
        roadRefGroup.add(dash);
        roadDashMeshes.push(dash);
      }
    }
    roadDashMeshesRef.current = roadDashMeshes;

    // ---- Architectural ISO Container Frame (Anodized Satin Aluminum) ----
    const frameGroup = new THREE.Group();
    rigPivotGroup.add(frameGroup);

    const floorTex = createContainerFloorTexture(container.lengthMm);
    const deckMesh = new THREE.Mesh(
      new THREE.BoxGeometry(L, 0.052, W),
      new THREE.MeshStandardMaterial({
        map: floorTex,
        roughness: 0.76,
        metalness: 0.08,
      }),
    );
    deckMesh.position.set(0, -0.026, 0);
    deckMesh.receiveShadow = true;
    frameGroup.add(deckMesh);

    const dockTex = createLoadingDockTexture();
    const dockMesh = new THREE.Mesh(
      new THREE.BoxGeometry(6.4, 0.04, 5.0),
      new THREE.MeshStandardMaterial({
        map: dockTex,
        roughness: 0.9,
        metalness: 0.04,
        transparent: true,
        opacity: 1,
      }),
    );
    dockMesh.position.set(halfL + 3.25, -0.036, 0);
    dockMesh.receiveShadow = true;
    dockMesh.visible = initialIncludeDock;
    scene.add(dockMesh);
    dockMeshRef.current = dockMesh;

    const railMat = new THREE.MeshStandardMaterial({
      color: 0xb7bdc7,
      roughness: 0.42,
      metalness: 0.28,
    });
    const postMat = new THREE.MeshStandardMaterial({
      color: 0xc8ced8,
      roughness: 0.36,
      metalness: 0.32,
    });
    const frameEdgeMat = new THREE.LineBasicMaterial({
      color: 0x7e8591,
      transparent: true,
      opacity: 0.52,
    });

    const addBeam = (
      x: number,
      y: number,
      z: number,
      sx: number,
      sy: number,
      sz: number,
      mat = railMat,
      withEdges = false,
    ) => {
      const geom = new THREE.BoxGeometry(sx, sy, sz);
      const m = new THREE.Mesh(geom, mat);
      m.position.set(x, y, z);
      m.castShadow = true;
      m.receiveShadow = true;
      frameGroup.add(m);
      if (withEdges) {
        const edge = new THREE.LineSegments(new THREE.EdgesGeometry(geom), frameEdgeMat);
        edge.position.copy(m.position);
        frameGroup.add(edge);
      }
    };

    const t = 0.056;
    // 4 Longitudinal rails
    addBeam(0, H + t * 0.5, -halfW - t * 0.5, L + t * 2, t, t, railMat, true);
    addBeam(0, H + t * 0.5, halfW + t * 0.5, L + t * 2, t, t, railMat, true);
    addBeam(0, -t * 0.5, -halfW - t * 0.5, L + t * 2, t, t, railMat, true);
    addBeam(0, -t * 0.5, halfW + t * 0.5, L + t * 2, t, t, railMat, true);

    // 4 Corner posts & machined ISO corner castings
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        addBeam(
          sx * (halfL + t * 0.5),
          H * 0.5,
          sz * (halfW + t * 0.5),
          t * 1.25,
          H + t * 2,
          t * 1.25,
          postMat,
          true,
        );
        addBeam(
          sx * (halfL + t * 0.5),
          H + t * 0.5,
          sz * (halfW + t * 0.5),
          0.14,
          0.14,
          0.14,
          postMat,
          true,
        );
        addBeam(
          sx * (halfL + t * 0.5),
          0.02,
          sz * (halfW + t * 0.5),
          0.14,
          0.14,
          0.14,
          postMat,
          true,
        );
      }
    }

    // Front & rear crossbars
    addBeam(-halfL - t * 0.5, H + t * 0.5, 0, t, t, W + t * 2, postMat, true);
    addBeam(halfL + t * 0.5, H + t * 0.5, 0, t, t, W + t * 2, postMat, true);
    addBeam(-halfL - t * 0.5, -t * 0.5, 0, t, t, W + t * 2, postMat, true);

    // Subtle structural side & roof ribs
    const ribMat = new THREE.MeshStandardMaterial({
      color: 0xc2c7d0,
      roughness: 0.48,
      metalness: 0.24,
      transparent: true,
      opacity: 0.65,
    });
    for (let x = -halfL + 2.0; x < halfL; x += 2.0) {
      addBeam(x, H * 0.5, -halfW - 0.02, 0.024, H, 0.024, ribMat);
      addBeam(x, H + 0.02, 0, 0.024, 0.024, W, ribMat);
    }

    // Whisper-light frosted architectural back & front panels
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0xdbe0e8,
      roughness: 0.24,
      metalness: 0.05,
      transparent: true,
      opacity: 0.12,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const backWall = new THREE.Mesh(new THREE.PlaneGeometry(L, H), glassMat);
    backWall.position.set(0, H * 0.5, -halfW - 0.01);
    frameGroup.add(backWall);

    const frontWall = new THREE.Mesh(new THREE.PlaneGeometry(W, H), glassMat);
    frontWall.rotation.y = Math.PI / 2;
    frontWall.position.set(-halfL - 0.01, H * 0.5, 0);
    frameGroup.add(frontWall);

    // Subtle open rear doors (anodized frosted silver — hidden in highway Drive Sim Rig mode)
    const rearDoorsGroup = new THREE.Group();
    frameGroup.add(rearDoorsGroup);
    rearDoorsGroupRef.current = rearDoorsGroup;

    const doorMat = new THREE.MeshStandardMaterial({
      color: 0xd7dce4,
      roughness: 0.5,
      metalness: 0.22,
      transparent: true,
      opacity: 0.5,
    });
    const doorEdgeMat = new THREE.LineBasicMaterial({
      color: 0x8a919c,
      transparent: true,
      opacity: 0.68,
    });
    for (const side of [-1, 1]) {
      const doorPivot = new THREE.Group();
      doorPivot.position.set(halfL + 0.04, 0, side * (halfW + 0.03));
      doorPivot.rotation.y = side === 1 ? -Math.PI * 0.74 : Math.PI * 0.74;

      const doorW = W * 0.49;
      const doorGeom = new THREE.BoxGeometry(0.04, H - 0.04, doorW);
      const doorMesh = new THREE.Mesh(doorGeom, doorMat);
      doorMesh.position.set(0, H * 0.5, -side * doorW * 0.5);
      doorPivot.add(doorMesh);

      const doorEdges = new THREE.LineSegments(new THREE.EdgesGeometry(doorGeom), doorEdgeMat);
      doorEdges.position.copy(doorMesh.position);
      doorPivot.add(doorEdges);
      rearDoorsGroup.add(doorPivot);
    }

    // ---- ISO 1496-2 Red Load Line Plane (2,420 mm Refrigerated Air Plenum) ----
    reeferPlaneMatRef.current = null;
    if (container.reeferMaxLoadHeightMm !== null) {
      const redY = container.reeferMaxLoadHeightMm * MM;
      const reeferPlaneMat = new THREE.MeshBasicMaterial({
        color: 0xd93025,
        transparent: true,
        opacity: 0.05,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const reeferPlane = new THREE.Mesh(new THREE.PlaneGeometry(L - 0.04, W - 0.04), reeferPlaneMat);
      reeferPlane.rotation.x = -Math.PI / 2;
      reeferPlane.position.set(0, redY, 0);
      reeferPlane.renderOrder = 3;
      frameGroup.add(reeferPlane);
      reeferPlaneMatRef.current = reeferPlaneMat;

      // Crisp dashed crimson perimeter on all 4 container walls at 2,420 mm
      const redLoopPts = [
        new THREE.Vector3(-halfL, redY, -halfW),
        new THREE.Vector3(halfL, redY, -halfW),
        new THREE.Vector3(halfL, redY, halfW),
        new THREE.Vector3(-halfL, redY, halfW),
        new THREE.Vector3(-halfL, redY, -halfW),
      ];
      const redLoopGeom = new THREE.BufferGeometry().setFromPoints(redLoopPts);
      const redLoopMat = new THREE.LineDashedMaterial({
        color: 0xc5221f,
        dashSize: 0.28,
        gapSize: 0.16,
        transparent: true,
        opacity: 0.86,
      });
      const redLoopLine = new THREE.Line(redLoopGeom, redLoopMat);
      redLoopLine.computeLineDistances();
      redLoopLine.renderOrder = 4;
      frameGroup.add(redLoopLine);
    }

    // ---- Safe Axle CoG Window on Floor (visible clearly in X-Ray / Top) ----
    const { safeCogBox } = container;
    const szLen = (safeCogBox.xMaxRatio - safeCogBox.xMinRatio) * L;
    const szWid = (safeCogBox.zMaxRatio - safeCogBox.zMinRatio) * W;
    const szCx = ((safeCogBox.xMinRatio + safeCogBox.xMaxRatio) * 0.5 - 0.5) * L;
    const szCz = ((safeCogBox.zMinRatio + safeCogBox.zMaxRatio) * 0.5 - 0.5) * W;

    const safeZoneGeom = new THREE.EdgesGeometry(new THREE.BoxGeometry(szLen, 0.02, szWid));
    const safeZoneLines = new THREE.LineSegments(
      safeZoneGeom,
      new THREE.LineBasicMaterial({ color: 0x137333, transparent: true, opacity: 0.65 }),
    );
    safeZoneLines.position.set(szCx, 0.015, szCz);
    frameGroup.add(safeZoneLines);
    safeZoneMeshRef.current = safeZoneLines;

    // ---- Live 3D Center-of-Gravity Plumb Reticle (shown in X-Ray mode for CAD clarity) ----
    const cogGroup = new THREE.Group();
    const cogCore = new THREE.Mesh(
      new THREE.SphereGeometry(0.095, 20, 20),
      new THREE.MeshBasicMaterial({ color: 0x137333 }),
    );
    cogCore.name = 'cogCore';
    cogGroup.add(cogCore);

    const cogRingOuter = new THREE.Mesh(
      new THREE.RingGeometry(0.16, 0.2, 32),
      new THREE.MeshBasicMaterial({
        color: 0x137333,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.85,
      }),
    );
    cogRingOuter.rotation.x = -Math.PI / 2;
    cogRingOuter.name = 'cogRing';
    cogGroup.add(cogRingOuter);

    const cogPlumbGeom = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 1.8, 0),
      new THREE.Vector3(0, -1, 0),
    ]);
    const cogPlumb = new THREE.Line(
      cogPlumbGeom,
      new THREE.LineBasicMaterial({ color: 0x137333, transparent: true, opacity: 0.72 }),
    );
    cogPlumb.name = 'cogPlumb';
    cogGroup.add(cogPlumb);

    const floorDot = new THREE.Mesh(
      new THREE.RingGeometry(0.12, 0.18, 24),
      new THREE.MeshBasicMaterial({
        color: 0x137333,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.85,
      }),
    );
    floorDot.rotation.x = -Math.PI / 2;
    floorDot.name = 'cogFloorDot';
    cogGroup.add(floorDot);
    cogGroup.visible = xrayRef.current;
    rigPivotGroup.add(cogGroup);
    cogGroupRef.current = cogGroup;

    // Dynamic groups inside rigid rig pivot
    const floorHeatmapGroup = new THREE.Group();
    rigPivotGroup.add(floorHeatmapGroup);
    floorHeatmapGroupRef.current = floorHeatmapGroup;

    const cargoGroup = new THREE.Group();
    rigPivotGroup.add(cargoGroup);
    cargoGroupRef.current = cargoGroup;

    const overlayGroup = new THREE.Group();
    rigPivotGroup.add(overlayGroup);
    overlayGroupRef.current = overlayGroup;

    const gradeOverlayGroup = new THREE.Group();
    rigPivotGroup.add(gradeOverlayGroup);
    gradeOverlayGroupRef.current = gradeOverlayGroup;

    const lashingGroup = new THREE.Group();
    rigPivotGroup.add(lashingGroup);
    lashingGroupRef.current = lashingGroup;

    // Crisp 3D Concentric Impact Ripple Ring on #1 Stressed Zone (hidden on cold load)
    const impactRippleGroup = new THREE.Group();
    impactRippleGroup.visible = false;
    const rippleInnerMat = new THREE.MeshBasicMaterial({
      color: 0xdc2626,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide,
      depthWrite: false,
      depthTest: false,
    });
    const rippleInner = new THREE.Mesh(new THREE.RingGeometry(0.18, 0.24, 36), rippleInnerMat);
    rippleInner.name = 'rippleInner';
    rippleInner.renderOrder = 14;
    impactRippleGroup.add(rippleInner);

    const rippleOuterMat = new THREE.MeshBasicMaterial({
      color: 0xef4444,
      transparent: true,
      opacity: 0.55,
      side: THREE.DoubleSide,
      depthWrite: false,
      depthTest: false,
    });
    const rippleOuter = new THREE.Mesh(new THREE.RingGeometry(0.32, 0.37, 36), rippleOuterMat);
    rippleOuter.name = 'rippleOuter';
    rippleOuter.renderOrder = 14;
    impactRippleGroup.add(rippleOuter);
    rigPivotGroup.add(impactRippleGroup);
    impactRippleGroupRef.current = impactRippleGroup;

    const supportGroup = new THREE.Group();
    rigPivotGroup.add(supportGroup);
    supportGroupRef.current = supportGroup;

    // ---- Direct 3D Edit Mode Selection Outline Cage & Ghost Snap Shadow ----
    const editCageGeom = new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1));
    const editSelectionCage = new THREE.LineSegments(
      editCageGeom,
      new THREE.LineBasicMaterial({
        color: 0x0066cc,
        transparent: true,
        opacity: 0.96,
        depthTest: false,
      }),
    );
    editSelectionCage.visible = false;
    editSelectionCage.renderOrder = 12;
    rigPivotGroup.add(editSelectionCage);
    editSelectionCageRef.current = editSelectionCage;

    const ghostSnapGroup = new THREE.Group();
    ghostSnapGroup.visible = false;
    const ghostPad = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({
        color: 0x0066cc,
        transparent: true,
        opacity: 0.2,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    ghostPad.rotation.x = -Math.PI / 2;
    ghostPad.name = 'ghostPad';
    ghostPad.renderOrder = 5;
    ghostSnapGroup.add(ghostPad);

    const ghostWire = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 0.016, 1)),
      new THREE.LineBasicMaterial({
        color: 0x0066cc,
        transparent: true,
        opacity: 0.88,
      }),
    );
    ghostWire.name = 'ghostWire';
    ghostWire.renderOrder = 6;
    ghostSnapGroup.add(ghostWire);

    const ghostDropGeom = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(-0.5, 0, -0.5),
      new THREE.Vector3(-0.5, 1, -0.5),
      new THREE.Vector3(0.5, 0, -0.5),
      new THREE.Vector3(0.5, 1, -0.5),
      new THREE.Vector3(-0.5, 0, 0.5),
      new THREE.Vector3(-0.5, 1, 0.5),
      new THREE.Vector3(0.5, 0, 0.5),
      new THREE.Vector3(0.5, 1, 0.5),
    ]);
    const ghostDrops = new THREE.LineSegments(
      ghostDropGeom,
      new THREE.LineBasicMaterial({
        color: 0x0066cc,
        transparent: true,
        opacity: 0.56,
      }),
    );
    ghostDrops.name = 'ghostDrops';
    ghostDrops.visible = false;
    ghostSnapGroup.add(ghostDrops);
    rigPivotGroup.add(ghostSnapGroup);
    ghostSnapGroupRef.current = ghostSnapGroup;

    // ---- Synchronized Compare Lane (Rear/Left: Baseline FFD · 2 Trucks, hidden on cold load) ----
    const compareGradePivot = new THREE.Group();
    compareGradePivot.visible = false;
    scene.add(compareGradePivot);
    compareGradePivotRef.current = compareGradePivot;

    const compareRigPivot = new THREE.Group();
    compareGradePivot.add(compareRigPivot);
    compareRigPivotRef.current = compareRigPivot;

    const compareContactShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(L * 1.48, W * 2.1),
      new THREE.MeshBasicMaterial({
        map: contactTex,
        transparent: true,
        depthWrite: false,
        opacity: 0.64,
      }),
    );
    compareContactShadow.rotation.x = -Math.PI / 2;
    compareContactShadow.position.set(0.85, -0.056, -3.05);
    compareContactShadow.visible = false;
    scene.add(compareContactShadow);
    compareContactShadowRef.current = compareContactShadow;

    const compareDockMesh = new THREE.Mesh(
      new THREE.BoxGeometry(5.6, 0.04, 4.4),
      new THREE.MeshStandardMaterial({
        map: dockTex,
        roughness: 0.9,
        metalness: 0.04,
        transparent: true,
        opacity: 0.95,
      }),
    );
    compareDockMesh.position.set(halfL + 2.95, -0.036, 0);
    compareDockMesh.receiveShadow = true;
    compareRigPivot.add(compareDockMesh);
    compareDockMeshRef.current = compareDockMesh;

    const compareFrameGroup = new THREE.Group();
    compareRigPivot.add(compareFrameGroup);

    const compareDeck = new THREE.Mesh(
      new THREE.BoxGeometry(L, 0.052, W),
      new THREE.MeshStandardMaterial({
        map: floorTex,
        roughness: 0.78,
        metalness: 0.08,
      }),
    );
    compareDeck.position.set(0, -0.026, 0);
    compareDeck.receiveShadow = true;
    compareFrameGroup.add(compareDeck);

    const addCompareBeam = (
      x: number,
      y: number,
      z: number,
      sx: number,
      sy: number,
      sz: number,
      mat = railMat,
    ) => {
      const geom = new THREE.BoxGeometry(sx, sy, sz);
      const m = new THREE.Mesh(geom, mat);
      m.position.set(x, y, z);
      m.castShadow = true;
      compareFrameGroup.add(m);
    };
    addCompareBeam(0, H + t * 0.5, -halfW - t * 0.5, L + t * 2, t, t);
    addCompareBeam(0, H + t * 0.5, halfW + t * 0.5, L + t * 2, t, t);
    addCompareBeam(0, -t * 0.5, -halfW - t * 0.5, L + t * 2, t, t);
    addCompareBeam(0, -t * 0.5, halfW + t * 0.5, L + t * 2, t, t);
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        addCompareBeam(
          sx * (halfL + t * 0.5),
          H * 0.5,
          sz * (halfW + t * 0.5),
          t * 1.2,
          H + t * 2,
          t * 1.2,
          postMat,
        );
      }
    }
    addCompareBeam(-halfL - t * 0.5, H + t * 0.5, 0, t, t, W + t * 2, postMat);
    addCompareBeam(halfL + t * 0.5, H + t * 0.5, 0, t, t, W + t * 2, postMat);

    // Subtle 2nd-truck crimson wireframe silhouette behind Baseline container marking overflow trailer
    const overflowEnvelope = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(4.2, H * 0.92, W)),
      new THREE.LineBasicMaterial({
        color: 0xc5221f,
        transparent: true,
        opacity: 0.42,
      }),
    );
    overflowEnvelope.position.set(halfL + 2.85, H * 0.46, 0);
    compareFrameGroup.add(overflowEnvelope);

    const compareCargoGroup = new THREE.Group();
    compareRigPivot.add(compareCargoGroup);
    compareCargoGroupRef.current = compareCargoGroup;

    const compareOverlayGroup = new THREE.Group();
    compareRigPivot.add(compareOverlayGroup);
    compareOverlayGroupRef.current = compareOverlayGroup;

    // ---- Raycaster Hover, Click & Direct 3D Crate Drag-and-Drop ----
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    const dragPlane = new THREE.Plane();
    const planeHitWorld = new THREE.Vector3();
    const planeHitLocal = new THREE.Vector3();
    const invRigMatrix = new THREE.Matrix4();
    const localPlaneOrigin = new THREE.Vector3();
    const localPlaneNormal = new THREE.Vector3();
    let pointerDownPos = { x: 0, y: 0 };

    const updatePointerFromClient = (clientX: number, clientY: number) => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
    };

    const getHitBox = (clientX: number, clientY: number): PlacedBox | null => {
      updatePointerFromClient(clientX, clientY);
      const meshes: THREE.Object3D[] = [];
      boxMapRef.current.forEach((st) => meshes.push(st.mesh));
      const hits = raycaster.intersectObjects(meshes, false);
      if (hits.length > 0) {
        const hitId = hits[0].object.userData.boxId as string;
        return boxMapRef.current.get(hitId)?.data ?? null;
      }
      return null;
    };

    const intersectLocalHorizontalPlane = (
      clientX: number,
      clientY: number,
      planeY: number,
    ): THREE.Vector3 | null => {
      updatePointerFromClient(clientX, clientY);
      rigPivotGroup.updateMatrixWorld();
      localPlaneOrigin.set(0, planeY, 0).applyMatrix4(rigPivotGroup.matrixWorld);
      localPlaneNormal
        .set(0, 1, 0)
        .transformDirection(rigPivotGroup.matrixWorld)
        .normalize();
      dragPlane.setFromNormalAndCoplanarPoint(localPlaneNormal, localPlaneOrigin);
      if (!raycaster.ray.intersectPlane(dragPlane, planeHitWorld)) {
        return null;
      }
      invRigMatrix.copy(rigPivotGroup.matrixWorld).invert();
      return planeHitLocal.copy(planeHitWorld).applyMatrix4(invRigMatrix);
    };

    const finishActiveDrag = (releasePointer = true): boolean => {
      const drag = dragStateRef.current;
      if (!drag) return false;
      if (releasePointer) {
        try {
          if (renderer.domElement.hasPointerCapture(drag.pointerId)) {
            renderer.domElement.releasePointerCapture(drag.pointerId);
          }
        } catch {
          // Synthetic pointer events may not hold capture
        }
      }
      dragStateRef.current = null;
      controls.enabled = true;
      if (ghostSnapGroupRef.current) {
        ghostSnapGroupRef.current.visible = false;
      }
      renderer.domElement.style.cursor = editModeRef.current ? 'grab' : 'grab';
      onCrateDragEndRef.current?.(drag.boxId);
      return true;
    };

    const onPointerMove = (ev: PointerEvent) => {
      const drag = dragStateRef.current;
      if (drag) {
        const localHit = intersectLocalHorizontalPlane(ev.clientX, ev.clientY, drag.planeY);
        const st = boxMapRef.current.get(drag.boxId);
        if (localHit && st) {
          const curContainer = containerRef.current;
          const curHalfL = curContainer.lengthMm * MM * 0.5;
          const curHalfW = curContainer.widthMm * MM * 0.5;
          const nextCenterX = localHit.x + drag.offsetX;
          const nextCenterZ = localHit.z + drag.offsetZ;
          const rawXMm = Math.round((nextCenterX + curHalfL) / MM - st.data.lx * 0.5);
          const rawYMm = Math.round((nextCenterZ + curHalfW) / MM - st.data.lz * 0.5);
          drag.hasDragged = true;
          onCrateDragMoveRef.current?.(drag.boxId, rawXMm, rawYMm, ev.altKey);
        }
        return;
      }

      const hit = getHitBox(ev.clientX, ev.clientY);
      const nextId = hit?.id ?? null;
      if (nextId !== hoveredIdRef.current) {
        hoveredIdRef.current = nextId;
        renderer.domElement.style.cursor = nextId
          ? editModeRef.current && !hit?.stranded
            ? 'grab'
            : 'pointer'
          : 'grab';
        onHoverBoxRef.current(hit);
      }
    };

    const onPointerDown = (ev: PointerEvent) => {
      pointerDownPos = { x: ev.clientX, y: ev.clientY };
      if (!editModeRef.current || ev.button !== 0) return;

      const hit = getHitBox(ev.clientX, ev.clientY);
      if (!hit || hit.stranded) return;

      const curContainer = containerRef.current;
      const boxCenter = boxWorldCenter(hit, curContainer, 0);
      const planeY = boxCenter.y;
      const localHit = intersectLocalHorizontalPlane(ev.clientX, ev.clientY, planeY);
      if (!localHit) return;

      if (camTransitionRef.current) camTransitionRef.current.active = false;
      controls.enabled = false;
      onSelectBoxRef.current(hit);

      dragStateRef.current = {
        boxId: hit.id,
        pointerId: ev.pointerId,
        planeY,
        offsetX: boxCenter.x - localHit.x,
        offsetZ: boxCenter.z - localHit.z,
        hasDragged: false,
      };

      try {
        renderer.domElement.setPointerCapture(ev.pointerId);
      } catch {
        // Ignore on synthetic events
      }
      renderer.domElement.style.cursor = 'grabbing';
      onCrateDragStartRef.current?.(hit.id);
      ev.stopPropagation();
    };

    const onPointerUp = (ev: PointerEvent) => {
      if (finishActiveDrag(true)) {
        return;
      }
      const moved = Math.hypot(ev.clientX - pointerDownPos.x, ev.clientY - pointerDownPos.y);
      if (moved > 5) return;
      const hit = getHitBox(ev.clientX, ev.clientY);
      onSelectBoxRef.current(hit);
    };

    const onPointerCancel = () => {
      finishActiveDrag(false);
    };

    const onWindowPointerUp = () => {
      finishActiveDrag(true);
    };

    renderer.domElement.addEventListener('pointermove', onPointerMove);
    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointerup', onPointerUp);
    renderer.domElement.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('pointerup', onWindowPointerUp);

    // ---- Resize Observer ----
    let lastAspect = width / height;
    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.max(320, entry.contentRect.width);
        const h = Math.max(240, entry.contentRect.height);
        const nextAspect = w / h;
        camera.aspect = nextAspect;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
        fog.density = nextAspect < 0.85 ? 0.0028 : 0.0068;
        if (Math.abs(nextAspect - lastAspect) > 0.08) {
          lastAspect = nextAspect;
          const v = getCameraViews(
            containerRef.current,
            nextAspect,
            camera.fov,
            verificationRef.current.strandedCount > 0,
            proofOpenRef.current,
            driveSimRef.current.active,
          ).iso;
          camera.position.set(...v.pos);
          controls.target.set(...v.target);
          controls.update();
        }
      }
    });
    resizeObserver.observe(mount);

    // ---- 60fps Studio Animation Loop (zero decorative pulse/blink slop) ----
    let rafId = 0;
    let lastCalloutUpdate = 0;
    const tmpVec = new THREE.Vector3();

    const animate = (now: number) => {
      rafId = requestAnimationFrame(animate);
      const reduced = prefersReducedMotion();

      // Smooth Apple Pro ease-out camera transition
      const camTr = camTransitionRef.current;
      if (camTr && camTr.active) {
        if (reduced) {
          camera.position.copy(camTr.toPos);
          controls.target.copy(camTr.toTarget);
          camTr.active = false;
        } else {
          const tRaw = Math.min(1, (now - camTr.startTime) / camTr.duration);
          // Smooth exponential-like ease-out (matches cubic-bezier(0.22, 1, 0.36, 1))
          const ease = 1 - Math.pow(1 - tRaw, 3.6);
          camera.position.lerpVectors(camTr.fromPos, camTr.toPos, ease);
          controls.target.lerpVectors(camTr.fromTarget, camTr.toTarget, ease);
          if (tRaw >= 1) camTr.active = false;
        }
      }

      controls.update();

      const ver = verificationRef.current;
      const dSim = driveSimRef.current;
      const offendingSet = new Set(ver.offendingBoxIds);
      const isXray = xrayRef.current;
      const isCheaterSpotlight =
        activeMinerRef.current === 'cheater' &&
        activeAttackRef.current !== 'clone_replay' &&
        offendingSet.size > 0;

      // ---- 60fps Equation-Driven Rig Pitch, Roll, Nose-Dive & Suspension Heave ----
      const simClock = simClockRef.current;
      const dtSec =
        simClock.lastNow > 0 ? Math.min(0.05, (now - simClock.lastNow) / 1000) : 0;
      simClock.lastNow = now;
      if (dSim.active && dSim.playing && !reduced) {
        simClock.phaseSec += dtSec;
        const speedVisual =
          dSim.maneuver === 'brake_downhill'
            ? 3.2
            : dSim.maneuver === 'rough_road'
              ? 4.4
              : dSim.maneuver === 'uphill'
                ? 4.8
                : 6.4;
        simClock.roadOffset = (simClock.roadOffset + dtSec * speedVisual) % 2.8;
      }

      const gradeRad = Math.atan(Math.max(0, dSim.gradePct) / 100);
      let targetGradePitchZ = 0;
      let targetBodyPitchZ = 0;
      let targetRollX = 0;
      let targetHeaveY = 0;
      let rockingPhase = 0;

      if (dSim.active) {
        const t = simClock.phaseSec;
        const omega = 2 * Math.PI * dSim.suspensionFnHz;
        const grmsScale = Math.min(1.0, dSim.grmsSprung / 0.55);
        if (dSim.maneuver === 'cruise') {
          targetGradePitchZ = gradeRad;
          if (!reduced) {
            targetHeaveY =
              (0.014 + 0.032 * grmsScale) * Math.sin(omega * t) +
              (0.005 + 0.012 * grmsScale) * Math.sin(omega * 2.13 * t);
            targetBodyPitchZ = (0.002 + 0.006 * grmsScale) * Math.cos(omega * 0.72 * t);
          }
        } else if (dSim.maneuver === 'uphill') {
          // Climb toward -X: road tilts up toward -X (negative rotation.z) + rearward squat
          targetGradePitchZ = -Math.atan(0.06);
          targetBodyPitchZ = -0.009;
          if (!reduced) {
            targetHeaveY = 0.014 * Math.sin(omega * t);
          }
        } else if (dSim.maneuver === 'brake_downhill') {
          const effGradeRad = gradeRad > 0.005 ? gradeRad : Math.atan(0.07);
          const diveRatio = Math.min(1.4, dSim.pitchTransferKg / Math.max(1, dSim.gvwKg * 0.14));
          const diveRad = THREE.MathUtils.degToRad(1.25 * diveRatio);
          targetGradePitchZ = effGradeRad;
          targetBodyPitchZ = diveRad;
          rockingPhase = reduced ? 1 : 0.65 + 0.35 * Math.sin(t * 5.4);
          if (!reduced) {
            targetHeaveY = -0.03 + 0.01 * Math.sin(omega * t);
          }
        } else if (dSim.maneuver === 'corner_wind') {
          // Lateral roll proportional to 0.5g body roll & SRT wind-moment amplification
          const srtAmp = dSim.srtStillG / Math.max(0.28, dSim.srtG);
          const rollDeg = Math.min(7.4, Math.max(2.6, dSim.rollAngleDeg05g * srtAmp * 1.4));
          targetRollX = THREE.MathUtils.degToRad(rollDeg);
          if (!reduced) {
            targetRollX += THREE.MathUtils.degToRad(0.45 * Math.sin(t * 2.4));
            targetHeaveY = 0.012 * Math.sin(omega * t);
          }
        } else if (dSim.maneuver === 'rough_road') {
          // Live ASTM D4169-16 suspension PSD bounce comparison (Air-Ride 1.5Hz vs Leaf 3.5Hz)
          targetGradePitchZ = gradeRad;
          const amp = dSim.suspension === 'leaf_spring' ? 0.095 : 0.034;
          if (!reduced) {
            targetHeaveY =
              amp * Math.sin(omega * t) + amp * 0.42 * Math.sin(omega * 1.78 * t + 0.7);
            targetBodyPitchZ =
              (dSim.suspension === 'leaf_spring' ? 0.024 : 0.007) *
              Math.sin(omega * 0.85 * t + 0.4);
            targetRollX =
              (dSim.suspension === 'leaf_spring' ? 0.018 : 0.005) *
              Math.cos(omega * 0.65 * t);
          }
        }
      } else if (gradeRad > 0.001) {
        // Static Vehicle & Physics grade selection smoothly tilts the 3D container
        targetGradePitchZ = gradeRad;
      }

      const rigLenHalf = containerRef.current.lengthMm * MM * 0.5;
      const rigWidHalf = containerRef.current.widthMm * MM * 0.5;
      const useTruckElevation = dSim.active && (dSim.layers.rig || dSim.layers.weightAxles);
      const targetGradeLiftY = useTruckElevation
        ? 1.48 + Math.abs(Math.sin(targetGradePitchZ)) * (rigLenHalf + 2.2)
        : Math.abs(Math.sin(targetGradePitchZ + targetBodyPitchZ)) * rigLenHalf +
          Math.abs(Math.sin(targetRollX)) * rigWidHalf +
          (Math.abs(targetGradePitchZ) > 0.005 || Math.abs(targetRollX) > 0.005 || dSim.active
            ? 0.08
            : 0);

      const pose = rigPoseRef.current;
      if (reduced) {
        pose.gradePitchZ = targetGradePitchZ;
        pose.gradeLiftY = targetGradeLiftY;
        pose.bodyPitchZ = targetBodyPitchZ;
        pose.rollX = targetRollX;
        pose.heaveY = targetHeaveY;
      } else {
        const lerpAlpha = 0.12;
        pose.gradePitchZ += (targetGradePitchZ - pose.gradePitchZ) * lerpAlpha;
        pose.gradeLiftY += (targetGradeLiftY - pose.gradeLiftY) * lerpAlpha;
        pose.bodyPitchZ += (targetBodyPitchZ - pose.bodyPitchZ) * lerpAlpha;
        pose.rollX += (targetRollX - pose.rollX) * lerpAlpha;
        pose.heaveY += (targetHeaveY - pose.heaveY) * lerpAlpha;
      }

      const cmp = compareLaneRef.current;
      const cmpActive = Boolean(cmp?.enabled);
      const targetLaneZ = cmpActive ? 3.95 : 0;
      if (reduced) {
        laneOffsetZRef.current = targetLaneZ;
      } else {
        laneOffsetZRef.current += (targetLaneZ - laneOffsetZRef.current) * 0.14;
      }
      const laneZ = laneOffsetZRef.current;

      const gradePivot = gradePivotRef.current;
      if (gradePivot) {
        gradePivot.rotation.set(0, 0, pose.gradePitchZ);
        gradePivot.position.set(0, Math.max(0, pose.gradeLiftY), laneZ);
        gradePivot.updateMatrixWorld();
      }

      const rigPivot = rigPivotRef.current;
      if (rigPivot) {
        rigPivot.rotation.set(pose.rollX, 0, pose.bodyPitchZ);
        rigPivot.position.set(0, pose.heaveY, 0);
        rigPivot.updateMatrixWorld();
      }

      // Synchronize Rear/Left Compare Lane (Baseline FFD · 2 Trucks)
      const cmpGradePivot = compareGradePivotRef.current;
      const cmpRigPivot = compareRigPivotRef.current;
      if (cmpGradePivot && cmpRigPivot) {
        cmpGradePivot.visible = cmpActive;
        if (cmpActive) {
          // Lazily instantiate second Class-8 TruckRig3D only when Compare + Drive Sim are active
          if (dSim.active && !compareTruckRigRef.current) {
            const cmpRig = createTruckRig3D(containerRef.current);
            cmpGradePivot.add(cmpRig.roadAndAxlesGroup);
            cmpGradePivot.add(cmpRig.aeroGroup);
            cmpRigPivot.add(cmpRig.tractorSprungGroup);
            compareTruckRigRef.current = cmpRig;
          }

          const baselineExtraDive =
            dSim.active && dSim.maneuver === 'brake_downhill' ? 0.012 : 0;
          const baselineExtraRoll =
            dSim.active && dSim.maneuver === 'corner_wind' ? 0.022 : 0;

          cmpGradePivot.rotation.set(0, 0, pose.gradePitchZ);
          cmpGradePivot.position.set(0, Math.max(0, pose.gradeLiftY), -laneZ);
          cmpGradePivot.updateMatrixWorld();

          cmpRigPivot.rotation.set(
            pose.rollX + baselineExtraRoll,
            0,
            pose.bodyPitchZ + baselineExtraDive,
          );
          cmpRigPivot.position.set(0, pose.heaveY, 0);
          cmpRigPivot.updateMatrixWorld();

          if (compareTruckRigRef.current && cmp) {
            compareTruckRigRef.current.update({
              active: dSim.active,
              playing: dSim.playing,
              reducedMotion: reduced,
              dtSec,
              phaseSec: simClock.phaseSec,
              maneuver: dSim.maneuver,
              cabType: dSim.cabType,
              fuelPct: dSim.fuelPct,
              suspension: dSim.suspension,
              suspensionFnHz: dSim.suspensionFnHz,
              heaveY: pose.heaveY,
              bodyPitchZ: pose.bodyPitchZ + baselineExtraDive,
              layers: {
                rig: dSim.layers.rig,
                aeroWind: false, // keep dual-lane skyline crisp & uncluttered
                weightAxles: dSim.layers.weightAxles,
                inertia: dSim.layers.inertia,
              },
              axleLoads: cmp.baselineAxleLoads,
            });
          }

          // Animate unstable forward shift on Baseline FFD unblocked / overflow boxes under Brake -7%
          const cmpBrakeActive = dSim.active && dSim.maneuver === 'brake_downhill';
          const cmpOffSet = new Set(cmp?.baselineGradeOffendingIds ?? []);
          compareBoxMapRef.current.forEach((st, id) => {
            const unstable =
              cmpBrakeActive &&
              (cmpOffSet.has(id) || Boolean(st.data.stranded) || st.data.y > 400);
            const targetRock = unstable ? 0.115 * rockingPhase : 0;
            const targetShift = unstable ? -0.055 * rockingPhase : 0;
            if (reduced) {
              st.group.rotation.z = targetRock;
              st.group.position.x = st.targetPos.x + targetShift;
            } else {
              st.group.rotation.z += (targetRock - st.group.rotation.z) * 0.18;
              st.group.position.x = st.targetPos.x + targetShift;
            }
          });
        }
      }

      if (compareContactShadowRef.current) {
        compareContactShadowRef.current.visible = cmpActive && !useTruckElevation;
        compareContactShadowRef.current.position.z = -laneZ + 0.12;
      }
      if (compareDockMeshRef.current) {
        compareDockMeshRef.current.visible = cmpActive && !dSim.active;
      }

      // Toggle static studio shadows & open dock doors vs full highway Class-8 Semi-Truck Rig
      const rigShown = dSim.active && dSim.layers.rig;
      if (rearDoorsGroupRef.current) {
        rearDoorsGroupRef.current.visible = !rigShown;
      }
      if (contactShadowRef.current) {
        contactShadowRef.current.visible = !useTruckElevation;
        contactShadowRef.current.position.z = laneZ + 0.14;
      }
      if (studioFloorRef.current) {
        studioFloorRef.current.visible = !useTruckElevation;
        studioFloorRef.current.position.y = -0.062;
      }

      // Update procedural Class-8 Semi-Truck Rig, Highway Strip, CFD Streamlines, Bump Wave & 5-Axle Force Arrows
      const rigTelemetry = truckRigRef.current
        ? truckRigRef.current.update({
            active: dSim.active,
            playing: dSim.playing,
            reducedMotion: reduced,
            dtSec,
            phaseSec: simClock.phaseSec,
            maneuver: dSim.maneuver,
            cabType: dSim.cabType,
            fuelPct: dSim.fuelPct,
            suspension: dSim.suspension,
            suspensionFnHz: dSim.suspensionFnHz,
            kDynVertical: dSim.kDynVertical,
            heaveY: pose.heaveY,
            bodyPitchZ: pose.bodyPitchZ,
            layers: dSim.layers,
            axleLoads: dSim.axleLoads,
            structuralStress: dSim.structuralStress,
          })
        : null;

      // Update slope reference baseline & fallback ground dashes (only when Rig highway is hidden)
      const roadRef = roadRefGroupRef.current;
      const totalPitchZ = pose.gradePitchZ + pose.bodyPitchZ;
      const isTilted = Math.abs(totalPitchZ) > 0.004;
      if (roadRef) {
        roadRef.visible = !rigShown && (dSim.active || isTilted);
      }
      if (slopeBaselineRef.current) {
        slopeBaselineRef.current.visible = !rigShown && isTilted;
      }
      if (slopeAngleArcRef.current) {
        slopeAngleArcRef.current.visible = !rigShown && isTilted;
        if (!rigShown && isTilted) {
          const arcPos = slopeAngleArcRef.current.geometry.getAttribute(
            'position',
          ) as THREE.BufferAttribute;
          const xL = -rigLenHalf;
          const xR = rigLenHalf;
          const zRef = rigWidHalf + 0.42;
          const yL = Math.max(-0.02, pose.gradeLiftY + xL * Math.sin(totalPitchZ) - 0.04);
          const yR = Math.max(-0.02, pose.gradeLiftY + xR * Math.sin(totalPitchZ) - 0.04);
          arcPos.setXYZ(0, xL, yL, zRef);
          arcPos.setXYZ(1, xR, yR, zRef);
          arcPos.needsUpdate = true;
        }
      }
      for (const dash of roadDashMeshesRef.current) {
        dash.visible = dSim.active && !rigShown;
        if (dSim.active && !rigShown) {
          const idx = dash.userData.baseIndex as number;
          dash.position.x = -rigLenHalf - 4 + idx * 2.8 + simClock.roadOffset;
        }
      }

      const inertiaLayerOn = !dSim.active || dSim.layers.inertia;
      const gradeAdvisoryActive =
        inertiaLayerOn &&
        (dSim.gradePct > 0.01 || (dSim.active && dSim.maneuver === 'brake_downhill')) &&
        activeMinerRef.current !== 'cheater' &&
        dSim.gradeOffendingBoxIds.length > 0;
      const gradeAdvisorySet = new Set(gradeAdvisoryActive ? dSim.gradeOffendingBoxIds : []);

      // Pass A: Separate physical dynamic crush ratio (%) from visual/regulatory alert tier (Pass/Caution/Danger/Critical)
      const isLeafSusp = dSim.suspension === 'leaf_spring';
      const isBumpManeuver = dSim.active && dSim.maneuver === 'rough_road';
      const isBrakeManeuver = dSim.active && dSim.maneuver === 'brake_downhill';
      const isCornerManeuver = dSim.active && dSim.maneuver === 'corner_wind';
      const bumpXWorld = rigTelemetry?.bumpX ?? 0;
      const bumpSpeedWorld = Math.max(1, rigTelemetry?.bumpSpeed ?? 6.4);
      const omegaSusp = 2 * Math.PI * dSim.suspensionFnHz;
      const zetaSusp = isLeafSusp ? 0.15 : 0.25;
      const cosBrakeGrade = Math.cos(Math.atan(Math.max(0.07, dSim.gradePct / 100)));
      const contHeightMm = Math.max(1, containerRef.current.heightMm);
      const clearances = crateClearanceRef.current;

      const ALERT_RANK = SAFETY_ALERT_RANK;
      const stressActiveMode = dSim.active || editModeRef.current || activeMinerRef.current === 'cheater';
      const activeBoxList: PlacedBox[] = [];
      for (const st of boxMapRef.current.values()) {
        activeBoxList.push(st.data);
      }

      const cargoSafety = evaluateCargoSafety({
        boxes: activeBoxList,
        verification: ver,
        offendingSet,
        gradeAdvisorySet,
        stressActiveMode,
        isBrakeManeuver,
        isCornerManeuver,
        inertiaLayerOn: dSim.layers.inertia,
        contHeightMm,
        getKDynEff: (box) => {
          if (!dSim.active) return 1.0;
          if (isBumpManeuver) {
            const st = boxMapRef.current.get(box.id);
            const targetX = st ? st.targetPos.x : 0;
            const dxBump = bumpXWorld - targetX;
            if (dxBump >= -0.6 && dxBump <= 6.8) {
              const tAfter = Math.max(0, (dxBump + 0.6) / bumpSpeedWorld);
              const env = Math.exp(-zetaSusp * omegaSusp * tAfter);
              const wave = reduced ? 1.0 : 0.55 + 0.45 * Math.abs(Math.cos(omegaSusp * tAfter));
              return 1.0 + (dSim.kDynVertical - 1.0) * env * wave;
            }
            return 1.0 + (dSim.kDynVertical - 1.0) * 0.35;
          }
          return dSim.kDynVertical;
        },
        getLateralClearance: (boxId) => clearances.get(boxId),
      });

      const crateAlertTierMap = new Map<string, SafetyAlertTier>();
      for (const [id, ev] of cargoSafety.byBoxId.entries()) {
        crateAlertTierMap.set(id, ev.tier);
      }

      const maxFinitePhysicalCrush = cargoSafety.maxFinitePhysicalCrush;
      const maxCargoAlertTier = cargoSafety.maxCargoAlertTier;
      const maxCargoAlertReason = cargoSafety.maxCargoAlertReason;
      const worstCrateId = cargoSafety.worstCrateId;
      const worstCrateCenter = worstCrateId
        ? (boxMapRef.current.get(worstCrateId)?.currentPos ?? null)
        : null;
      const worstCrushCrateId = cargoSafety.worstFiniteCrushCrateId;
      const worstCrushCrateCenter = worstCrushCrateId
        ? (boxMapRef.current.get(worstCrushCrateId)?.currentPos ?? null)
        : null;
      const zeroMaxLoadCenter = cargoSafety.zeroMaxLoadViolation
        ? (boxMapRef.current.get(cargoSafety.zeroMaxLoadViolation.boxId)?.currentPos ?? null)
        : null;

      worstCrateRef.current.id = worstCrateId;
      worstCrateRef.current.ratio = cargoSafety.cargoRatio;
      if (worstCrateCenter) {
        worstCrateRef.current.pos.copy(worstCrateCenter);
      }

      // Safe-Ghost Spotlight activates in Drive Sim or Edit whenever any crate or structural part hits Danger/Critical
      const rigFrameRatio = rigTelemetry?.frameRatio ?? 0;
      const rigBulkheadRatio = rigTelemetry?.bulkheadRatio ?? 0;
      const rigAxleRatio = rigTelemetry?.maxAxleRatio ?? 0;
      const safeGhostSpotlight =
        (dSim.active || editModeRef.current) &&
        !isXray &&
        !isCheaterSpotlight &&
        (ALERT_RANK[maxCargoAlertTier] >= ALERT_RANK.danger ||
          rigBulkheadRatio >= 1.0 ||
          rigFrameRatio >= 1.0 ||
          rigAxleRatio >= 1.0 ||
          (editModeRef.current && !ver.passed));

      const criticalPulseIntensity = reduced
        ? 0.44
        : 0.28 + 0.26 * (0.5 + 0.5 * Math.sin(simClock.phaseSec * 9.0));

      // Pass B: Update each crate's settlement, individual physical motion wave, 3-tier damage highlight & Safe-Ghost Spotlight
      boxMapRef.current.forEach((st, id) => {
        if (reduced) {
          st.currentPos.copy(st.targetPos);
          st.currentScale.copy(st.targetScale);
          st.group.position.copy(st.targetPos);
          st.group.scale.copy(st.targetScale);
        } else {
          const elapsed = now - st.animStartTime - st.delayMs;
          if (elapsed >= 0) {
            const u = Math.min(1, elapsed / st.animDuration);
            const ease = 1 - Math.pow(1 - u, 3.4);
            st.currentPos.lerpVectors(st.startPos, st.targetPos, ease);
            const arcY = st.arcHeight * 4 * u * (1 - u);
            st.group.position.set(st.currentPos.x, st.currentPos.y + arcY, st.currentPos.z);

            st.currentScale.lerp(st.targetScale, 0.24);
            st.group.scale.copy(st.currentScale);
          }
        }

        const isStranded = Boolean(st.data.stranded);
        const isOffending = offendingSet.has(id);
        const isGradeAdvisory = gradeAdvisorySet.has(id);
        const isHovered = hoveredIdRef.current === id;
        const isSelected = selectedIdRef.current === id || activeStepIdRef.current === id;
        const alertTier: SafetyAlertTier = crateAlertTierMap.get(id) ?? 'pass';
        const isElevatedAlert = alertTier !== 'pass';

        // Individual Per-Crate Physical Motion Wave (60fps, respects prefers-reduced-motion, exact SSOT reset on pause/exit)
        let targetShiftX = 0;
        let targetShiftY = 0;
        let targetShiftZ = 0;
        let targetRotZ = 0;
        let targetRotX = 0;

        const motionLive =
          dSim.active &&
          dSim.playing &&
          !reduced &&
          dSim.layers.inertia &&
          !isStranded &&
          dragStateRef.current?.boxId !== id;

        if (motionLive) {
          const unit = ver.roadSecurement.units[id];
          const cl = clearances.get(id);
          const mu = cl?.mu ?? 0.3;

          if (isBrakeManeuver) {
            const forwardGapMm = cl?.forwardGapMm ?? 0;
            const slipMargin = Math.max(0, dSim.brakingG - mu * cosBrakeGrade);
            const isFrontBlocked = Boolean(unit?.blocking['-x']) || forwardGapMm <= 5;

            if (isFrontBlocked && !isGradeAdvisory && !isOffending) {
              // Front-blocked crates stay rock-solid (tiny 2-3mm elastic compression)
              targetShiftX = -0.0025 * rockingPhase;
              targetRotZ = 0.004 * rockingPhase;
            } else {
              // Unblocked or tipping-flagged crates slide into real available gap (zero clipping) & pitch forward
              const maxSlideM = Math.min(forwardGapMm * 0.84, 175) * MM;
              const slipScale = Math.min(1, Math.max(0.25, slipMargin / 0.42));
              targetShiftX = -maxSlideM * slipScale * rockingPhase;
              const aspectTip = Math.min(1.6, st.data.ly / Math.max(250, st.data.lx));
              targetRotZ =
                Math.min(
                  0.135,
                  (isGradeAdvisory || isOffending ? 0.068 : 0.026) * aspectTip +
                    slipMargin * 0.085,
                ) * rockingPhase;
            }
          } else if (isBumpManeuver) {
            // Traveling 3D bump jolt wave front -> middle -> rear; upper-tier bounces more on Leaf 3.5Hz vs Air 1.5Hz
            const dxBump = bumpXWorld - st.currentPos.x;
            if (dxBump >= -0.45 && dxBump <= 5.8) {
              const tAfter = Math.max(0, (dxBump + 0.45) / bumpSpeedWorld);
              const env = Math.exp(-zetaSusp * omegaSusp * tAfter);
              const tierFactor = 1 + (st.data.y / contHeightMm) * 1.45;
              const baseHop = isLeafSusp ? 0.068 : 0.021;
              targetShiftY = Math.max(
                0,
                baseHop * tierFactor * env * Math.abs(Math.sin(omegaSusp * tAfter + 0.35)),
              );
              targetRotZ =
                (isLeafSusp ? 0.044 : 0.013) * tierFactor * env * Math.sin(omegaSusp * tAfter);
              targetRotX =
                (isLeafSusp ? 0.024 : 0.007) * tierFactor * env * Math.cos(omegaSusp * 0.8 * tAfter);
            }
          } else if (isCornerManeuver) {
            // Upper-tier crates with open lateral side lean gently outward bounded by real lateral gap
            const latGapMm = cl?.latPlusGapMm ?? 0;
            const isLatBlocked = Boolean(unit?.blocking['+y']) || latGapMm <= 5;
            const hFrac = (st.data.y + st.data.ly * 0.5) / contHeightMm;
            const latMargin = Math.max(0, 0.5 - mu);
            if (!isLatBlocked && hFrac > 0.2) {
              const gustPulse = 0.78 + 0.22 * Math.sin(simClock.phaseSec * 2.4);
              targetRotX = Math.min(0.105, (0.032 + latMargin * 0.16) * hFrac) * gustPulse;
              targetShiftZ =
                Math.min(latGapMm * 0.72, 58) * MM * hFrac * Math.min(1, latMargin / 0.25) * gustPulse;
            }
          }
        }

        if (!motionLive) {
          // Exact SSOT reset when Drive Sim pauses/exits or prefers-reduced-motion
          st.group.rotation.x = 0;
          st.group.rotation.z = 0;
          if (!reduced && now - st.animStartTime - st.delayMs >= st.animDuration) {
            st.group.position.copy(st.currentPos);
          }
        } else {
          st.group.rotation.z += (targetRotZ - st.group.rotation.z) * 0.22;
          st.group.rotation.x += (targetRotX - st.group.rotation.x) * 0.22;
          st.group.position.set(
            st.currentPos.x + targetShiftX,
            st.currentPos.y + targetShiftY,
            st.currentPos.z + targetShiftZ,
          );
        }

        // Opacity: Safe-Ghost Spotlight (~0.35 on healthy crates when any danger >=100%), X-Ray, or solid matte PBR
        const ghostMode = isXray || (isCheaterSpotlight && !isOffending && !isSelected);
        const isSafeGhosted =
          safeGhostSpotlight &&
          !isOffending &&
          !isGradeAdvisory &&
          !isStranded &&
          !isSelected &&
          !isHovered &&
          !isElevatedAlert;

        const targetOpacity = isOffending
          ? 0.56
          : ghostMode
            ? isStranded || isSelected
              ? 0.64
              : 0.14
            : isSafeGhosted
              ? 0.35
              : 1.0;

        const wantTransparent = targetOpacity < 0.99;
        if (st.material.transparent !== wantTransparent) {
          st.material.transparent = wantTransparent;
          st.material.needsUpdate = true;
        }
        st.material.opacity = reduced
          ? targetOpacity
          : st.material.opacity + (targetOpacity - st.material.opacity) * 0.22;
        st.material.depthWrite = !wantTransparent || isStranded || isSelected;
        st.mesh.renderOrder =
          isOffending || isGradeAdvisory || isElevatedAlert ? 5 : ghostMode || isSafeGhosted ? 1 : 2;

        // Visual Alert Tier Highlight (Pass | Caution #d97706 | Danger #dc2626 | Critical pulsing #ef4444)
        if (isOffending) {
          st.material.color.setHex(0xef4444);
          st.material.emissive.setHex(0xef4444);
          st.material.emissiveIntensity =
            activeAttackRef.current === 'clone_replay' ? 0.18 : criticalPulseIntensity;
          st.edgeMaterial.color.setHex(0xdc2626);
          st.edgeMaterial.opacity = 0.98;
        } else if (stressActiveMode && alertTier === 'critical') {
          st.material.color.setHex(0xfee2e2);
          st.material.emissive.setHex(0xef4444);
          st.material.emissiveIntensity = criticalPulseIntensity;
          st.edgeMaterial.color.setHex(0xef4444);
          st.edgeMaterial.opacity = 1.0;
        } else if (stressActiveMode && alertTier === 'danger') {
          st.material.color.setHex(0xfee2e2);
          st.material.emissive.setHex(0xdc2626);
          st.material.emissiveIntensity = 0.34;
          st.edgeMaterial.color.setHex(0xdc2626);
          st.edgeMaterial.opacity = 0.96;
        } else if (stressActiveMode && alertTier === 'caution') {
          st.material.color.setHex(0xfef3c7);
          st.material.emissive.setHex(0xd97706);
          st.material.emissiveIntensity = 0.24;
          st.edgeMaterial.color.setHex(0xd97706);
          st.edgeMaterial.opacity = 0.92;
        } else if (isStranded) {
          st.material.color.setHex(0xfce4e2);
          st.material.emissive.setHex(0xc5221f);
          st.material.emissiveIntensity = 0.12;
          st.edgeMaterial.color.setHex(0xc5221f);
          st.edgeMaterial.opacity = 0.92;
        } else if (isSelected) {
          st.material.color.setHex(0xffffff);
          st.material.emissive.setHex(0x0066cc);
          st.material.emissiveIntensity = 0.22;
          st.edgeMaterial.color.setHex(0x0066cc);
          st.edgeMaterial.opacity = 1.0;
        } else if (isHovered) {
          st.material.color.setHex(0xffffff);
          st.material.emissive.setHex(0x0066cc);
          st.material.emissiveIntensity = 0.1;
          st.edgeMaterial.color.setHex(0x1d1d1f);
          st.edgeMaterial.opacity = 0.85;
        } else if (ghostMode || isSafeGhosted) {
          st.material.color.setHex(0xf0f2f5);
          st.material.emissive.setHex(0x000000);
          st.material.emissiveIntensity = 0;
          st.edgeMaterial.color.setHex(0x9aa1ad);
          st.edgeMaterial.opacity = isSafeGhosted ? 0.36 : 0.56;
        } else {
          st.material.color.setHex(0xffffff);
          st.material.emissive.setHex(0x000000);
          st.material.emissiveIntensity = 0;
          st.edgeMaterial.color.setHex(CARGO_PALETTE[st.data.cargoClass].edgeHex);
          st.edgeMaterial.opacity = 0.42;
        }
      });

      // Update 3D Concentric Impact Ripple Ring on #1 Stressed Zone (Drive Sim / Edit only)
      const rippleGroup = impactRippleGroupRef.current;
      if (rippleGroup) {
        const showRipple =
          (dSim.active || editModeRef.current) &&
          !cmpActive &&
          (ALERT_RANK[maxCargoAlertTier] >= ALERT_RANK.caution ||
            rigBulkheadRatio >= 1.0 ||
            (editModeRef.current && !ver.passed));
        rippleGroup.visible = showRipple;
        if (showRipple) {
          const contLHalf = containerRef.current.lengthMm * MM * 0.5;
          const contH = containerRef.current.heightMm * MM;
          let rippleHex = 0xd97706;

          if (isBrakeManeuver && rigBulkheadRatio >= 0.8) {
            rippleGroup.position.set(-contLHalf - 0.14, contH * 0.52, 0);
            rippleGroup.rotation.set(0, Math.PI / 2, 0);
            rippleHex = rigBulkheadRatio >= 1.2 ? 0xef4444 : rigBulkheadRatio >= 1.0 ? 0xdc2626 : 0xd97706;
          } else if (worstCrateCenter) {
            rippleGroup.position.set(
              worstCrateCenter.x,
              worstCrateCenter.y + 0.18,
              worstCrateCenter.z + 0.55,
            );
            rippleGroup.rotation.set(0, 0, 0);
            rippleHex =
              maxCargoAlertTier === 'critical'
                ? 0xef4444
                : maxCargoAlertTier === 'danger'
                  ? 0xdc2626
                  : 0xd97706;
          }

          const inner = rippleGroup.getObjectByName('rippleInner') as THREE.Mesh | undefined;
          const outer = rippleGroup.getObjectByName('rippleOuter') as THREE.Mesh | undefined;
          if (inner) {
            (inner.material as THREE.MeshBasicMaterial).color.setHex(rippleHex);
          }
          if (outer) {
            const outerMat = outer.material as THREE.MeshBasicMaterial;
            outerMat.color.setHex(rippleHex);
            if (reduced) {
              outer.scale.setScalar(1.25);
              outerMat.opacity = 0.58;
            } else {
              const cyc = (simClock.phaseSec * 1.15) % 1;
              outer.scale.setScalar(1.0 + cyc * 0.95);
              outerMat.opacity = 0.72 * (1 - cyc);
            }
          }
        }
      }

      // Update Edit Mode selection outline cage & color-coded magnetic ghost preview
      const editCage = editSelectionCageRef.current;
      const ghostSnap = ghostSnapGroupRef.current;
      const activeDrag = dragStateRef.current;
      const editFocusId = activeDrag?.boxId ?? (editModeRef.current ? selectedIdRef.current : null);
      const focusState = editFocusId ? boxMapRef.current.get(editFocusId) : undefined;
      const fb = dragFeedbackRef.current;
      const focusInvalid = Boolean(
        focusState &&
          (offendingSet.has(focusState.data.id) ||
            (activeDrag && fb && !fb.valid) ||
            (activeDrag && !ver.passed && ver.overlaps.some((o) => o.boxA === focusState.data.id || o.boxB === focusState.data.id))),
      );
      const ghostHex = focusInvalid
        ? 0xdc2626
        : activeDrag && fb?.docked
          ? 0x1e8e3e
          : 0x0066cc;

      if (editCage) {
        if (editModeRef.current && focusState && !focusState.data.stranded) {
          editCage.visible = true;
          editCage.position.copy(focusState.group.position);
          editCage.scale.set(
            focusState.data.lx * MM + 0.026,
            focusState.data.ly * MM + 0.026,
            focusState.data.lz * MM + 0.026,
          );
          (editCage.material as THREE.LineBasicMaterial).color.setHex(
            focusInvalid ? 0xdc2626 : activeDrag && fb?.docked ? 0x1e8e3e : 0x0066cc,
          );
        } else {
          editCage.visible = false;
        }
      }

      if (ghostSnap) {
        if (editModeRef.current && activeDrag && focusState && !focusState.data.stranded) {
          ghostSnap.visible = true;
          const bw = focusState.data.lx * MM;
          const bd = focusState.data.lz * MM;
          const botY = focusState.data.y * MM;
          ghostSnap.position.set(focusState.group.position.x, 0.012, focusState.group.position.z);
          const pad = ghostSnap.getObjectByName('ghostPad') as THREE.Mesh | undefined;
          const wire = ghostSnap.getObjectByName('ghostWire') as THREE.LineSegments | undefined;
          const drops = ghostSnap.getObjectByName('ghostDrops') as THREE.LineSegments | undefined;
          if (pad) {
            pad.scale.set(bw + 0.04, bd + 0.04, 1);
            pad.position.y = botY;
            const padMat = pad.material as THREE.MeshBasicMaterial;
            padMat.color.setHex(ghostHex);
            padMat.opacity = focusInvalid ? 0.28 : 0.22;
          }
          if (wire) {
            wire.scale.set(bw + 0.04, 1, bd + 0.04);
            wire.position.y = botY;
            (wire.material as THREE.LineBasicMaterial).color.setHex(ghostHex);
          }
          if (drops) {
            drops.visible = botY > 0.02;
            (drops.material as THREE.LineBasicMaterial).color.setHex(ghostHex);
            if (botY > 0.02) {
              drops.scale.set(bw, botY, bd);
            }
          }
        } else {
          ghostSnap.visible = false;
        }
      }

      // Update CoG 3D reticle cleanly (visible in X-Ray mode)
      if (cogGroupRef.current) {
        cogGroupRef.current.visible = isXray;
        if (reduced) {
          cogCurrentPosRef.current.copy(cogTargetPosRef.current);
        } else {
          cogCurrentPosRef.current.lerp(cogTargetPosRef.current, 0.14);
        }
        const cp = cogCurrentPosRef.current;
        cogGroupRef.current.position.set(cp.x, cp.y, cp.z);

        const cogColor = !ver.passed ? 0xc5221f : ver.cogInSafeZone ? 0x137333 : 0x9a5b00;
        const core = cogGroupRef.current.getObjectByName('cogCore') as THREE.Mesh | undefined;
        const ring = cogGroupRef.current.getObjectByName('cogRing') as THREE.Mesh | undefined;
        const plumb = cogGroupRef.current.getObjectByName('cogPlumb') as THREE.Line | undefined;
        const fdot = cogGroupRef.current.getObjectByName('cogFloorDot') as THREE.Mesh | undefined;
        const roofTopOffset = containerRef.current.heightMm * MM + 0.1 - cp.y;

        if (core) (core.material as THREE.MeshBasicMaterial).color.setHex(cogColor);
        if (ring) (ring.material as THREE.MeshBasicMaterial).color.setHex(cogColor);
        if (plumb) {
          (plumb.material as THREE.LineBasicMaterial).color.setHex(cogColor);
          const posAttr = plumb.geometry.getAttribute('position') as THREE.BufferAttribute;
          posAttr.setXYZ(0, 0, roofTopOffset, 0);
          posAttr.setXYZ(1, 0, -cp.y + 0.02, 0);
          posAttr.needsUpdate = true;
        }
        if (fdot) {
          (fdot.material as THREE.MeshBasicMaterial).color.setHex(cogColor);
          fdot.position.set(0, -cp.y + 0.025, 0);
        }
        if (safeZoneMeshRef.current) {
          safeZoneMeshRef.current.visible = isXray;
          (safeZoneMeshRef.current.material as THREE.LineBasicMaterial).color.setHex(
            ver.cogInSafeZone && ver.passed ? 0x137333 : 0xc5221f,
          );
        }
      }

      if (reeferPlaneMatRef.current) {
        reeferPlaneMatRef.current.opacity = ver.reeferViolation ? 0.15 : 0.05;
      }

      renderer.render(scene, camera);

      // Update projected 3D -> 2D studio callouts & 3-Dot Safety Traffic Light telemetry at ~12 fps (zero React thrash)
      if (now - lastCalloutUpdate > 80) {
        lastCalloutUpdate = now;
        if (onSafetyTelemetryRef.current) {
          onSafetyTelemetryRef.current({
            frameRatio: rigFrameRatio,
            axleRatio: rigAxleRatio,
            cargoRatio: cargoSafety.cargoRatio,
            maxFiniteCargoRatio: cargoSafety.maxFinitePhysicalCrush,
            isZeroMaxLoadViolation: cargoSafety.isZeroMaxLoadViolation,
            cargoAppliedKg: cargoSafety.cargoAppliedKg,
            cargoMaxLoadKg: cargoSafety.cargoMaxLoadKg,
            cargoAlertTier: maxCargoAlertTier,
            cargoAlertReason: maxCargoAlertReason,
            worstCrateId,
          });
        }

        const rect = renderer.domElement.getBoundingClientRect();
        const nextCallouts: ProjectedCallout[] = [];
        const c = containerRef.current;
        const halfLen = c.lengthMm * MM * 0.5;
        const halfWid = c.widthMm * MM * 0.5;
        const curPlacements = placementsRef.current;
        const miner = activeMinerRef.current;

        const isNarrow = rect.width <= 768;
        const padX = isNarrow ? 136 : 210;
        const minY = isNarrow ? 54 : 108;
        const bottomReserve = isNarrow
          ? 24
          : dSim.active || editModeRef.current
            ? 206
            : 108;
        const maxY = Math.max(minY + 24, rect.height - bottomReserve);
        // Clamp strictly inside open canvas left of the right-hand floating inspector card (zero overlap!)
        const inspectorOcc = rect.width <= 960 ? 284 : 316;
        const openMaxRight = isNarrow
          ? Math.max(padX, rect.width - padX)
          : Math.max(padX, rect.width - inspectorOcc - 216);
        const sheetMaxRight = isNarrow
          ? Math.max(padX, rect.width - padX)
          : Math.max(padX, rect.width - 636);

        const projectPoint = (
          wx: number,
          wy: number,
          wz: number,
          alwaysClamp = false,
          allowWithSheet = false,
          inRigSpace = true,
          targetPivot: THREE.Group | null = null,
        ) => {
          tmpVec.set(wx, wy, wz);
          const pivotToUse = targetPivot ?? rigPivotRef.current;
          if (inRigSpace && pivotToUse) {
            tmpVec.applyMatrix4(pivotToUse.matrixWorld);
          }
          tmpVec.project(camera);
          const inFront = tmpVec.z < 1;
          const rawX = (tmpVec.x * 0.5 + 0.5) * rect.width;
          const rawY = (-tmpVec.y * 0.5 + 0.5) * rect.height;
          const maxRight =
            allowWithSheet && proofOpenRef.current ? sheetMaxRight : openMaxRight;
          const x = Math.min(Math.max(rawX, padX), maxRight);
          const y = Math.min(Math.max(rawY, minY), maxY);
          const visible =
            inFront &&
            (!proofOpenRef.current || allowWithSheet) &&
            (alwaysClamp ||
              (tmpVec.x > -1.02 && tmpVec.x < 1.02 && tmpVec.y > -0.95 && tmpVec.y < 0.95));
          return { x, y, visible };
        };

        // 2 Trucks vs 1 Truck Side-by-Side Compare Lane Labels
        if (cmpActive && cmp) {
          const basePt = projectPoint(
            2.2,
            c.heightMm * MM + 0.85,
            0,
            true,
            false,
            true,
            compareRigPivotRef.current,
          );
          const winPt = projectPoint(
            -2.2,
            c.heightMm * MM + 0.42,
            0,
            true,
            false,
            true,
            rigPivotRef.current,
          );
          const cmpBrake = driveSimRef.current.active && driveSimRef.current.maneuver === 'brake_downhill';
          const cmpCorner = driveSimRef.current.active && driveSimRef.current.maneuver === 'corner_wind';
          nextCallouts.push({
            id: 'compare-baseline-lane',
            title: `Baseline FFD · ${cmp.baselineTrucks} Trucks`,
            detail: cmpBrake
              ? `${cmp.baselineVerification.strandedCount} Stranded · Unstable Shift`
              : cmpCorner
                ? `${cmp.baselineVerification.strandedCount} Stranded · Higher Roll`
                : `${cmp.baselineVerification.strandedCount} Stranded · 2nd Truck Req.`,
            tone: 'crimson',
            ...basePt,
          });
          nextCallouts.push({
            id: 'compare-winner-lane',
            title: `PackTensor · ${cmp.winnerTrucks} Truck · -${cmp.co2SavedPct}% CO₂`,
            detail: '0 Stranded · 10/10 Laws Pass',
            tone: 'emerald',
            ...winPt,
          });
          setCallouts(nextCallouts);
        } else {

        // Stranded dock callout when baseline / partial solver has stranded units
        const strandedBoxes = curPlacements.filter((b) => b.stranded);
        if (strandedBoxes.length > 0) {
          let sx = 0;
          let sy = 0;
          let sz = 0;
          for (const sb of strandedBoxes) {
            sx += (sb.x + sb.lx * 0.5) * MM - halfLen;
            sy = Math.max(sy, (sb.y + sb.ly) * MM);
            sz += (sb.z + sb.lz * 0.5) * MM - halfWid;
          }
          const pt = projectPoint(
            sx / strandedBoxes.length - 0.1,
            sy + 0.28,
            sz / strandedBoxes.length,
            true,
          );
          nextCallouts.push({
            id: 'stranded-dock',
            title:
              strandedBoxes.length === 1
                ? '1 Stranded Unit'
                : `${strandedBoxes.length} Stranded Units`,
            detail: '2nd Truck Required',
            tone: 'crimson',
            ...pt,
          });
        }

        // Cheater or Live Edit Mode violation callouts (100% SSOT real verifier diagnostics)
        if (miner === 'cheater' || (editModeRef.current && !ver.passed)) {
          const atk = activeAttackRef.current;
          if (atk === 'clone_replay' && ver.cloneOfUid) {
            const pt = projectPoint(0, c.heightMm * MM + 0.24, 0, true);
            nextCallouts.push({
              id: 'cheat-clone',
              title: 'Clone Replay Rejected',
              detail: `Duplicate SHA-256 of Miner ${ver.cloneOfUid} (0.000 Reward)`,
              tone: 'crimson',
              ...pt,
            });
          } else {
            if (ver.overlaps.length > 0) {
              const ov = ver.overlaps[0];
              const pt = projectPoint(
                (ov.ix + ov.ilx * 0.5) * MM - halfLen,
                (ov.iy + ov.ily) * MM + 0.48,
                (ov.iz + ov.ilz * 0.5) * MM - halfWid,
                true,
              );
              nextCallouts.push({
                id: 'cheat-overlap',
                title: `${ov.boxA} / ${ov.boxB} Overlap Violation`,
                detail: `${ov.overlapCm3.toLocaleString()} cm³ (${Math.min(ov.ilx, ov.ily, ov.ilz)} mm intersect), Rejected ${ver.verifyTimeMs.toFixed(2)} ms`,
                tone: 'crimson',
                ...pt,
              });
            }
            if ((atk === 'floating_gravity' || editModeRef.current) && ver.floating.length > 0) {
              const fl = [...ver.floating].sort((a, b) => b.gapMm - a.gapMm)[0];
              const fBox = curPlacements.find((b) => b.id === fl.boxId);
              if (fBox) {
                const pt = projectPoint(
                  (fBox.x + fBox.lx * 0.5) * MM - halfLen,
                  (fBox.y + fBox.ly) * MM + 0.34,
                  (fBox.z + fBox.lz * 0.5) * MM - halfWid,
                  true,
                );
                nextCallouts.push({
                  id: 'cheat-float',
                  title: `${fl.boxId} Floating +${Math.max(1, fl.gapMm)} mm`,
                  detail: `${Math.round(fl.supportRatio * 100)}% Gravity Support (< 75% min), Rejected ${ver.verifyTimeMs.toFixed(2)} ms`,
                  tone: 'crimson',
                  ...pt,
                });
              }
            }
            if (ver.crushes.length > 0) {
              const cr = ver.crushes[0];
              const cBox = curPlacements.find((b) => b.id === cr.crushedBoxId);
              if (cBox) {
                const pt = projectPoint(
                  (cBox.x + cBox.lx * 0.5) * MM - halfLen,
                  (cBox.y + cBox.ly * 0.5) * MM + 0.36,
                  (cBox.z + cBox.lz) * MM - halfWid + 0.42,
                  true,
                );
                nextCallouts.push({
                  id: 'cheat-crush',
                  title: `${cr.crushedBoxId} Crush Violation`,
                  detail: `${formatLoadKg(cr.appliedLoadKg)} kg / ${cr.maxLoadKg} kg max (${formatCrushRatio(cr.crushRatio)}), Rejected ${ver.verifyTimeMs.toFixed(2)} ms`,
                  tone: 'crimson',
                  ...pt,
                });
              }
            }
            if (ver.roadViolation) {
              const rv = ver.roadViolation;
              const rBox = curPlacements.find((b) => b.id === rv.boxId);
              if (rBox) {
                const pt = projectPoint(
                  (rBox.x + rBox.lx * 0.5) * MM - halfLen,
                  (rBox.y + rBox.ly) * MM + 0.36,
                  (rBox.z + rBox.lz * 0.5) * MM - halfWid,
                  true,
                );
                const dirLabel = rv.direction === '-x' ? '0.8g Forward (-x)' : `0.5g Lateral (${rv.direction ?? '-y'})`;
                nextCallouts.push({
                  id: 'cheat-road',
                  title:
                    rv.kind === 'road_tipping'
                      ? `${rv.boxId} ${dirLabel} Tipping`
                      : `${rv.boxId} Road Sliding`,
                  detail:
                    rv.kind === 'road_tipping'
                      ? `Unblocked >50 mm gap, FMCSA 49 CFR §393.102, Rejected ${ver.verifyTimeMs.toFixed(2)} ms`
                      : `${rv.lashingDaN ?? 0} daN exceeds upper-tier restraint, Rejected ${ver.verifyTimeMs.toFixed(2)} ms`,
                  tone: 'crimson',
                  ...pt,
                });
              }
            }
            if (ver.reeferViolation) {
              const rf = ver.reeferViolation;
              const rfBox = curPlacements.find((b) => b.id === rf.boxId);
              if (rfBox) {
                const pt = projectPoint(
                  (rfBox.x + rfBox.lx * 0.5) * MM - halfLen,
                  (rfBox.y + rfBox.ly) * MM + 0.28,
                  (rfBox.z + rfBox.lz * 0.5) * MM - halfWid,
                  true,
                );
                nextCallouts.push({
                  id: 'cheat-reefer',
                  title: `${rf.boxId} Red Load Line Breach`,
                  detail: `${rf.topMm.toLocaleString()} mm > ${rf.limitMm.toLocaleString()} mm ISO 1496-2 plenum, Rejected ${ver.verifyTimeMs.toFixed(2)} ms`,
                  tone: 'crimson',
                  ...pt,
                });
              }
            }
            if (ver.lifoViolation) {
              const lv = ver.lifoViolation;
              const eBox = curPlacements.find((b) => b.id === lv.earlierBoxId);
              if (eBox) {
                const pt = projectPoint(
                  (eBox.x + eBox.lx * 0.5) * MM - halfLen,
                  (eBox.y + eBox.ly) * MM + 0.34,
                  (eBox.z + eBox.lz * 0.5) * MM - halfWid,
                  true,
                );
                nextCallouts.push({
                  id: 'cheat-lifo',
                  title: `${lv.earlierBoxId} LIFO Blocked by ${lv.laterBoxId}`,
                  detail: `${lv.obstruction === 'rear' ? 'Rear door (+x)' : 'Overhead'} stop sequence obstruction, Rejected ${ver.verifyTimeMs.toFixed(2)} ms`,
                  tone: 'crimson',
                  ...pt,
                });
              }
            }
          }
        }

        // Subtle ISO 1496-2 Red Load Line badge when viewing valid Insulated Pharma reefer
        if (c.reeferMaxLoadHeightMm !== null && miner !== 'cheater' && !ver.reeferViolation) {
          const pt = projectPoint(
            -halfL + 1.4,
            c.reeferMaxLoadHeightMm * MM + 0.18,
            -halfW,
            false,
          );
          if (pt.visible) {
            nextCallouts.push({
              id: 'reefer-redline',
              title: `${c.reeferMaxLoadHeightMm.toLocaleString()} mm Red Load Line`,
              detail: 'ISO 1496-2 Airflow Plenum',
              tone: 'crimson',
              ...pt,
            });
          }
        }

        // Grade Tilt, Bulkhead Impact, Bump Shock & Inertial Shift Micro-Pins (max 1-2 pins, strictly clamped!)
        const activeSim = driveSimRef.current;
        const allowInertiaCallout = !activeSim.active || activeSim.layers.inertia;
        const showDownhill =
          activeSim.gradePct > 0.01 ||
          (activeSim.active && activeSim.maneuver === 'brake_downhill');
        if (showDownhill && miner !== 'cheater' && !ver.hazmatViolation) {
          const effPct = activeSim.gradePct > 0.01 ? activeSim.gradePct : 7.0;
          const effDeg = THREE.MathUtils.radToDeg(Math.atan(effPct / 100));

          if (activeSim.active) {
            // Micro-Pin #1: Front Cab Bulkhead Impact tonnage
            const bhPt = projectPoint(-halfLen - 0.12, c.heightMm * MM * 0.85, 0, true, true, true);
            nextCallouts.push({
              id: 'bulkhead-impact',
              title: `Bulkhead Impact ${activeSim.bulkheadImpactTons.toFixed(1)}t`,
              detail: `${activeSim.brakingG.toFixed(2)}g · -${effPct % 1 === 0 ? effPct.toFixed(0) : effPct.toFixed(1)}% grade`,
              tone: 'crimson',
              ...bhPt,
            });
          } else {
            const slopePt = projectPoint(0, -0.18, halfWid + 0.55, true, true, false);
            nextCallouts.push({
              id: 'grade-slope',
              title: `${effPct % 1 === 0 ? effPct.toFixed(0) : effPct.toFixed(1)}% Downhill Grade (${effDeg.toFixed(1)}°)`,
              tone: 'amber',
              ...slopePt,
            });
          }

          // Micro-Pin #2: Top unblocked tipping crate
          const tipId = activeSim.gradeOffendingBoxIds[0];
          const tipBox = tipId ? curPlacements.find((b) => b.id === tipId) : null;
          if (tipBox && allowInertiaCallout) {
            const tipPt = projectPoint(
              (tipBox.x + tipBox.lx * 0.5) * MM - halfLen,
              (tipBox.y + tipBox.ly) * MM + 0.62,
              (tipBox.z + tipBox.lz * 0.5) * MM - halfWid,
              true,
              true,
              true,
            );
            nextCallouts.push({
              id: 'grade-inertial',
              title: `${tipBox.id} Forward Shift`,
              detail: `${activeSim.brakingG.toFixed(2)}g unblocked`,
              tone: 'crimson',
              ...tipPt,
            });
          }
        } else if (activeSim.active && activeSim.maneuver === 'rough_road' && miner !== 'cheater') {
          // Micro-Pin #1: Bump / Curb Shockwave pin on #1 physically stressed crate or bump contact zone
          const bumpAnchorPos = zeroMaxLoadCenter ?? worstCrushCrateCenter ?? worstCrateCenter;
          const anchor = bumpAnchorPos
            ? projectPoint(bumpAnchorPos.x, bumpAnchorPos.y + 0.72, bumpAnchorPos.z, true, true, true)
            : projectPoint(bumpXWorld, 1.35, 0, true, true, true);
          const bumpCallout = formatBumpShockCallout({
            isLeafSusp,
            kDynVertical: activeSim.kDynVertical,
            maxFinitePhysicalCrush,
            worstFiniteCrushCrateId: worstCrushCrateId,
            zeroMaxLoadViolation: cargoSafety.zeroMaxLoadViolation,
          });
          nextCallouts.push({
            id: 'drive-bump-shock',
            title: bumpCallout.title,
            detail: bumpCallout.detail,
            tone: bumpCallout.tone,
            ...anchor,
          });
        } else if (activeSim.active && activeSim.maneuver === 'uphill' && miner !== 'cheater') {
          const pt = projectPoint(
            0,
            activeSim.layers.rig ? -1.35 : -0.18,
            halfWid + 0.55,
            true,
            true,
            activeSim.layers.rig,
          );
          nextCallouts.push({
            id: 'drive-uphill',
            title: '+6% Uphill Climb (+3.4°)',
            detail: '-0.35g rearward shift',
            tone: 'amber',
            ...pt,
          });
        } else if (
          activeSim.active &&
          activeSim.maneuver === 'corner_wind' &&
          miner !== 'cheater' &&
          (activeSim.layers.aeroWind || activeSim.layers.inertia)
        ) {
          const pt = projectPoint(0, c.heightMm * MM + 0.42, 0, true, true, true);
          nextCallouts.push({
            id: 'drive-wind',
            title: '0.5g Turn + 50 mph Wind',
            detail: `SRT ${activeSim.srtG.toFixed(3)}g Advisory`,
            tone: 'amber',
            ...pt,
          });
        }

        // Law 10 PackTensor 3PL Hazmat policy violation callout (distinguishes federal 49 CFR §177.848 vs project policy)
        if (ver.hazmatViolation) {
          const hv = ver.hazmatViolation;
          const hBoxA = curPlacements.find((b) => b.id === hv.boxIds[0]);
          const hBoxB = hv.boxIds[1] ? curPlacements.find((b) => b.id === hv.boxIds[1]) : null;
          const anchorX =
            hBoxA && hBoxB
              ? ((hBoxA.x + hBoxA.lx * 0.5 + hBoxB.x + hBoxB.lx * 0.5) * 0.5) * MM - halfLen
              : hBoxA
                ? (hBoxA.x + hBoxA.lx * 0.5) * MM - halfLen
                : 0;
          const anchorY =
            hBoxA && hBoxB
              ? Math.max(hBoxA.y + hBoxA.ly, hBoxB.y + hBoxB.ly) * MM + 0.42
              : hBoxA
                ? (hBoxA.y + hBoxA.ly) * MM + 0.42
                : c.heightMm * MM * 0.7;
          const anchorZ =
            hBoxA && hBoxB
              ? ((hBoxA.z + hBoxA.lz * 0.5 + hBoxB.z + hBoxB.lz * 0.5) * 0.5) * MM - halfWid
              : hBoxA
                ? (hBoxA.z + hBoxA.lz * 0.5) * MM - halfWid
                : 0;
          const pt = projectPoint(anchorX, anchorY, anchorZ, true, false, true);
          const isFedOUpgrade = hv.federalSymbol === 'O' && hv.projectSymbol === 'X';
          nextCallouts.push({
            id: 'hazmat-violation',
            title: isFedOUpgrade
              ? '3PL Hazmat Policy (Fed O→X)'
              : '3PL Hazmat Policy Rejected',
            detail:
              hv.kind === 'hazmat_segregation_prohibited'
                ? `${hv.boxIds.join(' + ')} · ${ver.verifyTimeMs.toFixed(2)} ms`
                : `Buffer < ${hv.minGapMm ?? 600} mm (${hv.boxIds.join(' + ')})`,
            tone: 'crimson',
            ...pt,
          });
        }

        // Enforce clean vertical separation if two callouts sit near each other
        for (let i = 1; i < nextCallouts.length; i++) {
          const prev = nextCallouts[i - 1];
          const cur = nextCallouts[i];
          if (prev.visible && cur.visible && Math.abs(prev.x - cur.x) < 235 && Math.abs(prev.y - cur.y) < 42) {
            cur.y = Math.min(maxY, Math.max(minY, prev.y + 44));
          }
        }

        setCallouts(nextCallouts);
        }
      }
    };

    rafId = requestAnimationFrame(animate);

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      controls.removeEventListener('start', onControlStart);
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      renderer.domElement.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('pointerup', onWindowPointerUp);
      dragStateRef.current = null;
      editSelectionCage.geometry.dispose();
      (editSelectionCage.material as THREE.Material).dispose();
      ghostPad.geometry.dispose();
      (ghostPad.material as THREE.Material).dispose();
      ghostWire.geometry.dispose();
      (ghostWire.material as THREE.Material).dispose();
      ghostDrops.geometry.dispose();
      (ghostDrops.material as THREE.Material).dispose();
      rippleInner.geometry.dispose();
      rippleInnerMat.dispose();
      rippleOuter.geometry.dispose();
      rippleOuterMat.dispose();
      boxMapRef.current.forEach((st) => {
        st.mesh.geometry.dispose();
        st.material.dispose();
        st.edges.geometry.dispose();
        st.edgeMaterial.dispose();
      });
      boxMapRef.current.clear();
      compareBoxMapRef.current.forEach((st) => {
        st.mesh.geometry.dispose();
        st.material.dispose();
        st.edges.geometry.dispose();
        st.edgeMaterial.dispose();
      });
      compareBoxMapRef.current.clear();
      if (truckRigRef.current) {
        truckRigRef.current.dispose();
        truckRigRef.current = null;
      }
      if (compareTruckRigRef.current) {
        compareTruckRigRef.current.dispose();
        compareTruckRigRef.current = null;
      }
      controls.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === mount) {
        mount.removeChild(renderer.domElement);
      }
    };
  }, [container]);

  // ---------------------------------------------------------------------------
  // 2. Sync Placements, Tactile Settlement, Violation Arrows & Support-DAG
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const cargoGroup = cargoGroupRef.current;
    const overlayGroup = overlayGroupRef.current;
    const supportGroup = supportGroupRef.current;
    if (!cargoGroup || !overlayGroup || !supportGroup) return;

    crateClearanceRef.current = computeCrateClearances(placements, container);

    if (dockMeshRef.current) {
      dockMeshRef.current.visible =
        !driveSim.active && (verification.strandedCount > 0 || cameraPreset === 'dock');
    }

    const now = performance.now();
    const map = boxMapRef.current;
    const nextIds = new Set(placements.map((b) => b.id));

    for (const [id, st] of map.entries()) {
      if (!nextIds.has(id)) {
        cargoGroup.remove(st.group);
        st.mesh.geometry.dispose();
        st.material.dispose();
        st.edges.geometry.dispose();
        st.edgeMaterial.dispose();
        map.delete(id);
      }
    }

    let flightIndex = 0;

    for (const box of placements) {
      const targetPos = boxWorldCenter(box, container, explodeAmount);
      const sx = Math.max(0.05, box.lx * MM - 0.01);
      const sy = Math.max(0.05, box.ly * MM - 0.01);
      const sz = Math.max(0.05, box.lz * MM - 0.01);
      const targetScale = new THREE.Vector3(sx, sy, sz);

      const existing = map.get(box.id);
      if (!existing) {
        const group = new THREE.Group();
        const geom = new THREE.BoxGeometry(1, 1, 1);
        const tex = getCargoTexture(box.cargoClass);
        const pal = CARGO_PALETTE[box.cargoClass];
        const material = new THREE.MeshStandardMaterial({
          map: tex,
          roughness: pal.roughness,
          metalness: pal.metalness,
        });
        const mesh = new THREE.Mesh(geom, material);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData.boxId = box.id;
        group.add(mesh);

        const edgeGeom = new THREE.EdgesGeometry(geom);
        const edgeMaterial = new THREE.LineBasicMaterial({
          color: pal.edgeHex,
          transparent: true,
          opacity: 0.42,
        });
        const edges = new THREE.LineSegments(edgeGeom, edgeMaterial);
        group.add(edges);

        group.position.copy(targetPos);
        group.scale.copy(targetScale);
        cargoGroup.add(group);

        map.set(box.id, {
          group,
          mesh,
          material,
          edges,
          edgeMaterial,
          currentPos: targetPos.clone(),
          startPos: targetPos.clone(),
          targetPos: targetPos.clone(),
          currentScale: targetScale.clone(),
          targetScale: targetScale.clone(),
          arcHeight: 0,
          animStartTime: now,
          animDuration: 360,
          delayMs: 0,
          data: box,
        });
      } else {
        const wasStranded = Boolean(existing.data.stranded);
        const nowStranded = Boolean(box.stranded);
        const isDockFlight = wasStranded !== nowStranded;
        const isLiveDragged = dragStateRef.current?.boxId === box.id;

        if (isLiveDragged) {
          existing.currentPos.copy(targetPos);
          existing.startPos.copy(targetPos);
          existing.targetPos.copy(targetPos);
          existing.currentScale.copy(targetScale);
          existing.targetScale.copy(targetScale);
          existing.group.position.copy(targetPos);
          existing.group.scale.copy(targetScale);
          existing.animStartTime = now;
          existing.animDuration = 0;
          existing.delayMs = 0;
          existing.arcHeight = 0;
          existing.data = box;
        } else {
          existing.startPos.copy(existing.currentPos);
          existing.targetPos.copy(targetPos);
          existing.targetScale.copy(targetScale);
          existing.animStartTime = now;
          existing.animDuration = isDockFlight ? 760 : editModeRef.current ? 140 : 420;
          existing.delayMs = isDockFlight ? Math.min(flightIndex++ * 65, 360) : 0;
          existing.arcHeight = isDockFlight ? 1.55 : editModeRef.current ? 0 : 0.06;
          existing.data = box;
        }
      }
    }

    // Update CoG target position
    const halfL = container.lengthMm * MM * 0.5;
    const halfW = container.widthMm * MM * 0.5;
    cogTargetPosRef.current.set(
      verification.cogMm.x * MM - halfL,
      Math.max(0.28, verification.cogMm.y * MM),
      verification.cogMm.z * MM - halfW,
    );

    // ---- Rebuild Violation & Stranded Overlays ----
    while (overlayGroup.children.length > 0) {
      const child = overlayGroup.children.pop()!;
      overlayGroup.remove(child);
    }

    // Subtle crisp red staging markers under stranded dock pallets
    for (const box of placements) {
      if (!box.stranded || box.y > 10) continue;
      const cPos = boxWorldCenter(box, container, 0);
      const padW = box.lx * MM + 0.16;
      const padD = box.lz * MM + 0.16;
      const pad = new THREE.Mesh(
        new THREE.PlaneGeometry(padW, padD),
        new THREE.MeshBasicMaterial({
          color: 0xc5221f,
          transparent: true,
          opacity: 0.1,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      );
      pad.rotation.x = -Math.PI / 2;
      pad.position.set(cPos.x, 0.008, cPos.z);
      overlayGroup.add(pad);

      const border = new THREE.LineSegments(
        new THREE.EdgesGeometry(new THREE.BoxGeometry(padW, 0.016, padD)),
        new THREE.LineBasicMaterial({ color: 0xc5221f, transparent: true, opacity: 0.65 }),
      );
      border.position.set(cPos.x, 0.012, cPos.z);
      overlayGroup.add(border);
    }

    // Exact AABB Overlap crimson intersection cages
    for (const ov of verification.overlaps) {
      const ox = (ov.ix + ov.ilx * 0.5) * MM - halfL;
      const oy = (ov.iy + ov.ily * 0.5) * MM;
      const oz = (ov.iz + ov.ilz * 0.5) * MM - halfW;
      const geom = new THREE.BoxGeometry(
        Math.max(0.06, ov.ilx * MM),
        Math.max(0.06, ov.ily * MM),
        Math.max(0.06, ov.ilz * MM),
      );
      const fill = new THREE.Mesh(
        geom,
        new THREE.MeshBasicMaterial({
          color: 0xd93025,
          transparent: true,
          opacity: 0.42,
          depthWrite: false,
        }),
      );
      fill.position.set(ox, oy, oz);
      overlayGroup.add(fill);

      const wire = new THREE.LineSegments(
        new THREE.EdgesGeometry(geom),
        new THREE.LineBasicMaterial({ color: 0xc5221f }),
      );
      wire.position.set(ox, oy, oz);
      overlayGroup.add(wire);
    }

    // Floating air-gap crimson calibration struts
    for (const fl of verification.floating) {
      const fBox = placements.find((b) => b.id === fl.boxId);
      if (!fBox) continue;
      const gapH = Math.max(0.22, fl.gapMm * MM);
      const topY = fBox.y * MM;
      const botY = Math.max(0, topY - gapH);
      const corners = [
        [fBox.x + 80, fBox.z + 80],
        [fBox.x + fBox.lx - 80, fBox.z + 80],
        [fBox.x + 80, fBox.z + fBox.lz - 80],
        [fBox.x + fBox.lx - 80, fBox.z + fBox.lz - 80],
      ];
      for (const [cxMm, czMm] of corners) {
        const pillar = new THREE.Mesh(
          new THREE.CylinderGeometry(0.022, 0.022, topY - botY, 8),
          new THREE.MeshBasicMaterial({ color: 0xd93025, transparent: true, opacity: 0.85 }),
        );
        pillar.position.set(cxMm * MM - halfL, (topY + botY) * 0.5, czMm * MM - halfW);
        overlayGroup.add(pillar);
      }
    }

    // Crisp architectural downward crimson crush arrows directly above crushed crate (matches s2-physics.jpg!)
    for (const cr of verification.crushes) {
      const cBox = placements.find((b) => b.id === cr.crushedBoxId);
      if (!cBox) continue;
      const center = boxWorldCenter(cBox, container, explodeAmount);
      const topY = center.y + cBox.ly * MM * 0.5;
      const spanX = Math.min(0.32, cBox.lx * MM * 0.28);
      const spanZ = Math.min(0.24, cBox.lz * MM * 0.24);
      const offsets: Array<[number, number]> = [
        [-spanX, -spanZ * 0.5],
        [0, 0],
        [spanX, spanZ * 0.5],
      ];
      const arrowMat = new THREE.MeshBasicMaterial({ color: 0xc5221f });
      for (const [dx, dz] of offsets) {
        const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.024, 0.42, 10), arrowMat);
        shaft.position.set(center.x + dx, topY + 0.34, center.z + dz);
        overlayGroup.add(shaft);

        const cone = new THREE.Mesh(new THREE.ConeGeometry(0.075, 0.16, 12), arrowMat);
        cone.rotation.x = Math.PI;
        cone.position.set(center.x + dx, topY + 0.09, center.z + dz);
        overlayGroup.add(cone);
      }
    }

    // Crisp FMCSA 0.8g Forward (-x) / 0.5g Lateral Braking Inertia Arrows on Tipping Crate
    if (verification.roadViolation) {
      const rv = verification.roadViolation;
      const rBox = placements.find((b) => b.id === rv.boxId);
      if (rBox) {
        const center = boxWorldCenter(rBox, container, explodeAmount);
        const halfBoxX = rBox.lx * MM * 0.5;
        const halfBoxY = rBox.ly * MM * 0.5;
        const halfBoxZ = rBox.lz * MM * 0.5;
        const arrowMat = new THREE.MeshBasicMaterial({ color: 0xc5221f });
        const dir = rv.direction ?? '-x';

        if (dir === '-x') {
          // 3 parallel crisp forward braking inertia arrows pointing -x toward front bulkhead
          const arrowOffsets: Array<[number, number]> = [
            [halfBoxY * 0.45, -halfBoxZ * 0.42],
            [halfBoxY * 0.45, 0],
            [halfBoxY * 0.45, halfBoxZ * 0.42],
          ];
          const shaftLen = 0.72;
          const tipLen = 0.22;
          for (const [dy, dz] of arrowOffsets) {
            const startX = center.x - halfBoxX - 0.12;
            const shaft = new THREE.Mesh(
              new THREE.CylinderGeometry(0.024, 0.024, shaftLen, 10),
              arrowMat,
            );
            shaft.rotation.z = Math.PI / 2;
            shaft.position.set(startX - shaftLen * 0.5, center.y + dy, center.z + dz);
            overlayGroup.add(shaft);

            const cone = new THREE.Mesh(new THREE.ConeGeometry(0.078, tipLen, 12), arrowMat);
            cone.rotation.z = Math.PI / 2;
            cone.position.set(startX - shaftLen - tipLen * 0.5, center.y + dy, center.z + dz);
            overlayGroup.add(cone);
          }
        } else {
          // Lateral 0.5g tipping arrows along -z or +z (Python -y / +y)
          const signZ = dir === '+y' ? 1 : -1;
          const shaftLen = 0.62;
          const tipLen = 0.2;
          for (const dx of [-halfBoxX * 0.38, 0, halfBoxX * 0.38]) {
            const startZ = center.z + signZ * (halfBoxZ + 0.12);
            const shaft = new THREE.Mesh(
              new THREE.CylinderGeometry(0.024, 0.024, shaftLen, 10),
              arrowMat,
            );
            shaft.rotation.x = Math.PI / 2;
            shaft.position.set(center.x + dx, center.y + halfBoxY * 0.45, startZ + signZ * shaftLen * 0.5);
            overlayGroup.add(shaft);

            const cone = new THREE.Mesh(new THREE.ConeGeometry(0.078, tipLen, 12), arrowMat);
            cone.rotation.x = signZ > 0 ? Math.PI / 2 : -Math.PI / 2;
            cone.position.set(
              center.x + dx,
              center.y + halfBoxY * 0.45,
              startZ + signZ * (shaftLen + tipLen * 0.5),
            );
            overlayGroup.add(cone);
          }
        }
      }
    }

    // Crisp ISO 1496-2 Reefer Airflow Breach Volume Cap above Red Load Line
    if (verification.reeferViolation) {
      const rf = verification.reeferViolation;
      const rfBox = placements.find((b) => b.id === rf.boxId);
      if (rfBox) {
        const breachH = Math.max(0.04, (rf.topMm - rf.limitMm) * MM);
        const capGeom = new THREE.BoxGeometry(rfBox.lx * MM + 0.03, breachH, rfBox.lz * MM + 0.03);
        const cPos = boxWorldCenter(rfBox, container, explodeAmount);
        const capY = rf.limitMm * MM + breachH * 0.5;
        const capMesh = new THREE.Mesh(
          capGeom,
          new THREE.MeshBasicMaterial({
            color: 0xd93025,
            transparent: true,
            opacity: 0.36,
            depthWrite: false,
          }),
        );
        capMesh.position.set(cPos.x, capY, cPos.z);
        overlayGroup.add(capMesh);

        const capWire = new THREE.LineSegments(
          new THREE.EdgesGeometry(capGeom),
          new THREE.LineBasicMaterial({ color: 0xc5221f }),
        );
        capWire.position.copy(capMesh.position);
        overlayGroup.add(capWire);
      }
    }

    // Crisp Multi-Stop LIFO Obstruction Connector (+x Rear Door or Above)
    if (verification.lifoViolation) {
      const lv = verification.lifoViolation;
      const eBox = placements.find((b) => b.id === lv.earlierBoxId);
      const lBox = placements.find((b) => b.id === lv.laterBoxId);
      if (eBox && lBox) {
        const pFrom = boxWorldCenter(eBox, container, explodeAmount);
        const pTo = boxWorldCenter(lBox, container, explodeAmount);
        const dir = new THREE.Vector3().subVectors(pTo, pFrom);
        const len = dir.length();
        if (len > 0.1) {
          const arrowMat = new THREE.MeshBasicMaterial({ color: 0xc5221f });
          const shaft = new THREE.Mesh(
            new THREE.CylinderGeometry(0.03, 0.03, Math.max(0.1, len - 0.25), 10),
            arrowMat,
          );
          shaft.position.copy(pFrom).addScaledVector(dir, 0.45);
          shaft.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
          overlayGroup.add(shaft);

          const cone = new THREE.Mesh(new THREE.ConeGeometry(0.085, 0.22, 12), arrowMat);
          cone.position.copy(pFrom).addScaledVector(dir, 0.85);
          cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
          overlayGroup.add(cone);
        }
      }
    }

    // Crisp 49 CFR §177.848 Hazmat Prohibited/Separation Crimson Beam between offending boxes
    if (verification.hazmatViolation && verification.hazmatViolation.boxIds.length >= 2) {
      const hA = placements.find((b) => b.id === verification.hazmatViolation!.boxIds[0]);
      const hB = placements.find((b) => b.id === verification.hazmatViolation!.boxIds[1]);
      if (hA && hB) {
        const pA = boxWorldCenter(hA, container, explodeAmount);
        const pB = boxWorldCenter(hB, container, explodeAmount);
        pA.y += hA.ly * MM * 0.5 + 0.16;
        pB.y += hB.ly * MM * 0.5 + 0.16;
        const dir = new THREE.Vector3().subVectors(pB, pA);
        const len = dir.length();
        if (len > 0.05) {
          const hazMat = new THREE.MeshBasicMaterial({ color: 0xc5221f });
          const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.036, len, 10), hazMat);
          bar.position.copy(pA).addScaledVector(dir, 0.5);
          bar.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
          overlayGroup.add(bar);

          for (const endPt of [pA, pB]) {
            const node = new THREE.Mesh(new THREE.SphereGeometry(0.08, 12, 12), hazMat);
            node.position.copy(endPt);
            overlayGroup.add(node);
          }
        }
      }
    }

    // ---- Rebuild Support-DAG Force Vectors (Visible in X-Ray mode or Cheater Crush) ----
    while (supportGroup.children.length > 0) {
      const child = supportGroup.children.pop()!;
      supportGroup.remove(child);
    }

    const boxById = new Map(placements.map((b) => [b.id, b]));
    const crushedIds = new Set(verification.crushes.map((c) => c.crushedBoxId));

    if (xrayMode || verification.crushes.length > 0) {
      for (const edge of verification.supportEdges) {
        const isCrushEdge = crushedIds.has(edge.lowerId);
        if (!xrayMode && !isCrushEdge) continue;

        const upper = boxById.get(edge.upperId);
        if (!upper || upper.stranded) continue;
        const pTop = boxWorldCenter(upper, container, explodeAmount);

        let pBot: THREE.Vector3;
        if (edge.lowerId === 'FLOOR') {
          pBot = new THREE.Vector3(pTop.x, 0.02, pTop.z);
        } else {
          const lower = boxById.get(edge.lowerId);
          if (!lower) continue;
          pBot = boxWorldCenter(lower, container, explodeAmount);
        }

        const dir = new THREE.Vector3().subVectors(pBot, pTop);
        const len = dir.length();
        if (len < 0.05) continue;

        const radius = isCrushEdge
          ? 0.036
          : Math.min(0.028, 0.011 + (edge.transferredKg / 900) * 0.018);
        const cyl = new THREE.Mesh(
          new THREE.CylinderGeometry(radius, radius * 1.15, len, 8),
          new THREE.MeshBasicMaterial({
            color: isCrushEdge ? 0xc5221f : 0x137333,
            transparent: true,
            opacity: isCrushEdge ? 0.88 : 0.62,
          }),
        );
        cyl.position.copy(pTop).addScaledVector(dir, 0.5);
        cyl.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), dir.clone().normalize());
        supportGroup.add(cyl);

        const node = new THREE.Mesh(
          new THREE.SphereGeometry(isCrushEdge ? 0.06 : 0.04, 12, 12),
          new THREE.MeshBasicMaterial({ color: isCrushEdge ? 0xd93025 : 0x1e8e3e }),
        );
        node.position.copy(pTop);
        supportGroup.add(node);
      }
    }
  }, [container, placements, verification, xrayMode, explodeAmount, cameraPreset, driveSim.active]);

  // ---------------------------------------------------------------------------
  // 2A-bis. Live Architectural Floor-Pressure Heatmap (ISO 1496-1 kg/m^2)
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const heatGroup = floorHeatmapGroupRef.current;
    if (!heatGroup) return;

    while (heatGroup.children.length > 0) {
      const child = heatGroup.children.pop()!;
      heatGroup.remove(child);
      if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments) {
        child.geometry.dispose();
        if (Array.isArray(child.material)) {
          child.material.forEach((m) => m.dispose());
        } else {
          child.material.dispose();
        }
      }
    }

    if (!driveSim.active || !driveSim.layers.weightAxles) return;

    for (const box of placements) {
      if (box.stranded || box.y > 5) continue;
      const loadAbove = verification.loadAboveKg[box.id] ?? 0;
      const areaM2 = Math.max(0.01, (box.lx * box.lz) / 1e6);
      const pressureKgM2 = (box.weightKg + loadAbove) / areaM2;

      // Architectural ISO 1496-1 floor bearing ramp (limit 4,500 kg/m^2)
      const colorHex =
        pressureKgM2 > 3800
          ? 0xd93025
          : pressureKgM2 >= 2600
            ? 0xd97706
            : pressureKgM2 >= 1500
              ? 0x1e8e3e
              : 0x0ea5e9;
      const intensity = THREE.MathUtils.clamp(pressureKgM2 / 4200, 0.22, 0.72);

      const center = boxWorldCenter(box, container, explodeAmount);
      const padW = box.lx * MM + 0.08;
      const padD = box.lz * MM + 0.08;

      const pad = new THREE.Mesh(
        new THREE.PlaneGeometry(padW, padD),
        new THREE.MeshBasicMaterial({
          color: colorHex,
          transparent: true,
          opacity: 0.28 + intensity * 0.28,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      );
      pad.rotation.x = -Math.PI / 2;
      pad.position.set(center.x, 0.008, center.z);
      pad.renderOrder = 3;
      heatGroup.add(pad);

      const edge = new THREE.LineSegments(
        new THREE.EdgesGeometry(new THREE.BoxGeometry(padW, 0.016, padD)),
        new THREE.LineBasicMaterial({
          color: colorHex,
          transparent: true,
          opacity: 0.84,
        }),
      );
      edge.position.set(center.x, 0.012, center.z);
      edge.renderOrder = 4;
      heatGroup.add(edge);
    }
  }, [
    container,
    placements,
    verification.loadAboveKg,
    explodeAmount,
    driveSim.active,
    driveSim.layers.weightAxles,
  ]);

  // ---------------------------------------------------------------------------
  // 2B. Live 3D Per-Crate Inertia Vectors (Brake, Uphill, Crosswind & Rough Road)
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const gradeGroup = gradeOverlayGroupRef.current;
    if (!gradeGroup) return;

    while (gradeGroup.children.length > 0) {
      const child = gradeGroup.children.pop()!;
      gradeGroup.remove(child);
    }

    if (activeMiner === 'cheater') return;
    if (driveSim.active && !driveSim.layers.inertia) return;

    const L = container.lengthMm * MM;
    const W = container.widthMm * MM;
    const H = container.heightMm * MM;
    const halfW = W * 0.5;

    const isDownhill =
      driveSim.gradePct > 0.01 ||
      (driveSim.active && driveSim.maneuver === 'brake_downhill');

    if (isDownhill && driveSim.gradeOffendingBoxIds.length > 0) {
      const arrowMat = new THREE.MeshBasicMaterial({
        color: 0xd93025,
        depthTest: false,
      });
      const outlineMat = new THREE.LineBasicMaterial({
        color: 0xc5221f,
        depthTest: false,
      });

      for (const boxId of driveSim.gradeOffendingBoxIds) {
        const box = placements.find((b) => b.id === boxId && !b.stranded);
        if (!box) continue;
        const center = boxWorldCenter(box, container, explodeAmount);
        const halfBoxX = box.lx * MM * 0.5;
        const halfBoxY = box.ly * MM * 0.5;

        // Crisp 3D crimson outline cage around the advisory crate (visible through stack)
        const cage = new THREE.LineSegments(
          new THREE.EdgesGeometry(
            new THREE.BoxGeometry(
              box.lx * MM + 0.04,
              box.ly * MM + 0.04,
              box.lz * MM + 0.04,
            ),
          ),
          outlineMat,
        );
        cage.position.copy(center);
        cage.renderOrder = 9;
        gradeGroup.add(cage);

        // Bold 3D crimson Inertial Shift Vector arrow rising cleanly forward (-x)
        const shaftLen = 1.2;
        const tipLen = 0.34;
        const startX = center.x - halfBoxX * 0.1;
        const arrowY = center.y + halfBoxY + 0.24;
        const arrowZ = center.z;

        const shaft = new THREE.Mesh(
          new THREE.CylinderGeometry(0.045, 0.045, shaftLen, 14),
          arrowMat,
        );
        shaft.rotation.z = Math.PI / 2;
        shaft.position.set(startX - shaftLen * 0.5, arrowY, arrowZ);
        shaft.renderOrder = 10;
        gradeGroup.add(shaft);

        const cone = new THREE.Mesh(new THREE.ConeGeometry(0.13, tipLen, 16), arrowMat);
        cone.rotation.z = Math.PI / 2;
        cone.position.set(startX - shaftLen - tipLen * 0.5, arrowY, arrowZ);
        cone.renderOrder = 10;
        gradeGroup.add(cone);
      }

      // Secondary forward braking inertia micro-arrows on top 2 heaviest non-offending crates (Drive Sim ON)
      if (driveSim.active) {
        const offendingSet = new Set(driveSim.gradeOffendingBoxIds);
        const heavyCrates = placements
          .filter((b) => !b.stranded && !offendingSet.has(b.id))
          .sort((a, b) => b.weightKg - a.weightKg)
          .slice(0, 2);
        const secMat = new THREE.MeshBasicMaterial({
          color: 0xd97706,
          transparent: true,
          opacity: 0.82,
        });
        for (const hBox of heavyCrates) {
          const cPos = boxWorldCenter(hBox, container, explodeAmount);
          const ay = cPos.y + hBox.ly * MM * 0.5 + 0.16;
          const sLen = 0.52;
          const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.024, sLen, 10), secMat);
          shaft.rotation.z = Math.PI / 2;
          shaft.position.set(cPos.x - sLen * 0.5, ay, cPos.z);
          gradeGroup.add(shaft);

          const cone = new THREE.Mesh(new THREE.ConeGeometry(0.072, 0.18, 12), secMat);
          cone.rotation.z = Math.PI / 2;
          cone.position.set(cPos.x - sLen - 0.09, ay, cPos.z);
          gradeGroup.add(cone);
        }
      }
    } else if (driveSim.active && driveSim.maneuver === 'uphill') {
      // Rearward acceleration/grade inertia vector (+x) along upper centerline
      const arrowMat = new THREE.MeshBasicMaterial({ color: 0xb45309 });
      const shaftLen = 1.65;
      const tipLen = 0.36;
      const yPos = H + 0.22;
      const shaft = new THREE.Mesh(
        new THREE.CylinderGeometry(0.036, 0.036, shaftLen, 12),
        arrowMat,
      );
      shaft.rotation.z = Math.PI / 2;
      shaft.position.set(0, yPos, 0);
      gradeGroup.add(shaft);

      const cone = new THREE.Mesh(new THREE.ConeGeometry(0.11, tipLen, 14), arrowMat);
      cone.rotation.z = -Math.PI / 2;
      cone.position.set(shaftLen * 0.5 + tipLen * 0.5, yPos, 0);
      gradeGroup.add(cone);
    } else if (driveSim.active && driveSim.maneuver === 'corner_wind') {
      // 3 crisp amber 0.5g lateral inertia + 50 mph crosswind force arrows pushing from -Z toward +Z
      const arrowMat = new THREE.MeshBasicMaterial({ color: 0xb45309 });
      const shaftLen = 1.05;
      const tipLen = 0.28;
      for (const xFrac of [-0.32, 0, 0.32]) {
        const ax = xFrac * L;
        const ay = H * 0.62;
        const startZ = -halfW - 1.35;
        const shaft = new THREE.Mesh(
          new THREE.CylinderGeometry(0.03, 0.03, shaftLen, 10),
          arrowMat,
        );
        shaft.rotation.x = Math.PI / 2;
        shaft.position.set(ax, ay, startZ + shaftLen * 0.5);
        gradeGroup.add(shaft);

        const cone = new THREE.Mesh(new THREE.ConeGeometry(0.09, tipLen, 12), arrowMat);
        cone.rotation.x = Math.PI / 2;
        cone.position.set(ax, ay, startZ + shaftLen + tipLen * 0.5);
        gradeGroup.add(cone);
      }
      // Subtle lateral roll highlight rail on +Z upper beam
      const rollBeam = new THREE.Mesh(
        new THREE.BoxGeometry(L * 0.96, 0.04, 0.04),
        new THREE.MeshBasicMaterial({ color: 0xb45309, transparent: true, opacity: 0.72 }),
      );
      rollBeam.position.set(0, H + 0.08, halfW + 0.06);
      gradeGroup.add(rollBeam);
    } else if (driveSim.active && driveSim.maneuver === 'rough_road') {
      // Vertical dynamic shock (k_dyn) vectors above top 3 heaviest loaded crates
      const isLeaf = driveSim.suspension === 'leaf_spring';
      const shockMat = new THREE.MeshBasicMaterial({ color: isLeaf ? 0xd97706 : 0x0ea5e9 });
      const loadedCrates = placements
        .filter((b) => !b.stranded)
        .sort((a, b) => (verification.loadAboveKg[b.id] ?? 0) - (verification.loadAboveKg[a.id] ?? 0))
        .slice(0, 3);
      for (const sBox of loadedCrates) {
        const cPos = boxWorldCenter(sBox, container, explodeAmount);
        const topY = cPos.y + sBox.ly * MM * 0.5;
        const sLen = isLeaf ? 0.52 : 0.34;
        const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.024, sLen, 10), shockMat);
        shaft.position.set(cPos.x, topY + sLen * 0.5 + 0.18, cPos.z);
        gradeGroup.add(shaft);

        const cone = new THREE.Mesh(new THREE.ConeGeometry(0.072, 0.16, 12), shockMat);
        cone.rotation.x = Math.PI;
        cone.position.set(cPos.x, topY + 0.1, cPos.z);
        gradeGroup.add(cone);
      }
    }
  }, [
    container,
    placements,
    verification.loadAboveKg,
    explodeAmount,
    activeMiner,
    driveSim.active,
    driveSim.maneuver,
    driveSim.suspension,
    driveSim.gradePct,
    driveSim.gradeOffendingBoxIds,
    driveSim.layers.inertia,
  ]);

  // ---------------------------------------------------------------------------
  // 2C. Sync Rear/Left Compare Lane (Baseline FFD · 2 Trucks & Brake Shift Vectors)
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const cmpCargo = compareCargoGroupRef.current;
    const cmpOverlay = compareOverlayGroupRef.current;
    if (!cmpCargo || !cmpOverlay) return;

    while (cmpOverlay.children.length > 0) {
      const child = cmpOverlay.children.pop()!;
      cmpOverlay.remove(child);
    }

    const map = compareBoxMapRef.current;
    if (!compareLane?.enabled) {
      return;
    }

    const baseBoxes = compareLane.baselinePlacements;
    const nextIds = new Set(baseBoxes.map((b) => b.id));
    for (const [id, st] of map.entries()) {
      if (!nextIds.has(id)) {
        cmpCargo.remove(st.group);
        st.mesh.geometry.dispose();
        st.material.dispose();
        st.edges.geometry.dispose();
        st.edgeMaterial.dispose();
        map.delete(id);
      }
    }

    const now = performance.now();
    for (const box of baseBoxes) {
      const targetPos = boxWorldCenter(box, container, 0);
      const sx = Math.max(0.05, box.lx * MM - 0.01);
      const sy = Math.max(0.05, box.ly * MM - 0.01);
      const sz = Math.max(0.05, box.lz * MM - 0.01);
      const targetScale = new THREE.Vector3(sx, sy, sz);
      const isStranded = Boolean(box.stranded);

      let st = map.get(box.id);
      if (!st) {
        const group = new THREE.Group();
        const geom = new THREE.BoxGeometry(1, 1, 1);
        const pal = CARGO_PALETTE[box.cargoClass];
        const material = new THREE.MeshStandardMaterial({
          map: getCargoTexture(box.cargoClass),
          roughness: pal.roughness,
          metalness: pal.metalness,
          color: isStranded ? 0xfce4e2 : 0xffffff,
          emissive: isStranded ? 0xc5221f : 0x000000,
          emissiveIntensity: isStranded ? 0.14 : 0,
        });
        const mesh = new THREE.Mesh(geom, material);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        group.add(mesh);

        const edges = new THREE.LineSegments(
          new THREE.EdgesGeometry(geom),
          new THREE.LineBasicMaterial({
            color: isStranded ? 0xc5221f : pal.edgeHex,
            transparent: true,
            opacity: isStranded ? 0.92 : 0.44,
          }),
        );
        group.add(edges);
        group.position.copy(targetPos);
        group.scale.copy(targetScale);
        cmpCargo.add(group);

        st = {
          group,
          mesh,
          material,
          edges,
          edgeMaterial: edges.material as THREE.LineBasicMaterial,
          currentPos: targetPos.clone(),
          startPos: targetPos.clone(),
          targetPos: targetPos.clone(),
          currentScale: targetScale.clone(),
          targetScale: targetScale.clone(),
          arcHeight: 0,
          animStartTime: now,
          animDuration: 280,
          delayMs: 0,
          data: box,
        };
        map.set(box.id, st);
      } else {
        st.targetPos.copy(targetPos);
        st.group.position.copy(targetPos);
        st.group.scale.copy(targetScale);
        st.data = box;
      }

      if (isStranded && box.y <= 10) {
        const padW = box.lx * MM + 0.14;
        const padD = box.lz * MM + 0.14;
        const pad = new THREE.Mesh(
          new THREE.PlaneGeometry(padW, padD),
          new THREE.MeshBasicMaterial({
            color: 0xc5221f,
            transparent: true,
            opacity: 0.14,
            side: THREE.DoubleSide,
            depthWrite: false,
          }),
        );
        pad.rotation.x = -Math.PI / 2;
        pad.position.set(targetPos.x, 0.008, targetPos.z);
        cmpOverlay.add(pad);
      }
    }

    // Crisp crimson forward shift arrows on Baseline FFD during Brake -7%
    if (driveSim.active && driveSim.maneuver === 'brake_downhill') {
      const arrowMat = new THREE.MeshBasicMaterial({ color: 0xd93025, depthTest: false });
      const unstableList = baseBoxes
        .filter((b) => compareLane.baselineGradeOffendingIds.includes(b.id) || b.y > 400)
        .slice(0, 3);
      for (const ub of unstableList) {
        const cPos = boxWorldCenter(ub, container, 0);
        const ay = cPos.y + ub.ly * MM * 0.5 + 0.24;
        const sLen = 0.95;
        const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.036, sLen, 12), arrowMat);
        shaft.rotation.z = Math.PI / 2;
        shaft.position.set(cPos.x - sLen * 0.5, ay, cPos.z);
        shaft.renderOrder = 10;
        cmpOverlay.add(shaft);

        const cone = new THREE.Mesh(new THREE.ConeGeometry(0.11, 0.28, 14), arrowMat);
        cone.rotation.z = Math.PI / 2;
        cone.position.set(cPos.x - sLen - 0.14, ay, cPos.z);
        cone.renderOrder = 10;
        cmpOverlay.add(cone);
      }
    }
  }, [
    container,
    compareLane?.enabled,
    compareLane?.baselinePlacements,
    compareLane?.baselineGradeOffendingIds,
    driveSim.active,
    driveSim.maneuver,
  ]);

  // ---------------------------------------------------------------------------
  // 2D. EN 12195-1 Tension Lashing Straps across Top Stressed Crates (Drive Sim only)
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const lashingGroup = lashingGroupRef.current;
    if (!lashingGroup) return;

    while (lashingGroup.children.length > 0) {
      const child = lashingGroup.children.pop()!;
      lashingGroup.remove(child);
      if (child instanceof THREE.Mesh) {
        child.geometry.dispose();
        if (Array.isArray(child.material)) {
          child.material.forEach((m) => m.dispose());
        } else {
          child.material.dispose();
        }
      }
    }

    if (!driveSim.active || !driveSim.layers.inertia || activeMiner === 'cheater') return;

    const units = verification.roadSecurement.units;
    const offendingSet = new Set(driveSim.gradeOffendingBoxIds);
    const maneuverFactor =
      driveSim.maneuver === 'brake_downhill'
        ? driveSim.brakingG / 0.8
        : driveSim.maneuver === 'rough_road'
          ? driveSim.suspension === 'leaf_spring'
            ? 1.48
            : 1.05
          : driveSim.maneuver === 'corner_wind'
            ? 1.24
            : 0.82;

    const candidates = placements
      .filter((b) => !b.stranded)
      .map((box) => {
        const lashDaN = units[box.id]?.lashing_daN ?? 0;
        const loadAbove = verification.loadAboveKg[box.id] ?? 0;
        const staticCrush = box.maxLoadKg > 0 ? loadAbove / box.maxLoadKg : 0;
        const isTipping = offendingSet.has(box.id) && driveSim.maneuver === 'brake_downhill';
        const tensionRatio = Math.max(
          (lashDaN * maneuverFactor) / 185,
          staticCrush * driveSim.kDynVertical,
          isTipping ? 1.18 : 0,
        );
        return { box, lashDaN, tensionRatio, isTipping };
      })
      .filter((item) => item.lashDaN > 40 || item.isTipping || item.tensionRatio >= 0.78)
      .sort((a, b) => b.tensionRatio - a.tensionRatio)
      .slice(0, 5);

    const buckleMat = new THREE.MeshStandardMaterial({
      color: 0xd4dae3,
      roughness: 0.25,
      metalness: 0.75,
    });

    for (const item of candidates) {
      const { box, tensionRatio } = item;
      const center = boxWorldCenter(box, container, explodeAmount);
      const bx = box.lx * MM;
      const by = box.ly * MM;
      const bz = box.lz * MM;
      const topY = center.y + by * 0.5 + 0.012;
      const strapThick = 0.012;
      const strapWidth = 0.042;
      const legHeight = Math.max(0.18, topY - 0.015);

      const strapHex =
        tensionRatio >= 1.15
          ? 0xef4444
          : tensionRatio >= 0.96
            ? 0xdc2626
            : tensionRatio >= 0.78
              ? 0xd97706
              : 0x475569;
      const strapMat = new THREE.MeshStandardMaterial({
        color: strapHex,
        emissive: tensionRatio >= 0.78 ? strapHex : 0x000000,
        emissiveIntensity: tensionRatio >= 0.96 ? 0.3 : tensionRatio >= 0.78 ? 0.18 : 0,
        roughness: 0.52,
        metalness: 0.12,
      });

      // Top webbing strap across crate width (Z axis)
      const topBand = new THREE.Mesh(
        new THREE.BoxGeometry(strapWidth, strapThick, bz + 0.044),
        strapMat,
      );
      topBand.position.set(center.x, topY, center.z);
      topBand.renderOrder = 6;
      lashingGroup.add(topBand);

      // Two tensioned vertical side tie-down legs anchored to deck lashing rings
      for (const sideSign of [-1, 1]) {
        const leg = new THREE.Mesh(
          new THREE.BoxGeometry(strapWidth, legHeight, strapThick),
          strapMat,
        );
        leg.position.set(
          center.x,
          topY - legHeight * 0.5,
          center.z + sideSign * (bz * 0.5 + 0.022),
        );
        leg.renderOrder = 6;
        lashingGroup.add(leg);
      }

      // Crisp machined ratchet tension buckle on camera-facing (+Z) side
      const buckle = new THREE.Mesh(
        new THREE.BoxGeometry(strapWidth * 1.4, 0.068, 0.028),
        buckleMat.clone(),
      );
      buckle.position.set(center.x, Math.max(0.24, center.y), center.z + bz * 0.5 + 0.032);
      buckle.renderOrder = 7;
      lashingGroup.add(buckle);

      // Subtle longitudinal tie-down over-strap for long unblocked crates under braking
      if (item.isTipping && bx > 0.6) {
        const longBand = new THREE.Mesh(
          new THREE.BoxGeometry(bx + 0.04, strapThick, strapWidth),
          strapMat.clone(),
        );
        longBand.position.set(center.x, topY + 0.008, center.z);
        longBand.renderOrder = 6;
        lashingGroup.add(longBand);
      }
    }
    buckleMat.dispose();
  }, [
    container,
    placements,
    verification.roadSecurement.units,
    verification.loadAboveKg,
    explodeAmount,
    activeMiner,
    driveSim.active,
    driveSim.maneuver,
    driveSim.brakingG,
    driveSim.suspension,
    driveSim.kDynVertical,
    driveSim.gradeOffendingBoxIds,
    driveSim.layers.inertia,
  ]);

  // Ensure OrbitControls is always restored if Edit Crates mode is turned off
  useEffect(() => {
    if (!editMode) {
      dragStateRef.current = null;
      if (controlsRef.current) controlsRef.current.enabled = true;
      if (ghostSnapGroupRef.current) ghostSnapGroupRef.current.visible = false;
    }
  }, [editMode]);

  // ---------------------------------------------------------------------------
  // 3. Smooth Ease-Out Camera Transitions (presets, dock inclusion, proof sheet, Drive Sim rig, Compare)
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const cam = cameraRef.current;
    const ctrl = controlsRef.current;
    if (!cam || !ctrl) return;
    const includeRig = driveSim.active;
    const cmpOn = Boolean(compareLane?.enabled);
    const view = getCameraViews(
      container,
      cam.aspect,
      cam.fov,
      !includeRig && hasStranded,
      proofOpen,
      includeRig,
      cmpOn,
    )[cameraPreset];
    camTransitionRef.current = {
      active: true,
      startTime: performance.now(),
      duration: 580,
      fromPos: cam.position.clone(),
      toPos: new THREE.Vector3(...view.pos),
      fromTarget: ctrl.target.clone(),
      toTarget: new THREE.Vector3(...view.target),
    };
  }, [
    cameraPreset,
    cameraResetNonce,
    container,
    hasStranded,
    proofOpen,
    driveSim.active,
    compareLane?.enabled,
  ]);

  // ---------------------------------------------------------------------------
  // 3B. 3-Dot Safety Traffic Light Camera Focus Zoom (Frame / Axles / Cargo)
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (!cameraFocusZone || cameraFocusNonce <= 0) return;
    const cam = cameraRef.current;
    const ctrl = controlsRef.current;
    if (!cam || !ctrl) return;

    const halfL = container.lengthMm * MM * 0.5;
    const H = container.heightMm * MM;
    const liftY = driveSim.active ? 1.48 : 0;

    let target: THREE.Vector3;
    let pos: THREE.Vector3;

    if (cameraFocusZone === 'frame') {
      // Zoom smoothly onto Front Cab Bulkhead, Fifth-Wheel Kingpin & Gooseneck Main Frame
      target = new THREE.Vector3(-halfL - 0.55, liftY + 0.68, 0.0);
      pos = new THREE.Vector3(-halfL - 4.6, liftY + 2.35, 6.4);
    } else if (cameraFocusZone === 'axles') {
      // Zoom low onto Highway Strip, Traveling 3D Road Bump, Suspension Struts & 5-Axle Arrows
      target = new THREE.Vector3(-0.6, liftY - 0.55, 0.2);
      pos = new THREE.Vector3(-3.4, liftY + 0.72, 11.4);
    } else {
      // Zoom smoothly onto #1 stressed cargo crate (or center cargo stack)
      const wc = worstCrateRef.current.pos;
      const cx = worstCrateRef.current.id ? wc.x : 0;
      const cy = worstCrateRef.current.id ? wc.y : H * 0.48;
      const cz = worstCrateRef.current.id ? wc.z : 0;
      target = new THREE.Vector3(cx, liftY + cy, cz);
      pos = new THREE.Vector3(cx + 2.6, liftY + cy + 2.35, cz + 6.4);
    }

    camTransitionRef.current = {
      active: true,
      startTime: performance.now(),
      duration: 580,
      fromPos: cam.position.clone(),
      toPos: pos,
      fromTarget: ctrl.target.clone(),
      toTarget: target,
    };
  }, [cameraFocusZone, cameraFocusNonce, container, driveSim.active]);

  return (
    <div className="arena-canvas-host" ref={mountRef}>
      <div className="callout-layer" aria-hidden="true">
        {callouts
          .filter((c) => c.visible)
          .map((c) => (
            <div
              key={c.id}
              className={`scene-callout scene-callout--${c.tone}`}
              style={{
                transform: `translate3d(${Math.round(c.x)}px, ${Math.round(c.y)}px, 0) translate(-50%, -100%)`,
              }}
            >
              <strong className="scene-callout__title">{c.title}</strong>
              {c.detail && <span className="scene-callout__detail">{c.detail}</span>}
            </div>
          ))}
      </div>
    </div>
  );
};
