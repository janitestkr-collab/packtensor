/**
 * PackTensor Stage 5.10 SSOT Data Contract
 *
 * Backed by `src/data/epochs.json` exported from the PackTensor Python
 * validator & solver suite (10 physical laws + Class-8 vehicle dynamics, 23 U.S.C. §127 Bridge Formula,
 * Corridor Grades, EPA/GLEC CO2 & Real-World Benchmarks, 57+3 = 60 Python-TS parity vectors).
 */

export type CargoClass = 'heavy' | 'standard' | 'fragile' | 'cold';

export type MinerId = 'baseline_ffd' | 'sa_ep' | 'beam_lns' | 'cheater';

export type AttackId =
  | 'crush_fragile'
  | 'overlap'
  | 'floating_gravity'
  | 'clone_replay'
  | 'lifo_violation'
  | 'road_tipping'
  | 'reefer_airflow_block';

export type ScenarioId = 'freight_40ft' | 'ecommerce_mixed' | 'cold_chain';

export type FrictionMaterial =
  | 'wood_on_wood'
  | 'metal_on_wood'
  | 'carton_on_plywood'
  | 'steel_on_steel'
  | 'anti_slip_mat';

export type BlockingDirection = '-x' | '+x' | '-y' | '+y';

export type BlockingFlags = Record<BlockingDirection, boolean>;

export type EquipmentPresetId =
  | '20ft_std'
  | '40ft_std'
  | '40ft_hc'
  | '40ft_reefer'
  | '53ft_van';

export interface HazmatPolicyMeta {
  scope: string;
  federal_reference: string;
  source: string;
  pair: [string, string];
  federal_symbol: string;
  federal_condition: string;
  project_symbol: string;
  project_rule: string;
  project_gaps_mm: number[];
  project_category: string;
  gap_scope: string;
}

export type HazmatClass =
  | 'NONE'
  | 'FOOD_PHARMA'
  | '2.1'
  | '3'
  | '5.1'
  | '6.1_PG1_ZA'
  | '8';

export type GradeProfileId =
  | 'flat_interstate'
  | 'i80_donner_pass'
  | 'i80_donner_pass_east'
  | 'i70_eisenhower';

export interface GradeProfileSpec {
  grade_pct: number;
  cos_theta: number;
  sin_theta: number;
  braking_g: number;
}

export interface RoadGradeReport extends GradeProfileSpec {
  profile: GradeProfileId;
}

export interface GradeComparisonEntry extends GradeProfileSpec {
  valid: boolean;
  violation_type: string | null;
  offending_box_ids: string[];
  forward_lashing_daN: number;
  min_friction_margin_g: number | null;
}

export interface RoadUnitSecurement {
  blocking: BlockingFlags;
  lashing_daN: number;
  longitudinal_slip_margin_g?: number;
  forward_lashing_daN?: number;
}

export interface RoadSecurementReport {
  enabled: boolean;
  units: Record<string, RoadUnitSecurement>;
  lashing_daN: number;
  grade: RoadGradeReport;
}

export interface LoadingStep {
  step: number;
  box_id: string;
  stop_seq: number;
  pos_mm: [number, number, number];
  size_mm: [number, number, number];
  cumulative_kg: number;
  blocking_flags: BlockingFlags;
  blocking: BlockingFlags;
  lashing_daN: number;
}

export type CabType = 'day_cab' | 'sleeper_cab';
export type SuspensionType = 'air_ride' | 'leaf_spring';
export type FuelPct = 100 | 10;

export interface AxleLimitsKg {
  steer_kg: number;
  drive_tandem_kg: number;
  trailer_tandem_kg: number;
  gvw_kg: number;
}

export interface AxleWeightsReport {
  steer_kg: number;
  drive_tandem_kg: number;
  trailer_tandem_kg: number;
  gvw_kg: number;
  kingpin_kg: number;
  trailer_kg: number;
  tractor_kg: number;
  combined_x_mm: number;
  cab_type: CabType;
  dry_curb_kg: number;
  cabin_kg: number;
  seat_kg: number;
  berth_kg: number;
  fuel_pct: FuelPct;
  diesel_kg: number;
  reefer_diesel_kg: number;
  container_kg: number;
  limits_kg: AxleLimitsKg;
  violations: string[];
  passed: boolean;
}

export interface TireGroupReport {
  tires: number;
  left_kg: number;
  right_kg: number;
  static_kg: number;
  rating_kg: number;
  static_margin_kg: number;
  static_margin_pct: number;
  recommended_cold_psi: number | null;
  pressure_margin_psi: number | null;
  outer_peak_kg: number;
  outer_margin_pct: number;
  outer_crosswind_kg: number;
  crosswind_margin_pct: number;
  inner_unloaded_05g: boolean;
  inner_unloaded_crosswind: boolean;
  passed: boolean;
}

