import type {
  CargoClass,
  ContainerSpec,
  HazmatClass,
  PlacedBox,
  RawBoxSpec,
  RawManifest,
  RawPlacement,
  VehicleDynamicsReport,
  VerificationResult,
} from '../data/schema';
import {
  CONTAINER_PRESETS,
  type ContainerPresetId,
} from './containerPresets.ts';
import type { ParsedErpManifest } from './erp';
import { verifyPacking, verifyRawLayout } from './verifier.ts';
import { evaluateDriveCycle } from './vehicleDynamics.ts';

export interface SandboxPackOutput {
  name: string;
  equipmentLabel: string;
  container: ContainerSpec;
  manifest: RawManifest;
  rawLayout: RawPlacement[];
  placements: PlacedBox[];
  verification: VerificationResult;
  vehicleDynamics: VehicleDynamicsReport | null;
  solveMs: number;
}

const VALID_HAZMAT_LIST: HazmatClass[] = [
  'NONE',
  '3',
  '5.1',
  'FOOD_PHARMA',
  '2.1',
  '8',
  '6.1_PG1_ZA',
];

export const SANDBOX_HAZMAT_OPTIONS: Array<{ value: HazmatClass; label: string }> = [
  { value: 'NONE', label: 'None' },
  { value: '3', label: 'Class 3 (Flammable)' },
  { value: '5.1', label: 'Class 5.1 (Oxidizer)' },
  { value: 'FOOD_PHARMA', label: 'Food / Pharma' },
  { value: '2.1', label: 'Class 2.1 (Flam. Gas)' },
  { value: '8', label: 'Class 8 (Corrosive)' },
  { value: '6.1_PG1_ZA', label: 'Class 6.1 (Poison)' },
];

export function normalizeHazmatClass(val?: string): HazmatClass {
  if (val && VALID_HAZMAT_LIST.includes(val as HazmatClass)) {
    return val as HazmatClass;
  }
  return 'NONE';
}

function classifySandboxCargo(box: RawBoxSpec, coldChain: boolean): CargoClass {
  const hz = normalizeHazmatClass(box.hazmat_class);
  if (hz === 'FOOD_PHARMA' || coldChain || box.item_class === 'insulated' || box.item_class === 'PLT') {
    return box.max_load_kg <= 25 && !coldChain && box.item_class !== 'PLT' ? 'fragile' : 'cold';
  }
  if (box.item_class === 'fragile' || box.item_class === 'carton' || box.max_load_kg <= 25) {
    return 'fragile';
  }
  return box.kg >= 300 ? 'heavy' : 'standard';
}

function buildSandboxLabel(box: RawBoxSpec, cargoClass: CargoClass): string {
  const hz = normalizeHazmatClass(box.hazmat_class);
  if (hz !== 'NONE') {
    const labelMap: Record<HazmatClass, string> = {
      NONE: 'Manifest Unit',
      '3': 'Class 3 Flammable Cargo',
      '5.1': 'Class 5.1 Oxidizer Cargo',
      FOOD_PHARMA: 'Food / Pharma Cargo',
      '2.1': 'Class 2.1 Flammable Gas',
      '8': 'Class 8 Corrosive Cargo',
      '6.1_PG1_ZA': 'Class 6.1 Poison Cargo',
    };
    return labelMap[hz];
  }
  if (cargoClass === 'cold') return 'Insulated Pallet Unit';
  if (cargoClass === 'fragile') return 'Fragile Cargo Unit';
  return cargoClass === 'heavy' ? 'Heavy Load-Bearing Pallet' : 'Standard Manifest Unit';
}

interface PlacedItem {
  spec: RawBoxSpec;
  x: number;
  y: number;
  z: number;
  dx: number;
  dy: number;
  dz: number;
}

