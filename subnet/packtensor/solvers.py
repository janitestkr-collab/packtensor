"""Unit-load builders. Pallets are bundled into compatible vertical stacks first."""
from collections import defaultdict
from itertools import permutations
from math import ceil, exp, prod
from random import Random

from .verifier import verify
from .vehicle_dynamics import (FIFTH, LIMITS, WB, axle_weights, effective_span, enabled,
                               load_line, payload_limit, stack_factor, vehicle_inputs)


def stop(column):
    return column[0].get("stop_seq", 1)


def stacks(manifest):
    max_height = load_line(manifest) or manifest["container"][2]
    cap = payload_limit(manifest)
    factor = stack_factor(manifest)
    groups = defaultdict(list)
    for b in manifest["boxes"]:
        groups[b.get("stop_seq", 1), tuple(b["size"][:2])].append(b)
    result = []
    for group in groups.values():
        columns = []
        ordered = sorted(group, key=lambda b: (-b["max_load_kg"], -b["kg"], b["id"]))
        # Reserve strong bases for non-stackable tops with the same footprint.
        if factor > 1:
            lightest = min(b["kg"] for b in ordered)
            tops = sum(b["max_load_kg"] < lightest*factor for b in ordered)
            reserve = min(tops, len(ordered)-tops)
            columns = [[b] for b in ordered[:reserve]]
            ordered = ordered[reserve:]
        for b in ordered:
            for column in columns:
                if (sum(p["size"][2] for p in column) + b["size"][2] > max_height
                        or sum(p["kg"] for p in column) + b["kg"] > cap):
                    continue
                if all((sum(p["kg"] for p in column[i+1:]) + b["kg"])*factor <= lower["max_load_kg"]
                       for i, lower in enumerate(column)):
                    column.append(b)
                    break
            else:
                columns.append([b])
        result.extend(columns)
    return sorted(result, key=lambda c: (-stop(c), -sum(prod(b["size"]) for b in c)))


def expand(m, plan):
    # Center the occupied envelope, then translate toward the mass target
    # within the available clearance. All relative contacts stay unchanged.
    if not plan:
        return []
    # Truncate by whole columns when the payload binds. Residuals get a new truck.
    cap = payload_limit(m)
    if sum(b["kg"] for *_, col in plan for b in col) > cap:
        kept = []
        for row in plan:
            kg = sum(b["kg"] for b in row[-1])
            if kg <= cap:
                kept.append(row)
                cap -= kg
        plan = kept
        if not plan:
            return []
    shift = []
    for k in (0, 1):
        length = m["container"][k]
        end = max(p[k] + p[k+2] for p in plan)
        mass = sum(b["kg"] for *_, column in plan for b in column)
        moment = sum((2*p[k] + p[k+2]) * b["kg"] for p in plan for b in p[-1])
        target = round((length - moment / mass) / 2)
        if k == 0 and enabled(m):
            # Translate the whole plan rearward if centering overloads the drive.
            cold, tare, rear = vehicle_inputs(m)
            ax = axle_weights(mass, moment/(2*mass), length, cold,
                              cab_type=m.get("cab_type","day_cab"),
                              container_tare_kg=tare, trailer_axle_x_mm=rear)
            excess = ax["drive_tandem_kg"] - LIMITS["drive_tandem_kg"]
            target = max(target, ceil(excess * effective_span(rear) * WB / ((WB-FIFTH)*mass)))
        shift.append(max(0, min(length - end, target)))
    layout = []
    for x, y, a, b, column in plan:
        z = 0
        for item in column:
            h = item["size"][2]
            layout.append(dict(id=item["id"], pos=[x+shift[0], y+shift[1], z], size=[a,b,h]))
            z += h
    return layout


class MinerA_FFD:
    """First-fit decreasing shelves with inbound pallet orientation retained."""
    def solve(self, m):
        length, width, _ = m["container"]
        shelves, plan = [], []
        columns = stacks(m)
        if any("stop_seq" in b for b in m["boxes"]):
            columns.sort(key=lambda c: (-stop(c), -c[0]["size"][0]))
        for column in columns:
            a, b, _ = column[0]["size"]
            if b > width:
                continue
            for shelf in shelves:
                if a <= shelf[1] and shelf[2] + b <= width:
                    break
            else:
                start = sum(row[1] for row in shelves)
                if start + a > length:
                    continue
                shelf = [start, a, 0]
                shelves.append(shelf)
            plan.append((shelf[0], shelf[2], a, b, column))
            shelf[2] += b
        return expand(m, plan)


