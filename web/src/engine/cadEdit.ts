import type {
  CargoClass,
  ContainerSpec,
  PlacedBox,
  RawBoxSpec,
  RawManifest,
  RawPlacement,
} from '../data/schema';
import { normalizeHazmatClass } from './sandboxPacker.ts';

export const SNAP_THRESHOLD_MM = 240;

export type DockKind = 'wall' | 'neighbor' | 'stack' | 'floor' | 'free' | 'blocked';

export interface SnapOptions {
  /** Manifest box specs so Snap-ON enforces max_load_kg >= dragged kg and rotation rules. */
  manifestBoxes?: RawBoxSpec[];
  /** Reefer red-line max load height (mm) when container is refrigerated. */
  reeferMaxLoadHeightMm?: number | null;
  /** Optional explicit dragged box weight (kg) override. */
  draggedWeightKg?: number;
  /** Allow automatic 90-deg Z-rotation fallback when current orientation has no legal slot. */
  allowAutoRotate?: boolean;
}

export interface SnapResult {
  pos: [number, number, number];
  size: [number, number, number];
  snappedX: boolean;
  snappedY: boolean;
  seatedOnBoxId: string | null;
  valid: boolean;
  pushedOut: boolean;
  autoRotated: boolean;
  dockKind: DockKind;
}

function boxesOverlap3D(
  ax: number,
  ay: number,
  az: number,
  adx: number,
  ady: number,
  adz: number,
  b: RawPlacement,
): boolean {
  return (
    ax < b.pos[0] + b.size[0] &&
    b.pos[0] < ax + adx &&
    ay < b.pos[1] + b.size[1] &&
    b.pos[1] < ay + ady &&
    az < b.pos[2] + b.size[2] &&
    b.pos[2] < az + adz
  );
}

function computeUnionOverlapArea(
  cx: number,
  cy: number,
  cdx: number,
  cdy: number,
  supporters: RawPlacement[],
): number {
  const clipped: Array<[number, number, number, number]> = [];
  const xsSet = new Set<number>();
  for (const s of supporters) {
    const x0 = Math.max(cx, s.pos[0]);
    const x1 = Math.min(cx + cdx, s.pos[0] + s.size[0]);
    const y0 = Math.max(cy, s.pos[1]);
    const y1 = Math.min(cy + cdy, s.pos[1] + s.size[1]);
    if (x1 > x0 && y1 > y0) {
      clipped.push([x0, y0, x1, y1]);
      xsSet.add(x0);
      xsSet.add(x1);
    }
  }
  if (clipped.length === 0) return 0;
  if (clipped.length === 1) {
    const [x0, y0, x1, y1] = clipped[0];
    return (x1 - x0) * (y1 - y0);
  }
  const xs = Array.from(xsSet).sort((a, b) => a - b);
  let total = 0;
  for (let i = 0; i < xs.length - 1; i++) {
    const lx = xs[i];
    const rx = xs[i + 1];
    if (rx <= lx) continue;
    const intervals: Array<[number, number]> = [];
    for (const [x0, y0, x1, y1] of clipped) {
      if (x0 <= lx && x1 >= rx) {
        intervals.push([y0, y1]);
      }
    }
    if (intervals.length === 0) continue;
    intervals.sort((a, b) => a[0] - b[0]);
    let coveredY = 0;
    let curStart = intervals[0][0];
    let curEnd = intervals[0][1];
    for (let j = 1; j < intervals.length; j++) {
      const [sY, eY] = intervals[j];
      if (sY <= curEnd) {
        if (eY > curEnd) curEnd = eY;
      } else {
        coveredY += curEnd - curStart;
        curStart = sY;
        curEnd = eY;
      }
    }
    coveredY += curEnd - curStart;
    total += (rx - lx) * coveredY;
  }
  return total;
}

