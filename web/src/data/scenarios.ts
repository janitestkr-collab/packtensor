import rawEpochsJson from './epochs.json';
import {
  AttackId,
  CargoClass,
  CheaterAttackSubmission,
  ContainerSpec,
  MinerId,
  MinerSubmission,
  PackingScenario,
  PackTensorEpochDataset,
  PlacedBox,
  RawBoxSpec,
  RawManifest,
  RawPlacement,
  ScenarioId,
  SybilInvarianceReport,
} from './schema';

interface RawMinerResult {
  valid: boolean;
  score: number;
  utilization: number;
  volume_mm3: number;
  cog_mm: [number, number, number];
  offset_pct: [number, number];
  load_kg: Record<string, number>;
  support_pct: Record<string, number>;
  stranded: string[];
  layout_hash: string;
  verify_ms: number;
  layout: RawPlacement[];
  commit: string;
  nonce: string;
  trucks: number;
  second_truck: RawPlacement[];
  fill_pct: number;
  solve_ms: number;
}

interface RawAttackResult {
  valid: boolean;
  score: number;
  violation_type: string;
  offending_box_ids: string[];
  overlap_cm3: number | null;
  support_pct: number | null;
  crush_ratio: number | null;
  load_kg?: number;
  max_load_kg?: number;
  first_uid?: string;
  layout_hash?: string;
  verify_ms: number;
  layout: RawPlacement[];
  commit: string;
  nonce: string;
}

interface RawSybilInvariance {
  cluster_sizes: number[];
  normalized_cluster_rewards: number[];
  max_shift_mm: number;
  tolerance: number;
  passed: boolean;
}

interface RawEpoch {
  manifest: RawManifest;
  miners: Record<'A' | 'B' | 'C', RawMinerResult>;
  attacks: Record<AttackId, RawAttackResult>;
  local_uids: string[];
  yuma: number[];
  weights_plan: {
    commit_reveal_version: number;
    uids: number[];
    weights: number[];
    version_key: number;
    encrypted: boolean;
    broadcast: boolean;
  };
}

interface RawEpochsExport {
  schema_version: number;
  units: string;
  chain: {
    source: string;
    block_hash: string | null;
    seed_hash: string | null;
    endpoint: string;
  };
  benchmark: {
    n: number;
    median_ms: number;
    p95_ms: number;
    max_ms: number;
    samples_ms: number[];
  };
  synthetic_cargo: boolean;
  mode: string;
  epochs: RawEpoch[];
  sybil_invariance?: RawSybilInvariance[];
}

const KNOWN_SEED_BLOCK_HASH =
  '0x4c2e9b523a8acc7e256c57bb9ff90ef73dfe9e2e98bc30b9fb8d579e5bee8360';
const KNOWN_SEED_BLOCK_HEIGHT = 8655811;

const RAW_DATA = rawEpochsJson as unknown as RawEpochsExport;

const SCENARIO_META: Array<{
  id: ScenarioId;
  shortLabel: string;
  containerId: string;
  containerName: string;
}> = [
  {
    id: 'freight_40ft',
    shortLabel: '40ft Freight',
    containerId: 'iso-40hc',
    containerName: 'ISO 40ft High-Cube',
  },
  {
    id: 'ecommerce_mixed',
    shortLabel: 'Mixed E-Commerce',
    containerId: 'box-24ft',
    containerName: '24ft Mixed-Parcel Box',
  },
  {
    id: 'cold_chain',
    shortLabel: 'Insulated Pharma',
    containerId: 'reefer-32ft',
    containerName: '32ft Insulated Container',
  },
];

function classifyCargo(box: RawBoxSpec, epochIdx: number): CargoClass {
  if (box.item_class === 'insulated') {
    return box.max_load_kg <= 25 ? 'fragile' : 'cold';
  }
  if (box.item_class === 'carton' || box.max_load_kg <= 25) {
    return 'fragile';
  }
  const heavyThreshold = epochIdx === 0 ? 490 : 265;
  return box.kg >= heavyThreshold ? 'heavy' : 'standard';
}

function describeItemClass(itemClass: string): string {
  if (itemClass === 'insulated') return 'insulated unit';
  if (itemClass === 'carton') return 'fragile carton';
  if (itemClass === 'crate') return 'crate';
  return itemClass;
}

