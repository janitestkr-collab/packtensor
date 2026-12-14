import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  AttackId,
  ContainerSpec,
  MinerId,
  PlacedBox,
  VerificationResult,
} from '../data/schema';
import {
  CARGO_PALETTE,
  createContainerFloorTexture,
  createLoadingDockTexture,
  getCargoTexture,
} from '../engine/boxTextures';
import { formatCrushRatio, formatLoadKg } from '../engine/verifier';

export type CameraPreset = 'iso' | 'side' | 'top' | 'dock';

interface ProjectedCallout {
  id: string;
  label: string;
  sublabel?: string;
  tone: 'crimson' | 'emerald' | 'amber';
  x: number;
  y: number;
  visible: boolean;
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
  selectedBoxId: string | null;
  onSelectBox: (box: PlacedBox | null) => void;
  onHoverBox: (box: PlacedBox | null) => void;
}

const MM = 0.001; // 1000 mm = 1 Three.js world unit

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
  const ex = cx * (1 + explodeAmount * 0.24);
  const ey = cy + (cy * 0.85 + 0.12) * explodeAmount;
  const ez = cz * (1 + explodeAmount * 0.72);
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
): { pos: [number, number, number]; target: [number, number, number] } {
  const L = container.lengthMm * MM;
  const W = container.widthMm * MM;
  const H = container.heightMm * MM;
  const halfL = L * 0.5;
  const halfW = W * 0.5;

  // Include BOTH full container AND loading dock stranded units (halfL + 5.1m)
  const minX = -halfL - 0.35;
  const maxX = halfL + 5.15;
  const minY = -0.05;
  const maxY = H + 0.55;
  const minZ = -halfW - 0.45;
  const maxZ = halfW + 0.45;

  const isPortrait = aspect < 0.85;
  // Slightly more frontal elevation on narrow portrait screens so left bulkhead + right dock sit side-by-side without clipping
  const dir = isPortrait
    ? new THREE.Vector3(0.32, 0.42, 0.85).normalize()
    : new THREE.Vector3(0.54, 0.31, 0.78).normalize();

  const centerX = (minX + maxX) * 0.5;
  // On mobile portrait, shift target slightly downward so scene floats cleanly above bottom dock & CAD controls
  const centerY = isPortrait ? -H * 0.22 : H * 0.36;
  const target = new THREE.Vector3(centerX, centerY, 0);

  const forward = dir.clone().negate();
  const up = new THREE.Vector3(0, 1, 0);
  const right = new THREE.Vector3().crossVectors(forward, up).normalize();
  const camUp = new THREE.Vector3().crossVectors(right, forward).normalize();

  const halfFovRad = THREE.MathUtils.degToRad(fovDeg * 0.5);
  const tanV = Math.tan(halfFovRad);
  const tanH = tanV * Math.max(0.35, aspect);

  // Fill margins leaving clean breathing room on edges and behind HUDs
  const fillX = isPortrait ? 0.9 : 0.84;
  const fillY = isPortrait ? 0.48 : 0.68;

  const xs = [minX, maxX];
  const ys = [minY, maxY];
  const zs = [minZ, maxZ];
  let reqDist = 12;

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
  fovDeg = 33,
): Record<
  CameraPreset,
  { pos: [number, number, number]; target: [number, number, number] }