function computeExistingLoadByBox(
  others: RawPlacement[],
  boxSpecById: Map<string, RawBoxSpec>,
): Map<string, number> {
  const loadAbove = new Map<string, number>();
  if (boxSpecById.size === 0) return loadAbove;
  const sorted = [...others].sort((a, b) => b.pos[2] - a.pos[2]);
  for (const upper of sorted) {
    if (upper.pos[2] <= 0) continue;
    const uSpec = boxSpecById.get(upper.id);
    const totalDownKg = (uSpec?.kg ?? 0) + (loadAbove.get(upper.id) ?? 0);
    if (totalDownKg <= 0) continue;
    const sups: Array<{ id: string; area: number }> = [];
    let sumArea = 0;
    for (const lower of others) {
      if (lower.id === upper.id) continue;
      if (lower.pos[2] + lower.size[2] !== upper.pos[2]) continue;
      const ox =
        Math.min(upper.pos[0] + upper.size[0], lower.pos[0] + lower.size[0]) -
        Math.max(upper.pos[0], lower.pos[0]);
      const oy =
        Math.min(upper.pos[1] + upper.size[1], lower.pos[1] + lower.size[1]) -
        Math.max(upper.pos[1], lower.pos[1]);
      if (ox > 0 && oy > 0) {
        const area = ox * oy;
        sups.push({ id: lower.id, area });
        sumArea += area;
      }
    }
    if (sumArea > 0) {
      for (const s of sups) {
        loadAbove.set(s.id, (loadAbove.get(s.id) ?? 0) + totalDownKg * (s.area / sumArea));
      }
    }
  }
  return loadAbove;
}