function buildBoxLabel(box: RawBoxSpec, cargoClass: CargoClass): string {
  if (box.item_class === 'insulated') {
    return box.max_load_kg <= 25
      ? 'Fragile Insulated Unit'
      : 'Insulated Base Unit';
  }
  if (box.item_class === 'carton') {
    return 'Fragile Upright Carton';
  }
  return cargoClass === 'heavy'
    ? 'Heavy Load-Bearing Crate'
    : 'Standard Manifest Crate';
}

/**
 * Convert Python Z-up placement [X=length, Y=width, Z=height]
 * into Three.js Y-up PlacedBox { x=length, y=height, z=width } for 3D rendering.
 * Note: Physics verification always runs on the raw manifest + raw layout directly.
 */
function convertPlacements(
  layout: RawPlacement[],
  secondTruck: RawPlacement[],
  boxById: Map<string, RawBoxSpec>,
  container: ContainerSpec,
  epochIdx: number,
): PlacedBox[] {
  const result: PlacedBox[] = [];

  for (const p of layout) {
    const spec = boxById.get(p.id);
    if (!spec) continue;
    const cargoClass = classifyCargo(spec, epochIdx);
    result.push({
      id: p.id,
      sku: `${spec.item_class.toUpperCase()}-${p.id}`,
      label: buildBoxLabel(spec, cargoClass),
      itemClass: spec.item_class,
      cargoClass,
      x: p.pos[0],
      y: p.pos[2],
      z: p.pos[1],
      lx: p.size[0],
      ly: p.size[2],
      lz: p.size[1],
      weightKg: spec.kg,
      maxLoadKg: spec.max_load_kg,
      rotations: spec.rotations,
      uprightOnly: spec.rotations <= 2,
      stranded: false,
    });
  }

  // Stack stranded units on LOADING DOCK · BAY 04 while preserving original Truck 2 coordinates
  if (secondTruck.length > 0) {
    const minX = Math.min(...secondTruck.map((p) => p.pos[0]));
    const dockStartX = container.lengthMm + 920;
    const shiftX = dockStartX - minX;

    for (const p of secondTruck) {
      const spec = boxById.get(p.id);
      if (!spec) continue;
      const cargoClass = classifyCargo(spec, epochIdx);
      result.push({
        id: p.id,
        sku: `${spec.item_class.toUpperCase()}-${p.id}`,
        label: buildBoxLabel(spec, cargoClass),
        itemClass: spec.item_class,
        cargoClass,
        x: p.pos[0] + shiftX,
        y: p.pos[2],
        z: p.pos[1],
        lx: p.size[0],
        ly: p.size[2],
        lz: p.size[1],
        weightKg: spec.kg,
        maxLoadKg: spec.max_load_kg,
        rotations: spec.rotations,
        uprightOnly: spec.rotations <= 2,
        stranded: true,
        truck2PosMm: [p.pos[0], p.pos[1], p.pos[2]],
      });
    }
  }

  return result;
}

