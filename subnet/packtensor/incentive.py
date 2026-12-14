"""Local commit inbox, deterministic settlement and miner-side Yuma ranks."""
from hashlib import sha256
import json
from math import isfinite, prod
from time import perf_counter_ns

from .solvers import MinerA_FFD
from .verifier import reject, verify


def digest(*fields):
    return sha256(json.dumps(fields, sort_keys=True, separators=(",", ":"),
                             allow_nan=False).encode()).hexdigest()


def commitment(m, uid, layout, nonce):
    return digest("commit-v1", m, uid, layout, nonce)


def geometry(m, layout):
    """After verification, ignore ordering, interchangeable IDs, translation and mirrors."""
    boxes = {b["id"]: b for b in m["boxes"]}
    left = min(p["pos"][0] for p in layout)
    right = max(p["pos"][0]+p["size"][0] for p in layout)
    front = min(p["pos"][1] for p in layout)
    back = max(p["pos"][1]+p["size"][1] for p in layout)
    variants = [[],[],[],[]]
    for p in layout:
        x,y,z = p["pos"]
        a,b,c = p["size"]
        box = boxes[p["id"]]
        attrs = (z,a,b,c,box["item_class"],box["kg"],box["max_load_kg"],box["rotations"])
        if ("material" in box or "stop_seq" in box or "lashing_capacity_daN" in box
                or box.get("hazmat_class","NONE") != "NONE"):
            attrs += (box.get("stop_seq", 1), box.get("material", ""), box.get("lashing_capacity_daN", -1))
        if box.get("hazmat_class","NONE") != "NONE":
            attrs += (box["hazmat_class"],)
        u,v = x-left,y-front
        r,s = right-x-a,back-y-b
        variants[0].append((u,v,attrs))
        variants[1].append((u,s,attrs))
        variants[2].append((r,v,attrs))
        variants[3].append((r,s,attrs))
    for variant in variants:
        variant.sort()
    return variants


def canonical(m, layout):
    return geometry_hash(m, geometry(m,layout))


def geometry_hash(m, variants):
    # Preserve the public v1 hash representation.
    rows = [(2*x,2*y,*attrs) for x,y,attrs in min(variants)]
    return digest("geometry-v1", m["seed"], rows)


def same_family(anchor, variants):
    """Match attributes and relative positions, independently of translations or mirrors.

    Cluster against the first member only so a chain of small shifts cannot
    join two distant layouts. This is additional to the exact hash check.
    """
    for candidate in variants:
        if len(anchor) != len(candidate):
            continue
        deltas = []
        for (x,y,a),(u,v,b) in zip(anchor,candidate):
            if a != b:
                break
            deltas.append((u-x,v-y))
        else:
            if all(max(d)-min(d) <= 4 for d in zip(*deltas)):
                return True
    return False


def reward(utilization, baseline, complete):
    return max(0.0, utilization-baseline)**2 * (2 if complete else 1)