> {
  const L = container.lengthMm * MM;
  const halfL = L * 0.5;
  const baseScale = Math.max(0.76, L / 12.032);
  const isPortrait = aspect < 0.85;
  const portraitBoost = isPortrait ? 1.0 / Math.max(0.38, aspect) : aspect < 1.15 ? 1.24 : 1.0;
  const scale = baseScale * portraitBoost;
  return {
    iso: fitIsoCameraToBounds(container, aspect, fovDeg),
    side: {
      pos: [2.2 * baseScale, isPortrait ? 1.4 : 2.05, 17.8 * scale],
      target: [2.2 * baseScale, isPortrait ? 0.5 : 1.12, 0.0],
    },
    top: {
      pos: [2.2 * baseScale, 18.8 * scale, 0.15],
      target: [2.2 * baseScale, 0.6, 0.0],
    },
    dock: {
      pos: [halfL + 8.4 * (isPortrait ? 1.65 : 1), 4.4 * (isPortrait ? 1.4 : 1), 7.6 * (isPortrait ? 1.65 : 1)],
      target: [halfL + 2.3, 1.05, 0.0],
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
  selectedBoxId,
  onSelectBox,
  onHoverBox,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [callouts, setCallouts] = useState<ProjectedCallout[]>([]);

  // Mutable refs for animation loop without tearing down WebGL context
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const boxMapRef = useRef<Map<string, BoxAnimState>>(new Map());
  const cargoGroupRef = useRef<THREE.Group | null>(null);
  const overlayGroupRef = useRef<THREE.Group | null>(null);
  const supportGroupRef = useRef<THREE.Group | null>(null);
  const cogGroupRef = useRef<THREE.Group | null>(null);
  const cogTargetPosRef = useRef<THREE.Vector3>(new THREE.Vector3(0, 1.0, 0));
  const cogCurrentPosRef = useRef<THREE.Vector3>(new THREE.Vector3(0, 1.0, 0));
  const safeZoneMeshRef = useRef<THREE.LineSegments | null>(null);
  const hoveredIdRef = useRef<string | null>(null);
  const selectedIdRef = useRef<string | null>(selectedBoxId);
  const xrayRef = useRef<boolean>(xrayMode);
  const explodeRef = useRef<number>(explodeAmount);
  const verificationRef = useRef<VerificationResult>(verification);
  const activeMinerRef = useRef<MinerId>(activeMiner);
  const activeAttackRef = useRef<AttackId>(activeAttack);
  const placementsRef = useRef<PlacedBox[]>(placements);
  const containerRef = useRef<ContainerSpec>(container);
  const camTransitionRef = useRef<{
    active: boolean;
    startTime: number;
    fromPos: THREE.Vector3;
    toPos: THREE.Vector3;
    fromTarget: THREE.Vector3;
    toTarget: THREE.Vector3;
  } | null>(null);

  selectedIdRef.current = selectedBoxId;
  xrayRef.current = xrayMode;
  explodeRef.current = explodeAmount;
  verificationRef.current = verification;
  activeMinerRef.current = activeMiner;
  activeAttackRef.current = activeAttack;
  placementsRef.current = placements;
  containerRef.current = container;

  // Keep latest callbacks in refs
  const onSelectBoxRef = useRef(onSelectBox);
  const onHoverBoxRef = useRef(onHoverBox);
  onSelectBoxRef.current = onSelectBox;
  onHoverBoxRef.current = onHoverBox;

  // ---------------------------------------------------------------------------
  // 1. Initialize Three.js Studio Scene once
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    const width = mount.clientWidth || 1280;
    const height = mount.clientHeight || 720;

    const initAspect = width / height;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x06080c);
    const fog = new THREE.FogExp2(0x06080c, initAspect < 0.85 ? 0.0045 : 0.014);
    scene.fog = fog;
    sceneRef.current = scene;

    const initialViews = getCameraViews(container, initAspect, 33);
    const camera = new THREE.PerspectiveCamera(33, initAspect, 0.1, 220);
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
    renderer.toneMappingExposure = 1.22;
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
    controls.dampingFactor = 0.065;
    controls.minDistance = 4.2;
    controls.maxDistance = 110;
    controls.maxPolarAngle = Math.PI * 0.488;
    controls.update();
    controlsRef.current = controls;

    // Cancel camera tween if user grabs orbit
    const onControlStart = () => {
      if (camTransitionRef.current) camTransitionRef.current.active = false;
    };
    controls.addEventListener('start', onControlStart);

    // ---- Studio Industrial Lighting ----
    const hemi = new THREE.HemisphereLight(0xe2e8f0, 0x0b0f18, 0.78);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xfff7ea, 2.35);
    keyLight.position.set(10.5, 15.5, 11.0);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(2048, 2048);
    keyLight.shadow.camera.near = 2;
    keyLight.shadow.camera.far = 42;
    keyLight.shadow.camera.left = -12;
    keyLight.shadow.camera.right = 14;
    keyLight.shadow.camera.top = 9;
    keyLight.shadow.camera.bottom = -9;
    keyLight.shadow.bias = -0.0004;
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x93c5fd, 1.15);
    rimLight.position.set(-12.0, 8.5, -9.0);
    scene.add(rimLight);

    const dockSpot = new THREE.PointLight(0xf59e0b, 1.35, 18, 1.5);
    dockSpot.position.set(container.lengthMm * MM * 0.5 + 2.4, 4.4, 2.2);
    scene.add(dockSpot);

    // ---- Infinite Studio Floor + Subtle Millimeter Grid ----
    const studioFloor = new THREE.Mesh(
      new THREE.PlaneGeometry(90, 90),
      new THREE.MeshStandardMaterial({
        color: 0x07090e,
        roughness: 0.92,
        metalness: 0.12,
      }),
    );
    studioFloor.rotation.x = -Math.PI / 2;
    studioFloor.position.y = -0.06;
    studioFloor.receiveShadow = true;
    scene.add(studioFloor);

    const subtleGrid = new THREE.GridHelper(56, 56, 0x1e2633, 0x111620);
    subtleGrid.position.set(1.0, -0.052, 0);
    scene.add(subtleGrid);

    // ---- Architectural ISO 40ft High-Cube Container Frame ----
    const L = container.lengthMm * MM;
    const W = container.widthMm * MM;
    const H = container.heightMm * MM;
    const halfL = L * 0.5;
    const halfW = W * 0.5;

    const frameGroup = new THREE.Group();
    scene.add(frameGroup);

    // Container steel floor deck with millimeter markings
    const floorTex = createContainerFloorTexture(container.lengthMm);
    const deckMesh = new THREE.Mesh(
      new THREE.BoxGeometry(L, 0.05, W),
      new THREE.MeshStandardMaterial({
        map: floorTex,
        roughness: 0.72,
        metalness: 0.35,
      }),
    );
    deckMesh.position.set(0, -0.025, 0);
    deckMesh.receiveShadow = true;
    frameGroup.add(deckMesh);

    // Loading dock concrete apron directly behind open rear doors
    const dockTex = createLoadingDockTexture();
    const dockMesh = new THREE.Mesh(
      new THREE.BoxGeometry(6.6, 0.05, 5.4),
      new THREE.MeshStandardMaterial({
        map: dockTex,
        roughness: 0.88,
        metalness: 0.12,
      }),
    );
    dockMesh.position.set(halfL + 3.35, -0.028, 0);
    dockMesh.receiveShadow = true;
    frameGroup.add(dockMesh);

    // Milled steel structural rails (4 long rails + 4 corner posts + front bulkhead crossbars)
    const steelMat = new THREE.MeshStandardMaterial({
      color: 0x64748b,
      roughness: 0.38,
      metalness: 0.78,
    });
    const postMat = new THREE.MeshStandardMaterial({
      color: 0x94a3b8,
      roughness: 0.32,
      metalness: 0.82,
    });

    const addBeam = (
      x: number,
      y: number,
      z: number,
      sx: number,
      sy: number,
      sz: number,
      mat = steelMat,
    ) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), mat);
      m.position.set(x, y, z);
      m.castShadow = true;
      frameGroup.add(m);
    };

    const t = 0.055;
    // 4 Longitudinal beams
    addBeam(0, H + t * 0.5, -halfW - t * 0.5, L + t * 2, t, t);
    addBeam(0, H + t * 0.5, halfW + t * 0.5, L + t * 2, t, t);
    addBeam(0, -t * 0.5, -halfW - t * 0.5, L + t * 2, t, t);
    addBeam(0, -t * 0.5, halfW + t * 0.5, L + t * 2, t, t);

    // 4 Corner posts + corner castings
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        addBeam(sx * (halfL + t * 0.5), H * 0.5, sz * (halfW + t * 0.5), t * 1.25, H + t * 2, t * 1.25, postMat);
        // ISO corner castings
        addBeam(sx * (halfL + t * 0.5), H + t * 0.5, sz * (halfW + t * 0.5), 0.14, 0.14, 0.14, postMat);
        addBeam(sx * (halfL + t * 0.5), 0.02, sz * (halfW + t * 0.5), 0.14, 0.14, 0.14, postMat);
      }
    }

    // Front & rear header/sill crossbars
    addBeam(-halfL - t * 0.5, H + t * 0.5, 0, t, t, W + t * 2, postMat);
    addBeam(halfL + t * 0.5, H + t * 0.5, 0, t, t, W + t * 2, postMat);
    addBeam(-halfL - t * 0.5, -t * 0.5, 0, t, t, W + t * 2, postMat);

    // Subtle structural side ribs every 2 meters (back wall + roof ribs only so foreground stays crystal clear)
    const ribMat = new THREE.MeshStandardMaterial({
      color: 0x334155,
      roughness: 0.5,
      metalness: 0.7,
      transparent: true,
      opacity: 0.55,
    });
    for (let x = -halfL + 2.0; x < halfL; x += 2.0) {
      addBeam(x, H * 0.5, -halfW - 0.02, 0.025, H, 0.025, ribMat);
      addBeam(x, H + 0.02, 0, 0.025, 0.025, W, ribMat);
    }

    // Translucent precision polycarbonate front bulkhead & far wall
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0x94a3b8,
      roughness: 0.2,
      metalness: 0.1,
      transparent: true,
      opacity: 0.055,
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

    // Open rear swing doors angled cleanly back to invite cargo in
    const doorMat = new THREE.MeshStandardMaterial({
      color: 0x1e2532,
      roughness: 0.55,
      metalness: 0.65,
      transparent: true,
      opacity: 0.42,
    });
    const doorEdgeMat = new THREE.LineBasicMaterial({ color: 0x64748b, transparent: true, opacity: 0.7 });
    for (const side of [-1, 1]) {
      const doorPivot = new THREE.Group();
      doorPivot.position.set(halfL + 0.04, 0, side * (halfW + 0.03));
      doorPivot.rotation.y = side === 1 ? -Math.PI * 0.72 : Math.PI * 0.72;

      const doorW = W * 0.49;
      const doorGeom = new THREE.BoxGeometry(0.045, H - 0.04, doorW);
      const doorMesh = new THREE.Mesh(doorGeom, doorMat);
      doorMesh.position.set(0, H * 0.5, -side * doorW * 0.5);
      doorPivot.add(doorMesh);

      const doorEdges = new THREE.LineSegments(new THREE.EdgesGeometry(doorGeom), doorEdgeMat);
      doorEdges.position.copy(doorMesh.position);
      doorPivot.add(doorEdges);
      frameGroup.add(doorPivot);
    }

    // ---- Safe Axle Center-of-Gravity Zone on Floor ----
    const { safeCogBox } = container;
    const szLen = (safeCogBox.xMaxRatio - safeCogBox.xMinRatio) * L;
    const szWid = (safeCogBox.zMaxRatio - safeCogBox.zMinRatio) * W;
    const szCx = ((safeCogBox.xMinRatio + safeCogBox.xMaxRatio) * 0.5 - 0.5) * L;
    const szCz = ((safeCogBox.zMinRatio + safeCogBox.zMaxRatio) * 0.5 - 0.5) * W;

    const safeZoneGeom = new THREE.EdgesGeometry(new THREE.BoxGeometry(szLen, 0.02, szWid));
    const safeZoneLines = new THREE.LineSegments(
      safeZoneGeom,
      new THREE.LineBasicMaterial({ color: 0x10b981, transparent: true, opacity: 0.8 }),
    );
    safeZoneLines.position.set(szCx, 0.015, szCz);
    frameGroup.add(safeZoneLines);
    safeZoneMeshRef.current = safeZoneLines;

    // ---- Live 3D Center-of-Gravity Plumb Reticle ----
    const cogGroup = new THREE.Group();
    const cogCore = new THREE.Mesh(
      new THREE.SphereGeometry(0.11, 20, 20),
      new THREE.MeshBasicMaterial({ color: 0x10b981 }),
    );
    cogCore.name = 'cogCore';
    cogGroup.add(cogCore);

    const cogRingOuter = new THREE.Mesh(
      new THREE.RingGeometry(0.18, 0.22, 32),
      new THREE.MeshBasicMaterial({ color: 0x10b981, side: THREE.DoubleSide, transparent: true, opacity: 0.9 }),
    );
    cogRingOuter.rotation.x = -Math.PI / 2;
    cogRingOuter.name = 'cogRing';
    cogGroup.add(cogRingOuter);

    const cogPlumbGeom = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 1.9, 0),
      new THREE.Vector3(0, -1, 0),
    ]);
    const cogPlumb = new THREE.Line(
      cogPlumbGeom,
      new THREE.LineBasicMaterial({ color: 0x10b981, transparent: true, opacity: 0.9 }),
    );
    cogPlumb.name = 'cogPlumb';
    cogGroup.add(cogPlumb);

    const roofBeacon = new THREE.Mesh(
      new THREE.RingGeometry(0.16, 0.24, 32),
      new THREE.MeshBasicMaterial({ color: 0x10b981, side: THREE.DoubleSide, transparent: true, opacity: 0.92 }),
    );
    roofBeacon.rotation.x = -Math.PI / 2;
    roofBeacon.name = 'cogRoofBeacon';
    cogGroup.add(roofBeacon);

    const floorDot = new THREE.Mesh(
      new THREE.RingGeometry(0.14, 0.2, 24),
      new THREE.MeshBasicMaterial({ color: 0x10b981, side: THREE.DoubleSide, transparent: true, opacity: 0.9 }),
    );
    floorDot.rotation.x = -Math.PI / 2;
    floorDot.name = 'cogFloorDot';
    cogGroup.add(floorDot);
    scene.add(cogGroup);
    cogGroupRef.current = cogGroup;

    // Dynamic groups
    const cargoGroup = new THREE.Group();
    scene.add(cargoGroup);
    cargoGroupRef.current = cargoGroup;

    const overlayGroup = new THREE.Group();
    scene.add(overlayGroup);
    overlayGroupRef.current = overlayGroup;

    const supportGroup = new THREE.Group();
    scene.add(supportGroup);
    supportGroupRef.current = supportGroup;

    // ---- Raycaster Hover & Click ----
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let pointerDownPos = { x: 0, y: 0 };

    const getHitBox = (clientX: number, clientY: number): PlacedBox | null => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);

      const meshes: THREE.Object3D[] = [];
      boxMapRef.current.forEach((st) => meshes.push(st.mesh));
      const hits = raycaster.intersectObjects(meshes, false);
      if (hits.length > 0) {
        const hitId = hits[0].object.userData.boxId as string;
        return boxMapRef.current.get(hitId)?.data ?? null;
      }
      return null;
    };

    const onPointerMove = (ev: PointerEvent) => {
      const hit = getHitBox(ev.clientX, ev.clientY);
      const nextId = hit?.id ?? null;
      if (nextId !== hoveredIdRef.current) {
        hoveredIdRef.current = nextId;
        renderer.domElement.style.cursor = nextId ? 'pointer' : 'grab';
        onHoverBoxRef.current(hit);
      }
    };

    const onPointerDown = (ev: PointerEvent) => {
      pointerDownPos = { x: ev.clientX, y: ev.clientY };
    };

    const onPointerUp = (ev: PointerEvent) => {
      const moved = Math.hypot(ev.clientX - pointerDownPos.x, ev.clientY - pointerDownPos.y);
      if (moved > 5) return; // orbit drag
      const hit = getHitBox(ev.clientX, ev.clientY);
      onSelectBoxRef.current(hit);
    };

    renderer.domElement.addEventListener('pointermove', onPointerMove);
    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointerup', onPointerUp);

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
        fog.density = nextAspect < 0.85 ? 0.0045 : 0.014;
        if (Math.abs(nextAspect - lastAspect) > 0.08) {
          lastAspect = nextAspect;
          const v = getCameraViews(containerRef.current, nextAspect, camera.fov).iso;
          camera.position.set(...v.pos);
          controls.target.set(...v.target);
          controls.update();
        }
      }
    });
    resizeObserver.observe(mount);

    // ---- Animation Loop ----
    let rafId = 0;
    let lastCalloutUpdate = 0;
    const tmpVec = new THREE.Vector3();

    const animate = (now: number) => {
      rafId = requestAnimationFrame(animate);

      // Camera preset tween
      const camTr = camTransitionRef.current;
      if (camTr && camTr.active) {
        const tRaw = Math.min(1, (now - camTr.startTime) / 680);
        const ease = 1 - Math.pow(1 - tRaw, 3);
        camera.position.lerpVectors(camTr.fromPos, camTr.toPos, ease);
        controls.target.lerpVectors(camTr.fromTarget, camTr.toTarget, ease);
        if (tRaw >= 1) camTr.active = false;
      }

      controls.update();

      const pulse = 0.5 + 0.5 * Math.sin(now * 0.0055);
      const fastPulse = 0.5 + 0.5 * Math.sin(now * 0.011);
      const ver = verificationRef.current;
      const offendingSet = new Set(ver.offendingBoxIds);
      const isXray = xrayRef.current;
      const isCheaterSpotlight =
        activeMinerRef.current === 'cheater' &&
        activeAttackRef.current !== 'clone_replay' &&
        offendingSet.size > 0;

      // Update each box morph animation + hover/violation visual state
      boxMapRef.current.forEach((st, id) => {
        const elapsed = now - st.animStartTime - st.delayMs;
        if (elapsed >= 0) {
          const u = Math.min(1, elapsed / st.animDuration);
          const ease = 1 - Math.pow(1 - u, 3);
          st.currentPos.lerpVectors(st.startPos, st.targetPos, ease);
          // Smooth vertical parabolic arc when flying pallets in/out of the dock!
          const arcY = st.arcHeight * 4 * u * (1 - u);
          st.group.position.set(st.currentPos.x, st.currentPos.y + arcY, st.currentPos.z);

          st.currentScale.lerp(st.targetScale, 0.22);
          st.group.scale.copy(st.currentScale);
        }

        const isStranded = Boolean(st.data.stranded);
        const isOffending = offendingSet.has(id);
        const isHovered = hoveredIdRef.current === id;
        const isSelected = selectedIdRef.current === id;

        // Opacity & Emissive (MRI-clear unobstructed spotlight for localized cheater violations)
        const targetOpacity = isXray
          ? isOffending || isStranded || isSelected
            ? 0.58
            : 0.19
          : isCheaterSpotlight && !isOffending && !isSelected
            ? 0.11
            : 0.98;
        const wantTransparent = targetOpacity < 0.97;
        if (st.material.transparent !== wantTransparent) {
          st.material.transparent = wantTransparent;
          st.material.needsUpdate = true;
        }
        st.material.opacity += (targetOpacity - st.material.opacity) * 0.24;
        st.material.depthWrite =
          (!isXray && !(isCheaterSpotlight && !isOffending)) ||
          isOffending ||
          isStranded ||
          isSelected;
        st.mesh.renderOrder = isOffending ? 4 : 1;

        if (isOffending) {
          st.material.emissive.setHex(0xef4444);
          st.material.emissiveIntensity =
            activeAttackRef.current === 'clone_replay'
              ? 0.2 + pulse * 0.24
              : 0.55 + fastPulse * 0.55;
          st.edgeMaterial.color.setHex(0xff6b6b);
          st.edgeMaterial.opacity = 1.0;
        } else if (isStranded) {
          st.material.emissive.setHex(0xb91c1c);
          st.material.emissiveIntensity = 0.26 + pulse * 0.4;
          st.edgeMaterial.color.setHex(0xf87171);
          st.edgeMaterial.opacity = 0.98;
        } else if (isSelected) {
          st.material.emissive.setHex(0xf59e0b);
          st.material.emissiveIntensity = 0.34;
          st.edgeMaterial.color.setHex(0xfbbf24);
          st.edgeMaterial.opacity = 1.0;
        } else if (isHovered) {
          st.material.emissive.setHex(0x64748b);
          st.material.emissiveIntensity = 0.24;
          st.edgeMaterial.color.setHex(0xf8fafc);
          st.edgeMaterial.opacity = 0.95;
        } else {
          st.material.emissive.setHex(0x000000);
          st.material.emissiveIntensity = 0;
          st.edgeMaterial.color.setHex(CARGO_PALETTE[st.data.cargoClass].edgeHex);
          st.edgeMaterial.opacity = isXray ? 0.82 : isCheaterSpotlight ? 0.18 : 0.44;
        }
      });

      // Animate CoG reticle smoothly
      if (cogGroupRef.current) {
        cogCurrentPosRef.current.lerp(cogTargetPosRef.current, 0.1);
        const cp = cogCurrentPosRef.current;
        cogGroupRef.current.position.set(cp.x, cp.y, cp.z);

        const cogColor = !ver.passed ? 0xef4444 : ver.cogInSafeZone ? 0x10b981 : 0xf59e0b;
        const core = cogGroupRef.current.getObjectByName('cogCore') as THREE.Mesh | undefined;
        const ring = cogGroupRef.current.getObjectByName('cogRing') as THREE.Mesh | undefined;
        const plumb = cogGroupRef.current.getObjectByName('cogPlumb') as THREE.Line | undefined;
        const fdot = cogGroupRef.current.getObjectByName('cogFloorDot') as THREE.Mesh | undefined;
        const rbeacon = cogGroupRef.current.getObjectByName('cogRoofBeacon') as THREE.Mesh | undefined;
        const roofTopOffset = containerRef.current.heightMm * MM + 0.14 - cp.y;

        if (core) (core.material as THREE.MeshBasicMaterial).color.setHex(cogColor);
        if (ring) {
          (ring.material as THREE.MeshBasicMaterial).color.setHex(cogColor);
          ring.rotation.z = now * 0.0012;
        }
        if (plumb) {
          (plumb.material as THREE.LineBasicMaterial).color.setHex(cogColor);
          const posAttr = plumb.geometry.getAttribute('position') as THREE.BufferAttribute;
          posAttr.setXYZ(0, 0, roofTopOffset, 0);
          posAttr.setXYZ(1, 0, -cp.y + 0.02, 0);
          posAttr.needsUpdate = true;
        }
        if (rbeacon) {
          (rbeacon.material as THREE.MeshBasicMaterial).color.setHex(cogColor);
          rbeacon.position.set(0, roofTopOffset, 0);
        }
        if (fdot) {
          (fdot.material as THREE.MeshBasicMaterial).color.setHex(cogColor);
          fdot.position.set(0, -cp.y + 0.025, 0);
        }
        if (safeZoneMeshRef.current) {
          (safeZoneMeshRef.current.material as THREE.LineBasicMaterial).color.setHex(
            ver.cogInSafeZone && ver.passed ? 0x10b981 : 0xef4444,
          );
        }
      }

      // Pulse violation overlays
      if (overlayGroupRef.current) {
        overlayGroupRef.current.children.forEach((child) => {
          if (child.userData.pulseOpacity && 'material' in child) {
            const mat = (child as THREE.Mesh).material as THREE.Material & { opacity?: number };
            if (typeof mat.opacity === 'number') {
              mat.opacity = 0.25 + fastPulse * 0.45;
            }
          }
        });
      }

      renderer.render(scene, camera);

      // Update projected 3D -> 2D HTML callout anchors at ~15 fps (crisp & zero React thrash)
      if (now - lastCalloutUpdate > 65) {
        lastCalloutUpdate = now;
        const rect = renderer.domElement.getBoundingClientRect();
        const nextCallouts: ProjectedCallout[] = [];
        const c = containerRef.current;
        const halfLen = c.lengthMm * MM * 0.5;
        const halfWid = c.widthMm * MM * 0.5;
        const curPlacements = placementsRef.current;
        const miner = activeMinerRef.current;

        const isNarrow = rect.width <= 680;
        const padX = isNarrow ? 96 : 112;
        const minY = isNarrow ? 220 : 148;
        const maxY = isNarrow ? rect.height - 290 : rect.height - 140;

        const projectPoint = (wx: number, wy: number, wz: number, alwaysClamp = false) => {
          tmpVec.set(wx, wy, wz);
          tmpVec.project(camera);
          const inFront = tmpVec.z < 1;
          const rawX = (tmpVec.x * 0.5 + 0.5) * rect.width;
          const rawY = (-tmpVec.y * 0.5 + 0.5) * rect.height;
          const x = Math.min(Math.max(rawX, padX), Math.max(padX, rect.width - padX));
          const y = Math.min(Math.max(rawY, minY), Math.max(minY, maxY));
          const visible =
            inFront &&
            (alwaysClamp ||
              (tmpVec.x > -1.05 && tmpVec.x < 1.05 && tmpVec.y > -0.98 && tmpVec.y < 0.98));
          return { x, y, visible };
        };

        // Stranded dock callout (always clamped cleanly inside viewport on 390px & 1440px)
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
            label:
              strandedBoxes.length === 1
                ? '1 STRANDED UNIT'
                : `${strandedBoxes.length} STRANDED UNITS`,
            sublabel: '2nd Truck Required',
            tone: 'crimson',
            ...pt,
          });
        }

        // Cheater violation callouts (100% SSOT real diagnostics)
        if (miner === 'cheater') {
          const atk = activeAttackRef.current;
          if (atk === 'clone_replay' && ver.cloneOfUid) {
            const pt = projectPoint(0, c.heightMm * MM + 0.28, 0, true);
            nextCallouts.push({
              id: 'cheat-clone',
              label: 'CLONE REPLAY REJECTED',
              sublabel: `Duplicate SHA-256 of Miner ${ver.cloneOfUid} (0 reward)`,
              tone: 'crimson',
              ...pt,
            });
          } else {
            if (ver.overlaps.length > 0) {
              const ov = ver.overlaps[0];
              const pt = projectPoint(
                (ov.ix + ov.ilx * 0.5) * MM - halfLen,
                (ov.iy + ov.ily) * MM + 0.55,
                (ov.iz + ov.ilz * 0.5) * MM - halfWid,
                true,
              );
              nextCallouts.push({
                id: 'cheat-overlap',
                label: `AABB OVERLAP · ${ov.boxA}/${ov.boxB}`,
                sublabel: `${ov.overlapCm3.toLocaleString()} cm³ (${Math.min(ov.ilx, ov.ily, ov.ilz)} mm intersect)`,
                tone: 'crimson',
                ...pt,
              });
            }
            if (atk === 'floating_gravity' && ver.floating.length > 0) {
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
                  label: `FLOATING +${Math.max(1, fl.gapMm)} mm · ${fl.boxId}`,
                  sublabel: `${Math.round(fl.supportRatio * 100)}% Gravity Support (< 75% min)`,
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
                  (cBox.y + cBox.ly * 0.5) * MM + 0.55,
                  (cBox.z + cBox.lz) * MM - halfWid + 0.3,
                  true,
                );
                nextCallouts.push({
                  id: 'cheat-crush',
                  label: `CRUSH VIOLATION · ${cr.crushedBoxId}`,
                  sublabel: `${formatLoadKg(cr.appliedLoadKg)} kg on ${cr.maxLoadKg} kg max (${formatCrushRatio(cr.crushRatio)})`,
                  tone: 'crimson',
                  ...pt,
                });
              }
            }
          }
        }

        // Winner dock-clear seal callout
        if (miner === 'beam_lns' && ver.passed && strandedBoxes.length === 0) {
          const pt = projectPoint(halfLen + 1.85, 0.65, 0, true);
          nextCallouts.push({
            id: 'dock-clear',
            label: 'DOCK CLEAR · 0 STRANDED',
            sublabel: '2 Trucks → 1 Verified Load',
            tone: 'emerald',
            ...pt,
          });
        }

        setCallouts(nextCallouts);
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
      boxMapRef.current.forEach((st) => {
        st.mesh.geometry.dispose();
        st.material.dispose();
        st.edges.geometry.dispose();
        st.edgeMaterial.dispose();
      });
      boxMapRef.current.clear();
      controls.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === mount) {
        mount.removeChild(renderer.domElement);
      }
    };
  }, [container]);

  // ---------------------------------------------------------------------------
  // 2. Sync Placements, Animations, Violation Overlays & Support-DAG
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const cargoGroup = cargoGroupRef.current;
    const overlayGroup = overlayGroupRef.current;
    const supportGroup = supportGroupRef.current;
    if (!cargoGroup || !overlayGroup || !supportGroup) return;

    const now = performance.now();
    const map = boxMapRef.current;
    const nextIds = new Set(placements.map((b) => b.id));

    // Remove boxes from previous scenario that don't exist in this scenario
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

    // Add or animate existing boxes smoothly
    for (const box of placements) {
      const targetPos = boxWorldCenter(box, container, explodeAmount);
      const sx = Math.max(0.05, box.lx * MM - 0.012);
      const sy = Math.max(0.05, box.ly * MM - 0.012);
      const sz = Math.max(0.05, box.lz * MM - 0.012);
      const targetScale = new THREE.Vector3(sx, sy, sz);

      const existing = map.get(box.id);
      if (!existing) {
        const group = new THREE.Group();
        const geom = new THREE.BoxGeometry(1, 1, 1);
        const tex = getCargoTexture(box.cargoClass);
        const material = new THREE.MeshStandardMaterial({
          map: tex,
          roughness: box.cargoClass === 'heavy' ? 0.56 : 0.72,
          metalness: box.cargoClass === 'heavy' ? 0.34 : 0.08,
        });
        const mesh = new THREE.Mesh(geom, material);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData.boxId = box.id;
        group.add(mesh);

        const edgeGeom = new THREE.EdgesGeometry(geom);
        const edgeMaterial = new THREE.LineBasicMaterial({
          color: CARGO_PALETTE[box.cargoClass].edgeHex,
          transparent: true,
          opacity: 0.45,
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
          animDuration: 420,
          delayMs: 0,
          data: box,
        });
      } else {
        const wasStranded = Boolean(existing.data.stranded);
        const nowStranded = Boolean(box.stranded);
        const isDockFlight = wasStranded !== nowStranded;

        existing.startPos.copy(existing.currentPos);
        existing.targetPos.copy(targetPos);
        existing.targetScale.copy(targetScale);
        existing.animStartTime = now;
        existing.animDuration = isDockFlight ? 920 : 540;
        existing.delayMs = isDockFlight ? flightIndex++ * 115 : 0;
        existing.arcHeight = isDockFlight ? 2.15 : 0.08;
        existing.data = box;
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

    // ---- Rebuild Violation & Stranded Dock Halo Overlays ----
    while (overlayGroup.children.length > 0) {
      const child = overlayGroup.children.pop()!;
      overlayGroup.remove(child);
    }

    // Stranded dock red hazard floor halos
    for (const box of placements) {
      if (!box.stranded) continue;
      if (box.y > 10) continue; // halo under floor-level dock pallets only
      const cPos = boxWorldCenter(box, container, 0);
      const padW = box.lx * MM + 0.24;
      const padD = box.lz * MM + 0.24;
      const pad = new THREE.Mesh(
        new THREE.PlaneGeometry(padW, padD),
        new THREE.MeshBasicMaterial({
          color: 0xef4444,
          transparent: true,
          opacity: 0.22,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      );
      pad.rotation.x = -Math.PI / 2;
      pad.position.set(cPos.x, 0.008, cPos.z);
      pad.userData.pulseOpacity = true;
      overlayGroup.add(pad);

      const border = new THREE.LineSegments(
        new THREE.EdgesGeometry(new THREE.BoxGeometry(padW, 0.02, padD)),
        new THREE.LineBasicMaterial({ color: 0xf87171 }),
      );
      border.position.set(cPos.x, 0.014, cPos.z);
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
          color: 0xff2e43,
          transparent: true,
          opacity: 0.48,
          depthWrite: false,
        }),
      );
      fill.position.set(ox, oy, oz);
      fill.userData.pulseOpacity = true;
      overlayGroup.add(fill);

      const wire = new THREE.LineSegments(
        new THREE.EdgesGeometry(geom),
        new THREE.LineBasicMaterial({ color: 0xffffff }),
      );
      wire.position.set(ox, oy, oz);
      overlayGroup.add(wire);
    }

    // Floating air-gap crimson laser columns
    for (const fl of verification.floating) {
      const fBox = placements.find((b) => b.id === fl.boxId);
      if (!fBox) continue;
      const gapH = Math.max(0.18, fl.gapMm * MM);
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
          new THREE.CylinderGeometry(0.025, 0.025, topY - botY, 8),
          new THREE.MeshBasicMaterial({ color: 0xff3b30, transparent: true, opacity: 0.85 }),
        );
        pillar.position.set(cxMm * MM - halfL, (topY + botY) * 0.5, czMm * MM - halfW);
        pillar.userData.pulseOpacity = true;
        overlayGroup.add(pillar);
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
          ? 0.045
          : Math.min(0.036, 0.012 + (edge.transferredKg / 900) * 0.024);
        const cyl = new THREE.Mesh(
          new THREE.CylinderGeometry(radius, radius * 1.18, len, 8),
          new THREE.MeshBasicMaterial({
            color: isCrushEdge ? 0xff2e43 : 0x10b981,
            transparent: true,
            opacity: isCrushEdge ? 0.92 : 0.72,
          }),
        );
        cyl.position.copy(pTop).addScaledVector(dir, 0.5);
        cyl.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), dir.clone().normalize());
        supportGroup.add(cyl);

        // Node sphere at upper centroid
        const node = new THREE.Mesh(
          new THREE.SphereGeometry(isCrushEdge ? 0.075 : 0.048, 12, 12),
          new THREE.MeshBasicMaterial({ color: isCrushEdge ? 0xff4d4f : 0x34d399 }),
        );
        node.position.copy(pTop);
        supportGroup.add(node);
      }
    }
  }, [container, placements, verification, xrayMode, explodeAmount]);

  // ---------------------------------------------------------------------------
  // 3. Camera Preset Tween Trigger
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const cam = cameraRef.current;
    const ctrl = controlsRef.current;
    if (!cam || !ctrl) return;
    const view = getCameraViews(container, cam.aspect, cam.fov)[cameraPreset];
    camTransitionRef.current = {
      active: true,
      startTime: performance.now(),
      fromPos: cam.position.clone(),
      toPos: new THREE.Vector3(...view.pos),
      fromTarget: ctrl.target.clone(),
      toTarget: new THREE.Vector3(...view.target),
    };
  }, [cameraPreset, cameraResetNonce, container]);

  return (
    <div className="arena-canvas-host" ref={mountRef}>
      {/* Projected 3D Scene Callout Pins */}
      <div className="callout-layer" aria-hidden="true">
        {callouts
          .filter((c) => c.visible)
          .map((c) => (
            <div
              key={c.id}
              className={`scene-callout scene-callout--${c.tone}`}
              style={{ transform: `translate3d(${Math.round(c.x)}px, ${Math.round(c.y)}px, 0) translate(-50%, -100%)` }}
            >
              <span className="scene-callout__dot" />
              <div className="scene-callout__text">
                <strong>{c.label}</strong>
                {c.sublabel && <span>{c.sublabel}</span>}
              </div>
            </div>
          ))}
      </div>
    </div>
  );
};