function buildScenario(
  raw: RawEpoch,
  epochIdx: number,
  rawSybil?: RawSybilInvariance,
): PackingScenario {
  const meta = SCENARIO_META[epochIdx];
  const [L, W, H] = raw.manifest.container;
  const container: ContainerSpec = {
    id: meta.containerId,
    name: meta.containerName,
    lengthMm: L,
    widthMm: W,
    heightMm: H,
    // Exact Python verifier CoG envelope (L: 40–60%, W: 35–65%)
    safeCogBox: {
      xMinRatio: 0.4,
      xMaxRatio: 0.6,
      zMinRatio: 0.35,
      zMaxRatio: 0.65,
    },
  };

  const boxById = new Map<string, RawBoxSpec>(
    raw.manifest.boxes.map((b) => [b.id, b]),
  );

  const buildMiner = (
    id: MinerId,
    key: 'A' | 'B' | 'C',
    uid: number,
    name: string,
    algorithm: string,
    yumaIndex: number,
    badge?: 'WINNER' | 'BASELINE',
  ): MinerSubmission => {
    const m = raw.miners[key];
    return {
      id,
      localUid: key,
      uid,
      name,
      algorithm,
      claimedFillRatio: m.utilization,
      ssotFillRatio: m.utilization,
      ssotScore: m.score,
      yumaWeight: raw.yuma[yumaIndex] ?? 0,
      ssotVerifyMs: m.verify_ms,
      solveTimeMs: Number(m.solve_ms.toFixed(1)),
      ssotTrucks: m.trucks,
      layoutHash: m.layout_hash,
      commitHash: m.commit,
      nonce: m.nonce,
      badge,
      rawLayout: m.layout,
      placements: convertPlacements(
        m.layout,
        m.second_truck,
        boxById,
        container,
        epochIdx,
      ),
    };
  };

  const winnerFill = raw.miners.C.utilization;

  const buildAttack = (
    id: AttackId,
    label: string,
    shortLabel: string,
  ): CheaterAttackSubmission => {
    const a = raw.attacks[id];
    const targetSpec = a.offending_box_ids[0]
      ? boxById.get(a.offending_box_ids[0])
      : undefined;
    const itemDesc = describeItemClass(targetSpec?.item_class ?? 'unit');

    let summary = 'Rejected by 6-invariant verifier';
    if (id === 'overlap' && a.overlap_cm3 != null) {
      summary = `1 mm AABB collision (${a.overlap_cm3.toLocaleString()} cm³) on ${a.offending_box_ids.join(' & ')}`;
    } else if (id === 'floating_gravity') {
      summary = `+1 mm air gap (${a.support_pct ?? 0}% gravity support) on ${a.offending_box_ids.join(', ')}`;
    } else if (id === 'crush_fragile' && a.load_kg != null && a.max_load_kg != null) {
      const ratioStr =
        a.crush_ratio == null ? 'N/A (0 kg max)' : `${a.crush_ratio.toFixed(2)}× limit`;
      summary = `${a.load_kg} kg on ${a.max_load_kg} kg ${itemDesc} (${ratioStr})`;
    } else if (id === 'clone_replay') {
      summary = `Duplicate SHA-256 layout hash of Miner ${a.first_uid ?? 'C'} (0 reward)`;
    }

    return {
      id,
      commitKey: id,
      label,
      shortLabel,
      violationType: a.violation_type,
      summary,
      offendingBoxIds: a.offending_box_ids,
      overlapCm3: a.overlap_cm3,
      supportPct: a.support_pct,
      crushRatio: a.crush_ratio,
      loadKg: a.load_kg ?? null,
      maxLoadKg: a.max_load_kg ?? null,
      firstUid: a.first_uid ?? null,
      layoutHash: a.layout_hash ?? null,
      commitHash: a.commit,
      nonce: a.nonce,
      ssotVerifyMs: a.verify_ms,
      claimedFillRatio: winnerFill,
      rawLayout: a.layout,
      placements: convertPlacements(
        a.layout,
        [],
        boxById,
        container,
        epochIdx,
      ),
    };
  };

  const attacks: Record<AttackId, CheaterAttackSubmission> = {
    crush_fragile: buildAttack('crush_fragile', 'Fragile Crush Overload', 'Crush'),
    overlap: buildAttack('overlap', '1 mm AABB Overlap', 'Overlap 1mm'),
    floating_gravity: buildAttack('floating_gravity', '+1 mm Floating Gravity', 'Float 0%'),
    clone_replay: buildAttack('clone_replay', 'SHA-256 Clone Replay', 'Clone Hash'),
  };

  const defaultAttack = attacks.crush_fragile;

  const cheaterMiner: MinerSubmission = {
    id: 'cheater',
    localUid: 'D',
    uid: 3,
    name: 'Adversarial Cheater',
    algorithm: '4 Local Invalid Cases (Overlap / Float / Crush / Clone)',
    claimedFillRatio: winnerFill,
    ssotFillRatio: 0,
    ssotScore: 0,
    yumaWeight: raw.yuma[3] ?? 0,
    ssotVerifyMs: defaultAttack.ssotVerifyMs,
    solveTimeMs: 0.4,
    ssotTrucks: 0,
    layoutHash: attacks.clone_replay.layoutHash ?? raw.miners.C.layout_hash,
    commitHash: defaultAttack.commitHash,
    nonce: defaultAttack.nonce,
    badge: 'SLASHED',
    cheatSummary: '4 local cases rejected · Overlap · Float · Crush · Clone',
    rawLayout: defaultAttack.rawLayout,
    placements: defaultAttack.placements,
  };

  const miners: Record<MinerId, MinerSubmission> = {
    baseline_ffd: buildMiner(
      'baseline_ffd',
      'A',
      0,
      'Baseline FFD',
      'First-Fit Decreasing Baseline',
      0,
      'BASELINE',
    ),
    sa_ep: buildMiner(
      'sa_ep',
      'B',
      1,
      'SA + Extreme Points',
      'Simulated Annealing + Extreme Points',
      1,
    ),
    beam_lns: buildMiner(
      'beam_lns',
      'C',
      2,
      'Beam + LNS',
      'Beam Search + Large Neighborhood Search',
      2,
      'WINNER',
    ),
    cheater: cheaterMiner,
  };

  const sybilInvariance: SybilInvarianceReport | null = rawSybil
    ? {
        clusterSizes: rawSybil.cluster_sizes,
        normalizedClusterRewards: rawSybil.normalized_cluster_rewards,
        maxShiftMm: rawSybil.max_shift_mm,
        tolerance: rawSybil.tolerance,
        passed: rawSybil.passed,
      }
    : null;

  return {
    id: meta.id,
    epochIndex: raw.manifest.epoch,
    label: raw.manifest.name,
    shortLabel: meta.shortLabel,
    manifestTag: `SYNTHETIC MANIFEST · ${raw.manifest.boxes.length} UNITS`,
    manifestCount: raw.manifest.boxes.length,
    seed: String(raw.manifest.seed),
    blockHash: raw.manifest.block_hash ?? null,
    manifest: raw.manifest,
    container,
    miners,
    attacks,
    localUids: raw.local_uids,
    yumaWeights: raw.yuma,
    weightsPlan: {
      commitRevealVersion: raw.weights_plan.commit_reveal_version,
      uids: raw.weights_plan.uids,
      weights: raw.weights_plan.weights,
      versionKey: raw.weights_plan.version_key,
      encrypted: raw.weights_plan.encrypted,
      broadcast: raw.weights_plan.broadcast,
    },
    sybilInvariance,
  };
}