export interface TiresReport {
  size: string;
  load_range: string;
  cold_psi: number;
  steer: TireGroupReport;
  drive_tandem: TireGroupReport;
  trailer_tandem: TireGroupReport;
  passed: boolean;
}

export interface SuspensionSpectrum {
  f_n_hz: number;
  damping_ratio: number;
  roll_stiffness_Nm_rad: number;
  grms_input: number;
  grms_sprung: number;
  grms_3_4_hz: number;
  peak_vertical_g: number;
  k_dyn_vertical: number;
  static_deflection_mm: number;
}

export interface SuspensionProfileReport extends SuspensionSpectrum {
  roll_angle_deg_05g: number;
  critical_box: string | null;
  dynamic_crush_ratio: number;
  crush_safety_factor: number | null;
  crush_margin_pct: number;
  passed: boolean;
}

export interface CrosswindReport {
  speed_m_s: number;
  F_wind_N: number;
  M_wind_Nm: number;
  h_cg_total_m: number;
  lateral_cg_m: number;
  cg_shift_m: number;
  SRT_still_g: number;
  SRT_rigid_g: number;
  SRT_g: number;
  wheel_lift_risk: boolean;
}

export interface BridgeGroupReport {
  L_ft: number;
  N: number;
  formula_lb: number;
  bridge_limit_lb: number;
  bridge_limit_kg: number;
  actual_kg: number;
  pass: boolean;
}

export interface BridgeReport {
  groups: Record<string, BridgeGroupReport>;
  passed: boolean;
}

export interface FuelStateReport {
  axles: AxleWeightsReport;
  tires: TiresReport;
  bridge: BridgeReport;
  crosswind: CrosswindReport;
  passed: boolean;
}

export interface FloorBearingReport {
  peak_kg_m2: number;
  limit_kg_m2: number;
  critical_box: string | null;
  passed: boolean;
}

export interface LashingReport {
  rings: number;
  ring_wll_daN: number;
  total_capacity_daN: number;
  corner_posts_daN: number;
  demand_daN: number;
  bay_demand_daN: number[];
  bay_utilization_pct: number[];
  utilization_pct: number;
  passed: boolean;
}

export interface InertiaBoxForces {
  I_xx: number;
  I_yy: number;
  I_zz: number;
  F_brake_N: number;
  F_lat_N: number;
  M_tip_brake_Nm: number;
  M_tip_lat_Nm: number;
}

export interface InertiaReport {
  units: string;
  I_xx: number;
  I_yy: number;
  I_zz: number;
  I_xy: number;
  I_xz: number;
  I_yz: number;
  boxes: Record<string, InertiaBoxForces>;
}

export interface AerodynamicsReport {
  speed_kmh: number;
  F_drag_N: number;
  P_drag_kW: number;
}

export interface DriveCycleReport {
  highway_cruise: SuspensionSpectrum & AerodynamicsReport;
  emergency_brake_08g: {
    pitch_transfer_kg: number;
    steer_transfer_kg: number;
    steer_kg: number;
    drive_tandem_kg: number;
    trailer_tandem_kg: number;
    lashing_utilization_pct: number;
  };
  highway_curve_05g: CrosswindReport & {
    roll_angle_deg: number;
    lateral_transfer_kg: number;
    tires: TiresReport;
  };
  bridge_joint_shock: {
    k_dyn_vertical: number;
    dynamic_load_kg: Record<string, number>;
    critical_box: string | null;
    dynamic_crush_ratio: number;
    crush_safety_factor: number | null;
    crush_margin_pct: number;
    passed: boolean;
  };
}

export interface VehicleDynamicsReport {
  axle_weights_verified: boolean;
  bridge: BridgeReport;
  axles: AxleWeightsReport;
  tires: TiresReport;
  fuel_states: {
    departure: FuelStateReport;
    arrival: FuelStateReport;
  };
  grade?: RoadGradeReport;
  suspension: SuspensionType;
  suspensions: Record<SuspensionType, SuspensionProfileReport>;
  drive_cycle: DriveCycleReport;
  floor: FloorBearingReport;
  lashing: LashingReport;
  inertia: InertiaReport;
  aerodynamics: AerodynamicsReport;
  crosswind: CrosswindReport;
  violation_type: string | null;
  stress_warning: boolean;
}

export interface CarbonSavingsReport {
  label: string;
  modeled: boolean;
  lane_km: number;
  mpg: number;
  ttw_kg_per_gal: number;
  wtw_kg_per_gal: number;
  payload_kg: number;
  baseline_trucks: number | null;
  trucks: number;
  gallons_used: number;
  intensity_g_co2_per_ton_mile: number;
  comparison_available: boolean;
  reason?: string;
  trucks_saved?: number;
  baseline_intensity_g_co2_per_ton_mile?: number;
  gallons_saved?: number;
  liters_saved?: number;
  co2_ttw_kg_saved?: number;
  co2e_wtw_kg_saved?: number;
}

