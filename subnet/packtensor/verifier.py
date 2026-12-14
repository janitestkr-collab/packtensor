"""Integer millimetres, integer kg, exact rational force splitting.
The manifest is validator-owned. Layouts are untrusted JSON arrays.
"""
from fractions import Fraction
from functools import lru_cache
from itertools import permutations
from math import prod

import numpy as np


def orientations(box):
    return _orientations(*box["size"], box["rotations"])


@lru_cache(maxsize=2048)
def _orientations(a, b, c, rotations):
    if rotations == 2:
        return tuple(dict.fromkeys(((a, b, c), (b, a, c))))
    if rotations == 6:
        return tuple(dict.fromkeys(permutations((a, b, c))))
    raise ValueError("Unsupported manifest rotations")


def reject(kind, *ids, **details):
    return dict(valid=False, score=0.0, violation_type=kind,
                offending_box_ids=list(ids), **{
                    "overlap_cm3": None, "support_pct": None,
                    "crush_ratio": None, **details})


def vector(v, minimum):
    return (type(v) in (list, tuple) and len(v) == 3 and
            all(type(x) is int and minimum <= x <= 1_000_000 for x in v))


def verify(manifest, layout):
    """Validate a single truck. A valid score here is pre-incentive utilization."""
    boxes = {b["id"]: b for b in manifest["boxes"]}
    if len(boxes) != len(manifest["boxes"]):
        raise ValueError("Ambiguous inventory")
    if type(layout) not in (list, tuple) or not layout or len(layout) > len(boxes):
        return reject("inventory")
    ids, seen, positions, sizes, masses = [], set(), [], [], []
    for p in layout:
        if type(p) is not dict or p.keys() != {"id", "pos", "size"}:
            return reject("schema")
        key, pos, size = p["id"], p["pos"], p["size"]
        if type(key) is not str or key not in boxes or key in seen:
            return reject("inventory", key if type(key) is str else "?")
        box = boxes[key]
        if not vector(size, 1) or tuple(size) not in orientations(box):
            return reject("orientation", key)
        if not vector(pos, 0):
            return reject("bounds", key)
        seen.add(key)
        ids.append(key)
        positions.append(pos)
        sizes.append(size)
        masses.append(box["kg"])

    lo, dims = np.asarray(positions, dtype=np.int64), np.asarray(sizes, dtype=np.int64)
    hi = lo + dims
    container = manifest["container"]
    outside = np.flatnonzero(np.any(hi > container, axis=1))
    if outside.size:
        return reject("bounds", ids[outside[0]])

    # Dense pair checks suit small industrial loads. Contact has zero volume.
    x, y, z = (np.minimum(a[:, None], a) - np.maximum(b[:, None], b)
               for a, b in zip(hi.T, lo.T))
    collisions = np.argwhere(np.triu((x > 0) & (y > 0) & (z > 0), k=1))
    if collisions.size:
        i, j = collisions[0]
        volume = int(x[i, j] * y[i, j] * z[i, j])
        return reject("overlap", ids[i], ids[j], overlap_cm3=volume / 1000)

    # All supporting tops are disjoint after the overlap check. Every edge
    # strictly descends in z, so even adversarial layouts cannot form a cycle.
    contacts = (lo[:, 2, None] == hi[:, 2]) & (x > 0) & (y > 0)
    area = np.where(contacts, x * y, 0)
    support = area.sum(axis=1)
    base = dims[:, 0] * dims[:, 1]
    floor = lo[:, 2] == 0
    support[floor] = base[floor]
    weak = np.flatnonzero(4 * support < 3 * base)
    if weak.size:
        i = weak[0]
        return reject("floating_gravity", ids[i], support_pct=100 * int(support[i]) / int(base[i]))

    loads = [0] * len(ids)
    for i in sorted(range(len(ids)), key=lambda i: -positions[i][2]):
        limit = boxes[ids[i]]["max_load_kg"]
        if loads[i] > limit:
            return reject("crush_fragile", ids[i], load_kg=float(loads[i]),
                          max_load_kg=limit, crush_ratio=float(loads[i] / limit) if limit else None)
        if not floor[i]:
            force = loads[i] + masses[i]
            for j in np.flatnonzero(contacts[i]):
                part, total = int(area[i, j]), int(support[i])
                loads[j] += force if part == total else force * Fraction(part, total)

    mass = sum(masses)
    moments = [sum(m * (2 * p[k] + d[k]) for p, d, m in zip(positions, sizes, masses))
               for k in range(3)]
    cog = [v / (2 * mass) for v in moments]
    offsets = [abs(v - mass * length) for v, length in zip(moments, container)]
    if any(offsets[k] * 100 > pct * 2 * mass * container[k]
           for k, pct in enumerate((10, 15))):
        return reject("axle_balance", *ids, cog_mm=cog)
    volume = sum(map(prod, sizes))
    fill = volume / prod(container)
    return dict(valid=True, score=fill, utilization=fill, volume_mm3=volume,
                cog_mm=cog, offset_pct=[50 * offsets[k] / (mass * container[k]) for k in (0, 1)],
                load_kg={i: float(f) for i, f in zip(ids, loads)},
                support_pct=dict(zip(ids, (100 * support / base).tolist())),
                stranded=sorted(boxes.keys() - seen))