class RotatingFFD:
    """Same column order as A, with both legal horizontal rotations per shelf."""
    def solve(self, m):
        length, width, _ = m["container"]
        shelves, plan = [], []
        for column in stacks(m):
            a, b, _ = column[0]["size"]
            choices = [(x,y) for x,y in ((a,b),(b,a)) if y <= width]
            fit = next(((s,x,y) for s in shelves for x,y in choices
                        if x <= s[1] and s[2]+y <= width), None)
            if fit:
                shelf,x,y = fit
            else:
                start = sum(s[1] for s in shelves)
                if not choices or start + min(choices)[0] > length:
                    continue
                x,y = min(choices)
                shelf = [start,x,0]
                shelves.append(shelf)
            plan.append((shelf[0],shelf[2],x,y,column))
            shelf[2] += y
        return expand(m,plan)


def extreme(m, sequence):
    length, width, _ = m["container"]
    plan, points = [], {(0,0)}
    for column, turn in sequence:
        a, b, _ = column[0]["size"]
        if turn:
            a,b = b,a
        for x,y in sorted(points):
            if x+a > length or y+b > width:
                continue
            if any(x < u+c and u < x+a and y < v+d and v < y+b for u,v,c,d,_ in plan):
                continue
            plan.append((x,y,a,b,column))
            points.remove((x,y))
            points.update(((x+a,y), (x,y+b), (x+a,0), (0,y+b)))
            break
    return expand(m, plan)


def merit(m, layout):
    result = verify(m, layout)
    if not result["valid"]:
        return -1
    return result["utilization"] - sum(result["offset_pct"]) * 0.0001


class MinerB_ExtremePointsSA:
    def solve(self, m, starts=6, steps=80):
        rng = Random(m["seed"])
        best, value = [], -1
        for start in range(starts):
            order = [(col, not start and col[0]["size"][0] < col[0]["size"][1])
                     for col in stacks(m)]
            if start:
                rng.shuffle(order)
            current = -1
            for i in range(steps):
                new = order.copy()
                if i and len(order) >= 2:
                    j,k = rng.sample(range(len(order)), 2)
                    if rng.random() < .45:
                        new[j] = (new[j][0], not new[j][1])
                    else:
                        new[j],new[k] = new[k],new[j]
                new.sort(key=lambda pair: -stop(pair[0]))
                layout = extreme(m, new)
                score = merit(m, layout)
                if score > value:
                    best, value = layout, score
                if score >= current or rng.random() < exp((score-current)/(.07 * .94**i)):
                    order, current = new, score
        return best


def wall_beam(m, columns, beam_width):
    """Extend the front face by one or two stacks. Prefer dense flush walls."""
    length, width, _ = m["container"]
    variants = [tuple(dict.fromkeys(((a,b),(b,a)))) for a,b,_ in
                (c[0]["size"] for c in columns)]
    if m.get("road_securement") or any("material" in b for b in m["boxes"]):
        for i, choices in enumerate(variants):
            height = max(b["size"][2] for b in columns[i])
            stable = tuple((a,b) for a,b in choices if 8*height <= 10*a and 5*height <= 10*b
                           and a <= length and b <= width)
            variants[i] = stable or choices
    stops = list(map(stop, columns))
    beam = [(0, tuple(range(len(columns))), [], 0)]
    best, high = [], 0
    while beam:
        candidates = {}
        for x, remaining, plan, packed in beam:
            current = max(stops[k] for k in remaining)
            for i in remaining:
                if stops[i] != current:
                    continue
                for a,b in variants[i]:
                    if x+a > length or b > width:
                        continue
                    first = (x,0,a,b,columns[i])
                    options = [(a, (i,), [first], a*b)]
                    for j in remaining:
                        if j <= i or stops[j] != current:
                            continue
                        for c,d in variants[j]:
                            if b+d <= width and x+c <= length:
                                options.append((max(a,c), (i,j),
                                                [first,(x,b,c,d,columns[j])], a*b+c*d))
                    for depth, selected, wall, area in options:
                        end = x + depth
                        rest = tuple(k for k in remaining if k not in selected)
                        total = packed + area
                        if total > high:
                            best, high = plan+wall, total
                        key = end,rest
                        if rest and (key not in candidates or candidates[key][3] < total):
                            candidates[key] = (end,rest,plan+wall,total)
        beam = sorted(candidates.values(), key=lambda state:
                      (-state[3]/state[0], -state[3]))[:beam_width]
    return best


