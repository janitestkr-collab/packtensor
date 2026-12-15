import * as THREE from 'three';
import type { CabType, ContainerSpec, FuelPct, SuspensionType } from '../data/schema';
import type { DriveManeuverId } from './ContainerArena3D';

export interface DriveLayerFlags {
  rig: boolean;
  aeroWind: boolean;
  weightAxles: boolean;
  inertia: boolean;
}

export interface AxleForceSnapshot {
  steerKg: number;
  driveFrontKg: number;
  driveRearKg: number;
  trailerFrontKg: number;
  trailerRearKg: number;
  steerLimitKg: number;
  tandemAxleLimitKg: number;
}

export interface StructuralStressSnapshot {
  bulkheadRatio: number;
  frameRatio: number;
  kingpinRatio: number;
  tireLoadRatios: readonly [number, number, number, number, number];
}

export interface TruckRigFrameTelemetry {
  bumpActive: boolean;
  bumpX: number;
  bumpSpeed: number;
  axleShockMults: readonly [number, number, number, number, number];
  axleRatios: readonly [number, number, number, number, number];
  frameRatio: number;
  bulkheadRatio: number;
  kingpinRatio: number;
  maxAxleRatio: number;
  peakAxleIndex: number;
}

export interface TruckRigUpdateParams {
  active: boolean;
  playing: boolean;
  reducedMotion: boolean;
  dtSec: number;
  phaseSec: number;
  maneuver: DriveManeuverId;
  cabType: CabType;
  fuelPct: FuelPct;
  suspension: SuspensionType;
  suspensionFnHz: number;
  kDynVertical?: number;
  heaveY: number;
  bodyPitchZ: number;
  layers: DriveLayerFlags;
  axleLoads: AxleForceSnapshot;
  structuralStress?: StructuralStressSnapshot;
}

export interface TruckRigController {
  /** Mounted inside gradePivotGroup (tilts with road slope, stays planted on road). */
  roadAndAxlesGroup: THREE.Group;
  /** Mounted inside sprungPivotGroup (heaves, pitches, and rolls with container). */
  tractorSprungGroup: THREE.Group;
  /** Mounted inside gradePivotGroup (aligned with airflow over tilted highway). */
  aeroGroup: THREE.Group;
  /** Exact X positions of the 5 axles in container-centered meters. */
  axleXs: readonly [number, number, number, number, number];
  /** Frontmost tractor nose X in meters (used for camera framing). */
  noseX: number;
  update: (params: TruckRigUpdateParams) => TruckRigFrameTelemetry;
  dispose: () => void;
}

const MM = 0.001;
const DECK_HEIGHT = 1.22; // m (exact vehicleDynamics.ts DECK = 1.22 m)
const TIRE_RADIUS = 0.508; // m (295/75R22.5 Load Range G ~1016 mm OD)
const AXLE_Y = -(DECK_HEIGHT - TIRE_RADIUS); // -0.712 m
const ROAD_Y = -DECK_HEIGHT; // -1.22 m

// Semantic 3-tier structural damage & 5-axle force colors
const COLOR_EMERALD = new THREE.Color(0x1e8e3e);
const COLOR_CAUTION = new THREE.Color(0xd97706); // 80-99% Caution amber
const COLOR_DANGER = new THREE.Color(0xdc2626); // 100-119% Danger crimson
const COLOR_CRITICAL = new THREE.Color(0xef4444); // >=120% Critical pulsing crimson
const COLOR_FUEL_FULL = new THREE.Color(0x1e8e3e);
const COLOR_FUEL_LOW = new THREE.Color(0xd97706);

function applyStructuralDamageHighlight(
  mat: THREE.MeshStandardMaterial,
  baseHex: number,
  ratio: number,
  phaseSec: number,
  reducedMotion: boolean,
): void {
  if (ratio >= 1.2) {
    mat.color.copy(COLOR_CRITICAL);
    mat.emissive.copy(COLOR_CRITICAL);
    mat.emissiveIntensity = reducedMotion
      ? 0.56
      : 0.34 + 0.32 * (0.5 + 0.5 * Math.sin(phaseSec * 9.0));
  } else if (ratio >= 1.0) {
    mat.color.copy(COLOR_DANGER);
    mat.emissive.copy(COLOR_DANGER);
    mat.emissiveIntensity = 0.42;
  } else if (ratio >= 0.8) {
    mat.color.copy(COLOR_CAUTION);
    mat.emissive.copy(COLOR_CAUTION);
    mat.emissiveIntensity = 0.26;
  } else {
    mat.color.setHex(baseHex);
    mat.emissive.setHex(0x000000);
    mat.emissiveIntensity = 0;
  }
}

/**
 * Builds a silky ribbon mesh sweeping along a CatmullRomCurve3 with smooth
 * width tapering and clean UVs (u = 0..1 along flow, v = 0..1 across ribbon).
 */
