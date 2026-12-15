"""Integer millimetres, integer kg, exact rational force splitting.
The manifest is validator-owned. Layouts are untrusted JSON arrays.
"""
from fractions import Fraction
from functools import lru_cache
from itertools import permutations
from math import ceil, prod

import numpy as np

from . import vehicle_dynamics as vehicle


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
    if type(v) not in (list, tuple) or len(v) != 3:
        return False
    a,b,c = v
    return (type(a) is int and minimum <= a <= 1_000_000 and
            type(b) is int and minimum <= b <= 1_000_000 and
            type(c) is int and minimum <= c <= 1_000_000)


LAWS = ("bounds_inventory", "no_overlap", "base_support", "crush_dag",
        "axle_balance_payload", "unique_hash", "road_securement", "reefer_airflow",
        "lifo_sequence")
LAWS_10 = (*LAWS, "hazmat_segregation")
POISON = "6.1_PG1_ZA"
HAZMAT = ("NONE", "FOOD_PHARMA", "2.1", "3", "5.1", POISON, "8")
# Only the cited pair is annotated. No federal verdict is inferred for other pairs.
HAZMAT_POLICY = {
    "scope": "PackTensor 3PL screening only. No legal compliance or containment determination.",
    "federal_reference": "49 CFR §177.848(d), (e)(3)",
    "source": "https://www.law.cornell.edu/cfr/text/49/177.848",
    "pair": ["3", "5.1"],
    "federal_symbol": "O",
    "federal_condition": "Separate to prevent mixing if packages leak during normal transportation.",
    "project_symbol": "X",
    "project_rule": "PackTensor prohibits this pair in one load.",
    "project_gaps_mm": [600, 1000],
    "project_category": "FOOD_PHARMA",
    "gap_scope": "Both distances and FOOD_PHARMA are project policies. Gaps alone do not prove containment.",
}
PROHIBITED = {frozenset(p) for p in (
    ("2.1","3"), ("2.1","5.1"), ("2.1",POISON), ("3","5.1"), ("3",POISON),
    ("5.1","8"), ("5.1",POISON), ("8",POISON), (POISON,"FOOD_PHARMA"))}
SEPARATION = {frozenset((a,b)):gap for a,b,gap in (
    ("2.1","8",600), ("3","8",600), ("3","FOOD_PHARMA",1000),
    ("5.1","FOOD_PHARMA",1000), ("8","FOOD_PHARMA",1000))}


def segregation(items, positions, sizes):
    active = []
    for i,box in enumerate(items):
        kind = box.get("hazmat_class","NONE")
        if kind == "NONE":
            continue
        if kind not in HAZMAT:
            return reject("invalid_hazmat_class",box["id"])
        for j,other in active:
            pair = frozenset((kind,other))
            if pair in PROHIBITED:
                details = {"policy": "PackTensor 3PL"}
                if pair == frozenset(HAZMAT_POLICY["pair"]):
                    details.update(federal_symbol="O", project_symbol="X")
                return reject("hazmat_segregation_prohibited",items[j]["id"],box["id"], **details)
            gap = SEPARATION.get(pair)
            if gap:
                # Minimum Euclidean distance between footprints, regardless of z.
                squared = sum(max(0, positions[i][k]-positions[j][k]-sizes[j][k],
                                  positions[j][k]-positions[i][k]-sizes[i][k])**2 for k in (0,1))
                if squared < gap*gap:
                    return reject("hazmat_separation_violation",items[j]["id"],box["id"],
                                  policy="PackTensor 3PL", min_gap_mm=gap, horizontal_gap_squared_mm2=squared)
        active.append((i,kind))
MU = {"wood_on_wood": 45, "metal_on_wood": 45, "carton_on_plywood": 30,
      "steel_on_steel": 20, "anti_slip_mat": 60}
BLOCKING_GAP_MM = 50
DIRECTIONS = ("-x", "+x", "-y", "+y")


