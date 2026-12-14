/**
 * PackTensor Stage 5 SSOT Data Contract
 *
 * Backed by `src/data/epochs.json` exported from the PackTensor Python
 * validator & solver suite, with exact Python-TS verifier parity.
 */

export type CargoClass = 'heavy' | 'standard' | 'fragile' | 'cold';

export type MinerId = 'baseline_ffd' | 'sa_ep' | 'beam_lns' | 'cheater';

export type AttackId =
  | 'overlap'
  | 'floating_gravity'
  | 'crush_fragile'
  | 'clone_replay';

export type ScenarioId = 'freight_40ft' | 'ecommerce_mixed' | 'cold_chain';

export interface RawBoxSpec {
  id: string;
  size: [number, number, number];
  kg: number;
  rotations: number;
  max_load_kg: number;
  item_class: string;
}

export interface RawPlacement {
  id: string;
  pos: [number, number, number];
  size: [number, number, number];
}

export interface RawManifest {
  name: string;
  container: [number, number, number];
  boxes: RawBoxSpec[];
  seed: string;
  block_hash: string | null;
  epoch: number;
}

export interface RawVerificationResult {
  valid: boolean;
  score: number;
  violation_type: string | null;
  offending_box_ids: string[];
  overlap_cm3: number | null;
  support_pct: number | Record<string, number> | null;
  crush_ratio: number | null;
  load_kg?: number | Record<string, number>;
  max_load_kg?: number;
  utilization?: number;
  volume_mm3?: number;
  cog_mm?: [number, number, number];
  offset_pct?: [number, number];
  stranded?: string[];
}

export interface ContainerSpec {
  id: string;
  name: string;
  lengthMm: number; // Three.js X axis (Python X: 0 = front bulkhead, L = rear doors)
  widthMm: number; // Three.js Z axis (Python Y: 0 = far wall, W = near wall)
  heightMm: number; // Three.js Y axis (Python Z: 0 = floor, H = ceiling)
  /** Exact Python verifier CoG axle bounds: L 40–60%, W 35–65% */
  safeCogBox: {
    xMinRatio: number;
    xMaxRatio: number;
    zMinRatio: number;
    zMaxRatio: number;
  };
}

export interface PlacedBox {
  id: string;
  sku: string;
  label: string;
  itemClass: string;
  cargoClass: CargoClass;
  /** Origin corner in mm for 3D rendering (X=length, Y=height, Z=width) */
  x: number;
  y: number;
  z: number;
  /** Placed dimensions in mm (lx=length, ly=height, lz=width) */
  lx: number;
  ly: number;
  lz: number;
  weightKg: number;
  /** Maximum cumulative load (kg) allowed on top of this box */
  maxLoadKg: number;
  /** Allowed rotations from manifest (2 = upright only, 6 = full 3D) */
  rotations: number;
  uprightOnly: boolean;
  /** True when the box did not fit in Truck 1 and waits on the loading dock */
  stranded?: boolean;
  /** Original Python [x, y, z] mm coordinates on Truck 2 (before visual dock shift) */
  truck2PosMm?: [number, number, number];
}

export interface OverlapViolation {
  boxA: string;
  boxB: string;
  /** Intersection bounding box in mm for 3D crimson wireframe rendering */
  ix: number;
  iy: number;
  iz: number;
  ilx: number;
  ily: number;
  ilz: number;
  overlapVolumeMm3: number;
  overlapCm3: number;
}

export interface SupportViolation {
  boxId: string;
  supportRatio: number;
  gapMm: number;
}

export interface CrushViolation {
  crushedBoxId: string;
  crusherBoxIds: string[];
  appliedLoadKg: number;
  maxLoadKg: number;
  /** Null when maxLoadKg === 0 (display as N/A (0 kg max)) */
  crushRatio: number | null;
}

export interface SupportEdge {
  upperId: string;
  lowerId: string; // 'FLOOR' if resting on container floor
  contactAreaRatio: number;
  transferredKg: number;
}

