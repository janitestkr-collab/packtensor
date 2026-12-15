import type {
  CargoClass,
  ContainerSpec,
  PlacedBox,
  RawBoxSpec,
  RawManifest,
  RawPlacement,
} from '../data/schema';
import { normalizeHazmatClass } from './sandboxPacker.ts';

export const SNAP_THRESHOLD_MM = 40;

export interface SnapResult {
  pos: [number, number, number];
  snappedX: boolean;
  snappedY: boolean;
  seatedOnBoxId: string | null;
}

/**
 * Pure deterministic CAD magnetic snap (within 40 mm to container walls & neighboring
 * crate faces) + vertical auto-seating onto the container floor or the top surface of
 * any crate directly underneath (zero accidental midair float or 1 mm clip).
 *
 * Operates in Python container coordinates: [X=length, Y=width, Z=height] in integer mm.
 */
export function snapAndSeatCrate(
  draggedId: string,
  rawX: number,
  rawY: number,
  size: [number, number, number],
  allPlacements: RawPlacement[],
  containerDims: [number, number, number],
  snapEnabled: boolean,
  snapThresholdMm = SNAP_THRESHOLD_MM,
): SnapResult {
  const [L, W, H] = containerDims;
  const [dx, dy, dz] = size;

  const maxX = Math.max(0, L - dx);
  const maxY = Math.max(0, W - dy);

  let x = Math.max(0, Math.min(maxX, Math.round(rawX)));
  let y = Math.max(0, Math.min(maxY, Math.round(rawY)));
  let snappedX = false;
  let snappedY = false;

  const others = allPlacements.filter((p) => p.id !== draggedId);
  const existing = allPlacements.find((p) => p.id === draggedId);

  // Zero-movement drag: preserve exact original [x, y, z] so bottom boxes never jump onto upper boxes
  if (
    existing &&
    x === existing.pos[0] &&
    y === existing.pos[1] &&
    dx === existing.size[0] &&
    dy === existing.size[1] &&
    dz === existing.size[2]
  ) {
    return {
      pos: [existing.pos[0], existing.pos[1], existing.pos[2]],
      snappedX: false,
      snappedY: false,
      seatedOnBoxId: null,
    };
  }

  // Identify boxes currently resting above `existing` (transitively) so dragging/rotating a bottom
  // box with Snap ON never seats it onto a box that was stacked on top of it.
  const restingAboveIds = new Set<string>();
  if (existing) {
    const stackChain: RawPlacement[] = [existing];
    let grew = true;
    while (grew) {
      grew = false;
      for (const o of others) {
        if (restingAboveIds.has(o.id)) continue;
        const restsOnChain = stackChain.some((sup) => {
          const ox =
            Math.min(o.pos[0] + o.size[0], sup.pos[0] + sup.size[0]) -
            Math.max(o.pos[0], sup.pos[0]);
          const oy =
            Math.min(o.pos[1] + o.size[1], sup.pos[1] + sup.size[1]) -
            Math.max(o.pos[1], sup.pos[1]);
          return ox > 0 && oy > 0 && o.pos[2] >= sup.pos[2] + sup.size[2];
        });
        if (restsOnChain) {
          restingAboveIds.add(o.id);
          stackChain.push(o);
          grew = true;
        }
      }
    }
  }
  const seatCandidates = others.filter((o) => !restingAboveIds.has(o.id));

  if (snapEnabled) {
    // 1. Horizontal Magnetic Snap along X (walls + neighboring crate faces & alignments)
    let bestXDist = snapThresholdMm + 1;
    let bestX = x;
    const considerX = (cand: number) => {
      if (cand < 0 || cand > maxX) return;
      const dist = Math.abs(cand - x);
      if (dist <= snapThresholdMm && dist < bestXDist) {
        bestXDist = dist;
        bestX = cand;
        snappedX = true;
      }
    };

    considerX(0);
    considerX(maxX);
    for (const o of others) {
      considerX(o.pos[0] + o.size[0]); // flush behind neighbor (+x)
      considerX(o.pos[0] - dx); // flush in front of neighbor (-x)
      considerX(o.pos[0]); // aligned front edge
      considerX(o.pos[0] + o.size[0] - dx); // aligned rear edge
    }
    x = bestX;

    // 2. Horizontal Magnetic Snap along Y (walls + neighboring crate faces & alignments)
    let bestYDist = snapThresholdMm + 1;
    let bestY = y;
    const considerY = (cand: number) => {
      if (cand < 0 || cand > maxY) return;
      const dist = Math.abs(cand - y);
      if (dist <= snapThresholdMm && dist < bestYDist) {
        bestYDist = dist;
        bestY = cand;
        snappedY = true;
      }
    };

    considerY(0);
    considerY(maxY);
    for (const o of others) {
      considerY(o.pos[1] + o.size[1]); // flush next to neighbor (+y)
      considerY(o.pos[1] - dy); // flush on opposite side (-y)
      considerY(o.pos[1]); // aligned side edge
      considerY(o.pos[1] + o.size[1] - dy); // aligned far side edge
    }
    y = bestY;
  }

  // 3. Vertical Auto-Seating: seat flush onto floor (0) or top of highest overlapping box underneath
  let z = existing ? existing.pos[2] : 0;
  let seatedOnBoxId: string | null = null;

  if (snapEnabled) {
    let highestTop = 0;
    let topSupporterId: string | null = null;

    for (const o of seatCandidates) {
      const ox = Math.min(x + dx, o.pos[0] + o.size[0]) - Math.max(x, o.pos[0]);
      const oy = Math.min(y + dy, o.pos[1] + o.size[1]) - Math.max(y, o.pos[1]);
      if (ox > 0 && oy > 0) {
        const topZ = o.pos[2] + o.size[2];
        if (topZ > highestTop) {
          highestTop = topZ;
          topSupporterId = o.id;
        }
      }
    }

    if (highestTop === 0) {
      z = 0;
      seatedOnBoxId = null;
    } else if (highestTop + dz <= H) {
      z = highestTop;
      seatedOnBoxId = topSupporterId;
    } else {
      // Cannot fit stacked above full-height neighbor; stay at floor height (0) so verifier shows overlap cleanly
      z = 0;
      seatedOnBoxId = null;
    }
  } else {
    // Free placement (Snap OFF): keep valid integer height within container
    z = Math.max(0, Math.min(Math.max(0, H - dz), Math.round(z)));
  }

  return {
    pos: [x, y, z],
    snappedX,
    snappedY,
    seatedOnBoxId,
  };
}