/**
 * Smart Collision-Free Magnetic 3D Docking & Vertical Auto-Seating.
 *
 * - Snap ON (default): 240 mm magnetic snap radius to container walls, corners,
 *   flush neighbor faces (+/-X, +/-Y), and legal 100%-supported stack surfaces
 *   (respecting ceiling/reefer red-line AND every supporter's max_load_kg >= dragged kg).
 *   When the pointer overlaps a neighbor or non-stackable/fragile crate, automatically
 *   pushes out / slides flush (0 mm overlap, 0 mm gap) to the nearest collision-free
 *   legal slot (with optional 90-deg Z-rotation fallback when rotations >= 2).
 * - Snap OFF (Free mode / Alt-drag): exact raw pointer X/Y clamped to container bounds,
 *   with permissive vertical seating onto underlying boxes so intentional 10-law
 *   violation testing (including 24 kg / 0 kg fragile stacking) remains effortless.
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
  options?: SnapOptions,
): SnapResult {
  const [L, W, H] = containerDims;
  const [dx, dy, dz] = size;

  const maxX = Math.max(0, L - dx);
  const maxY = Math.max(0, W - dy);

  const clampedRawX = Math.max(0, Math.min(maxX, Math.round(rawX)));
  const clampedRawY = Math.max(0, Math.min(maxY, Math.round(rawY)));

  const others = allPlacements.filter((p) => p.id !== draggedId);
  const existing = allPlacements.find((p) => p.id === draggedId);

  const boxSpecById = new Map<string, RawBoxSpec>(
    (options?.manifestBoxes ?? []).map((b) => [b.id, b]),
  );
  const draggedSpec = boxSpecById.get(draggedId);
  const draggedWeightKg = options?.draggedWeightKg ?? draggedSpec?.kg ?? 0;
  const maxStackHeight =
    options?.reeferMaxLoadHeightMm != null
      ? Math.min(H, options.reeferMaxLoadHeightMm)
      : H;

  // Zero-movement drag: preserve exact original [x, y, z] so bottom boxes never jump onto upper boxes
  if (
    existing &&
    clampedRawX === existing.pos[0] &&
    clampedRawY === existing.pos[1] &&
    dx === existing.size[0] &&
    dy === existing.size[1] &&
    dz === existing.size[2]
  ) {
    return {
      pos: [existing.pos[0], existing.pos[1], existing.pos[2]],
      size: [dx, dy, dz],
      snappedX: false,
      snappedY: false,
      seatedOnBoxId: null,
      valid: !others.some((o) =>
        boxesOverlap3D(existing.pos[0], existing.pos[1], existing.pos[2], dx, dy, dz, o),
      ),
      pushedOut: false,
      autoRotated: false,
      dockKind: existing.pos[2] > 0 ? 'stack' : 'floor',
    };
  }

  // Identify boxes currently resting above `existing` (transitively) so dragging/rotating a bottom
  // box never seats it onto a box that was stacked on top of it.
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

  // ---- FREE MODE (Snap OFF or Alt-Drag): allow intentional physics violation placement ----
  if (!snapEnabled) {
    let highestTop = 0;
    let topSupporterId: string | null = null;
    for (const o of seatCandidates) {
      const ox =
        Math.min(clampedRawX + dx, o.pos[0] + o.size[0]) - Math.max(clampedRawX, o.pos[0]);
      const oy =
        Math.min(clampedRawY + dy, o.pos[1] + o.size[1]) - Math.max(clampedRawY, o.pos[1]);
      if (ox > 0 && oy > 0) {
        const topZ = o.pos[2] + o.size[2];
        if (topZ > highestTop) {
          highestTop = topZ;
          topSupporterId = o.id;
        }
      }
    }

    let z = 0;
    let seatedOnBoxId: string | null = null;
    if (highestTop > 0 && highestTop + dz <= H) {
      z = highestTop;
      seatedOnBoxId = topSupporterId;
    } else {
      z = 0;
      seatedOnBoxId = null;
    }

    const overlapsAny = others.some((o) =>
      boxesOverlap3D(clampedRawX, clampedRawY, z, dx, dy, dz, o),
    );
    let stackValid = true;
    if (z > 0) {
      const sups = seatCandidates.filter((o) => {
        if (o.pos[2] + o.size[2] !== z) return false;
        const ox =
          Math.min(clampedRawX + dx, o.pos[0] + o.size[0]) - Math.max(clampedRawX, o.pos[0]);
        const oy =
          Math.min(clampedRawY + dy, o.pos[1] + o.size[1]) - Math.max(clampedRawY, o.pos[1]);
        return ox > 0 && oy > 0;
      });
      const area = computeUnionOverlapArea(clampedRawX, clampedRawY, dx, dy, sups);
      const supportOk = area * 4 >= dx * dy * 3;
      const loadOk = sups.every((s) => {
        const spec = boxSpecById.get(s.id);
        return !spec || (spec.max_load_kg > 0 && spec.max_load_kg >= draggedWeightKg);
      });
      const reeferOk = z + dz <= maxStackHeight;
      stackValid = supportOk && loadOk && reeferOk;
    }

    return {
      pos: [clampedRawX, clampedRawY, z],
      size: [dx, dy, dz],
      snappedX: false,
      snappedY: false,
      seatedOnBoxId,
      valid: !overlapsAny && stackValid,
      pushedOut: false,
      autoRotated: false,
      dockKind: 'free',
    };
  }

  // ---- SMART COLLISION-FREE MAGNETIC DOCKING (Snap ON) ----
  const existingLoadByBox = computeExistingLoadByBox(others, boxSpecById);

  const isAncestryStackable = (sup: RawPlacement, addedKg: number): boolean => {
    if (boxSpecById.size === 0) return true;
    // Check transitive supporters under `sup` so we never crush a fragile lower crate
    const queue: Array<{ box: RawPlacement; add: number }> = [{ box: sup, add: addedKg }];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (visited.has(cur.box.id)) continue;
      visited.add(cur.box.id);
      const spec = boxSpecById.get(cur.box.id);
      if (spec) {
        if (spec.max_load_kg <= 0 || spec.max_load_kg < cur.add) return false;
        const curLoad = existingLoadByBox.get(cur.box.id) ?? 0;
        if (curLoad + cur.add > spec.max_load_kg + 1e-6) return false;
      }
      if (cur.box.pos[2] > 0) {
        const lowers: Array<{ box: RawPlacement; area: number }> = [];
        let sumA = 0;
        for (const o of seatCandidates) {
          if (o.id === cur.box.id) continue;
          if (o.pos[2] + o.size[2] !== cur.box.pos[2]) continue;
          const ox =
            Math.min(cur.box.pos[0] + cur.box.size[0], o.pos[0] + o.size[0]) -
            Math.max(cur.box.pos[0], o.pos[0]);
          const oy =
            Math.min(cur.box.pos[1] + cur.box.size[1], o.pos[1] + o.size[1]) -
            Math.max(cur.box.pos[1], o.pos[1]);
          if (ox > 0 && oy > 0) {
            const a = ox * oy;
            lowers.push({ box: o, area: a });
            sumA += a;
          }
        }
        if (sumA > 0) {
          for (const l of lowers) {
            queue.push({ box: l.box, add: cur.add * (l.area / sumA) });
          }
        }
      }
    }
    return true;
  };

  interface ValidSlot {
    x: number;
    y: number;
    z: number;
    snappedX: boolean;
    snappedY: boolean;
    flushContact: boolean;
    seatedOnBoxId: string | null;
    dockKind: DockKind;
    dist: number;
    inMagneticZone: boolean;
    score: number;
  }

  const findBestSlotForOrientation = (
    cdx: number,
    cdy: number,
    cdz: number,
  ): ValidSlot | null => {
    if (cdx > L || cdy > W || cdz > H) return null;
    const cMaxX = L - cdx;
    const cMaxY = W - cdy;
    const rX = Math.max(0, Math.min(cMaxX, Math.round(rawX)));
    const rY = Math.max(0, Math.min(cMaxY, Math.round(rawY)));

    // Build sets of X and Y snap anchors
    const wallXs = new Set<number>([0, cMaxX]);
    const wallYs = new Set<number>([0, cMaxY]);

    // Nearby X/Y snap lines for magnetic attraction (within snapThresholdMm)
    const magXs = new Set<number>([rX]);
    const magYs = new Set<number>([rY]);
    const nearSnapX = new Set<number>();
    const nearSnapY = new Set<number>();

    const addMagX = (v: number) => {
      if (v < 0 || v > cMaxX) return;
      if (Math.abs(v - rX) <= snapThresholdMm) {
        magXs.add(v);
        nearSnapX.add(v);
      }
    };
    const addMagY = (v: number) => {
      if (v < 0 || v > cMaxY) return;
      if (Math.abs(v - rY) <= snapThresholdMm) {
        magYs.add(v);
        nearSnapY.add(v);
      }
    };

    addMagX(0);
    addMagX(cMaxX);
    addMagY(0);
    addMagY(cMaxY);

    const nearbyReach = Math.max(snapThresholdMm * 2, 600);
    for (const o of others) {
      const yGap = Math.max(0, o.pos[1] - (rY + cdy), rY - (o.pos[1] + o.size[1]));
      if (yGap <= nearbyReach) {
        addMagX(o.pos[0] + o.size[0]);
        addMagX(o.pos[0] - cdx);
        addMagX(o.pos[0]);
        addMagX(o.pos[0] + o.size[0] - cdx);
      }
      const xGap = Math.max(0, o.pos[0] - (rX + cdx), rX - (o.pos[0] + o.size[0]));
      if (xGap <= nearbyReach) {
        addMagY(o.pos[1] + o.size[1]);
        addMagY(o.pos[1] - cdy);
        addMagY(o.pos[1]);
        addMagY(o.pos[1] + o.size[1] - cdy);
      }
    }

    // Legal stackable supporters (pre-filtered by height & max_load_kg >= draggedWeightKg)
    const stackableSupporters = seatCandidates.filter((o) => {
      const topZ = o.pos[2] + o.size[2];
      if (topZ <= 0 || topZ + cdz > maxStackHeight) return false;
      const spec = boxSpecById.get(o.id);
      if (spec && (spec.max_load_kg <= 0 || spec.max_load_kg < draggedWeightKg)) {
        return false;
      }
      return true;
    });

    const seenKeys = new Set<string>();
    const validSlots: ValidSlot[] = [];

    const checkFlushContact = (cx: number, cy: number, cz: number): { flush: boolean; isWall: boolean } => {
      const isWall = cx === 0 || cx === cMaxX || cy === 0 || cy === cMaxY;
      if (isWall) return { flush: true, isWall: true };
      for (const o of others) {
        const zOverlap = cz < o.pos[2] + o.size[2] && o.pos[2] < cz + cdz;
        if (!zOverlap) continue;
        const yOverlap = cy < o.pos[1] + o.size[1] && o.pos[1] < cy + cdy;
        if (yOverlap && (cx === o.pos[0] + o.size[0] || cx + cdx === o.pos[0])) {
          return { flush: true, isWall: false };
        }
        const xOverlap = cx < o.pos[0] + o.size[0] && o.pos[0] < cx + cdx;
        if (xOverlap && (cy === o.pos[1] + o.size[1] || cy + cdy === o.pos[1])) {
          return { flush: true, isWall: false };
        }
      }
      return { flush: false, isWall: false };
    };

    const evaluateCandidate = (cx: number, cy: number, cz: number) => {
      if (cx < 0 || cx > cMaxX || cy < 0 || cy > cMaxY || cz < 0) return;
      if (cz === 0 ? cdz > H : cz + cdz > maxStackHeight) return;
      const key = `${cx},${cy},${cz}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);

      // Strict 3D AABB collision check (0 mm overlap)
      for (const o of others) {
        if (boxesOverlap3D(cx, cy, cz, cdx, cdy, cdz, o)) return;
      }

      let seatedOnBoxId: string | null = null;
      if (cz > 0) {
        const sups: Array<{ box: RawPlacement; area: number }> = [];
        let sumOverlap = 0;
        for (const o of stackableSupporters) {
          if (o.pos[2] + o.size[2] !== cz) continue;
          const ox = Math.min(cx + cdx, o.pos[0] + o.size[0]) - Math.max(cx, o.pos[0]);
          const oy = Math.min(cy + cdy, o.pos[1] + o.size[1]) - Math.max(cy, o.pos[1]);
          if (ox > 0 && oy > 0) {
            const area = ox * oy;
            sups.push({ box: o, area });
            sumOverlap += area;
          }
        }
        if (sups.length === 0) return;

        // Require exact 100% footprint support (zero overhang)
        const unionArea = computeUnionOverlapArea(
          cx,
          cy,
          cdx,
          cdy,
          sups.map((s) => s.box),
        );
        if (unionArea < cdx * cdy) return;

        // Every supporting box & its ancestry must satisfy max_load_kg >= draggedWeightKg & load limit
        for (const s of sups) {
          const share = draggedWeightKg * (s.area / sumOverlap);
          const spec = boxSpecById.get(s.box.id);
          if (spec && (spec.max_load_kg <= 0 || spec.max_load_kg < draggedWeightKg)) {
            return;
          }
          if (!isAncestryStackable(s.box, share)) {
            return;
          }
        }

        sups.sort((a, b) => b.area - a.area || a.box.id.localeCompare(b.box.id));
        seatedOnBoxId = sups[0].box.id;
      }

      const dX = Math.abs(cx - rX);
      const dY = Math.abs(cy - rY);
      const dist = Math.hypot(dX, dY);
      const snappedX = nearSnapX.has(cx) && dX <= snapThresholdMm;
      const snappedY = nearSnapY.has(cy) && dY <= snapThresholdMm;
      const inMagneticZone = dX <= snapThresholdMm && dY <= snapThresholdMm;
      const { flush, isWall } = checkFlushContact(cx, cy, cz);

      const dockKind: DockKind =
        cz > 0
          ? 'stack'
          : isWall
            ? 'wall'
            : flush
              ? 'neighbor'
              : 'floor';

      let score: number;
      if (inMagneticZone) {
        // Magnetic attraction: reward snapping X/Y within 240mm and flush contact
        score =
          dist -
          (snappedX ? snapThresholdMm * 1.15 : 0) -
          (snappedY ? snapThresholdMm * 1.15 : 0) -
          (flush ? 8 : 0) +
          (cz > 0 ? 14 : 0);
      } else {
        // Push-out / collision resolution: prefer nearest legal slot, reward snapping free axis & flush contact
        const freeAxisBonus =
          (snappedX ? Math.min(110, snapThresholdMm * 0.45) : 0) +
          (snappedY ? Math.min(110, snapThresholdMm * 0.45) : 0);
        score = dist - freeAxisBonus - (flush ? 6 : 0) + (cz > 0 ? 40 : 0);
      }

      validSlots.push({
        x: cx,
        y: cy,
        z: cz,
        snappedX,
        snappedY,
        flushContact: flush,
        seatedOnBoxId,
        dockKind,
        dist,
        inMagneticZone,
        score,
      });
    };

    // 1. Evaluate all local magnetic snap candidates (floor + legal stack levels under them)
    for (const cx of magXs) {
      for (const cy of magYs) {
        evaluateCandidate(cx, cy, 0);
        for (const sup of stackableSupporters) {
          const ox = Math.min(cx + cdx, sup.pos[0] + sup.size[0]) - Math.max(cx, sup.pos[0]);
          const oy = Math.min(cy + cdy, sup.pos[1] + sup.size[1]) - Math.max(cy, sup.pos[1]);
          if (ox > 0 && oy > 0) {
            evaluateCandidate(cx, cy, sup.pos[2] + sup.size[2]);
          }
        }
      }
    }

    // 2. Evaluate interior-aligned top slots on nearby legal stackable boxes (snaps flush to supporter edges)
    for (const sup of stackableSupporters) {
      const topZ = sup.pos[2] + sup.size[2];
      const supMaxX = sup.pos[0] + sup.size[0] - cdx;
      const supMaxY = sup.pos[1] + sup.size[1] - cdy;
      if (supMaxX < sup.pos[0] || supMaxY < sup.pos[1]) continue;
      const clampedX = Math.max(sup.pos[0], Math.min(supMaxX, rX));
      const clampedY = Math.max(sup.pos[1], Math.min(supMaxY, rY));
      const xOpts = new Set<number>([clampedX, sup.pos[0], supMaxX]);
      const yOpts = new Set<number>([clampedY, sup.pos[1], supMaxY]);
      for (const tx of xOpts) {
        for (const ty of yOpts) {
          evaluateCandidate(tx, ty, topZ);
        }
      }
    }

    // If we found at least one valid slot inside the magnetic zone, pick the best magnetic slot!
    const magneticValid = validSlots.filter((s) => s.inMagneticZone);
    if (magneticValid.length > 0) {
      magneticValid.sort((a, b) => a.score - b.score || a.dist - b.dist || a.z - b.z);
      return magneticValid[0];
    }

    // 3. Collision Push-Out & Global Flush Docking (pointer collided on floor or hit fragile/non-stackable box)
    const allXSet = new Set<number>([0, cMaxX, rX]);
    const allYSet = new Set<number>([0, cMaxY, rY]);
    for (const o of others) {
      for (const vx of [
        o.pos[0] + o.size[0],
        o.pos[0] - cdx,
        o.pos[0],
        o.pos[0] + o.size[0] - cdx,
      ]) {
        if (vx >= 0 && vx <= cMaxX) allXSet.add(vx);
      }
      for (const vy of [
        o.pos[1] + o.size[1],
        o.pos[1] - cdy,
        o.pos[1],
        o.pos[1] + o.size[1] - cdy,
      ]) {
        if (vy >= 0 && vy <= cMaxY) allYSet.add(vy);
      }
    }

    const sortedXs = Array.from(allXSet)
      .sort((a, b) => Math.abs(a - rX) - Math.abs(b - rX))
      .slice(0, 64);
    const sortedYs = Array.from(allYSet)
      .sort((a, b) => Math.abs(a - rY) - Math.abs(b - rY))
      .slice(0, 48);

    // Direct flush neighbor slides along pointer axes first
    for (const cx of sortedXs) {
      for (const cy of sortedYs) {
        evaluateCandidate(cx, cy, 0);
      }
    }

    // Also include wall-aligned X/Y corners in case tight push-out needs container boundary
    for (const wx of wallXs) {
      for (const cy of sortedYs) evaluateCandidate(wx, cy, 0);
    }
    for (const wy of wallYs) {
      for (const cx of sortedXs) evaluateCandidate(cx, wy, 0);
    }

    if (validSlots.length === 0) return null;
    validSlots.sort((a, b) => a.score - b.score || a.dist - b.dist || a.z - b.z);
    return validSlots[0];
  };

  const primaryBest = findBestSlotForOrientation(dx, dy, dz);
  const rawFloorCollides = others.some((o) =>
    boxesOverlap3D(clampedRawX, clampedRawY, 0, dx, dy, dz, o),
  );

  if (primaryBest) {
    return {
      pos: [primaryBest.x, primaryBest.y, primaryBest.z],
      size: [dx, dy, dz],
      snappedX: primaryBest.snappedX,
      snappedY: primaryBest.snappedY,
      seatedOnBoxId: primaryBest.seatedOnBoxId,
      valid: true,
      pushedOut: rawFloorCollides && primaryBest.z === 0,
      autoRotated: false,
      dockKind: primaryBest.dockKind,
    };
  }

  // Optional 90-deg Z-rotation fallback when current orientation has no legal collision-free slot
  const canRotate =
    options?.allowAutoRotate !== false &&
    (draggedSpec?.rotations ?? 2) >= 2 &&
    dx !== dy;
  if (canRotate) {
    const rotBest = findBestSlotForOrientation(dy, dx, dz);
    if (rotBest) {
      return {
        pos: [rotBest.x, rotBest.y, rotBest.z],
        size: [dy, dx, dz],
        snappedX: rotBest.snappedX,
        snappedY: rotBest.snappedY,
        seatedOnBoxId: rotBest.seatedOnBoxId,
        valid: true,
        pushedOut: true,
        autoRotated: true,
        dockKind: rotBest.dockKind,
      };
    }
  }

  // Truly no legal slot in container (completely full): place at raw floor so verifier & red ghost report cleanly
  return {
    pos: [clampedRawX, clampedRawY, 0],
    size: [dx, dy, dz],
    snappedX: false,
    snappedY: false,
    seatedOnBoxId: null,
    valid: false,
    pushedOut: false,
    autoRotated: false,
    dockKind: 'blocked',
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
    SNAP_THRESHOLD_MM,
    {
      manifestBoxes: manifest.boxes,
      reeferMaxLoadHeightMm: manifest.reefer_max_load_height_mm ?? null,
      allowAutoRotate: false,
    },
  );

  return allPlacements.map((p) =>
    p.id === boxId
      ? {
          id: p.id,
          pos: snapped.pos,
          size: snapped.size,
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