export interface InvariantStatus {
  key: 'bounds' | 'overlap' | 'support' | 'crush' | 'cog' | 'uniqueness';
  label: string;
  passed: boolean;
  detail: string;
}

export interface VerificationResult {
  passed: boolean;
  verdict: 'VERIFIED' | 'SLASHED';
  violationType: string | null;
  passedInvariantCount: number;
  totalInvariantCount: number;
  score: number; // 0 when rejected
  yumaWeight: number; // 0 when rejected
  verifyTimeMs: number; // Python SSOT deterministic verify latency (ms)
  clientVerifyMs: number; // Live in-browser JS verify latency (ms)
  fillRatio: number; // Geometric volume inside container / container volume
  packedCount: number;
  strandedCount: number;
  trucksRequired: number;
  totalMassKg: number;
  cogMm: { x: number; y: number; z: number };
  offsetPct: [number, number];
  cogInSafeZone: boolean;
  invariants: InvariantStatus[];
  overlaps: OverlapViolation[];
  floating: SupportViolation[];
  crushes: CrushViolation[];
  boundsViolationIds: string[];
  cloneOfUid: string | null;
  offendingBoxIds: string[];
  supportEdges: SupportEdge[];
  loadAboveKg: Record<string, number>;
  supportRatioByBox: Record<string, number>;
}

export interface MinerSubmission {
  id: MinerId;
  localUid: string;
  uid: number;
  name: string;
  algorithm: string;
  claimedFillRatio: number;
  ssotFillRatio: number;
  ssotScore: number;
  yumaWeight: number;
  ssotVerifyMs: number;
  solveTimeMs: number;
  ssotTrucks: number;
  layoutHash: string;
  commitHash: string;
  nonce: string;
  badge?: 'WINNER' | 'SLASHED' | 'BASELINE';
  cheatSummary?: string;
  rawLayout: RawPlacement[];
  placements: PlacedBox[];
}

export interface CheaterAttackSubmission {
  id: AttackId;
  /** Actual commit identifier recorded in Python arena.py (the attack mode name) */
  commitKey: string;
  label: string;
  shortLabel: string;
  violationType: string;
  summary: string;
  offendingBoxIds: string[];
  overlapCm3: number | null;
  supportPct: number | null;
  crushRatio: number | null;
  loadKg: number | null;
  maxLoadKg: number | null;
  firstUid: string | null;
  layoutHash: string | null;
  commitHash: string;
  nonce: string;
  ssotVerifyMs: number;
  claimedFillRatio: number;
  rawLayout: RawPlacement[];
  placements: PlacedBox[];
}

export interface WeightsPlan {
  commitRevealVersion: number;
  uids: number[];
  weights: number[];
  versionKey: number;
  encrypted: boolean;
  broadcast: boolean;
}

export interface SybilInvarianceReport {
  clusterSizes: number[];
  normalizedClusterRewards: number[];
  maxShiftMm: number;
  tolerance: number;
  passed: boolean;
}

export interface PackingScenario {
  id: ScenarioId;
  epochIndex: number;
  label: string;
  shortLabel: string;
  manifestTag: string;
  manifestCount: number;
  seed: string;
  blockHash: string | null;
  manifest: RawManifest;
  container: ContainerSpec;
  miners: Record<MinerId, MinerSubmission>;
  attacks: Record<AttackId, CheaterAttackSubmission>;
  localUids: string[];
  yumaWeights: number[];
  weightsPlan: WeightsPlan;
  sybilInvariance: SybilInvarianceReport | null;
}

export interface ChainSnapshot {
  source: string;
  blockHash: string | null;
  seedHash: string | null;
  endpoint: string;
  seedBlockHeight: number | null;
}

export interface BenchmarkStats {
  n: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
}

export interface PackTensorEpochDataset {
  schemaVersion: number;
  units: string;
  mode: string;
  syntheticCargo: boolean;
  chain: ChainSnapshot;
  benchmark: BenchmarkStats;
  scenarios: Record<ScenarioId, PackingScenario>;
}