export interface RealBenchmarkMinerStats {
  items_packed: number;
  bins_used: number;
  verified_bins: number;
  first_bin_fill_rate: number;
  max_bins_per_order: number;
  fill_rate: number;
  verify_ms_median: number;
  rejected_proposals: number;
}

export interface RealBenchmarkDataset {
  source_url: string;
  raw_sha256: string;
  sample_sha256?: string;
  dataset_sha256: string;
  citation: string;
  license: string;
  license_url: string;
  container: [number, number, number];
  kind: string;
  selection: string;
  assumptions: string;
  order_count: number;
  miners: Record<'A' | 'B' | 'C', RealBenchmarkMinerStats>;
}

export interface RealBenchmarksReport {
  datasets: {
    bed_bpp: RealBenchmarkDataset;
    wtpack: RealBenchmarkDataset;
  };
  method: string;
}

export interface StandaloneHazmatReceipt {
  violationType: string;
  verifyMsMedian: number;
  maxMs: number;
  samplesCount: number;
  offendingBoxIds: string[];
}

export interface CruiseComparison {
  trucks_saved: number;
  speed_kmh: number;
  avoided_drag_power_kW: number;
}

export interface StandaloneAxleOverloadReceipt {
  violationType: string;
  verifyMs: number;
  payloadKg: number;
  driveTandemKg: number;
  driveLimitKg: number;
  steerKg: number;
  trailerTandemKg: number;
  gvwKg: number;
  combinedXMm: number;
  offendingCount: number;
}

export interface StandardsCitations {
  '49 CFR 177.848'?: string;
  '49 CFR 177.841'?: string;
  '23 USC 127'?: string;
  'EPA diesel'?: string;
  'GLEC methodology'?: string;
  'Caltrans Donner 3-6%'?: string;
  'CDOT Eisenhower west descent'?: string;
  '49 CFR 393.102': string;
  '23 CFR 658.17': string;
  '295/75R22.5 G cold pressure'?: string;
  'ASTM D4169-16 medium truck PSD'?: string;
  'EN 12195-1:2010': string;
  'ISO 668:2020': string;
  'ISO 1496-2:2018': string;
  scope: string;
}

export interface ReferenceFreightRates {
  reference_only: boolean;
  unit: string;
  live: boolean;
  basis: string;
  sources: Record<string, string>;
  ranges: Record<string, [number, number]>;
}

export interface RawBoxSpec {
  id: string;
  size: [number, number, number];
  kg: number;
  rotations: number;
  max_load_kg: number;
  item_class: string;
  stop_seq?: number;
  material?: FrictionMaterial | string;
  lashing_capacity_daN?: number;
  hazmat_class?: HazmatClass | string;
}

export interface RawPlacement {
  id: string;
  pos: [number, number, number];
  size: [number, number, number];
}

export interface RawManifest {
  name: string;
  scenario_id?: string;
  container: [number, number, number];
  boxes: RawBoxSpec[];
  seed: string;
  block_hash?: string | null;
  epoch?: number;
  road_securement?: boolean;
  vehicle_profile?: string | boolean;
  suspension?: SuspensionType;
  cab_type?: CabType;
  grade_profile?: GradeProfileId | string;
  max_payload_kg?: number;
  equipment_preset?: EquipmentPresetId;
  container_tare_kg?: number;
  trailer_axle_x_mm?: number;
  trailer_rear_mm?: number;
  is_reefer?: boolean;
  reefer_max_load_height_mm?: number;
  lashing_capacity_daN?: number;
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
  payload_kg?: number;
  max_payload_kg?: number;
  utilization?: number;
  volume_mm3?: number;
  cog_mm?: [number, number, number];
  offset_pct?: [number, number];
  stranded?: string[];
  road_securement?: RoadSecurementReport;
  axle_check?: string;
  axle_weights_verified?: boolean;
  vehicle_dynamics?: VehicleDynamicsReport;
  direction?: BlockingDirection;
  lashing_daN?: number;
  grade_profile?: string;
  slip_margin_daN?: number;
  min_gap_mm?: number;
  horizontal_gap_squared_mm2?: number;
  top_mm?: number;
  limit_mm?: number;
  obstruction?: 'rear' | 'above';
  policy?: string;
  federal_symbol?: string;
  project_symbol?: string;
}