def blocking_flags(lo, hi, dims, container, x, y, z):
    """A neighbour must cover a quarter of each face dimension separately."""
    height = 4*z >= dims[:, 2, None]
    flags = []
    for axis, span in ((0, y), (1, x)):
        covered = height & (4*span >= dims[:, 1-axis, None])
        gap = lo[:, axis, None] - hi[:, axis]
        near = (gap >= 0) & (gap <= BLOCKING_GAP_MM)
        flags.append((lo[:, axis] <= BLOCKING_GAP_MM) | (near & covered).any(axis=1))
        flags.append((container[axis]-hi[:, axis] <= BLOCKING_GAP_MM) |
                     (near.T & covered).any(axis=1))
    return zip(*(f.tolist() for f in flags))


def road_check(manifest, items, positions, sizes, flags):
    """Separate acceleration cases. Round the largest force up to whole daN."""
    profile = manifest.get("grade_profile", "flat_interstate")
    if type(profile) is not str or profile not in vehicle.GRADE_PROFILES:
        return reject("invalid_grade_profile")
    grade = vehicle.GRADE_PROFILES[profile]
    normal, demand, slope = grade["cos_theta"], grade["braking_g"], grade["grade_pct"]
    default_capacity = manifest.get("lashing_capacity_daN")
    enabled = ("grade_profile" in manifest or vehicle.enabled(manifest) or manifest.get("road_securement", False)
               or any("material" in b for b in manifest["boxes"]))
    summary = {}
    total = 0
    for b, p, (dx, dy, dz), blocked in zip(items, positions, sizes, flags):
        key = b["id"]
        front,rear,left,right = blocked
        unit = {"blocking":{"-x":front,"+x":rear,"-y":left,"+y":right},"lashing_daN":0}
        summary[key] = unit
        if enabled:
            if not front and (demand*dz > normal*dx if slope else 8*dz > 10*dx):
                return reject("road_tipping", key, direction="-x")
            if not (left and right) and 5*dz > 10*dy:
                return reject("road_tipping", key, direction="+y" if left else "-y")
            mu = MU[b.get("material", "carton_on_plywood")]
            accel = 80 if not front else (0 if rear and left and right else 50)
            # kg * (a - mu)/100 * standard gravity 9.80665 m/s² / 10 N per daN.
            if slope and accel:
                effective = demand if not front else .5
                lash = ceil(b["kg"] * max(0, effective-mu*normal/100) * vehicle.G/10)
            else:
                lash = (b["kg"]*(accel-mu)*980665+99999999)//100000000 if accel>mu else 0
            capacity = b.get("lashing_capacity_daN", default_capacity)
            if capacity is None and p[2] and mu < 30:
                capacity = 0  # Bare steel has no implicit upper-tier restraint.
            if capacity is not None and lash > capacity:
                return reject("road_sliding", key, lashing_daN=lash, grade_profile=profile,
                              slip_margin_daN=capacity-lash)
            unit["lashing_daN"] = lash
            unit["longitudinal_slip_margin_g"] = mu*normal/100-demand
            unit["forward_lashing_daN"] = 0 if front else lash
            total += lash
    return dict(enabled=enabled, units=summary, lashing_daN=total,
                grade=dict(profile=profile, **grade))