function overlaps3D(
  ax: number,
  ay: number,
  az: number,
  adx: number,
  ady: number,
  adz: number,
  b: PlacedItem,
): boolean {
  return (
    ax < b.x + b.dx &&
    ax + adx > b.x &&
    ay < b.y + b.dy &&
    ay + ady > b.y &&
    az < b.z + b.dz &&
    az + adz > b.z
  );
}

function getOrientations(box: RawBoxSpec): Array<[number, number, number]> {
  const [a, b, c] = box.size;
  const out: Array<[number, number, number]> = [[a, b, c]];
  if (a !== b) out.push([b, a, c]);
  if (box.rotations === 6) {
    const extras: Array<[number, number, number]> = [
      [a, c, b],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ];
    for (const e of extras) {
      if (!out.some((o) => o[0] === e[0] && o[1] === e[1] && o[2] === e[2])) {
        out.push(e);
      }
    }
  }
  return out;
}

/**
 * Deterministic in-browser 3D shelf + extreme-point packer.
 * Preserves multi-stop LIFO order (higher stop_seq deeper toward front bulkhead -x),
 * reefer Red Load Line, >=75% base support, crush limits, and centers mass CoG
 * into the FHWA safe axle balance envelope (L 40-60%, W 35-65%).
 */
export function packSandboxManifest(
  parsed: ParsedErpManifest,
  editedBoxes: RawBoxSpec[],
  presetOverrideId?: ContainerPresetId,
): SandboxPackOutput {
  const t0 = performance.now();
  const preset = presetOverrideId ? CONTAINER_PRESETS[presetOverrideId] : null;
  const [L, W, H]: [number, number, number] = preset
    ? [preset.lengthMm, preset.widthMm, preset.heightMm]
    : parsed.container;
  const effMaxPayloadKg = preset ? preset.maxPayloadKg : parsed.maxPayloadKg;
  const effReeferMaxLoadHeightMm = preset
    ? preset.reeferMaxLoadHeightMm
    : parsed.reeferMaxLoadHeightMm;
  const effColdChain = preset ? preset.reeferMaxLoadHeightMm !== null : parsed.coldChain;
  const effEquipmentLabel = preset ? preset.name : parsed.equipmentLabel;
  const maxHeight = effReeferMaxLoadHeightMm ?? H;

  const cleanBoxes: RawBoxSpec[] = editedBoxes.map((b) => ({
    ...b,
    kg: Math.max(1, Math.round(b.kg)),
    max_load_kg: Math.max(0, Math.round(b.max_load_kg)),
    stop_seq: Math.max(1, Math.round(b.stop_seq ?? 1)),
    hazmat_class: normalizeHazmatClass(b.hazmat_class),
  }));

  const containerSpec: ContainerSpec = {
    id: preset ? `sandbox-${preset.id}` : effColdChain ? 'sandbox-40reefer' : 'sandbox-40hc',
    name: `${effEquipmentLabel} · Sandbox`,
    lengthMm: L,
    widthMm: W,
    heightMm: H,
    maxPayloadKg: effMaxPayloadKg,
    ...(preset ? { tareKg: preset.tareKg, trailerRearMm: preset.trailerRearMm } : {}),
    reeferMaxLoadHeightMm: effReeferMaxLoadHeightMm,
    safeCogBox: {
      xMinRatio: 0.4,
      xMaxRatio: 0.6,
      zMinRatio: 0.35,
      zMaxRatio: 0.65,
    },
  };

  const manifest: RawManifest = {
    name: `${parsed.name} (Live Sandbox)`,
    container: [L, W, H],
    boxes: cleanBoxes,
    seed: 'sandbox-deterministic-v1',
    block_hash: null,
    road_securement: true,
    vehicle_profile: 'class8_40ft',
    suspension: 'air_ride',
    cab_type: 'day_cab',
    grade_profile: 'flat_interstate',
    max_payload_kg: effMaxPayloadKg,
    ...(preset
      ? { container_tare_kg: preset.tareKg, trailer_rear_mm: preset.trailerRearMm }
      : {}),
    ...(effReeferMaxLoadHeightMm !== null
      ? { reefer_max_load_height_mm: effReeferMaxLoadHeightMm }
      : {}),
  };

  // Group by stop_seq descending so later deliveries sit deeper (-x) and earlier deliveries sit near rear doors (+x)
  const stopGroups = new Map<number, RawBoxSpec[]>();
  for (const b of cleanBoxes) {
    const seq = b.stop_seq ?? 1;
    const list = stopGroups.get(seq) ?? [];
    list.push(b);
    stopGroups.set(seq, list);
  }
  const orderedStops = Array.from(stopGroups.keys()).sort((a, b) => b - a);

  const placed: PlacedItem[] = [];
  const strandedSpecs: RawBoxSpec[] = [];
  const loadAboveMap = new Map<string, number>();

  let stopMinX = 0;

  for (const seq of orderedStops) {
    const group = stopGroups.get(seq)!;
    // Stronger load-bearing & heavier items first so fragile items naturally sit on top or beside
    group.sort((a, b) => {
      if (b.max_load_kg !== a.max_load_kg) return b.max_load_kg - a.max_load_kg;
      const areaA = a.size[0] * a.size[1];
      const areaB = b.size[0] * b.size[1];
      if (areaB !== areaA) return areaB - areaA;
      if (b.kg !== a.kg) return b.kg - a.kg;
      return a.id.localeCompare(b.id);
    });

    const groupPlaced: PlacedItem[] = [];

    for (const box of group) {
      const orientations = getOrientations(box);
      const candidates: Array<[number, number, number]> = [[stopMinX, 0, 0]];

      for (const p of groupPlaced) {
        candidates.push([p.x + p.dx, p.y, p.z]);
        candidates.push([p.x, p.y + p.dy, p.z]);
        candidates.push([p.x + p.dx, 0, 0]);
        candidates.push([stopMinX, p.y + p.dy, 0]);
        // Stacking candidate on top of same-stop box (preserves LIFO!)
        if (p.spec.max_load_kg >= box.kg && p.z + p.dz < maxHeight) {
          candidates.push([p.x, p.y, p.z + p.dz]);
        }
      }

      // Deduplicate and sort candidates: floor first, lower X first, centered Y
      const seenCand = new Set<string>();
      const uniqueCands: Array<[number, number, number]> = [];
      for (const c of candidates) {
        if (c[0] < stopMinX || c[0] >= L || c[1] < 0 || c[1] >= W || c[2] < 0 || c[2] >= maxHeight) {
          continue;
        }
        const key = `${c[0]},${c[1]},${c[2]}`;
        if (!seenCand.has(key)) {
          seenCand.add(key);
          uniqueCands.push(c);
        }
      }

      let best: { x: number; y: number; z: number; dx: number; dy: number; dz: number; score: number } | null =
        null;

      for (const [cx, cy, cz] of uniqueCands) {
        for (const [dx, dy, dz] of orientations) {
          if (cx + dx > L || cy + dy > W || cz + dz > maxHeight) continue;

          // Check 0-overlap against ALL placed items
          let collides = false;
          for (const other of placed) {
            if (overlaps3D(cx, cy, cz, dx, dy, dz, other)) {
              collides = true;
              break;
            }
          }
          if (collides) continue;

          // Check >=75% flush support and crush limit if elevated
          let validSupport = true;
          const supporters: Array<{ item: PlacedItem; area: number }> = [];
          if (cz > 0) {
            const baseArea = dx * dy;
            let supArea = 0;
            for (const other of placed) {
              if (other.z + other.dz !== cz) continue;
              const ox = Math.min(cx + dx, other.x + other.dx) - Math.max(cx, other.x);
              const oy = Math.min(cy + dy, other.y + other.dy) - Math.max(cy, other.y);
              if (ox > 0 && oy > 0) {
                const a = ox * oy;
                supArea += a;
                supporters.push({ item: other, area: a });
              }
            }
            if (supArea * 4 < baseArea * 3) {
              validSupport = false;
            } else {
              for (const s of supporters) {
                // Never bury an earlier stop under a later stop
                if ((s.item.spec.stop_seq ?? 1) < (box.stop_seq ?? 1)) {
                  validSupport = false;
                  break;
                }
                const added = (box.kg * s.area) / supArea;
                const prevLoad = loadAboveMap.get(s.item.spec.id) ?? 0;
                if (prevLoad + added > s.item.spec.max_load_kg) {
                  validSupport = false;
                  break;
                }
              }
            }
          }
          if (!validSupport) continue;

          // Check 49 CFR §177.848 O-separation preference (keep Food/Pharma & Class 3/5.1/8 spaced if feasible)
          let sepPenalty = 0;
          const hzA = normalizeHazmatClass(box.hazmat_class);
          if (hzA !== 'NONE') {
            for (const other of placed) {
              const hzB = normalizeHazmatClass(other.spec.hazmat_class);
              if (hzB === 'NONE' || hzA === hzB) continue;
              const gapX = Math.max(0, Math.max(cx - (other.x + other.dx), other.x - (cx + dx)));
              const gapY = Math.max(0, Math.max(cy - (other.y + other.dy), other.y - (cy + dy)));
              const horizGap = Math.hypot(gapX, gapY);
              const wantGap =
                hzA === 'FOOD_PHARMA' || hzB === 'FOOD_PHARMA' ? 1050 : 650;
              if (horizGap < wantGap) {
                sepPenalty += (wantGap - horizGap) * 4;
              }
            }
          }

          // Compactness score: lower x (tight toward stop wall), floor preferred for heavy, centered y,
          // and strong preference for non-tipping orientation (8 * dz <= 10 * dx, 5 * dz <= 10 * dy)
          const tipPenalty = (8 * dz > 10 * dx ? 1800 : 0) + (5 * dz > 10 * dy ? 1200 : 0);
          const centerYErr = Math.abs(cy + dy * 0.5 - W * 0.5);
          const score =
            (cx - stopMinX) * 2.2 +
            cz * 1.4 +
            centerYErr * 0.6 +
            sepPenalty +
            tipPenalty;

          if (!best || score < best.score) {
            best = { x: cx, y: cy, z: cz, dx, dy, dz, score };
          }
        }
      }

      if (best) {
        const item: PlacedItem = {
          spec: box,
          x: best.x,
          y: best.y,
          z: best.z,
          dx: best.dx,
          dy: best.dy,
          dz: best.dz,
        };
        placed.push(item);
        groupPlaced.push(item);
        if (best.z > 0) {
          let supTotal = 0;
          const sups: Array<{ id: string; area: number }> = [];
          for (const other of placed) {
            if (other === item || other.z + other.dz !== best.z) continue;
            const ox = Math.min(best.x + best.dx, other.x + other.dx) - Math.max(best.x, other.x);
            const oy = Math.min(best.y + best.dy, other.y + other.dy) - Math.max(best.y, other.y);
            if (ox > 0 && oy > 0) {
              const a = ox * oy;
              supTotal += a;
              sups.push({ id: other.spec.id, area: a });
            }
          }
          if (supTotal > 0) {
            for (const s of sups) {
              loadAboveMap.set(s.id, (loadAboveMap.get(s.id) ?? 0) + (box.kg * s.area) / supTotal);
            }
          }
        }
      } else {
        strandedSpecs.push(box);
      }
    }

    if (groupPlaced.length > 0) {
      stopMinX = Math.max(...groupPlaced.map((p) => p.x + p.dx));
    }
  }

  // Rigid-body shift & road-securement polish: center CoG into FHWA safe window (L 40-60%, W 35-65%)
  // and trim any isolated unblocked tipping outlier in compact containers (e.g. 20ft Std) to the staging dock.
  const tryBestShift = (items: PlacedItem[]): { sx: number; sy: number; rawRes: ReturnType<typeof verifyRawLayout> } => {
    let totalMass = 0;
    let sumX = 0;
    let sumY = 0;
    let minX = Infinity;
    let maxX = 0;
    let minY = Infinity;
    let maxY = 0;
    for (const p of items) {
      totalMass += p.spec.kg;
      sumX += p.spec.kg * (p.x + p.dx * 0.5);
      sumY += p.spec.kg * (p.y + p.dy * 0.5);
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x + p.dx);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y + p.dy);
    }
    const desiredShiftX = totalMass > 0 ? Math.round(L * 0.5 - sumX / totalMass) : 0;
    const desiredShiftY = totalMass > 0 ? Math.round(W * 0.5 - sumY / totalMass) : 0;
    const clampedShiftX = Math.max(-minX, Math.min(L - maxX, desiredShiftX));
    const clampedShiftY = Math.max(-minY, Math.min(W - maxY, desiredShiftY));

    const xCands = Array.from(new Set([clampedShiftX, 0, -minX]));
    const yCands = Array.from(new Set([clampedShiftY, 0, -minY, W - maxY]));

    let fallback = {
      sx: clampedShiftX,
      sy: clampedShiftY,
      rawRes: verifyRawLayout(
        manifest,
        items.map((p) => ({
          id: p.spec.id,
          pos: [p.x + clampedShiftX, p.y + clampedShiftY, p.z],
          size: [p.dx, p.dy, p.dz],
        })),
      ),
    };
    if (fallback.rawRes.valid) return fallback;

    for (const sx of xCands) {
      for (const sy of yCands) {
        if (sx === clampedShiftX && sy === clampedShiftY) continue;
        const candLayout: RawPlacement[] = items.map((p) => ({
          id: p.spec.id,
          pos: [p.x + sx, p.y + sy, p.z],
          size: [p.dx, p.dy, p.dz],
        }));
        const res = verifyRawLayout(manifest, candLayout);
        if (res.valid) {
          return { sx, sy, rawRes: res };
        }
      }
    }
    return fallback;
  };

  if (placed.length > 0) {
    let bestShift = tryBestShift(placed);
    // If compact container packing (e.g. 20ft Std) left an isolated unblocked tipping unit,
    // move that unit (and anything resting above it) to the staging dock while keeping Hazmat checks untouched.
    for (let trim = 0; trim < 6 && !bestShift.rawRes.valid && placed.length > 1; trim++) {
      const vt = bestShift.rawRes.violation_type;
      if (vt !== 'road_tipping' && vt !== 'road_sliding') break;
      const badId = bestShift.rawRes.offending_box_ids[0];
      if (!badId) break;
      const toRemove = new Set<string>([badId]);
      // Also remove any box resting above a removed box so support DAG stays intact
      let grew = true;
      while (grew) {
        grew = false;
        for (const p of placed) {
          if (toRemove.has(p.spec.id) || p.z === 0) continue;
          const restsOnRemoved = placed.some(
            (lo) =>
              toRemove.has(lo.spec.id) &&
              lo.z + lo.dz === p.z &&
              Math.min(p.x + p.dx, lo.x + lo.dx) > Math.max(p.x, lo.x) &&
              Math.min(p.y + p.dy, lo.y + lo.dy) > Math.max(p.y, lo.y),
          );
          if (restsOnRemoved) {
            toRemove.add(p.spec.id);
            grew = true;
          }
        }
      }
      if (toRemove.size >= placed.length) break;
      for (let i = placed.length - 1; i >= 0; i--) {
        if (toRemove.has(placed[i].spec.id)) {
          strandedSpecs.push(placed[i].spec);
          placed.splice(i, 1);
        }
      }
      bestShift = tryBestShift(placed);
    }

    for (const p of placed) {
      p.x += bestShift.sx;
      p.y += bestShift.sy;
    }
  }

  const rawLayout: RawPlacement[] = placed.map((p) => ({
    id: p.spec.id,
    pos: [p.x, p.y, p.z],
    size: [p.dx, p.dy, p.dz],
  }));

  // Convert to Three.js Y-up PlacedBox[] (plus stranded dock placement if any unit didn't fit)
  const placements: PlacedBox[] = placed.map((p) => {
    const cargoClass = classifySandboxCargo(p.spec, effColdChain);
    return {
      id: p.spec.id,
      sku: `${p.spec.item_class.toUpperCase()}-${p.spec.id}`,
      label: buildSandboxLabel(p.spec, cargoClass),
      itemClass: p.spec.item_class,
      cargoClass,
      x: p.x,
      y: p.z,
      z: p.y,
      lx: p.dx,
      ly: p.dz,
      lz: p.dy,
      weightKg: p.spec.kg,
      maxLoadKg: p.spec.max_load_kg,
      rotations: p.spec.rotations,
      uprightOnly: p.spec.rotations <= 2,
      stopSeq: p.spec.stop_seq ?? 1,
      material: p.spec.material ?? 'carton_on_plywood',
      stranded: false,
    };
  });

  // Place any unplaced overflow units neatly on the staging dock
  let dockCursorX = L + 920;
  for (const s of strandedSpecs) {
    const cargoClass = classifySandboxCargo(s, effColdChain);
    placements.push({
      id: s.id,
      sku: `${s.item_class.toUpperCase()}-${s.id}`,
      label: buildSandboxLabel(s, cargoClass),
      itemClass: s.item_class,
      cargoClass,
      x: dockCursorX,
      y: 0,
      z: Math.round((W - s.size[1]) * 0.5),
      lx: s.size[0],
      ly: s.size[2],
      lz: s.size[1],
      weightKg: s.kg,
      maxLoadKg: s.max_load_kg,
      rotations: s.rotations,
      uprightOnly: s.rotations <= 2,
      stopSeq: s.stop_seq ?? 1,
      material: s.material ?? 'carton_on_plywood',
      stranded: true,
    });
    dockCursorX += s.size[0] + 180;
  }

  const solveMs = Number(Math.max(0.1, performance.now() - t0).toFixed(2));
  const verification = verifyPacking(containerSpec, manifest, rawLayout);
  const rawRes = verifyRawLayout(manifest, rawLayout);
  const vehicleDynamics =
    verification.vehicleDynamics ??
    evaluateDriveCycle(manifest, rawLayout, rawRes, 'air_ride', 'day_cab');

  return {
    name: parsed.name,
    equipmentLabel: effEquipmentLabel,
    container: containerSpec,
    manifest,
    rawLayout,
    placements,
    verification,
    vehicleDynamics,
    solveMs,
  };
}

/**
 * Deterministic one-click repack / Auto-Fix for any active manifest & ISO container preset.
 */
export function repackManifestForPreset(
  manifest: RawManifest,
  presetId: ContainerPresetId,
): SandboxPackOutput {
  const preset = CONTAINER_PRESETS[presetId];
  const syntheticParsed: ParsedErpManifest = {
    format: 'csv',
    name: manifest.name.replace(/\s*\(Live Sandbox\)$/, ''),
    equipmentLabel: preset.name,
    coldChain: preset.reeferMaxLoadHeightMm !== null,
    container: [preset.lengthMm, preset.widthMm, preset.heightMm],
    maxPayloadKg: preset.maxPayloadKg,
    reeferMaxLoadHeightMm: preset.reeferMaxLoadHeightMm,
    boxes: manifest.boxes,
    totalUnits: manifest.boxes.length,
    totalMassKg: manifest.boxes.reduce((acc, b) => acc + b.kg, 0),
    stopCount: new Set(manifest.boxes.map((b) => b.stop_seq ?? 1)).size,
  };
  return packSandboxManifest(syntheticParsed, manifest.boxes, presetId);
}