export interface ContainerSpec {
  id: string;
  name: string;
  lengthMm: number; // Three.js X axis (Python X: 0 = front bulkhead, L = rear doors)
  widthMm: number; // Three.js Z axis (Python Y: 0 = far wall, W = near wall)
  heightMm: number; // Three.js Y axis (Python Z: 0 = floor, H = ceiling)
  maxPayloadKg: number;
  tareKg?: number;
  trailerRearMm?: number;
  reeferMaxLoadHeightMm: number | null;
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
  /** Multi-stop LIFO delivery sequence (1 = unloaded first at rear doors +x) */
  stopSeq: number;
  /** Surface friction pair for FMCSA 49 CFR 393.102 / EN 12195-1 */
  material: string;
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

export interface RoadViolation {
  kind: 'road_tipping' | 'road_sliding';
  boxId: string;
  direction?: BlockingDirection;
  lashingDaN?: number;
}

export interface ReeferViolation {
  boxId: string;
  topMm: number;
  limitMm: number;
}

export interface LifoViolation {
  earlierBoxId: string;
  laterBoxId: string;
  obstruction: 'rear' | 'above';
}

export interface HazmatViolation {
  kind:
    | 'invalid_hazmat_class'
    | 'hazmat_segregation_prohibited'
    | 'hazmat_separation_violation';
  boxIds: string[];
  minGapMm?: number;
  horizontalGapSquaredMm2?: number;
  policy?: string;
  federalSymbol?: string;
  projectSymbol?: string;
}

export interface SupportEdge {
  upperId: string;
  lowerId: string; // 'FLOOR' if resting on container floor
  contactAreaRatio: number;
  transferredKg: number;
}

export type InvariantKey =
  | 'bounds'
  | 'overlap'
  | 'support'
  | 'crush'
  | 'cog'
  | 'uniqueness'
  | 'road_securement'
  | 'reefer_airflow'
  | 'lifo_sequence'
  | 'hazmat_segregation';

export interface InvariantStatus {
  key: InvariantKey;
  label: string;
  standardTag: string;
  naLabel?: string;
  passed: boolean;
  applicable: boolean;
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
  maxPayloadKg: number;
  cogMm: { x: number; y: number; z: number };
  offsetPct: [number, number];
  cogInSafeZone: boolean;
  invariants: InvariantStatus[];
  overlaps: OverlapViolation[];
  floating: SupportViolation[];
  crushes: CrushViolation[];
  roadViolation: RoadViolation | null;
  reeferViolation: ReeferViolation | null;
  lifoViolation: LifoViolation | null;
  hazmatViolation: HazmatViolation | null;
  roadSecurement: RoadSecurementReport;
  boundsViolationIds: string[];
  cloneOfUid: string | null;
  offendingBoxIds: string[];
  supportEdges: SupportEdge[];
  loadAboveKg: Record<string, number>;
  supportRatioByBox: Record<string, number>;
  vehicleDynamics: VehicleDynamicsReport | null;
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
  loadingSequence: LoadingStep[];
  totalLashingDaN: number;
  vehicleDynamics: VehicleDynamicsReport | null;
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
  direction?: BlockingDirection | null;
  topMm?: number | null;
  limitMm?: number | null;
  obstruction?: 'rear' | 'above' | null;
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
  relativeShiftMm?: number;
  wallCount?: number;
  guaranteeScope?: string;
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
  attacks: Partial<Record<AttackId, CheaterAttackSubmission>>;
  attackOrder: AttackId[];
  localUids: string[];
  yumaWeights: number[];
  weightsPlan: WeightsPlan;
  sybilInvariance: SybilInvarianceReport | null;
  cruiseComparison: CruiseComparison | null;
  vehicleDynamics: VehicleDynamicsReport | null;
  carbon: CarbonSavingsReport | null;
  gradeProfiles: Record<GradeProfileId, GradeComparisonEntry> | null;
  laws10Status: Record<string, string> | null;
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

export interface OnchainLiveProof {
  netuid: number;
  network: string;
  finalized_block: number;
  extrinsic_hashes: string[];
  uid_count: number;
  epochs_finalized: number;
  verified_at_utc?: string | null;
}

export interface PackTensorEpochDataset {
  schemaVersion: number;
  units: string;
  mode: string;
  syntheticCargo: boolean;
  onchainLive: OnchainLiveProof | null;
  laws9: string[];
  laws10: string[];
  hazmatPolicy?: HazmatPolicyMeta | null;
  standardsCitations: StandardsCitations;
  referenceFreightRates: ReferenceFreightRates;
  chain: ChainSnapshot;
  benchmark: BenchmarkStats;
  realBenchmarks: RealBenchmarksReport | null;
  standaloneAxleOverload: StandaloneAxleOverloadReceipt | null;
  standaloneHazmatSegregation: StandaloneHazmatReceipt | null;
  scenarios: Record<ScenarioId, PackingScenario>;
}