def verify(manifest, layout):
    """Validate a single truck. A valid score here is pre-incentive utilization."""
    boxes = {b["id"]: b for b in manifest["boxes"]}
    if len(boxes) != len(manifest["boxes"]):
        raise ValueError("Ambiguous inventory")
    if type(layout) not in (list, tuple) or not layout or len(layout) > len(boxes):
        return reject("inventory")
    ids, seen, positions, sizes, masses, items = [], set(), [], [], [], []
    mx = my = mz = 0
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
        items.append(box)
        kg = box["kg"]
        masses.append(kg)
        mx += kg*(2*pos[0]+size[0])
        my += kg*(2*pos[1]+size[1])
        mz += kg*(2*pos[2]+size[2])

    hazmat = segregation(items,positions,sizes)
    if hazmat:
        return hazmat
    lo, dims = np.asarray(positions, dtype=np.int64), np.asarray(sizes, dtype=np.int64)
    hi = lo + dims
    container = manifest["container"]
    outside = np.flatnonzero(np.any(hi > container, axis=1))
    if outside.size:
        return reject("bounds", ids[outside[0]])

    # Dense pair checks suit small industrial loads. Contact has zero volume.
    x, y, z = (np.minimum(a[:, None], a) - np.maximum(b[:, None], b)
               for a, b in zip(hi.T, lo.T))
    footprints = (x > 0) & (y > 0)
    collisions = footprints & (z > 0)
    np.fill_diagonal(collisions,False)
    if collisions.any():
        i, j = np.argwhere(collisions)[0]
        volume = int(x[i, j] * y[i, j] * z[i, j])
        return reject("overlap", ids[i], ids[j], overlap_cm3=volume / 1000)

    # All supporting tops are disjoint after the overlap check. Every edge
    # strictly descends in z, so even adversarial layouts cannot form a cycle.
    contacts = (lo[:, 2, None] == hi[:, 2]) & footprints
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
    # Gather all edges once instead of allocating a NumPy array per upper box.
    below = [[] for _ in ids]
    upper, lower = contacts.nonzero()
    for i,j in zip(upper.tolist(),lower.tolist()):
        below[i].append(j)
    for i in sorted(range(len(ids)), key=lambda i: -positions[i][2]):
        limit = boxes[ids[i]]["max_load_kg"]
        if loads[i] > limit:
            return reject("crush_fragile", ids[i], load_kg=float(loads[i]),
                          max_load_kg=limit, crush_ratio=float(loads[i] / limit) if limit else None)
        if below[i]:
            force = loads[i] + masses[i]
            if len(below[i]) == 1:
                loads[below[i][0]] += force
            else:
                for j in below[i]:
                    loads[j] += force * Fraction(int(area[i,j]), int(support[i]))

    mass = sum(masses)
    cap = vehicle.payload_limit(manifest)
    if mass > cap:
        return reject("max_payload", *ids, payload_kg=mass, max_payload_kg=cap)
    moments = (mx,my,mz)
    cog = [v / (2 * mass) for v in moments]
    offsets = [abs(v - mass * length) for v, length in zip(moments, container)]
    if any(offsets[k] * 100 > pct * 2 * mass * container[k]
           for k, pct in enumerate((10, 15))):
        return reject("axle_balance", *ids, cog_mm=cog)
    flags = blocking_flags(lo, hi, dims, container, x, y, z)
    road = road_check(manifest, items, positions, sizes, flags)
    if "violation_type" in road:
        return road
    red_line = vehicle.load_line(manifest)
    if red_line is not None:
        high = np.flatnonzero(hi[:, 2] > red_line)
        if high.size:
            i = high[0]
            return reject("reefer_airflow", ids[i], top_mm=int(hi[i, 2]), limit_mm=red_line)
    stops = [b.get("stop_seq", 1) for b in items]
    if min(stops) != max(stops):
        stop = np.asarray(stops)
        rear = (hi[:, 0, None] <= lo[:, 0]) & (z > 0)
        above = (hi[:, 2, None] <= lo[:, 2]) & (x > 0)
        blocked = np.argwhere((stop[:, None] < stop) & (y > 0) & (rear | above))
        if blocked.size:
            i, j = blocked[0]
            return reject("lifo_blocked", ids[i], ids[j],
                          obstruction="rear" if rear[i,j] else "above")
    volume = sum(map(prod, sizes))
    fill = volume / prod(container)
    result = dict(valid=True, score=fill, utilization=fill, volume_mm3=volume,
                payload_kg=mass, max_payload_kg=cap, road_securement=road,
                axle_check="payload_and_cog_proxy", axle_weights_verified=False,
                cog_mm=cog, offset_pct=[50 * offsets[k] / (mass * container[k]) for k in (0, 1)],
                load_kg={i: float(f) for i, f in zip(ids, loads)},
                support_pct=dict(zip(ids, (100 * support / base).tolist())),
                stranded=sorted(boxes.keys() - seen))
    if vehicle.enabled(manifest):
        report = vehicle.evaluate_drive_cycle(manifest, layout, result,
                                              manifest.get("suspension", "air_ride"))
        if report["violation_type"]:
            return reject(report["violation_type"], *ids, vehicle_dynamics=report,
                          axle_weights_verified=report["axle_weights_verified"])
        result.update(axle_check="class8_beam", axle_weights_verified=True, vehicle_dynamics=report)
    return result
