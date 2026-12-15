import type {
  BlockingFlags,
  ContainerSpec,
  EquipmentPresetId,
  LoadingStep,
  RawBoxSpec,
  RawManifest,
  RawPlacement,
  VerificationResult,
} from '../data/schema';

export type ContainerPresetId = EquipmentPresetId;

export interface ContainerPresetSpec {
  id: ContainerPresetId;
  shortLabel: string;
  name: string;
  lengthMm: number;
  widthMm: number;
  heightMm: number;
  maxPayloadKg: number;
  tareKg: number;
  reeferMaxLoadHeightMm: number | null;
  /** Rear trailer tandem center measured from container front bulkhead (mm). */
  trailerRearMm: number;
}

export const CONTAINER_PRESET_ORDER: ContainerPresetId[] = [
  '20ft_std',
  '40ft_std',
  '40ft_hc',
  '40ft_reefer',
  '53ft_van',
];

export const CONTAINER_PRESETS: Record<ContainerPresetId, ContainerPresetSpec> = {
  '20ft_std': {
    id: '20ft_std',
    shortLabel: '20ft Std',
    name: 'ISO 20ft Standard',
    lengthMm: 5898,
    widthMm: 2352,
    heightMm: 2393,
    maxPayloadKg: 28200,
    tareKg: 2200,
    reeferMaxLoadHeightMm: null,
    trailerRearMm: 4750,
  },
  '40ft_std': {
    id: '40ft_std',
    shortLabel: '40ft Std',
    name: 'ISO 40ft Standard',
    lengthMm: 12032,
    widthMm: 2352,
    heightMm: 2393,
    maxPayloadKg: 26700,
    tareKg: 3750,
    reeferMaxLoadHeightMm: null,
    trailerRearMm: 10668,
  },
  '40ft_hc': {
    id: '40ft_hc',
    shortLabel: '40ft HC',
    name: 'ISO 40ft High-Cube',
    lengthMm: 12032,
    widthMm: 2352,
    heightMm: 2698,
    maxPayloadKg: 26480,
    tareKg: 3900,
    reeferMaxLoadHeightMm: null,
    trailerRearMm: 10668,
  },
  '40ft_reefer': {
    id: '40ft_reefer',
    shortLabel: '40ft Reefer',
    name: 'ISO 40ft Insulated Reefer',
    lengthMm: 11583,
    widthMm: 2286,
    heightMm: 2544,
    maxPayloadKg: 26480,
    tareKg: 4500,
    reeferMaxLoadHeightMm: 2420,
    trailerRearMm: 10200,
  },
  '53ft_van': {
    id: '53ft_van',
    shortLabel: '53ft Van',
    name: 'US 53ft Dry Van',
    lengthMm: 16002,
    widthMm: 2500,
    heightMm: 2743,
    maxPayloadKg: 20412,
    tareKg: 6800,
    reeferMaxLoadHeightMm: null,
    trailerRearMm: 13250,
  },
};

export function detectContainerPresetId(container: ContainerSpec): ContainerPresetId {
  if (container.reeferMaxLoadHeightMm !== null || container.lengthMm === 11583) {
    return '40ft_reefer';
  }
  if (container.lengthMm <= 6500) return '20ft_std';
  if (container.lengthMm >= 15000) return '53ft_van';
  if (container.heightMm <= 2450) return '40ft_std';
  return '40ft_hc';
}

export function buildContainerSpecFromPreset(presetId: ContainerPresetId): ContainerSpec {
  const p = CONTAINER_PRESETS[presetId];
  return {
    id: `iso-preset-${p.id}`,
    name: p.name,
    lengthMm: p.lengthMm,
    widthMm: p.widthMm,
    heightMm: p.heightMm,
    maxPayloadKg: p.maxPayloadKg,
    tareKg: p.tareKg,
    trailerRearMm: p.trailerRearMm,
    reeferMaxLoadHeightMm: p.reeferMaxLoadHeightMm,
    safeCogBox: {
      xMinRatio: 0.4,
      xMaxRatio: 0.6,
      zMinRatio: 0.35,
      zMaxRatio: 0.65,
    },
  };
}

export function applyContainerPresetToManifest(
  baseManifest: RawManifest,
  presetId: ContainerPresetId,
): RawManifest {
  const p = CONTAINER_PRESETS[presetId];
  const isReefer = p.reeferMaxLoadHeightMm !== null;
  const next: RawManifest = {
    ...baseManifest,
    equipment_preset: presetId,
    container: [p.lengthMm, p.widthMm, p.heightMm],
    max_payload_kg: p.maxPayloadKg,
    container_tare_kg: p.tareKg,
    trailer_axle_x_mm: p.trailerRearMm,
    trailer_rear_mm: p.trailerRearMm,
    is_reefer: isReefer,
    vehicle_profile: baseManifest.vehicle_profile || 'class8_40ft',
  };
  if (p.reeferMaxLoadHeightMm !== null) {
    next.reefer_max_load_height_mm = p.reeferMaxLoadHeightMm;
  } else {
    delete next.reefer_max_load_height_mm;
  }
  return next;
}

const DEFAULT_OPEN_BLOCKING: BlockingFlags = {
  '-x': false,
  '+x': false,
  '-y': false,
  '+y': false,
};

/**
 * Generates a deterministic topological Forklift Loading Sequence from any live
 * (hand-edited, resized, or sandbox) 3D layout so ERP / Plan table & CSV/JSON exports
 * stay 100% synchronized with current 3D crate positions.
 */
export function buildLoadingSequenceFromLayout(
  manifest: RawManifest,
  rawLayout: RawPlacement[],
  verification: VerificationResult,
): LoadingStep[] {
  const boxById = new Map<string, RawBoxSpec>(manifest.boxes.map((b) => [b.id, b]));
  const sorted = [...rawLayout].sort((a, b) => {
    const stopA = boxById.get(a.id)?.stop_seq ?? 1;
    const stopB = boxById.get(b.id)?.stop_seq ?? 1;
    if (stopB !== stopA) return stopB - stopA;
    if (a.pos[0] !== b.pos[0]) return a.pos[0] - b.pos[0];
    if (a.pos[2] !== b.pos[2]) return a.pos[2] - b.pos[2];
    if (a.pos[1] !== b.pos[1]) return a.pos[1] - b.pos[1];
    return a.id.localeCompare(b.id);
  });

  let cumulativeKg = 0;
  return sorted.map((p, idx) => {
    const spec = boxById.get(p.id);
    const kg = spec?.kg ?? 0;
    cumulativeKg += kg;
    const unit = verification.roadSecurement.units[p.id];
    const blocking: BlockingFlags = unit?.blocking
      ? { ...unit.blocking }
      : { ...DEFAULT_OPEN_BLOCKING };
    return {
      step: idx + 1,
      box_id: p.id,
      stop_seq: spec?.stop_seq ?? 1,
      pos_mm: [p.pos[0], p.pos[1], p.pos[2]],
      size_mm: [p.size[0], p.size[1], p.size[2]],
      cumulative_kg: cumulativeKg,
      blocking_flags: blocking,
      blocking,
      lashing_daN: unit?.lashing_daN ?? 0,
    };
  });
}