class Epoch:
    """Commit order comes from validator receipt order, never a miner timestamp."""
    def __init__(self, manifest, *, allow_empty_reference=False):
        self.m = manifest
        base = verify(manifest, MinerA_FFD().solve(manifest))
        if not base["valid"] and allow_empty_reference:
            # Arbitrary cargo can defeat FFD. An invalid baseline packs zero.
            base = dict(valid=True, utilization=0., volume_mm3=0)
        if not base["valid"]:
            raise ValueError("Invalid reference baseline")
        self.baseline = base["utilization"]
        self.base_volume = base["volume_mm3"]
        self.seals = {}
        self.reveals = {}
        self.shapes = {}
        self.phase = "commit"

    def commit(self, uid, seal):
        if self.phase != "commit" or uid in self.seals:
            raise ValueError("Closed or duplicate commit")
        self.seals[uid] = seal

    def close(self):
        if self.phase != "commit":
            raise ValueError("Already closed")
        self.phase = "reveal"

    def reveal(self, uid, layout, nonce):
        if self.phase != "reveal" or uid not in self.seals or uid in self.reveals:
            raise ValueError("Out of phase or unknown reveal")
        start = perf_counter_ns()
        result = verify(self.m, layout)
        if result["valid"]:
            if commitment(self.m, uid, layout, nonce) != self.seals[uid]:
                result = reject("commit_mismatch")
            else:
                variants = geometry(self.m,layout)
                result["layout_hash"] = geometry_hash(self.m,variants)
                self.shapes[uid] = [sorted(v,key=lambda p:(p[2],p[0],p[1])) for v in variants]
                result["score"] = 0.0  # Only settlement can allocate a tier.
        result["verify_ms"] = (perf_counter_ns()-start)/1e6
        self.reveals[uid] = result

    def settle(self):
        if self.phase != "reveal":
            raise ValueError("No open reveal window")
        self.phase = "settled"
        claims, results, tiers = {}, {}, {}
        capacity = prod(self.m["container"])
        for uid in self.seals:
            start = perf_counter_ns()
            r = self.reveals.get(uid, reject("no_reveal"))
            if r["valid"]:
                key = r["layout_hash"]
                if key in claims:
                    r = reject("clone_replay", *sorted(b["id"] for b in self.m["boxes"]
                                                       if b["id"] not in r["stranded"]),
                               first_uid=claims[key], layout_hash=key, verify_ms=r["verify_ms"])
                else:
                    claims[key] = uid
                    # Integer 5-bp bands of improvement over the reference.
                    # A positive partial band gets the same pool regardless
                    # of the number, geometry or order of submissions.
                    gain = r["volume_mm3"] - self.base_volume
                    if gain > 0:
                        band = (gain * 2000 + capacity - 1) // capacity
                        trucks = 2 if r["stranded"] else 1
                        families = tiers.setdefault((trucks, band), [])
                        shape = self.shapes[uid]
                        for anchor, members in families:
                            if same_family(anchor, shape):
                                members.append(r)
                                break
                        else:
                            families.append((shape[0],[r]))
            r["verify_ms"] = r.get("verify_ms",0) + (perf_counter_ns()-start)/1e6
            results[uid] = r
        for (trucks, band), families in tiers.items():
            # Direct UID splitting alone lets near-copies steal a tied
            # competitor's share. Divide that fixed pool into equal family
            # subtiers first, then split equally among their eligible UIDs.
            pool = reward(band / 2000, 0, trucks == 1) / len(families)
            for _,members in families:
                for member in members:
                    member["score"] = pool / len(members)
        return results


def normalize(row):
    if not row or any(not isfinite(x) or x < 0 for x in row):
        raise ValueError("Invalid weights")
    total = sum(row)
    return [x / total if total else 0.0 for x in row]


def yuma(rows, stakes, kappa=.5):
    """Stake-supported clipping and normalized miner incentive, excluding bonds."""
    if len(rows) != len(stakes) or not 0 < kappa <= 1 or len(set(map(len,rows))) != 1:
        raise ValueError("Malformed votes")
    stakes = normalize(stakes)
    if not sum(stakes):
        raise ValueError("No stake")
    ranks = []
    for column in zip(*map(normalize,rows)):
        cumulative = 0
        for threshold,stake in sorted(zip(column,stakes),reverse=True):
            cumulative += stake
            if cumulative >= kappa:
                break
        ranks.append(sum(s*min(w,threshold) for s,w in zip(stakes,column)))
    return normalize(ranks)


def weights_v4(uids, weights, version_key, schedule=None, public_key=None, encrypt=None):
    """Return an unsigned plan. Real timelock requires a compatible native binding."""
    if (len(set(uids)) != len(uids) or len(weights) != len(uids)
            or any(type(i) is not int or not 0 <= i <= 65535 for i in uids)):
        raise ValueError("Bad UIDs")
    normalized = normalize(weights)
    if not max(normalized):
        raise ValueError("No eligible miners")
    pairs = [(uid, round(65535*w/max(normalized))) for uid,w in zip(uids,normalized)
             if round(65535*w/max(normalized))]
    plan = dict(commit_reveal_version=4, uids=[p[0] for p in pairs],
                weights=[p[1] for p in pairs], version_key=version_key,
                encrypted=False, broadcast=False)
    if schedule is None:
        return plan
    if not isinstance(public_key, bytes) or len(public_key) != 32:
        raise ValueError("Expected a 32-byte public validator identifier")
    if encrypt is None:
        from bittensor_drand import get_encrypted_commit_v2 as encrypt
    fields = ("last_epoch_block", "pending_epoch_at", "subnet_epoch_index", "tempo",
              "blocks_since_last_step", "current_block", "subnet_reveal_period_epochs", "block_time")
    ciphertext, reveal_round = encrypt(uids=plan["uids"], weights=plan["weights"],
                                      version_key=version_key, hotkey=public_key,
                                      **{k:schedule[k] for k in fields})
    if not ciphertext or reveal_round <= 0:
        raise ValueError("Timelock encryption failed")
    return dict(commit_reveal_version=4, encrypted=True, broadcast=False,
                commit="0x"+bytes(ciphertext).hex(), reveal_round=reveal_round)