function createStreamlineRibbonGeometry(
  points: THREE.Vector3[],
  widthStart: number,
  widthMid: number,
  widthEnd: number,
  ribbonNormal: THREE.Vector3,
  segments = 64,
): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3(points, false, 'centripetal', 0.5);
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const tangent = new THREE.Vector3();
  const side = new THREE.Vector3();
  const nNorm = ribbonNormal.clone().normalize();

  for (let i = 0; i <= segments; i++) {
    const u = i / segments;
    const p = curve.getPoint(u);
    curve.getTangent(u, tangent).normalize();

    side.crossVectors(tangent, nNorm);
    if (side.lengthSq() < 1e-4) {
      side.set(0, 1, 0);
    } else {
      side.normalize();
    }

    // Smooth bell-shaped width profile
    const halfW =
      u < 0.5
        ? THREE.MathUtils.lerp(widthStart, widthMid, Math.sin(u * Math.PI)) * 0.5
        : THREE.MathUtils.lerp(widthEnd, widthMid, Math.sin(u * Math.PI)) * 0.5;

    positions.push(
      p.x - side.x * halfW,
      p.y - side.y * halfW,
      p.z - side.z * halfW,
      p.x + side.x * halfW,
      p.y + side.y * halfW,
      p.z + side.z * halfW,
    );
    uvs.push(u, 0, u, 1);

    if (i < segments) {
      const a = i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      indices.push(a, b, c, b, d, c);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  return geom;
}

interface CfdShaderUniforms {
  [uniform: string]: THREE.IUniform<unknown>;
  uTime: THREE.IUniform<number>;
  uSpeed: THREE.IUniform<number>;
  uOpacity: THREE.IUniform<number>;
  uPhase: THREE.IUniform<number>;
  uColorA: THREE.IUniform<THREE.Color>;
  uColorB: THREE.IUniform<THREE.Color>;
}

function createCfdRibbonMaterial(
  colorAHex: number,
  colorBHex: number,
  speed: number,
  opacity: number,
  phase: number,
): THREE.ShaderMaterial {
  const uniforms: CfdShaderUniforms = {
    uTime: { value: 0 },
    uSpeed: { value: speed },
    uOpacity: { value: opacity },
    uPhase: { value: phase },
    uColorA: { value: new THREE.Color(colorAHex) },
    uColorB: { value: new THREE.Color(colorBHex) },
  };

  return new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uSpeed;
      uniform float uOpacity;
      uniform float uPhase;
      uniform vec3 uColorA;
      uniform vec3 uColorB;
      varying vec2 vUv;

      void main() {
        // Longitudinal wind-tunnel smoke fade at entry & exit
        float endFade = smoothstep(0.0, 0.14, vUv.x) * smoothstep(1.0, 0.82, vUv.x);
        // Transverse silky Gaussian ribbon profile + crisp inner aerodynamic core
        float across = sin(vUv.y * 3.14159265);
        float core = pow(across, 2.2);
        float veil = pow(across, 0.85) * 0.42;

        // Animated laminar flow streaks moving continuously along +u (front -> rear)
        float flowCoord = vUv.x * 5.2 - uTime * uSpeed + uPhase;
        float wave1 = 0.5 + 0.5 * sin(flowCoord * 6.2831853);
        float wave2 = 0.5 + 0.5 * sin((vUv.x * 11.5 - uTime * uSpeed * 1.45 - uPhase) * 6.2831853);
        float streak = mix(0.55, 1.0, wave1 * 0.65 + wave2 * 0.35);

        // Delicate dual-filament wind-tunnel edge lines
        float edgeFilament = exp(-pow((vUv.y - 0.24) * 9.5, 2.0)) + exp(-pow((vUv.y - 0.76) * 9.5, 2.0));
        float alpha = endFade * (veil + core * 0.65 + edgeFilament * 0.22) * streak * uOpacity;

        vec3 col = mix(uColorA, uColorB, smoothstep(0.1, 0.9, vUv.x));
        col += vec3(0.12, 0.14, 0.15) * (core * wave1 * 0.5 + edgeFilament * 0.28);

        gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.86));
      }
    `,
  });
}

function createRoadShadowTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(256, 64, 18, 256, 64, 240);
    grad.addColorStop(0, 'rgba(24, 28, 36, 0.34)');
    grad.addColorStop(0.55, 'rgba(24, 28, 36, 0.18)');
    grad.addColorStop(1, 'rgba(24, 28, 36, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 512, 128);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

interface SuspensionAnimNode {
  axleIndex: number;
  axleX: number;
  airGroup: THREE.Group;
  leafGroup: THREE.Group;
  airBellows: THREE.Mesh[];
  shockPiston: THREE.Mesh;
  leafArch: THREE.Mesh;
}

interface AxleArrowNode {
  group: THREE.Group;
  shaft: THREE.Mesh;
  cone: THREE.Mesh;
  material: THREE.MeshStandardMaterial;
  currentLen: number;
}

export function createTruckRig3D(container: ContainerSpec): TruckRigController {
  const L = container.lengthMm * MM;
  const W = container.widthMm * MM;
  const H = container.heightMm * MM;
  const halfL = L * 0.5;
  const halfW = W * 0.5;

  // Exact Class-8 longitudinal geometry from vehicleDynamics.ts (dynamically scales 20ft -> 40ft -> 53ft trailer chassis)
  const xFront = -halfL;
  const xKingpin = xFront + 0.762;
  const xDriveCenter = xKingpin + 0.305;
  const halfTandem = 0.6477;
  const xSteer = xDriveCenter - 4.826;
  const xDrive1 = xDriveCenter - halfTandem;
  const xDrive2 = xDriveCenter + halfTandem;
  const rearOffsetM = container.trailerRearMm ? container.trailerRearMm * MM : 10.668;
  const xTrailerCenter = Math.max(
    xDrive2 + 1.95,
    Math.min(halfL - 1.15, xFront + rearOffsetM),
  );
  const xTrailer1 = xTrailerCenter - halfTandem;
  const xTrailer2 = xTrailerCenter + halfTandem;
  const xNose = xSteer - 1.12;

  const axleXs: readonly [number, number, number, number, number] = [
    xSteer,
    xDrive1,
    xDrive2,
    xTrailer1,
    xTrailer2,
  ];

  // Track disposables cleanly
  const geometries: THREE.BufferGeometry[] = [];
  const materials: THREE.Material[] = [];
  const textures: THREE.Texture[] = [];

  const regGeom = <T extends THREE.BufferGeometry>(g: T): T => {
    geometries.push(g);
    return g;
  };
  const regMat = <T extends THREE.Material>(m: T): T => {
    materials.push(m);
    return m;
  };

  // ---- Apple Industrial Design Matte Silver & Satin Slate Material Palette ----
  const bodySilverMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0xdce2eb,
      roughness: 0.29,
      metalness: 0.36,
    }),
  );
  const seamLineMat = regMat(
    new THREE.LineBasicMaterial({
      color: 0x8a93a2,
      transparent: true,
      opacity: 0.52,
    }),
  );
  const bodyTrimMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0xd0d6e0,
      roughness: 0.38,
      metalness: 0.32,
    }),
  );
  const chromeMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0xedf1f7,
      roughness: 0.16,
      metalness: 0.84,
    }),
  );
  const aluminumMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0xcad1dc,
      roughness: 0.26,
      metalness: 0.68,
    }),
  );
  const glassMat = regMat(
    new THREE.MeshPhysicalMaterial({
      color: 0x222a36,
      roughness: 0.12,
      metalness: 0.14,
      clearcoat: 0.7,
      clearcoatRoughness: 0.1,
    }),
  );
  const chassisMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0x3f4652,
      roughness: 0.56,
      metalness: 0.42,
    }),
  );
  // Dedicated 3-tier damage-highlightable structural zone materials
  const gooseneckFrameMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0x3f4652,
      roughness: 0.54,
      metalness: 0.42,
    }),
  );
  const kingpinMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0x2c323c,
      roughness: 0.48,
      metalness: 0.48,
    }),
  );
  const frontBulkheadMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0x565f6e,
      roughness: 0.42,
      metalness: 0.5,
    }),
  );
  const tireHubMats: THREE.MeshStandardMaterial[] = Array.from({ length: 5 }, () =>
    regMat(
      new THREE.MeshStandardMaterial({
        color: 0x3f4652,
        roughness: 0.46,
        metalness: 0.5,
      }),
    ),
  );
  const airStrutMats: THREE.MeshStandardMaterial[] = Array.from({ length: 4 }, () =>
    regMat(
      new THREE.MeshStandardMaterial({
        color: 0x0066cc,
        roughness: 0.34,
        metalness: 0.45,
      }),
    ),
  );
  const leafStrutMats: THREE.MeshStandardMaterial[] = Array.from({ length: 4 }, () =>
    regMat(
      new THREE.MeshStandardMaterial({
        color: 0x565f6e,
        roughness: 0.44,
        metalness: 0.62,
      }),
    ),
  );
  const darkMetalMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0x2c323c,
      roughness: 0.5,
      metalness: 0.46,
    }),
  );
  const tireMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0x2a2f38,
      roughness: 0.86,
      metalness: 0.06,
    }),
  );
  const rimMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0xd4dae3,
      roughness: 0.24,
      metalness: 0.72,
    }),
  );
  const airbagMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0x22262e,
      roughness: 0.72,
      metalness: 0.14,
    }),
  );
  const shackleAmberMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0xb45309,
      roughness: 0.38,
      metalness: 0.5,
    }),
  );
  const headlightMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0xf4f9ff,
      emissive: 0xdbeafe,
      emissiveIntensity: 0.55,
      roughness: 0.18,
      metalness: 0.1,
    }),
  );
  const markerAmberMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0xd97706,
      emissive: 0xf59e0b,
      emissiveIntensity: 0.35,
      roughness: 0.3,
    }),
  );
  const emblemRedMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0xc5221f,
      roughness: 0.28,
      metalness: 0.32,
    }),
  );
  const fuelGlassMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0x1e242d,
      roughness: 0.22,
      metalness: 0.2,
    }),
  );
  const fuelFillMat = regMat(
    new THREE.MeshStandardMaterial({
      color: COLOR_FUEL_FULL.clone(),
      emissive: COLOR_FUEL_FULL.clone(),
      emissiveIntensity: 0.22,
      roughness: 0.32,
      metalness: 0.12,
    }),
  );

  // =========================================================================
  // GROUP 1: roadAndAxlesGroup (tilts with road grade, unsprung ground contact)
  // =========================================================================
  const roadAndAxlesGroup = new THREE.Group();
  roadAndAxlesGroup.visible = false;

  // ---- 1A. Architectural Studio Highway Road Strip ----
  const highwayGroup = new THREE.Group();
  roadAndAxlesGroup.add(highwayGroup);

  const roadLen = Math.max(32, L + 22);
  const roadWid = 4.35;
  const roadCenterX = (xNose + halfL) * 0.5 - 0.3;

  const roadDeckMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0xd0d6df,
      roughness: 0.88,
      metalness: 0.05,
    }),
  );
  const roadEdgeTrimMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0xaab3c1,
      roughness: 0.76,
      metalness: 0.1,
    }),
  );
  const roadLineMat = regMat(
    new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.96,
    }),
  );

  const roadSlab = new THREE.Mesh(regGeom(new THREE.BoxGeometry(roadLen, 0.06, roadWid)), roadDeckMat);
  roadSlab.position.set(roadCenterX, ROAD_Y - 0.03, 0);
  roadSlab.receiveShadow = true;
  highwayGroup.add(roadSlab);

  // Crisp bevel shoulder strip on camera-facing (+z) edge
  const roadBevel = new THREE.Mesh(regGeom(new THREE.BoxGeometry(roadLen, 0.065, 0.08)), roadEdgeTrimMat);
  roadBevel.position.set(roadCenterX, ROAD_Y - 0.034, roadWid * 0.5 + 0.02);
  highwayGroup.add(roadBevel);

  // Solid white outer lane lines
  const edgeLineGeom = regGeom(new THREE.PlaneGeometry(roadLen - 0.6, 0.07));
  for (const zLine of [-roadWid * 0.41, roadWid * 0.41]) {
    const line = new THREE.Mesh(edgeLineGeom, roadLineMat);
    line.rotation.x = -Math.PI / 2;
    line.position.set(roadCenterX, ROAD_Y + 0.004, zLine);
    highwayGroup.add(line);
  }

  // Animated moving dashed center lane markings
  const dashSpacing = 2.6;
  const dashCount = Math.ceil(roadLen / dashSpacing);
  const dashGeom = regGeom(new THREE.PlaneGeometry(1.15, 0.075));
  const roadDashes: THREE.Mesh[] = [];
  for (let i = 0; i < dashCount; i++) {
    const dash = new THREE.Mesh(dashGeom, roadLineMat);
    dash.rotation.x = -Math.PI / 2;
    dash.position.set(roadCenterX - roadLen * 0.5 + i * dashSpacing, ROAD_Y + 0.005, 0);
    dash.userData.idx = i;
    highwayGroup.add(dash);
    roadDashes.push(dash);
  }

  // Soft studio contact shadow directly under tractor + 40ft trailer
  const shadowTex = createRoadShadowTexture();
  textures.push(shadowTex);
  const rigRoadShadow = new THREE.Mesh(
    regGeom(new THREE.PlaneGeometry(halfL - xNose + 2.4, W * 1.48)),
    regMat(
      new THREE.MeshBasicMaterial({
        map: shadowTex,
        transparent: true,
        depthWrite: false,
        opacity: 0.9,
      }),
    ),
  );
  rigRoadShadow.rotation.x = -Math.PI / 2;
  rigRoadShadow.position.set((xNose + halfL) * 0.5, ROAD_Y + 0.007, 0.06);
  highwayGroup.add(rigRoadShadow);

  // Clean 3D Raised Road Bump / Bridge Expansion Joint (travels under tires in Bump / Curb preset)
  const bumpStripGroup = new THREE.Group();
  bumpStripGroup.visible = false;
  highwayGroup.add(bumpStripGroup);

  const bumpSpanZ = roadWid * 0.94;
  const bumpShape = new THREE.Shape();
  bumpShape.moveTo(-0.34, 0);
  bumpShape.quadraticCurveTo(-0.18, 0.145, 0, 0.145);
  bumpShape.quadraticCurveTo(0.18, 0.145, 0.34, 0);
  bumpShape.closePath();

  const bumpGeom = regGeom(
    new THREE.ExtrudeGeometry(bumpShape, {
      depth: bumpSpanZ,
      bevelEnabled: false,
      curveSegments: 12,
    }),
  );
  bumpGeom.translate(0, 0, -bumpSpanZ * 0.5);
  const bumpBodyMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0x5c6470,
      roughness: 0.72,
      metalness: 0.16,
    }),
  );
  const bumpBody = new THREE.Mesh(bumpGeom, bumpBodyMat);
  bumpBody.castShadow = true;
  bumpBody.receiveShadow = true;
  bumpStripGroup.add(bumpBody);

  // Crisp amber/slate expansion-joint lip markers so bump transit is unmistakable
  const bumpStripeMat = regMat(
    new THREE.MeshStandardMaterial({
      color: 0xd97706,
      emissive: 0xd97706,
      emissiveIntensity: 0.18,
      roughness: 0.42,
      metalness: 0.18,
    }),
  );
  const bumpStripeGeom = regGeom(new THREE.BoxGeometry(0.11, 0.025, 0.48));
  for (let z = -bumpSpanZ * 0.4; z <= bumpSpanZ * 0.41; z += 0.78) {
    const stripe = new THREE.Mesh(bumpStripeGeom, bumpStripeMat);
    stripe.position.set(0, 0.14, z);
    bumpStripGroup.add(stripe);
  }
  bumpStripGroup.position.set(xSteer - 1.2, ROAD_Y, 0);

  // ---- 1B. Unsprung 5 Rotating Axles & 18 Wheels (2 Steer + 16 Duals) ----
  const unsprungGroup = new THREE.Group();
  roadAndAxlesGroup.add(unsprungGroup);

  const axleContainers: THREE.Group[] = [];
  const rotatingWheelGroups: THREE.Group[] = [];
  const tireWidth = 0.275;
  const tireGeom = regGeom(new THREE.CylinderGeometry(TIRE_RADIUS, TIRE_RADIUS, tireWidth, 28));
  tireGeom.rotateX(Math.PI / 2);

  const sidewallGeom = regGeom(new THREE.TorusGeometry(TIRE_RADIUS - 0.055, 0.055, 10, 28));
  const rimGeom = regGeom(new THREE.CylinderGeometry(0.295, 0.295, tireWidth + 0.014, 22));
  rimGeom.rotateX(Math.PI / 2);
  const hubGeom = regGeom(new THREE.CylinderGeometry(0.125, 0.135, tireWidth + 0.048, 16));
  hubGeom.rotateX(Math.PI / 2);
  const hubCollarGeom = regGeom(new THREE.TorusGeometry(0.22, 0.024, 10, 22));
  const lugGeom = regGeom(new THREE.CylinderGeometry(0.022, 0.022, 0.04, 8));
  lugGeom.rotateX(Math.PI / 2);
  const axleShaftGeom = regGeom(new THREE.CylinderGeometry(0.065, 0.065, W * 0.88, 12));
  axleShaftGeom.rotateX(Math.PI / 2);
  const diffHousingGeom = regGeom(new THREE.SphereGeometry(0.17, 14, 12));

  const buildTireWheel = (
    zPos: number,
    isOuterVisibleSide: boolean,
    hubMat: THREE.MeshStandardMaterial,
  ): THREE.Group => {
    const wheel = new THREE.Group();
    wheel.position.set(0, 0, zPos);

    const tire = new THREE.Mesh(tireGeom, tireMat);
    tire.castShadow = true;
    tire.receiveShadow = true;
    wheel.add(tire);

    // Sculpted chamfered tire shoulders
    for (const s of [-1, 1]) {
      const shoulder = new THREE.Mesh(sidewallGeom, tireMat);
      shoulder.position.z = s * (tireWidth * 0.5 - 0.045);
      wheel.add(shoulder);
    }

    const rim = new THREE.Mesh(rimGeom, rimMat);
    wheel.add(rim);

    const hub = new THREE.Mesh(hubGeom, hubMat);
    wheel.add(hub);

    // Machined lug markers & stress-highlightable hub ring so rotation & tire hub stress are crisp
    if (isOuterVisibleSide) {
      const sign = Math.sign(zPos) || 1;
      const collar = new THREE.Mesh(hubCollarGeom, hubMat);
      collar.position.z = sign * (tireWidth * 0.5 + 0.012);
      wheel.add(collar);
      for (let k = 0; k < 6; k++) {
        const ang = (k / 6) * Math.PI * 2;
        const lug = new THREE.Mesh(lugGeom, darkMetalMat);
        lug.position.set(
          Math.cos(ang) * 0.195,
          Math.sin(ang) * 0.195,
          sign * (tireWidth * 0.5 + 0.014),
        );
        wheel.add(lug);
      }
    }
    return wheel;
  };

  axleXs.forEach((axX, idx) => {
    const axleContainer = new THREE.Group();
    axleContainer.position.set(axX, AXLE_Y, 0);
    unsprungGroup.add(axleContainer);
    axleContainers.push(axleContainer);

    // Non-rotating axle beam + differential pumpkin on drive axles
    const beam = new THREE.Mesh(axleShaftGeom, darkMetalMat);
    axleContainer.add(beam);
    if (idx === 1 || idx === 2) {
      const diff = new THREE.Mesh(diffHousingGeom, darkMetalMat);
      axleContainer.add(diff);
    }

    // Rotating wheel assembly on this axle
    const spinGroup = new THREE.Group();
    axleContainer.add(spinGroup);
    rotatingWheelGroups.push(spinGroup);

    const hubMat = tireHubMats[idx];
    const isSteer = idx === 0;
    if (isSteer) {
      // 2 Single steer tires
      spinGroup.add(buildTireWheel(halfW - 0.19, true, hubMat));
      spinGroup.add(buildTireWheel(-(halfW - 0.19), true, hubMat));
    } else {
      // 4 Dual tires per drive/trailer axle (8 drive + 8 trailer = 16 + 2 steer = 18 total!)
      const outerZ = halfW - 0.16;
      const innerZ = outerZ - 0.31;
      spinGroup.add(buildTireWheel(outerZ, true, hubMat));
      spinGroup.add(buildTireWheel(innerZ, false, hubMat));
      spinGroup.add(buildTireWheel(-outerZ, true, hubMat));
      spinGroup.add(buildTireWheel(-innerZ, false, hubMat));
    }
  });

  // ---- 1C. Visible Animated Suspension Struts (Air-Ride 1.5Hz vs Leaf-Spring 3.5Hz) ----
  const suspensionStrutGroup = new THREE.Group();
  roadAndAxlesGroup.add(suspensionStrutGroup);
  const suspensionNodes: SuspensionAnimNode[] = [];

  const bellowRingGeom = regGeom(new THREE.CylinderGeometry(0.14, 0.145, 0.13, 18));
  const pistonPlateGeom = regGeom(new THREE.CylinderGeometry(0.125, 0.125, 0.04, 16));
  const shockTubeGeom = regGeom(new THREE.CylinderGeometry(0.032, 0.032, 0.34, 10));
  const leafStackGeom = regGeom(new THREE.BoxGeometry(0.76, 0.075, 0.085));
  const uBoltGeom = regGeom(new THREE.BoxGeometry(0.09, 0.18, 0.12));

  // Add visible suspension assemblies on Drive (1, 2) & Trailer (3, 4) axles on both sides
  for (const axIdx of [1, 2, 3, 4]) {
    const axX = axleXs[axIdx];
    const strutSlot = axIdx - 1;
    const airMat = airStrutMats[strutSlot];
    const leafMat = leafStrutMats[strutSlot];
    for (const sideSign of [1, -1]) {
      const zSusp = sideSign * 0.56;

      // Air-Ride bellows + anodized damper
      const airGroup = new THREE.Group();
      airGroup.position.set(axX, AXLE_Y + 0.08, zSusp);
      suspensionStrutGroup.add(airGroup);

      const lowerPlate = new THREE.Mesh(pistonPlateGeom, aluminumMat);
      lowerPlate.position.y = 0.02;
      airGroup.add(lowerPlate);

      const bellowLower = new THREE.Mesh(bellowRingGeom, airbagMat);
      bellowLower.position.y = 0.12;
      airGroup.add(bellowLower);

      const bellowUpper = new THREE.Mesh(bellowRingGeom, airbagMat);
      bellowUpper.position.y = 0.25;
      airGroup.add(bellowUpper);

      const upperPlate = new THREE.Mesh(pistonPlateGeom, aluminumMat);
      upperPlate.position.y = 0.35;
      airGroup.add(upperPlate);

      const shock = new THREE.Mesh(shockTubeGeom, airMat);
      shock.position.set(0.18, 0.19, sideSign * 0.06);
      shock.rotation.z = -0.18;
      airGroup.add(shock);

      // Leaf-Spring multi-leaf steel arch + shackles
      const leafGroup = new THREE.Group();
      leafGroup.position.set(axX, AXLE_Y + 0.1, zSusp);
      leafGroup.visible = false;
      suspensionStrutGroup.add(leafGroup);

      const leafArch = new THREE.Mesh(leafStackGeom, leafMat);
      leafArch.position.y = 0.12;
      leafGroup.add(leafArch);

      const uBolt = new THREE.Mesh(uBoltGeom, shackleAmberMat);
      uBolt.position.y = 0.08;
      leafGroup.add(uBolt);

      for (const sx of [-0.34, 0.34]) {
        const hanger = new THREE.Mesh(
          regGeom(new THREE.BoxGeometry(0.08, 0.2, 0.1)),
          shackleAmberMat,
        );
        hanger.position.set(sx, 0.2, 0);
        leafGroup.add(hanger);
      }

      suspensionNodes.push({
        axleIndex: axIdx,
        axleX: axX,
        airGroup,
        leafGroup,
        airBellows: [bellowLower, bellowUpper],
        shockPiston: shock,
        leafArch,
      });
    }
  }

  // ---- 1D. Live 3D 5-Axle Downward Vertical Force Field Arrows ----
  const axleForceGroup = new THREE.Group();
  roadAndAxlesGroup.add(axleForceGroup);
  const axleArrowNodes: AxleArrowNode[] = [];

  const arrowShaftGeom = regGeom(new THREE.CylinderGeometry(0.052, 0.052, 1.0, 16));
  const arrowConeGeom = regGeom(new THREE.ConeGeometry(0.148, 0.3, 18));
  arrowConeGeom.rotateX(Math.PI); // Point downward (-y)

  for (let i = 0; i < 5; i++) {
    const arrowMat = regMat(
      new THREE.MeshStandardMaterial({
        color: COLOR_EMERALD.clone(),
        emissive: COLOR_EMERALD.clone(),
        emissiveIntensity: 0.2,
        roughness: 0.28,
        metalness: 0.22,
      }),
    );
    const group = new THREE.Group();
    // Positioned crisply at road edge directly below each axle's camera-facing wheel
    group.position.set(axleXs[i], ROAD_Y - 0.08, halfW + 0.14);

    const shaft = new THREE.Mesh(arrowShaftGeom, arrowMat);
    shaft.position.y = -0.3;
    shaft.scale.y = 0.6;
    group.add(shaft);

    const cone = new THREE.Mesh(arrowConeGeom, arrowMat);
    cone.position.y = -0.74;
    group.add(cone);

    axleForceGroup.add(group);
    axleArrowNodes.push({
      group,
      shaft,
      cone,
      material: arrowMat,
      currentLen: 0.6,
    });
  }

  // =========================================================================
  // GROUP 2: tractorSprungGroup (heaves, dives, squats, and rolls with trailer)
  // =========================================================================
  const tractorSprungGroup = new THREE.Group();
  tractorSprungGroup.visible = false;

  // ---- 2A. Gooseneck Chassis Frame, Crossmembers, Fifth Wheel, Front Bulkhead & Landing Gear ----
  const railLength = halfL - (xNose + 0.18);
  const railCenterX = (halfL + xNose + 0.18) * 0.5;
  const railGeom = regGeom(new THREE.BoxGeometry(railLength, 0.2, 0.1));
  for (const zRail of [-0.52, 0.52]) {
    const rail = new THREE.Mesh(railGeom, gooseneckFrameMat);
    rail.position.set(railCenterX, -0.17, zRail);
    rail.castShadow = true;
    rail.receiveShadow = true;
    tractorSprungGroup.add(rail);
  }

  // Crossmembers along gooseneck frame
  const crossGeom = regGeom(new THREE.BoxGeometry(0.11, 0.15, 1.04));
  for (let x = xFront + 0.3; x < halfL - 0.2; x += 1.65) {
    const cm = new THREE.Mesh(crossGeom, gooseneckFrameMat);
    cm.position.set(x, -0.17, 0);
    tractorSprungGroup.add(cm);
  }

  // Front Cab Bulkhead / ISO Headerboard Shield (highlights on 0.87g forward braking slam)
  const bulkheadPanel = new THREE.Mesh(
    regGeom(new THREE.BoxGeometry(0.08, H * 0.96, W * 0.96)),
    frontBulkheadMat,
  );
  bulkheadPanel.position.set(xFront - 0.055, H * 0.48, 0);
  bulkheadPanel.castShadow = true;
  bulkheadPanel.receiveShadow = true;
  tractorSprungGroup.add(bulkheadPanel);

  // Structural vertical headerboard ribs on front face
  const bhRibGeom = regGeom(new THREE.BoxGeometry(0.05, H * 0.94, 0.07));
  for (const zRib of [-W * 0.32, 0, W * 0.32]) {
    const bhRib = new THREE.Mesh(bhRibGeom, frontBulkheadMat);
    bhRib.position.set(xFront - 0.105, H * 0.48, zRib);
    tractorSprungGroup.add(bhRib);
  }

  // Gooseneck front bolster + Rear ICC underride bumper guard
  const rearGuard = new THREE.Mesh(regGeom(new THREE.BoxGeometry(0.08, 0.55, W * 0.9)), chassisMat);
  rearGuard.position.set(halfL - 0.12, -0.45, 0);
  tractorSprungGroup.add(rearGuard);
  const rearBar = new THREE.Mesh(regGeom(new THREE.BoxGeometry(0.1, 0.11, W * 0.92)), bodyTrimMat);
  rearBar.position.set(halfL - 0.12, -0.72, 0);
  tractorSprungGroup.add(rearBar);

  // Fifth-Wheel Coupling Plate & Kingpin at xKingpin
  const fifthWheelPlate = new THREE.Mesh(
    regGeom(new THREE.CylinderGeometry(0.44, 0.48, 0.09, 24)),
    kingpinMat,
  );
  fifthWheelPlate.position.set(xKingpin, -0.11, 0);
  tractorSprungGroup.add(fifthWheelPlate);
  const kingpinPost = new THREE.Mesh(
    regGeom(new THREE.CylinderGeometry(0.1, 0.1, 0.16, 12)),
    kingpinMat,
  );
  kingpinPost.position.set(xKingpin, -0.05, 0);
  tractorSprungGroup.add(kingpinPost);

  // Articulated Landing Gear Legs + X-Bracing + Sand Shoes (retracted highway clearance, scaled for 20ft..53ft)
  const xLanding = Math.min(xTrailer1 - 0.92, Math.max(xDrive2 + 0.92, xFront + 2.65));
  const legGeom = regGeom(new THREE.BoxGeometry(0.13, 0.72, 0.13));
  const shoeGeom = regGeom(new THREE.BoxGeometry(0.28, 0.05, 0.24));
  for (const zLeg of [-0.72, 0.72]) {
    const leg = new THREE.Mesh(legGeom, chassisMat);
    leg.position.set(xLanding, -0.46, zLeg);
    leg.castShadow = true;
    tractorSprungGroup.add(leg);

    const shoe = new THREE.Mesh(shoeGeom, darkMetalMat);
    shoe.position.set(xLanding, -0.83, zLeg);
    tractorSprungGroup.add(shoe);

    // Diagonal forward stabilizer strut
    const strut = new THREE.Mesh(regGeom(new THREE.BoxGeometry(0.06, 0.72, 0.06)), chassisMat);
    strut.position.set(xLanding - 0.28, -0.39, zLeg);
    strut.rotation.z = -0.68;
    tractorSprungGroup.add(strut);
  }
  const landingCross = new THREE.Mesh(regGeom(new THREE.BoxGeometry(0.06, 0.06, 1.44)), chassisMat);
  landingCross.position.set(xLanding, -0.58, 0);
  tractorSprungGroup.add(landingCross);

  // Subtle rubber mudflaps behind drive & trailer tandems
  const mudflapGeom = regGeom(new THREE.BoxGeometry(0.03, 0.56, 0.62));
  for (const mx of [xDrive2 + 0.62, xTrailer2 + 0.62]) {
    for (const sideSign of [-1, 1]) {
      const flap = new THREE.Mesh(mudflapGeom, darkMetalMat);
      flap.position.set(mx, -0.56, sideSign * (halfW - 0.34));
      tractorSprungGroup.add(flap);
    }
  }

  // ---- 2B. Sculpted Aerodynamic Class-8 Hood, Grille, Bumper & Fenders ----
  const xFirewall = xSteer + 1.04;
  const hoodShape = new THREE.Shape();
  hoodShape.moveTo(xNose + 0.16, -0.48);
  hoodShape.lineTo(xFirewall, -0.48);
  hoodShape.lineTo(xFirewall, 0.68);
  hoodShape.quadraticCurveTo(xSteer - 0.1, 0.62, xNose + 0.28, 0.34);
  hoodShape.quadraticCurveTo(xNose + 0.12, 0.22, xNose + 0.16, -0.48);

  const hoodWidth = 1.48;
  const hoodGeom = regGeom(
    new THREE.ExtrudeGeometry(hoodShape, {
      depth: hoodWidth,
      bevelEnabled: true,
      bevelThickness: 0.14,
      bevelSize: 0.11,
      bevelSegments: 5,
      curveSegments: 16,
    }),
  );
  hoodGeom.translate(0, 0, -hoodWidth * 0.5);
  const hoodMesh = new THREE.Mesh(hoodGeom, bodySilverMat);
  hoodMesh.castShadow = true;
  hoodMesh.receiveShadow = true;
  tractorSprungGroup.add(hoodMesh);

  // Sculpted aerodynamic front fenders flaring over steer wheels
  const fenderShape = new THREE.Shape();
  fenderShape.moveTo(xNose + 0.18, -0.56);
  fenderShape.lineTo(xSteer - 0.58, -0.56);
  fenderShape.absarc(xSteer, -0.68, 0.58, Math.PI * 0.94, Math.PI * 0.06, true);
  fenderShape.lineTo(xFirewall + 0.02, -0.56);
  fenderShape.lineTo(xFirewall + 0.02, -0.05);
  fenderShape.quadraticCurveTo(xSteer, 0.16, xNose + 0.22, -0.14);
  fenderShape.closePath();

  const fenderGeom = regGeom(
    new THREE.ExtrudeGeometry(fenderShape, {
      depth: 0.34,
      bevelEnabled: true,
      bevelThickness: 0.05,
      bevelSize: 0.04,
      bevelSegments: 3,
      curveSegments: 14,
    }),
  );
  for (const sideSign of [-1, 1]) {
    const fender = new THREE.Mesh(fenderGeom, bodySilverMat);
    fender.position.z = sideSign > 0 ? hoodWidth * 0.5 - 0.04 : -(hoodWidth * 0.5 + 0.3);
    fender.castShadow = true;
    fender.receiveShadow = true;
    tractorSprungGroup.add(fender);

    // Swept LED daytime-running headlight housings on front fenders
    const lamp = new THREE.Mesh(
      regGeom(new THREE.BoxGeometry(0.16, 0.12, 0.24)),
      headlightMat,
    );
    lamp.position.set(xNose + 0.22, -0.34, sideSign * (hoodWidth * 0.5 + 0.1));
    lamp.rotation.y = sideSign * 0.26;
    tractorSprungGroup.add(lamp);
  }

  // Swept Aerodynamic Front Bumper
  const bumper = new THREE.Mesh(
    regGeom(new THREE.BoxGeometry(0.32, 0.36, W * 0.94)),
    bodyTrimMat,
  );
  bumper.position.set(xNose + 0.08, -0.68, 0);
  bumper.castShadow = true;
  tractorSprungGroup.add(bumper);

  // Recessed Dark Intake & Chrome Vertical-Slat Radiator Grille
  const grilleBack = new THREE.Mesh(
    regGeom(new THREE.BoxGeometry(0.08, 0.72, 1.04)),
    darkMetalMat,
  );
  grilleBack.position.set(xNose + 0.04, -0.08, 0);
  tractorSprungGroup.add(grilleBack);

  const grilleTop = new THREE.Mesh(regGeom(new THREE.BoxGeometry(0.12, 0.07, 1.12)), chromeMat);
  grilleTop.position.set(xNose + 0.03, 0.29, 0);
  tractorSprungGroup.add(grilleTop);
  const grilleBot = new THREE.Mesh(regGeom(new THREE.BoxGeometry(0.12, 0.07, 1.12)), chromeMat);
  grilleBot.position.set(xNose + 0.03, -0.45, 0);
  tractorSprungGroup.add(grilleBot);
  for (const gz of [-0.54, 0.54]) {
    const gSide = new THREE.Mesh(regGeom(new THREE.BoxGeometry(0.12, 0.78, 0.07)), chromeMat);
    gSide.position.set(xNose + 0.03, -0.08, gz);
    tractorSprungGroup.add(gSide);
  }
  const slatGeom = regGeom(new THREE.BoxGeometry(0.06, 0.68, 0.028));
  for (let s = -3; s <= 3; s++) {
    const slat = new THREE.Mesh(slatGeom, chromeMat);
    slat.position.set(xNose + 0.01, -0.08, s * 0.14);
    tractorSprungGroup.add(slat);
  }
  const grilleEmblem = new THREE.Mesh(
    regGeom(new THREE.BoxGeometry(0.04, 0.08, 0.18)),
    emblemRedMat,
  );
  grilleEmblem.position.set(xNose - 0.01, 0.28, 0);
  tractorSprungGroup.add(grilleEmblem);

  // ---- 2C. Base Cab Shell, Sloped Tinted Windshield, Side Mirrors & Steps ----
  const xCabBackDay = xFirewall + 1.24; // ~ -7.49 m
  const cabWidth = 2.08;

  // Lower cab body (doors + cowl)
  const cabCoreShape = new THREE.Shape();
  cabCoreShape.moveTo(xFirewall - 0.04, -0.48);
  cabCoreShape.lineTo(xCabBackDay, -0.48);
  cabCoreShape.lineTo(xCabBackDay, 1.62);
  cabCoreShape.lineTo(xFirewall + 0.44, 1.62);
  cabCoreShape.lineTo(xFirewall - 0.02, 0.68);
  cabCoreShape.closePath();

  const cabCoreGeom = regGeom(
    new THREE.ExtrudeGeometry(cabCoreShape, {
      depth: cabWidth,
      bevelEnabled: true,
      bevelThickness: 0.08,
      bevelSize: 0.07,
      bevelSegments: 4,
    }),
  );
  cabCoreGeom.translate(0, 0, -cabWidth * 0.5);
  const cabCoreMesh = new THREE.Mesh(cabCoreGeom, bodySilverMat);
  cabCoreMesh.castShadow = true;
  cabCoreMesh.receiveShadow = true;
  tractorSprungGroup.add(cabCoreMesh);

  // Sloped Dark Tinted Windshield (sits cleanly proud of A-pillar bezel)
  const windshieldFrame = new THREE.Mesh(
    regGeom(new THREE.BoxGeometry(0.08, 0.98, cabWidth + 0.02)),
    darkMetalMat,
  );
  windshieldFrame.position.set(xFirewall + 0.17, 1.13, 0);
  windshieldFrame.rotation.z = -0.45;
  tractorSprungGroup.add(windshieldFrame);

  const windshield = new THREE.Mesh(
    regGeom(new THREE.BoxGeometry(0.09, 0.9, cabWidth - 0.1)),
    glassMat,
  );
  windshield.position.set(xFirewall + 0.15, 1.13, 0);
  windshield.rotation.z = -0.45;
  tractorSprungGroup.add(windshield);

  // 3 subtle amber clearance markers above windshield
  for (const mz of [-0.26, 0, 0.26]) {
    const marker = new THREE.Mesh(regGeom(new THREE.BoxGeometry(0.05, 0.035, 0.09)), markerAmberMat);
    marker.position.set(xFirewall + 0.44, 1.69, mz);
    tractorSprungGroup.add(marker);
  }

  // Cab Side Windows, Door Panel Seam Lines, Chrome Door Handle, Steps & Aerodynamic Wing Mirrors
  const sideWinGeom = regGeom(new THREE.BoxGeometry(0.76, 0.62, 0.04));
  const mirrorBodyGeom = regGeom(new THREE.BoxGeometry(0.11, 0.34, 0.07));
  const mirrorArmGeom = regGeom(new THREE.BoxGeometry(0.04, 0.04, 0.28));
  const stepGeom = regGeom(new THREE.BoxGeometry(0.74, 0.05, 0.14));
  const handleGeom = regGeom(new THREE.BoxGeometry(0.16, 0.032, 0.03));

  for (const sideSign of [-1, 1]) {
    const sideZ = sideSign * (cabWidth * 0.5 + 0.078);
    const win = new THREE.Mesh(sideWinGeom, glassMat);
    win.position.set(xFirewall + 0.66, 1.12, sideZ);
    tractorSprungGroup.add(win);

    // Architectural door panel seam lines & chrome door handle
    const doorSeamPts = [
      new THREE.Vector3(xFirewall + 0.14, -0.44, sideZ + sideSign * 0.008),
      new THREE.Vector3(xFirewall + 1.12, -0.44, sideZ + sideSign * 0.008),
      new THREE.Vector3(xFirewall + 1.12, 1.54, sideZ + sideSign * 0.008),
      new THREE.Vector3(xFirewall + 0.44, 1.54, sideZ + sideSign * 0.008),
      new THREE.Vector3(xFirewall + 0.14, 0.68, sideZ + sideSign * 0.008),
      new THREE.Vector3(xFirewall + 0.14, -0.44, sideZ + sideSign * 0.008),
    ];
    const doorSeam = new THREE.Line(
      regGeom(new THREE.BufferGeometry().setFromPoints(doorSeamPts)),
      seamLineMat,
    );
    tractorSprungGroup.add(doorSeam);

    const doorHandle = new THREE.Mesh(handleGeom, chromeMat);
    doorHandle.position.set(xFirewall + 0.96, 0.48, sideZ + sideSign * 0.015);
    tractorSprungGroup.add(doorHandle);

    // Mirror arm + sleek housing
    const arm = new THREE.Mesh(mirrorArmGeom, darkMetalMat);
    arm.position.set(xFirewall + 0.26, 1.08, sideSign * (cabWidth * 0.5 + 0.18));
    tractorSprungGroup.add(arm);

    const mirror = new THREE.Mesh(mirrorBodyGeom, chromeMat);
    mirror.position.set(xFirewall + 0.25, 1.12, sideSign * (cabWidth * 0.5 + 0.31));
    tractorSprungGroup.add(mirror);

    // Entry step below door
    const step = new THREE.Mesh(stepGeom, aluminumMat);
    step.position.set(xFirewall + 0.42, -0.62, sideSign * (cabWidth * 0.5 + 0.02));
    tractorSprungGroup.add(step);
  }

  // ---- 2D. LIVE Cab Fairing Groups: Day Cab vs Sleeper Cab ----
  const dayCabGroup = new THREE.Group();
  tractorSprungGroup.add(dayCabGroup);

  // Day Cab compact roof aero deflector
  const dayDeflectorShape = new THREE.Shape();
  dayDeflectorShape.moveTo(xFirewall + 0.44, 1.6);
  dayDeflectorShape.lineTo(xCabBackDay + 0.02, 1.6);
  dayDeflectorShape.lineTo(xCabBackDay + 0.02, Math.min(H - 0.1, 2.22));
  dayDeflectorShape.quadraticCurveTo(
    xFirewall + 0.85,
    2.14,
    xFirewall + 0.44,
    1.6,
  );
  const dayDefGeom = regGeom(
    new THREE.ExtrudeGeometry(dayDeflectorShape, {
      depth: cabWidth - 0.14,
      bevelEnabled: true,
      bevelThickness: 0.07,
      bevelSize: 0.06,
      bevelSegments: 4,
    }),
  );
  dayDefGeom.translate(0, 0, -(cabWidth - 0.14) * 0.5);
  const dayDefMesh = new THREE.Mesh(dayDefGeom, bodySilverMat);
  dayDefMesh.castShadow = true;
  dayCabGroup.add(dayDefMesh);

  // Day Cab rear chrome exhaust stack
  const dayExhaust = new THREE.Mesh(
    regGeom(new THREE.CylinderGeometry(0.06, 0.06, 2.45, 12)),
    chromeMat,
  );
  dayExhaust.position.set(xCabBackDay + 0.14, 0.85, -(cabWidth * 0.5 - 0.12));
  dayCabGroup.add(dayExhaust);

  // Sleeper Cab: Full 72" Sleeper Module + Tall Sweeping Aero Roof Fairing (matches mockup!)
  const sleeperCabGroup = new THREE.Group();
  sleeperCabGroup.visible = false;
  tractorSprungGroup.add(sleeperCabGroup);

  const xSleeperBack = xFront - 0.28; // Clean articulation gap before container bulkhead
  const sleeperShape = new THREE.Shape();
  sleeperShape.moveTo(xCabBackDay - 0.08, -0.48);
  sleeperShape.lineTo(xSleeperBack, -0.48);
  sleeperShape.lineTo(xSleeperBack, H + 0.02);
  sleeperShape.quadraticCurveTo(xCabBackDay + 0.15, H + 0.06, xFirewall + 0.44, 1.62);
  sleeperShape.lineTo(xCabBackDay - 0.08, 1.62);
  sleeperShape.closePath();

  const sleeperGeom = regGeom(
    new THREE.ExtrudeGeometry(sleeperShape, {
      depth: cabWidth + 0.04,
      bevelEnabled: true,
      bevelThickness: 0.09,
      bevelSize: 0.08,
      bevelSegments: 5,
      curveSegments: 18,
    }),
  );
  sleeperGeom.translate(0, 0, -(cabWidth + 0.04) * 0.5);
  const sleeperMesh = new THREE.Mesh(sleeperGeom, bodySilverMat);
  sleeperMesh.castShadow = true;
  sleeperMesh.receiveShadow = true;
  sleeperCabGroup.add(sleeperMesh);

  // Sleeper Cab lower & upper bunk windows (both sides)
  const sleeperLowerWinGeom = regGeom(new THREE.BoxGeometry(0.36, 0.58, 0.04));
  const sleeperUpperWinGeom = regGeom(new THREE.BoxGeometry(0.42, 0.22, 0.04));
  for (const sideSign of [-1, 1]) {
    const lWin = new THREE.Mesh(sleeperLowerWinGeom, glassMat);
    lWin.position.set(
      (xCabBackDay + xSleeperBack) * 0.5,
      0.86,
      sideSign * (cabWidth * 0.5 + 0.1),
    );
    sleeperCabGroup.add(lWin);

    const uWin = new THREE.Mesh(sleeperUpperWinGeom, glassMat);
    uWin.position.set(
      (xCabBackDay + xSleeperBack) * 0.5,
      1.78,
      sideSign * (cabWidth * 0.5 + 0.09),
    );
    sleeperCabGroup.add(uWin);
  }

  // ---- 2E. Twin Cylindrical Diesel Tanks with LIVE Fuel-Level Sight Gauge ----
  const tankLen = 1.48;
  const tankRadius = 0.285;
  const tankCenterX = (xFirewall + 0.92 + (xDrive1 - 0.64)) * 0.5;
  const tankY = -0.71;
  const tankCylGeom = regGeom(new THREE.CylinderGeometry(tankRadius, tankRadius, tankLen, 22));
  tankCylGeom.rotateZ(Math.PI / 2);
  const tankCapGeom = regGeom(new THREE.SphereGeometry(tankRadius, 18, 12));
  const strapGeom = regGeom(
    new THREE.TorusGeometry(tankRadius + 0.008, 0.016, 8, 22),
  );
  strapGeom.rotateY(Math.PI / 2);

  for (const sideSign of [-1, 1]) {
    const tankZ = sideSign * 0.94;
    const tankCyl = new THREE.Mesh(tankCylGeom, aluminumMat);
    tankCyl.position.set(tankCenterX, tankY, tankZ);
    tankCyl.castShadow = true;
    tractorSprungGroup.add(tankCyl);

    for (const ex of [-tankLen * 0.5, tankLen * 0.5]) {
      const cap = new THREE.Mesh(tankCapGeom, aluminumMat);
      cap.scale.set(0.32, 1, 1);
      cap.position.set(tankCenterX + ex, tankY, tankZ);
      tractorSprungGroup.add(cap);
    }

    for (const sx of [-tankLen * 0.3, tankLen * 0.3]) {
      const strap = new THREE.Mesh(strapGeom, darkMetalMat);
      strap.position.set(tankCenterX + sx, tankY, tankZ);
      tractorSprungGroup.add(strap);
    }
  }

  // LIVE Fuel-Level Indicator Sight Gauge recessed along front-facing (+z) diesel tank
  const gaugeMaxLen = tankLen * 0.72;
  const gaugeBg = new THREE.Mesh(
    regGeom(new THREE.BoxGeometry(gaugeMaxLen + 0.06, 0.11, 0.03)),
    fuelGlassMat,
  );
  gaugeBg.position.set(tankCenterX, tankY + 0.02, 0.94 + tankRadius - 0.004);
  tractorSprungGroup.add(gaugeBg);

  const fuelFillMesh = new THREE.Mesh(
    regGeom(new THREE.BoxGeometry(gaugeMaxLen, 0.065, 0.036)),
    fuelFillMat,
  );
  fuelFillMesh.position.set(tankCenterX, tankY + 0.02, 0.94 + tankRadius + 0.002);
  tractorSprungGroup.add(fuelFillMesh);

  // =========================================================================
  // GROUP 3: aeroGroup (3D Wind-Tunnel CFD Streamlines & Crosswind Ribbons)
  // =========================================================================
  const aeroGroup = new THREE.Group();
  aeroGroup.visible = false;

  const aeroOverCabMaterials: THREE.ShaderMaterial[] = [];
  const crosswindMaterials: THREE.ShaderMaterial[] = [];
  const reeferPlenumMaterials: THREE.ShaderMaterial[] = [];
  const overCabMeshesDay: THREE.Mesh[] = [];
  const overCabMeshesSleeper: THREE.Mesh[] = [];

  const buildOverCabCurves = (isSleeper: boolean): THREE.Mesh[] => {
    const meshes: THREE.Mesh[] = [];
    const roofClear = H + 0.26;
    const fairingApexY = isSleeper ? H + 0.24 : 2.34;
    const zSlices = [-0.88, -0.34, 0.2, 0.72, 1.08];

    zSlices.forEach((zOff, i) => {
      const hLift = (i % 2 === 0 ? 0.14 : 0.36) + (Math.abs(zOff) > 0.8 ? -0.1 : 0);
      const pts = [
        new THREE.Vector3(xNose - 2.3, 0.18 + hLift * 0.4, zOff * 0.85),
        new THREE.Vector3(xNose - 0.4, 0.55 + hLift * 0.45, zOff * 0.9),
        new THREE.Vector3(xSteer + 0.75, 1.55 + hLift * 0.55, zOff * 0.95),
        new THREE.Vector3(xFront - 0.4, fairingApexY + hLift, zOff),
        new THREE.Vector3(-halfL * 0.32, roofClear + hLift + 0.16, zOff),
        new THREE.Vector3(halfL * 0.35, roofClear + hLift + 0.04, zOff),
        new THREE.Vector3(halfL + 1.8, roofClear + hLift + 0.22, zOff * 1.02),
      ];
      const geom = regGeom(
        createStreamlineRibbonGeometry(
          pts,
          0.14,
          0.34,
          0.22,
          new THREE.Vector3(0, 0.28, 0.96),
          72,
        ),
      );
      const mat = regMat(
        createCfdRibbonMaterial(
          i % 2 === 0 ? 0x0ea5e9 : 0x22a6f2,
          i % 2 === 0 ? 0x14b8a6 : 0x2dd4bf,
          0.52 + i * 0.04,
          0.62,
          i * 0.37,
        ),
      );
      aeroOverCabMaterials.push(mat);
      const mesh = new THREE.Mesh(geom, mat);
      mesh.renderOrder = 6;
      aeroGroup.add(mesh);
      meshes.push(mesh);
    });
    return meshes;
  };

  overCabMeshesDay.push(...buildOverCabCurves(false));
  overCabMeshesSleeper.push(...buildOverCabCurves(true));
  for (const m of overCabMeshesSleeper) m.visible = false;

  // 2 Lower grille/nose intake slipstream ribbons (like bottom-left teal ribbon in mockup)
  for (let i = 0; i < 2; i++) {
    const yBase = -0.35 + i * 0.22;
    const zBase = 0.28 + i * 0.52;
    const pts = [
      new THREE.Vector3(xNose - 2.1, yBase - 0.12, zBase),
      new THREE.Vector3(xNose - 0.45, yBase + 0.05, zBase + 0.08),
      new THREE.Vector3(xSteer + 0.2, yBase + 0.2, zBase + 0.32),
      new THREE.Vector3(xFirewall + 0.6, yBase + 0.32, zBase + 0.42),
    ];
    const geom = regGeom(
      createStreamlineRibbonGeometry(pts, 0.1, 0.26, 0.12, new THREE.Vector3(0, 0.2, 0.98), 40),
    );
    const mat = regMat(createCfdRibbonMaterial(0x14b8a6, 0x38bdf8, 0.62, 0.54, i * 0.6));
    aeroOverCabMaterials.push(mat);
    const mesh = new THREE.Mesh(geom, mat);
    mesh.renderOrder = 6;
    aeroGroup.add(mesh);
  }

  // 3 Warm Amber-Teal 50 mph Lateral Crosswind Ribbons sweeping across container side wall
  const crosswindHeights = [H * 0.36, H * 0.58, H * 0.78];
  crosswindHeights.forEach((yCW, i) => {
    const pts = [
      new THREE.Vector3(xFront + 0.35 + i * 0.6, yCW - 0.18, halfW + 0.22),
      new THREE.Vector3(-halfL * 0.3 + i * 0.4, yCW + 0.16, halfW + 0.36),
      new THREE.Vector3(halfL * 0.15 + i * 0.3, yCW - 0.12, halfW + 0.42),
      new THREE.Vector3(halfL * 0.72, yCW + 0.12, halfW + 0.48),
      new THREE.Vector3(halfL + 2.3, yCW + 0.38, halfW + 0.32),
    ];
    const geom = regGeom(
      createStreamlineRibbonGeometry(pts, 0.14, 0.32, 0.18, new THREE.Vector3(0, 0.15, 0.98), 64),
    );
    const mat = regMat(
      createCfdRibbonMaterial(
        i === 1 ? 0x14b8a6 : 0xf59e0b,
        0xf59e0b,
        0.58 + i * 0.05,
        0.52,
        i * 0.42 + 0.15,
      ),
    );
    crosswindMaterials.push(mat);
    const mesh = new THREE.Mesh(geom, mat);
    mesh.renderOrder = 7;
    aeroGroup.add(mesh);
  });

  // Cold-Chain Reefer Plenum Ribbons (Insulated Pharma — icy cyan circulation above 2,420 mm Red Load Line)
  if (container.reeferMaxLoadHeightMm !== null) {
    const plenumY = Math.min(H - 0.06, container.reeferMaxLoadHeightMm * MM + 0.08);
    for (const zFrac of [-0.55, 0, 0.55]) {
      const zP = zFrac * halfW;
      const pts = [
        new THREE.Vector3(-halfL + 0.2, plenumY, zP),
        new THREE.Vector3(-halfL * 0.35, plenumY + 0.03, zP),
        new THREE.Vector3(halfL * 0.35, plenumY - 0.02, zP),
        new THREE.Vector3(halfL - 0.25, plenumY + 0.02, zP),
      ];
      const geom = regGeom(
        createStreamlineRibbonGeometry(pts, 0.08, 0.16, 0.1, new THREE.Vector3(0, 1, 0), 48),
      );
      const mat = regMat(createCfdRibbonMaterial(0x06b6d4, 0x38bdf8, 0.68, 0.68, zFrac));
      reeferPlenumMaterials.push(mat);
      const mesh = new THREE.Mesh(geom, mat);
      mesh.renderOrder = 7;
      aeroGroup.add(mesh);
    }
  }

  // Mutable animation & telemetry state (zero allocations per frame)
  let wheelAngle = 0;
  let dashOffset = 0;
  let cfdTime = 0;
  let currentFuelRatio = 1.0;
  const bumpStartX = xNose - 2.2;
  const bumpEndX = halfL + 3.2;
  const bumpTravelLen = Math.max(12, bumpEndX - bumpStartX);
  let bumpX = xDrive1;
  const axleShockMults: [number, number, number, number, number] = [1, 1, 1, 1, 1];
  const axleRatiosOut: [number, number, number, number, number] = [0, 0, 0, 0, 0];
  const axleLiftYs: [number, number, number, number, number] = [0, 0, 0, 0, 0];

  const telemetryOut: TruckRigFrameTelemetry = {
    bumpActive: false,
    bumpX,
    bumpSpeed: 6.4,
    axleShockMults,
    axleRatios: axleRatiosOut,
    frameRatio: 0,
    bulkheadRatio: 0,
    kingpinRatio: 0,
    maxAxleRatio: 0,
    peakAxleIndex: 1,
  };

  const update = (params: TruckRigUpdateParams): TruckRigFrameTelemetry => {
    const {
      active,
      playing,
      reducedMotion,
      dtSec,
      phaseSec,
      maneuver,
      cabType,
      fuelPct,
      suspension,
      suspensionFnHz,
      kDynVertical,
      heaveY,
      bodyPitchZ,
      layers,
      axleLoads,
      structuralStress,
    } = params;

    const showRig = active && layers.rig;
    const showAero = active && layers.aeroWind;
    const showAxles = active && layers.weightAxles;

    roadAndAxlesGroup.visible = showRig || showAxles;
    highwayGroup.visible = showRig;
    unsprungGroup.visible = showRig;
    suspensionStrutGroup.visible = showRig;
    axleForceGroup.visible = showAxles;
    tractorSprungGroup.visible = showRig;
    aeroGroup.visible = showAero;

    if (!active) {
      bumpStripGroup.visible = false;
      telemetryOut.bumpActive = false;
      telemetryOut.frameRatio = 0;
      telemetryOut.bulkheadRatio = 0;
      telemetryOut.kingpinRatio = 0;
      telemetryOut.maxAxleRatio = 0;
      return telemetryOut;
    }

    // 1. LIVE Day Cab vs Sleeper Cab switch
    const isSleeper = cabType === 'sleeper_cab';
    dayCabGroup.visible = !isSleeper;
    sleeperCabGroup.visible = isSleeper;
    for (const m of overCabMeshesDay) m.visible = !isSleeper;
    for (const m of overCabMeshesSleeper) m.visible = isSleeper;

    // 2. LIVE Diesel Tank Fuel-Level Sight Gauge (100% Emerald -> 10% Amber)
    const targetFuel = fuelPct === 100 ? 1.0 : 0.12;
    currentFuelRatio = reducedMotion
      ? targetFuel
      : currentFuelRatio + (targetFuel - currentFuelRatio) * 0.16;
    fuelFillMesh.scale.x = currentFuelRatio;
    fuelFillMesh.position.x = tankCenterX - gaugeMaxLen * 0.5 * (1 - currentFuelRatio);
    const fuelCol = fuelPct === 100 ? COLOR_FUEL_FULL : COLOR_FUEL_LOW;
    fuelFillMat.color.copy(fuelCol);
    fuelFillMat.emissive.copy(fuelCol);

    // 3. Vehicle Speed -> Wheel Spin, Scrolling Highway Markings & Sequential 3D Road Bump
    const isBump = maneuver === 'rough_road';
    const isLeaf = suspension === 'leaf_spring';
    const visualSpeedMps =
      maneuver === 'brake_downhill'
        ? 6.2
        : isBump
          ? 8.8
          : maneuver === 'uphill'
            ? 9.4
            : 13.5;
    const bumpSpeed = visualSpeedMps * 0.72;

    if (playing && !reducedMotion) {
      wheelAngle += (dtSec * visualSpeedMps) / TIRE_RADIUS;
      dashOffset = (dashOffset + dtSec * visualSpeedMps * 0.65) % dashSpacing;
      cfdTime += dtSec;
      if (isBump) {
        bumpX += dtSec * bumpSpeed;
        if (bumpX > bumpEndX) {
          bumpX = bumpStartX + ((bumpX - bumpEndX) % bumpTravelLen);
        }
      }
    } else if (reducedMotion && isBump) {
      // Deterministic static shock snapshot under Drive Tandem when reduced motion is active
      bumpX = xDrive1 + 0.08;
    }

    bumpStripGroup.visible = showRig && isBump;
    if (isBump) {
      bumpStripGroup.position.set(bumpX, ROAD_Y, 0);
    }

    // Sequential 5-Axle Bump Impact Wave: Steer (0) -> Drive (1,2) -> Trailer (3,4)
    // Peak bump multiplier matches exact computed ASTM D4169-16 PSD k_dyn_vertical (1.38x Air / 2.52x Leaf).
    const omega = 2 * Math.PI * suspensionFnHz;
    const zeta = isLeaf ? 0.15 : 0.25;
    const peakKDyn = kDynVertical ?? (isLeaf ? 2.5199 : 1.381);
    const peakBoost = Math.max(0.1, peakKDyn - 1.0);

    for (let i = 0; i < 5; i++) {
      if (isBump) {
        const dx = bumpX - axleXs[i];
        const lift = Math.abs(dx) < 0.76 ? 0.135 * Math.exp(-((dx / 0.32) ** 2)) : 0;
        axleLiftYs[i] = lift;

        if (dx >= -0.34 && dx <= 7.2) {
          const tAfter = Math.max(0, (dx + 0.34) / Math.max(1, bumpSpeed));
          const envelope = Math.exp(-zeta * omega * tAfter);
          const wave = reducedMotion
            ? 1.0
            : 0.48 + 0.52 * Math.abs(Math.cos(omega * tAfter));
          axleShockMults[i] = 1 + peakBoost * envelope * wave;
        } else {
          axleShockMults[i] = isLeaf ? 1.12 : 1.03;
        }
      } else {
        axleLiftYs[i] = 0;
        axleShockMults[i] = 1.0;
      }
    }

    const loads = [
      axleLoads.steerKg,
      axleLoads.driveFrontKg,
      axleLoads.driveRearKg,
      axleLoads.trailerFrontKg,
      axleLoads.trailerRearKg,
    ];
    const limits = [
      axleLoads.steerLimitKg,
      axleLoads.tandemAxleLimitKg,
      axleLoads.tandemAxleLimitKg,
      axleLoads.tandemAxleLimitKg,
      axleLoads.tandemAxleLimitKg,
    ];

    let maxAxleRatio = 0;
    let peakAxleIndex = 1;
    let maxBumpShock = 1.0;
    for (let i = 0; i < 5; i++) {
      const r = (loads[i] * axleShockMults[i]) / Math.max(1, limits[i]);
      axleRatiosOut[i] = r;
      if (r > maxAxleRatio) {
        maxAxleRatio = r;
        peakAxleIndex = i;
      }
      if (axleShockMults[i] > maxBumpShock) {
        maxBumpShock = axleShockMults[i];
      }
    }

    // Live 3-tier structural ratios for underbody/chassis parts
    const baseBulkhead = structuralStress?.bulkheadRatio ?? 0.25;
    const baseFrame = structuralStress?.frameRatio ?? 0.35;
    const baseKingpin = structuralStress?.kingpinRatio ?? 0.65;
    const baseTireRatios = structuralStress?.tireLoadRatios ?? [0.65, 0.65, 0.65, 0.65, 0.65];

    const drivePeakShock = Math.max(axleShockMults[1], axleShockMults[2]);
    const trailerPeakShock = Math.max(axleShockMults[3], axleShockMults[4]);
    const liveFrameRatio = isBump
      ? Math.max(baseFrame * (0.45 + 0.55 * maxBumpShock), (isLeaf ? 0.52 : 0.34) * maxBumpShock)
      : maneuver === 'brake_downhill'
        ? Math.max(baseFrame, 0.88)
        : baseFrame;
    const liveKingpinRatio =
      maneuver === 'brake_downhill'
        ? Math.max(baseKingpin * 1.28, 0.96)
        : isBump
          ? baseKingpin * (0.52 + 0.48 * drivePeakShock)
          : baseKingpin;
    const liveBulkheadRatio =
      maneuver === 'brake_downhill' ? Math.max(baseBulkhead, 1.08) : baseBulkhead * 0.28;

    if (showRig) {
      // Spin all 5 axles forward + apply sequential bump vertical wheel hop
      for (let i = 0; i < 5; i++) {
        rotatingWheelGroups[i].rotation.z = wheelAngle;
        axleContainers[i].position.y = AXLE_Y + axleLiftYs[i];

        // 295/75R22.5 Tire Hub 3-tier structural highlight per axle
        const tireStressRatio = Math.max(
          baseTireRatios[i] * (0.55 + 0.45 * axleShockMults[i]),
          axleRatiosOut[i] * (maneuver === 'corner_wind' ? 1.06 : 0.94),
        );
        applyStructuralDamageHighlight(
          tireHubMats[i],
          0x3f4652,
          tireStressRatio,
          phaseSec,
          reducedMotion,
        );
      }

      // Scroll highway center lane dashes smoothly along +x
      const startX = roadCenterX - roadLen * 0.5;
      for (const dash of roadDashes) {
        const idx = dash.userData.idx as number;
        dash.position.x = startX + idx * dashSpacing + dashOffset;
      }

      // 4. Visible Air-Ride (1.5Hz) vs Leaf-Spring (3.5Hz) Sequential Compression & Stress Highlight
      const pulseAmp = isBump ? (isLeaf ? 0.2 : 0.08) : isLeaf ? 0.08 : 0.04;
      const bounceWave = reducedMotion ? 0 : Math.sin(omega * phaseSec) * pulseAmp;

      for (let slot = 0; slot < 4; slot++) {
        const axIdx = slot + 1;
        const strutRatio =
          isBump
            ? axleRatiosOut[axIdx] * (isLeaf ? 0.96 : 0.72) + (axleShockMults[axIdx] - 1) * (isLeaf ? 0.48 : 0.25)
            : axleRatiosOut[axIdx];
        applyStructuralDamageHighlight(
          airStrutMats[slot],
          0x0066cc,
          strutRatio,
          phaseSec,
          reducedMotion,
        );
        applyStructuralDamageHighlight(
          leafStrutMats[slot],
          0x565f6e,
          strutRatio,
          phaseSec,
          reducedMotion,
        );
      }

      for (const node of suspensionNodes) {
        node.airGroup.visible = !isLeaf;
        node.leafGroup.visible = isLeaf;

        const liftComp = axleLiftYs[node.axleIndex] * 3.1;
        const shockOsc = isBump
          ? ((axleShockMults[node.axleIndex] - 1) / Math.max(0.5, peakBoost)) * (isLeaf ? 0.22 : 0.1)
          : 0;
        // Local vertical gap delta at this axle from body heave + pitch + sequential bump wheel lift
        const axleLocalDelta = heaveY + node.axleX * Math.sin(bodyPitchZ) - liftComp;
        const compScale = THREE.MathUtils.clamp(
          1 + axleLocalDelta * 1.45 + bounceWave - shockOsc,
          0.56,
          1.34,
        );

        if (!isLeaf) {
          node.airGroup.scale.y = compScale;
          node.shockPiston.scale.y = compScale;
        } else {
          node.leafGroup.scale.y = compScale;
          node.leafArch.position.y = 0.12 * compScale;
        }
      }

      // Highlight Front Cab Bulkhead, Gooseneck Main Frame, and Fifth-Wheel Kingpin
      applyStructuralDamageHighlight(
        frontBulkheadMat,
        0x565f6e,
        liveBulkheadRatio,
        phaseSec,
        reducedMotion,
      );
      applyStructuralDamageHighlight(
        gooseneckFrameMat,
        0x3f4652,
        liveFrameRatio,
        phaseSec,
        reducedMotion,
      );
      applyStructuralDamageHighlight(
        kingpinMat,
        0x2c323c,
        liveKingpinRatio,
        phaseSec,
        reducedMotion,
      );
    }

    // 5. Update 3D CFD Aerodynamic & Crosswind Ribbons
    if (showAero) {
      const aeroSpeedMul = maneuver === 'brake_downhill' ? 0.72 : 1.0;
      for (const mat of aeroOverCabMaterials) {
        mat.uniforms.uTime.value = cfdTime * aeroSpeedMul;
      }
      const cwOpacity =
        maneuver === 'corner_wind'
          ? 0.68
          : maneuver === 'brake_downhill'
            ? 0.46
            : 0.24;
      const cwSpeedMul = maneuver === 'corner_wind' ? 1.35 : 0.85;
      for (const mat of crosswindMaterials) {
        mat.uniforms.uTime.value = cfdTime * cwSpeedMul;
        mat.uniforms.uOpacity.value = cwOpacity;
      }
      for (const mat of reeferPlenumMaterials) {
        mat.uniforms.uTime.value = cfdTime;
      }
    }

    // 6. Update Live 5-Axle Downward Force Field Arrows (Sequential Bump Spike + 3-Tier Semantic Color)
    if (showAxles) {
      for (let i = 0; i < 5; i++) {
        const node = axleArrowNodes[i];
        const ratio = Math.max(0.15, axleRatiosOut[i]);
        const targetLen = THREE.MathUtils.clamp(0.28 + ratio * 0.62, 0.34, 1.56);
        node.currentLen = reducedMotion
          ? targetLen
          : node.currentLen + (targetLen - node.currentLen) * 0.24;

        node.shaft.scale.y = node.currentLen;
        node.shaft.position.y = -node.currentLen * 0.5;
        node.cone.position.y = -node.currentLen - 0.13;

        const targetCol =
          ratio >= 1.2
            ? COLOR_CRITICAL
            : ratio >= 1.0
              ? COLOR_DANGER
              : ratio >= 0.8
                ? COLOR_CAUTION
                : COLOR_EMERALD;
        node.material.color.copy(targetCol);
        node.material.emissive.copy(targetCol);
        node.material.emissiveIntensity =
          ratio >= 1.2 && !reducedMotion
            ? 0.32 + 0.26 * (0.5 + 0.5 * Math.sin(phaseSec * 9.0))
            : ratio >= 1.0
              ? 0.34
              : 0.2;
      }
    }

    telemetryOut.bumpActive = isBump;
    telemetryOut.bumpX = bumpX;
    telemetryOut.bumpSpeed = bumpSpeed;
    telemetryOut.frameRatio = Math.max(liveFrameRatio, liveBulkheadRatio, liveKingpinRatio, trailerPeakShock > 2.2 ? 1.05 : 0);
    telemetryOut.bulkheadRatio = liveBulkheadRatio;
    telemetryOut.kingpinRatio = liveKingpinRatio;
    telemetryOut.maxAxleRatio = maxAxleRatio;
    telemetryOut.peakAxleIndex = peakAxleIndex;
    return telemetryOut;
  };

  const dispose = () => {
    for (const g of geometries) g.dispose();
    for (const m of materials) m.dispose();
    for (const t of textures) t.dispose();
  };

  return {
    roadAndAxlesGroup,
    tractorSprungGroup,
    aeroGroup,
    axleXs,
    noseX: xNose,
    update,
    dispose,
  };
}