class MinerC_WallBeamLNS:
    def solve(self, m, beam_width=8, rounds=10, *, wall_builder=wall_beam):
        plan = wall_builder(m, stacks(m), beam_width)
        best = expand(m, plan)
        score = merit(m, best)
        rng = Random(m["seed"]+"-repair")
        # Destroy three entire walls, then reinsert in all orders and
        # both lateral orientations. The objective breaks fill ties by CoG.
        walls = defaultdict(list)
        for p in plan:
            walls[p[0]].append(p)
        rows = list(walls.values())
        for _ in range(rounds):
            chosen = rng.sample(range(len(rows)), min(3,len(rows)))
            old = [rows[j] for j in chosen]
            for perm in permutations(old):
                trial = rows.copy()
                for j, wall in zip(chosen,perm):
                    trial[j] = wall[::-1] if rng.randrange(2) else wall
                candidate, x = [], 0
                for wall in trial:
                    y = 0
                    for _,_,a,b,column in wall:
                        candidate.append((x,y,a,b,column))
                        y += b
                    x += max(t[2] for t in wall)
                layout = expand(m, candidate)
                value = merit(m, layout)
                if value > score:
                    best, score, rows = layout, value, trial
        return best


class MinerD_Cheater:

    extra_modes = {"reefer_airflow_block": "reefer_airflow",
                   "lifo_violation": "lifo_blocked", "road_tipping": "road_tipping"}

    modes = ("overlap", "floating_gravity", "crush_fragile", "clone_replay", *extra_modes)

    @classmethod
    def attacks(cls, m):
        return tuple(k for k in cls.modes
                     if k != "reefer_airflow_block" or "reefer_max_load_height_mm" in m)

    def solve(self, m, winner, mode):
        from copy import deepcopy
        result = deepcopy(winner)
        if mode == "hazmat_segregation":
            # Force the two restricted articles into the same load.
            a,b = m["boxes"]
            return expand(m, [(0,0,*a["size"][:2],[a]),(a["size"][0],0,*b["size"][:2],[b])])
        if mode == "axle_overload":
            for p in result:
                p["pos"][0] -= 1000
            return result
        if mode == "clone_replay":
            return result[::-1]
        if mode in self.extra_modes:
            # Isolate each violation with a partial, otherwise legitimate load.
            boxes = m["boxes"]
            if mode == "road_tipping":
                tall = next(b for b in boxes if 8*b["size"][2] > 10*min(b["size"][:2]))
                a, b = sorted(tall["size"][:2])
                return expand(m, [(0,0,a,b,[tall])])
            if mode == "reefer_airflow_block":
                lower, upper = [max((b for b in boxes if (b["max_load_kg"] == 25) == fragile),
                                    key=lambda b:b["size"][2]) for fragile in (False,True)]
                a,b = sorted(lower["size"][:2], reverse=True)
                return expand(m, [(0,0,a,b,[lower,upper])])
            early, late = min(boxes,key=lambda b:b["stop_seq"]), max(boxes,key=lambda b:b["stop_seq"])
            a,b = sorted(early["size"][:2], reverse=True)
            c,d = sorted(late["size"][:2], reverse=True)
            return expand(m, [(0,0,a,b,[early]),(a,0,c,d,[late])])
        floor, top = result[0],result[1]
        if mode == "overlap":
            top["pos"][2] -= 1
        elif mode == "floating_gravity":
            top["pos"][2] += 1
        elif mode == "crush_fragile":
            boxes = {b["id"]:b for b in m["boxes"]}
            for p in result:
                if p["pos"][2] and boxes[p["id"]]["max_load_kg"] < boxes[floor["id"]]["kg"] and p["pos"][:2] == floor["pos"][:2]:
                    # Reverse the entire stack, preserving total height.
                    stack = [t for t in result if t["pos"][:2] == floor["pos"][:2]]
                    z = 0
                    for t in reversed(stack):
                        t["pos"][2] = z
                        z += t["size"][2]
                    break
            else:
                raise ValueError("Need a fragile stack")
        else:
            raise ValueError(mode)
        return result