export const SCENARIO_ORDER: ScenarioId[] = [
  'freight_40ft',
  'ecommerce_mixed',
  'cold_chain',
];

export const MINER_ORDER: MinerId[] = [
  'baseline_ffd',
  'sa_ep',
  'beam_lns',
  'cheater',
];

export const ATTACK_ORDER: AttackId[] = [
  'crush_fragile',
  'overlap',
  'floating_gravity',
  'clone_replay',
];

const chainBlockHash = RAW_DATA.chain.block_hash ?? null;

export const DEFAULT_DATASET: PackTensorEpochDataset = {
  schemaVersion: RAW_DATA.schema_version,
  units: RAW_DATA.units,
  mode: RAW_DATA.mode,
  syntheticCargo: RAW_DATA.synthetic_cargo,
  chain: {
    source: RAW_DATA.chain.source,
    blockHash: chainBlockHash,
    seedHash: RAW_DATA.chain.seed_hash ?? null,
    endpoint: RAW_DATA.chain.endpoint,
    seedBlockHeight:
      chainBlockHash === KNOWN_SEED_BLOCK_HASH ? KNOWN_SEED_BLOCK_HEIGHT : null,
  },
  benchmark: {
    n: RAW_DATA.benchmark.n,
    medianMs: Number(RAW_DATA.benchmark.median_ms.toFixed(2)),
    p95Ms: Number(RAW_DATA.benchmark.p95_ms.toFixed(2)),
    maxMs: Number(RAW_DATA.benchmark.max_ms.toFixed(2)),
  },
  scenarios: {
    freight_40ft: buildScenario(RAW_DATA.epochs[0], 0, RAW_DATA.sybil_invariance?.[0]),
    ecommerce_mixed: buildScenario(RAW_DATA.epochs[1], 1, RAW_DATA.sybil_invariance?.[1]),
    cold_chain: buildScenario(RAW_DATA.epochs[2], 2, RAW_DATA.sybil_invariance?.[2]),
  },
};