/**
 * Rotates the selected crate 90 degrees around the vertical Z axis on the spot,
 * keeping its center anchored and respecting container bounds & magnetic seating.
 */
export function rotateCrate90(
  boxId: string,
  allPlacements: RawPlacement[],
  manifest: RawManifest,
  snapEnabled: boolean,
): RawPlacement[] {
  const target = allPlacements.find((p) => p.id === boxId);
  if (!target) return allPlacements;

  const spec = manifest.boxes.find((b) => b.id === boxId);
  const [dx, dy, dz] = target.size;

  // Swap X and Y dimensions (90 deg around Z). If square footprint and 6 rotations allowed, cycle Y/Z.
  let nextSize: [number, number, number] = [dy, dx, dz];
  if (dx === dy && spec?.rotations === 6 && dy !== dz) {
    nextSize = [dx, dz, dy];
  }

  const centerX = target.pos[0] + dx * 0.5;
  const centerY = target.pos[1] + dy * 0.5;
  const rawX = Math.round(centerX - nextSize[0] * 0.5);
  const rawY = Math.round(centerY - nextSize[1] * 0.5);

  const snapped = snapAndSeatCrate(
    boxId,
    rawX,
    rawY,
    nextSize,
    allPlacements,
    manifest.container,
    snapEnabled,
  );

  return allPlacements.map((p) =>
    p.id === boxId
      ? {
          id: p.id,
          pos: snapped.pos,
          size: nextSize,
        }
      : p,
  );
}

function classifyEditedCargo(box: RawBoxSpec, coldChain: boolean): CargoClass {
  const hz = normalizeHazmatClass(box.hazmat_class);
  if (
    hz === 'FOOD_PHARMA' ||
    coldChain ||
    box.item_class === 'insulated' ||
    box.item_class === 'PLT'
  ) {
    return box.max_load_kg <= 25 && !coldChain && box.item_class !== 'PLT'
      ? 'fragile'
      : 'cold';
  }
  if (box.item_class === 'fragile' || box.item_class === 'carton' || box.max_load_kg <= 25) {
    return 'fragile';
  }
  return box.kg >= 450 ? 'heavy' : 'standard';
}

function buildEditedLabel(box: RawBoxSpec, cargoClass: CargoClass): string {
  if (box.item_class === 'insulated') {
    return box.max_load_kg <= 25 ? 'Fragile Insulated Unit' : 'Insulated Base Unit';
  }
  if (box.item_class === 'carton') {
    return 'Fragile Upright Carton';
  }
  return cargoClass === 'heavy' ? 'Heavy Load-Bearing Pallet' : 'Standard Manifest Pallet';
}

/**
 * Converts Python-coord RawPlacement[] + manifest specs + optional unplaced boxes
 * into Three.js Y-up PlacedBox[] for live 3D rendering.
 */
export function buildPlacedBoxesFromRaw(
  rawLayout: RawPlacement[],
  manifest: RawManifest,
  container: ContainerSpec,
  existingTemplate?: PlacedBox[],
): PlacedBox[] {
  const boxById = new Map<string, RawBoxSpec>(manifest.boxes.map((b) => [b.id, b]));
  const templateById = new Map<string, PlacedBox>(
    (existingTemplate ?? []).map((b) => [b.id, b]),
  );
  const coldChain = container.reeferMaxLoadHeightMm !== null;
  const placedIds = new Set<string>();
  const out: PlacedBox[] = [];

  for (const p of rawLayout) {
    const spec = boxById.get(p.id);
    if (!spec) continue;
    placedIds.add(p.id);
    const tpl = templateById.get(p.id);
    const cargoClass = tpl?.cargoClass ?? classifyEditedCargo(spec, coldChain);
    out.push({
      id: p.id,
      sku: tpl?.sku ?? `${spec.item_class.toUpperCase()}-${p.id}`,
      label: tpl?.label ?? buildEditedLabel(spec, cargoClass),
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
      stopSeq: spec.stop_seq ?? 1,
      material: spec.material ?? 'carton_on_plywood',
      stranded: false,
    });
  }

  // Stage any overflow manifest boxes neatly (up to 2-high) on STAGING BAY 04 so large overflows stay in frame
  const unplaced = manifest.boxes.filter((b) => !placedIds.has(b.id));
  if (unplaced.length > 0) {
    let cursorX = container.lengthMm + 880;
    let cursorZ = 0;
    let cursorY = 0;
    let colMaxX = 0;
    let slotBaseH = 0;
    for (const spec of unplaced) {
      const tpl = templateById.get(spec.id);
      const cargoClass = tpl?.cargoClass ?? classifyEditedCargo(spec, coldChain);
      if (cursorY > 0 && cursorY + spec.size[2] > 2450) {
        cursorY = 0;
        cursorZ += 1160;
      }
      if (cursorZ + spec.size[1] > Math.max(container.widthMm + 1100, 3400) && colMaxX > 0) {
        cursorX += colMaxX + 160;
        cursorZ = 0;
        cursorY = 0;
        colMaxX = 0;
      }
      out.push({
        id: spec.id,
        sku: tpl?.sku ?? `${spec.item_class.toUpperCase()}-${spec.id}`,
        label: tpl?.label ?? buildEditedLabel(spec, cargoClass),
        itemClass: spec.item_class,
        cargoClass,
        x: cursorX,
        y: cursorY,
        z: cursorZ,
        lx: spec.size[0],
        ly: spec.size[2],
        lz: spec.size[1],
        weightKg: spec.kg,
        maxLoadKg: spec.max_load_kg,
        rotations: spec.rotations,
        uprightOnly: spec.rotations <= 2,
        stopSeq: spec.stop_seq ?? 1,
        material: spec.material ?? 'carton_on_plywood',
        stranded: true,
      });
      colMaxX = Math.max(colMaxX, spec.size[0]);
      if (cursorY === 0) {
        slotBaseH = spec.size[2];
        cursorY = slotBaseH;
      } else {
        cursorY = 0;
        cursorZ += Math.max(spec.size[1], 1060) + 120;
      }
    }
  }

  return out;
}
