"""Cooperative multi-miner portfolio combination and exact Shapley settlement (portfolio-v1).

Preserves v1 Epoch, verify, signature wire, and existing weights completely intact.
Each miner submits one verified truck; the validator solves exact set-cover over
P0 union novel patterns using exact integer/Fraction math and attributes marginal
fleet reduction via exact Shapley values.
"""
from __future__ import annotations

from collections import Counter
from copy import deepcopy
from fractions import Fraction
import json
from math import factorial

from . import benchmark_suite
from .bounds import compute_lower_bound, optimality_status
from .incentive import Epoch, commitment, digest, weights_v4
from .protocol import validate
from . import validator_node
from .verifier import orientations, verify

POLICY_ID = "portfolio-v1"
BASELINES = ("FFD", "BFD", "EP-Greedy")
MAX_TRUCKS = 4
VALIDATOR_UID = 0
DEFAULT_ROSTER_UIDS = (1, 2, 3)  # C=1, B=2, A=3
MAX_POLICY_ROSTER_SIZE = 3
MAX_POLICY_NOVEL_PATTERNS = 3
MAX_GENERIC_NOVEL_PATTERNS = 12


def round_half_to_even(num: int, den: int) -> int:
    """Exact integer round-half-to-even for non-negative rational num/den."""
    if type(num) is not int or type(den) is not int or num < 0 or den <= 0:
        raise ValueError(f"Expected int num>=0, den>0; got {num!r}, {den!r}")
    q, rem = divmod(num, den)
    twice = 2 * rem
    if twice > den:
        return q + 1
    if twice < den:
        return q
    return q + 1 if (q & 1) else q


def fraction_to_pair(value: Fraction) -> list[int]:
    """Canonical [numerator, denominator] representation with no floats."""
    if not isinstance(value, Fraction):
        value = Fraction(value)
    return [value.numerator, value.denominator]


def box_type_key(box: dict) -> str:
    """Canonical ASCII type encoding: sorted orientations + all box fields except id, size.

    Missing optional fields are preserved as absent (never filled with defaults).
    """
    allowed = sorted([list(o) for o in orientations(box)])
    attrs = {k: v for k, v in box.items() if k not in ("id", "size")}
    encoded = json.dumps(
        {"orientations": allowed, "attrs": attrs},
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
        ensure_ascii=True,
    )
    if not encoded.isascii():
        raise ValueError("Non-ASCII box attributes are not permitted in portfolio-v1")
    return encoded


def manifest_types(manifest: dict) -> dict:
    """Partition manifest boxes into sorted equivalence types with demand vector n."""
    ids_by_key: dict[str, list[str]] = {}
    for box in manifest["boxes"]:
        key = box_type_key(box)
        ids_by_key.setdefault(key, []).append(box["id"])
    types = tuple(sorted(ids_by_key.keys()))
    ids_by_type = tuple(tuple(sorted(ids_by_key[t])) for t in types)
    demand = tuple(len(group) for group in ids_by_type)
    box_type_index = {}
    for idx, group in enumerate(ids_by_type):
        for bid in group:
            box_type_index[bid] = idx
    return {
        "types": types,
        "demand": demand,
        "ids_by_type": ids_by_type,
        "box_type_index": box_type_index,
    }


def witness_digest(layout: list[dict]) -> str:
    """Deterministic digest of a single-truck concrete layout witness."""
    return digest("pt/witness/1", layout)


def pattern(manifest: dict, layout: list[dict], *, type_info: dict | None = None) -> tuple[int, ...]:
    """Compute verified count vector p for a single-truck layout against manifest.

    Raises ValueError if layout fails original manifest verification or contains
    unknown/duplicate IDs.
    """
    verdict = verify(manifest, layout)
    if not verdict["valid"]:
        raise ValueError(f"Layout failed verification: {verdict.get('violation_type')}")
    if type_info is None:
        type_info = manifest_types(manifest)
    counts = [0] * len(type_info["types"])
    seen = set()
    box_type_index = type_info["box_type_index"]
    for pl in layout:
        bid = pl["id"]
        if bid in seen or bid not in box_type_index:
            raise ValueError(f"Invalid or duplicate box ID in layout: {bid!r}")
        seen.add(bid)
        counts[box_type_index[bid]] += 1
    return tuple(counts)


def _check_complete_plan(
    manifest: dict,
    loads: list[tuple[dict, list[dict]]],
    *,
    max_trucks: int = MAX_TRUCKS,
) -> tuple[bool, str | None, list[list[dict]]]:
    """Verify a multi-truck plan against the original manifest: 1..max_trucks, exact ID partition."""
    if not loads:
        return False, "empty_plan", []
    if len(loads) > max_trucks:
        return False, f"exceeds_max_trucks:{len(loads)}>{max_trucks}", []

    expected_ids = Counter(b["id"] for b in manifest["boxes"])
    shipped_ids: Counter = Counter()
    layouts: list[list[dict]] = []
    for idx, (_, layout) in enumerate(loads):
        verdict = verify(manifest, layout)
        if not verdict["valid"]:
            return False, f"truck_{idx}_invalid:{verdict.get('violation_type')}", []
        for pl in layout:
            shipped_ids[pl["id"]] += 1
        layouts.append(deepcopy(layout))

    if shipped_ids != expected_ids:
        missing = sorted(expected_ids.keys() - shipped_ids.keys())
        extra = sorted(shipped_ids.keys() - expected_ids.keys())
        dup = sorted(k for k, v in shipped_ids.items() if v > 1)
        return (
            False,
            f"inventory_partition_mismatch:missing={len(missing)},extra={len(extra)},dup={len(dup)}",
            [],
        )
    return True, None, layouts


def build_reference(manifest: dict, *, max_trucks: int = MAX_TRUCKS) -> dict:
    """Build public reference pattern pool P0 from FFD, BFD, and EP-Greedy.

    Each baseline runs to residual completion via benchmark_suite.solve(name, m, False).
    Only 1..max_trucks plans with exact ID partition and original-manifest verification
    contribute patterns to P0. Any baseline failure/exceedance marks comparable=False
    (order published but excluded from scoring). Unexpected exceptions abort.
    """
    validate(manifest)
    type_info = manifest_types(manifest)
    baselines: dict[str, dict] = {}
    p0_witnesses: dict[tuple[int, ...], dict] = {}

    for name in BASELINES:
        try:
            loads, rejected = benchmark_suite.solve(name, manifest, False)
        except ValueError as exc:
            baselines[name] = {
                "ok": False,
                "reason": f"solver_failed:{exc}",
                "bins": None,
                "patterns": [],
                "rejected_proposals": {},
            }
            continue

        ok, reason, layouts = _check_complete_plan(manifest, loads, max_trucks=max_trucks)
        if not ok:
            baselines[name] = {
                "ok": False,
                "reason": reason,
                "bins": len(loads),
                "patterns": [],
                "rejected_proposals": rejected,
            }
            continue

        pats = []
        for layout in layouts:
            p = pattern(manifest, layout, type_info=type_info)
            wd = witness_digest(layout)
            pats.append(list(p))
            existing = p0_witnesses.get(p)
            if existing is None or (wd, name) < (existing["witness_digest"], existing["source"]):
                p0_witnesses[p] = {
                    "pattern": list(p),
                    "witness_digest": wd,
                    "layout": layout,
                    "source": name,
                }
        baselines[name] = {
            "ok": True,
            "reason": None,
            "bins": len(layouts),
            "patterns": pats,
            "rejected_proposals": rejected,
        }

    comparable = all(info["ok"] for info in baselines.values())
    sorted_p0 = [p0_witnesses[p] for p in sorted(p0_witnesses.keys())]
    return {
        "comparable": comparable,
        "baselines": baselines,
        "types": list(type_info["types"]),
        "demand": list(type_info["demand"]),
        "p0_patterns": [entry["pattern"] for entry in sorted_p0],
        "p0_witnesses": {
            tuple(entry["pattern"]): entry for entry in sorted_p0
        },
        "p0_count": len(sorted_p0),
    }


def cover(
    demand: tuple[int, ...] | list[int],
    pattern_entries: list[tuple[tuple[int, ...], str]],
    *,
    max_trucks: int = MAX_TRUCKS,
) -> tuple[int, tuple[tuple[int, ...], ...], tuple[str, ...]] | None:
    """Exact memoized set-cover DP D(r, k).

    D(0, k) = 0; D(r != 0, 0) = inf (None);
    D(r, k) = 1 + min D(r - p, k - 1) over nonzero p <= r covering the first
    positive coordinate of r.
    Tie-break: minimum truck count, then lexicographically smallest sorted
    pattern sequence, then lexicographically smallest sorted witness digest sequence.
    """
    target = tuple(demand)
    n_types = len(target)
    if any(type(x) is not int or x < 0 for x in target):
        raise ValueError("Demand must be non-negative integers")

    # Sort patterns lexicographically by count vector p, then witness digest.
    entries = sorted(
        (tuple(p), str(wd))
        for p, wd in pattern_entries
        if len(p) == n_types and any(x > 0 for x in p)
    )
    memo: dict[
        tuple[tuple[int, ...], int],
        tuple[int, tuple[tuple[int, ...], ...], tuple[str, ...]] | None,
    ] = {}

    def dp(r: tuple[int, ...], k: int):
        if all(x == 0 for x in r):
            return (0, (), ())
        if k == 0:
            return None
        key = (r, k)
        if key in memo:
            return memo[key]

        first = 0
        while r[first] == 0:
            first += 1

        best = None
        for p, wd in entries:
            if p[first] == 0:
                continue
            fits = True
            for i in range(n_types):
                if p[i] > r[i]:
                    fits = False
                    break
            if not fits:
                continue
            r_next = tuple(r[i] - p[i] for i in range(n_types))
            sub = dp(r_next, k - 1)
            if sub is None:
                continue
            sub_cost, sub_pats, sub_wds = sub
            paired = tuple(sorted(((p, wd), *zip(sub_pats, sub_wds))))
            cand = (
                1 + sub_cost,
                tuple(x[0] for x in paired),
                tuple(x[1] for x in paired),
            )
            if best is None or cand < best:
                best = cand

        memo[key] = best
        return best

    return dp(target, max_trucks)


def instantiate_cover(
    manifest: dict,
    pattern_seq: tuple[tuple[int, ...], ...] | list[tuple[int, ...]],
    witness_by_pattern: dict[tuple[int, ...], dict],
    *,
    type_info: dict | None = None,
) -> list[dict]:
    """Materialize concrete verified truck layouts for a chosen pattern sequence.

    Reused patterns draw remaining IDs of the exact same equivalence type in
    lexicographical order. Every instantiated truck is re-verified against the
    original manifest, and union/disjointness/count invariants are enforced.
    """
    if type_info is None:
        type_info = manifest_types(manifest)
    available = [list(group) for group in type_info["ids_by_type"]]
    box_type_index = type_info["box_type_index"]
    expected_ids = set(box_type_index.keys())
    used_ids: set[str] = set()
    trucks: list[dict] = []

    for truck_idx, p in enumerate(pattern_seq):
        p_tup = tuple(p)
        if p_tup not in witness_by_pattern:
            raise ValueError(f"Missing concrete witness for pattern {p_tup}")
        w = witness_by_pattern[p_tup]
        src_layout = w["layout"]
        # Validate witness belongs to this manifest and matches pattern p.
        src_pat = pattern(manifest, src_layout, type_info=type_info)
        if src_pat != p_tup:
            raise ValueError(
                f"Witness pattern mismatch for truck {truck_idx}: {src_pat} != {p_tup}"
            )

        instantiated: list[dict] = []
        # Deterministic ordering by source box ID before assigning lexicographically smallest unused ID.
        for pl in sorted(src_layout, key=lambda item: item["id"]):
            t_idx = box_type_index[pl["id"]]
            if not available[t_idx]:
                raise ValueError(f"Type {t_idx} exhausted while instantiating truck {truck_idx}")
            new_id = available[t_idx].pop(0)
            if new_id in used_ids:
                raise ValueError(f"Duplicate box ID across trucks: {new_id}")
            used_ids.add(new_id)
            instantiated.append(
                {
                    "id": new_id,
                    "pos": [int(v) for v in pl["pos"]],
                    "size": [int(v) for v in pl["size"]],
                }
            )

        verdict = verify(manifest, instantiated)
        if not verdict["valid"]:
            raise ValueError(
                f"Instantiated truck {truck_idx} failed original verify: {verdict.get('violation_type')}"
            )
        rechecked_pat = pattern(manifest, instantiated, type_info=type_info)
        if rechecked_pat != p_tup:
            raise ValueError(
                f"Instantiated truck {truck_idx} pattern drift: {rechecked_pat} != {p_tup}"
            )
        trucks.append(
            {
                "truck_index": truck_idx,
                "pattern": list(p_tup),
                "source": w.get("source", "miner"),
                "witness_digest": w["witness_digest"],
                "layout": instantiated,
                "box_ids": [pl["id"] for pl in instantiated],
                "volume_mm3": int(verdict["volume_mm3"]),
                "payload_kg": int(verdict["payload_kg"]),
            }
        )

    if used_ids != expected_ids or any(available):
        missing = sorted(expected_ids - used_ids)
        raise ValueError(f"Incomplete cover instantiation; residual IDs dropped: {missing}")

    return trucks


def _settle_v1_direct(manifest: dict, submissions: dict[int, list[dict]], order: list[int]) -> dict[int, dict]:
    """Run v1 Epoch settlement locally over raw {uid: layout} submissions."""
    inbox = Epoch(manifest, allow_empty_reference=True)
    for uid in order:
        if uid in submissions:
            layout = submissions[uid]
            inbox.commit(uid, commitment(manifest, uid, layout, f"portfolio-{uid}"))
    inbox.close()
    for uid in order:
        if uid in submissions:
            inbox.reveal(uid, submissions[uid], f"portfolio-{uid}")
    return inbox.settle()


def _validate_roster_boundary(
    roster_uids: tuple[int, ...] | list[int] | None,
    submissions: dict[int, list[dict]],
    v1_results: dict[int, dict] | None,
    *,
    validator_uid: int = VALIDATOR_UID,
    max_roster_size: int | None = MAX_POLICY_ROSTER_SIZE,
) -> list[int]:
    """Strictly validate miner roster and reject validator, duplicate, or unregistered UIDs."""
    if type(validator_uid) is not int or not 0 <= validator_uid <= 65535:
        raise ValueError(f"Invalid validator_uid: {validator_uid!r}")
    if roster_uids is None:
        all_uids = list(DEFAULT_ROSTER_UIDS)
    else:
        all_uids = list(roster_uids)

    if not all_uids:
        raise ValueError("Policy roster_uids must be non-empty")
    if max_roster_size is not None and len(all_uids) > max_roster_size:
        raise ValueError(
            f"Roster size {len(all_uids)} exceeds policy limit {max_roster_size}"
        )

    seen: set[int] = set()
    for uid in all_uids:
        if type(uid) is not int or not 1 <= uid <= 65535:
            raise ValueError(f"Invalid or forbidden miner UID in roster: {uid!r}")
        if uid == validator_uid:
            raise ValueError(f"Validator UID {validator_uid} cannot appear in miner roster")
        if uid in seen:
            raise ValueError(f"Duplicate UID in roster: {uid}")
        seen.add(uid)

    if type(submissions) is not dict:
        raise ValueError("submissions must be a dict mapping miner UID -> layout")
    for uid in submissions.keys():
        if type(uid) is not int or uid == validator_uid or uid not in seen:
            raise ValueError(
                f"Submission UID {uid!r} rejected: outside policy miner roster {all_uids}"
            )

    if v1_results is not None:
        if type(v1_results) is not dict:
            raise ValueError("v1_results must be a dict mapping miner UID -> verdict")
        for uid in v1_results.keys():
            if type(uid) is not int or uid == validator_uid or uid not in seen:
                raise ValueError(
                    f"v1_results UID {uid!r} rejected: outside policy miner roster {all_uids}"
                )

    return all_uids


def _settle_portfolio_core(
    manifest: dict,
    submissions: dict[int, list[dict]],
    *,
    roster_uids: tuple[int, ...] | list[int] | None = None,
    v1_results: dict[int, dict] | None = None,
    reference: dict | None = None,
    max_trucks: int = MAX_TRUCKS,
    validator_uid: int = VALIDATOR_UID,
    max_roster_size: int | None = MAX_POLICY_ROSTER_SIZE,
    max_novel_patterns: int = MAX_POLICY_NOVEL_PATTERNS,
) -> dict:
    validate(manifest)
    type_info = manifest_types(manifest)
    demand = type_info["demand"]
    bound = compute_lower_bound(manifest)
    ref = reference if reference is not None else build_reference(manifest, max_trucks=max_trucks)

    all_uids = _validate_roster_boundary(
        roster_uids,
        submissions,
        v1_results,
        validator_uid=validator_uid,
        max_roster_size=max_roster_size,
    )

    if v1_results is None:
        v1_results = _settle_v1_direct(manifest, submissions, all_uids)

    v1_summary = {}
    for uid in all_uids:
        vr = v1_results.get(uid)
        if vr is None:
            v1_summary[str(uid)] = {
                "uid": uid,
                "valid": False,
                "violation_type": "no_submission",
                "v1_score_positive": False,
            }
        else:
            v1_summary[str(uid)] = {
                "uid": uid,
                "valid": bool(vr.get("valid", False)),
                "violation_type": None if vr.get("valid") else vr.get("violation_type"),
                "v1_score_positive": bool(vr.get("score", 0.0) > 0.0),
                "layout_hash": vr.get("layout_hash"),
                "volume_mm3": int(vr["volume_mm3"]) if vr.get("valid") else None,
                "stranded_count": len(vr.get("stranded", [])) if vr.get("valid") else None,
            }

    if not ref["comparable"]:
        return {
            "policy": POLICY_ID,
            "comparable": False,
            "scored": False,
            "reason": "incomparable_reference",
            "types": list(type_info["types"]),
            "demand": list(demand),
            "roster_uids": all_uids,
            "baselines": ref["baselines"],
            "p0_count": ref["p0_count"],
            "b": None,
            "u": None,
            "savings": 0,
            "bound": bound,
            "optimality": optimality_status(bound, None, witnesses_verified=False),
            "v1": v1_summary,
            "novel_patterns": [],
            "subset_costs": {},
            "phi_by_uid": {str(u): [0, 1] for u in all_uids},
            "delta_by_uid": {str(u): 0 for u in all_uids},
            "trucks_without_uid": {str(u): None for u in all_uids},
            "baseline_trucks": [],
            "portfolio_trucks": [],
            "counterfactual_covers": {},
            "miner_patterns": {},
        }

    p0_witnesses: dict[tuple[int, ...], dict] = ref["p0_witnesses"]
    p0_entries = [(p, w["witness_digest"]) for p, w in p0_witnesses.items()]
    b_res = cover(demand, p0_entries, max_trucks=max_trucks)
    if b_res is None:
        raise ValueError("Comparable reference P0 unexpectedly failed to cover demand")
    b_cost, b_pats, _ = b_res

    # Collect valid miner submissions; group identical novel patterns into one vote.
    novel_uids_by_pattern: dict[tuple[int, ...], list[int]] = {}
    novel_witness: dict[tuple[int, ...], dict] = {}
    miner_patterns: dict[str, dict] = {}

    for uid in all_uids:
        vr = v1_results.get(uid)
        layout = submissions.get(uid)
        if not vr or not vr.get("valid") or layout is None:
            miner_patterns[str(uid)] = {
                "uid": uid,
                "valid": False,
                "pattern": None,
                "witness_digest": None,
                "in_p0": False,
                "novel": False,
            }
            continue
        p = pattern(manifest, layout, type_info=type_info)
        wd = witness_digest(layout)
        in_p0 = p in p0_witnesses
        miner_patterns[str(uid)] = {
            "uid": uid,
            "valid": True,
            "pattern": list(p),
            "witness_digest": wd,
            "in_p0": in_p0,
            "novel": not in_p0,
        }
        if not in_p0:
            novel_uids_by_pattern.setdefault(p, []).append(uid)
            existing = novel_witness.get(p)
            if existing is None or (wd, uid) < (existing["witness_digest"], existing["uid"]):
                novel_witness[p] = {
                    "pattern": list(p),
                    "witness_digest": wd,
                    "layout": deepcopy(layout),
                    "source": f"uid:{uid}",
                    "uid": uid,
                }

    novel_patterns = sorted(novel_uids_by_pattern.keys())
    m_novel = len(novel_patterns)
    if m_novel > max_novel_patterns:
        raise ValueError(
            f"Distinct novel pattern count {m_novel} exceeds limit {max_novel_patterns}"
        )

    # Exhaustive exact coalition evaluation over all 2^m subsets of N.
    all_witnesses = dict(p0_witnesses)
    all_witnesses.update(novel_witness)

    subset_results: dict[int, tuple[int, tuple[tuple[int, ...], ...], tuple[str, ...]]] = {}
    subset_costs_out: dict[str, int] = {}
    for mask in range(1 << m_novel):
        entries = list(p0_entries)
        for idx in range(m_novel):
            if mask & (1 << idx):
                p = novel_patterns[idx]
                entries.append((p, novel_witness[p]["witness_digest"]))
        res = cover(demand, entries, max_trucks=max_trucks)
        if res is None:
            raise ValueError(f"Coalition mask {mask} failed to cover demand despite P0")
        subset_results[mask] = res
        subset_costs_out[str(mask)] = res[0]

    full_mask = (1 << m_novel) - 1
    u_cost, u_pats, _ = subset_results[full_mask]
    if u_cost > b_cost:
        raise ValueError(f"Monotonicity violated: U={u_cost} > b={b_cost}")

    # Exact Shapley values phi(p) in Fraction.
    fact_m = factorial(m_novel)
    phi_by_pattern: dict[tuple[int, ...], Fraction] = {}
    for idx, p in enumerate(novel_patterns):
        bit = 1 << idx
        acc = Fraction(0)
        for mask in range(1 << m_novel):
            if mask & bit:
                continue
            s_size = mask.bit_count()
            coeff = Fraction(factorial(s_size) * factorial(m_novel - s_size - 1), fact_m)
            marginal = subset_results[mask][0] - subset_results[mask | bit][0]
            if marginal < 0:
                raise ValueError("Negative marginal contribution detected")
            acc += coeff * marginal
        if acc < 0:
            raise ValueError(f"Negative Shapley value for pattern {p}: {acc}")
        phi_by_pattern[p] = acc

    total_phi = sum(phi_by_pattern.values(), Fraction(0))
    if total_phi != Fraction(b_cost - u_cost):
        raise ValueError(f"Shapley efficiency violated: sum={total_phi} != b-U={b_cost - u_cost}")

    phi_uid: dict[int, Fraction] = {uid: Fraction(0) for uid in all_uids}
    for p, uids_for_p in novel_uids_by_pattern.items():
        share = phi_by_pattern[p] / len(uids_for_p)
        for uid in uids_for_p:
            phi_uid[uid] = share

    if sum(phi_uid.values(), Fraction(0)) != Fraction(b_cost - u_cost):
        raise ValueError("Per-UID Shapley sum violated efficiency")

    # Counterfactual removal Delta_i = B(N without UID i's unique contributions) - U.
    delta_by_uid: dict[str, int] = {}
    trucks_without_uid: dict[str, int] = {}
    mask_without_uid: dict[int, int] = {}
    for uid in all_uids:
        mask_wo = 0
        for idx, p in enumerate(novel_patterns):
            remaining_supporters = [u for u in novel_uids_by_pattern[p] if u != uid]
            if remaining_supporters:
                mask_wo |= 1 << idx
        mask_without_uid[uid] = mask_wo
        cost_wo = subset_results[mask_wo][0]
        delta_by_uid[str(uid)] = cost_wo - u_cost
        trucks_without_uid[str(uid)] = cost_wo

    # Materialize & re-verify concrete witnesses for baseline B(empty), portfolio B(N),
    # and every distinct counterfactual removal mask.
    baseline_trucks = instantiate_cover(manifest, b_pats, p0_witnesses, type_info=type_info)
    portfolio_trucks = instantiate_cover(manifest, u_pats, all_witnesses, type_info=type_info)

    counterfactual_covers: dict[str, dict] = {}
    instantiated_by_mask: dict[int, list[dict]] = {full_mask: portfolio_trucks}
    for uid in all_uids:
        m_wo = mask_without_uid[uid]
        if m_wo not in instantiated_by_mask:
            _, wo_pats, _ = subset_results[m_wo]
            instantiated_by_mask[m_wo] = instantiate_cover(
                manifest, wo_pats, all_witnesses, type_info=type_info
            )
        counterfactual_covers[str(uid)] = {
            "removed_uid": uid,
            "mask": m_wo,
            "trucks": subset_results[m_wo][0],
            "delta": delta_by_uid[str(uid)],
            "layouts": instantiated_by_mask[m_wo],
        }

    # Check LB <= U (aborts on LB > U).
    opt = optimality_status(bound, u_cost, witnesses_verified=True)

    novel_records = [
        {
            "index": idx,
            "pattern": list(p),
            "uids": sorted(novel_uids_by_pattern[p]),
            "witness_digest": novel_witness[p]["witness_digest"],
            "phi": fraction_to_pair(phi_by_pattern[p]),
        }
        for idx, p in enumerate(novel_patterns)
    ]

    return {
        "policy": POLICY_ID,
        "comparable": True,
        "scored": True,
        "reason": None,
        "types": list(type_info["types"]),
        "demand": list(demand),
        "roster_uids": all_uids,
        "baselines": ref["baselines"],
        "p0_count": ref["p0_count"],
        "p0_patterns": ref["p0_patterns"],
        "b": b_cost,
        "u": u_cost,
        "savings": b_cost - u_cost,
        "bound": bound,
        "optimality": opt,
        "v1": v1_summary,
        "novel_patterns": novel_records,
        "subset_costs": subset_costs_out,
        "phi_by_uid": {str(u): fraction_to_pair(phi_uid[u]) for u in all_uids},
        "delta_by_uid": delta_by_uid,
        "trucks_without_uid": trucks_without_uid,
        "baseline_trucks": baseline_trucks,
        "portfolio_trucks": portfolio_trucks,
        "counterfactual_covers": counterfactual_covers,
        "miner_patterns": miner_patterns,
        "cooperative_multi_pattern": (
            u_cost < b_cost
            and m_novel >= 2
            and all(subset_results[1 << i][0] > u_cost for i in range(m_novel))
        ),
    }


def settle_portfolio(
    manifest: dict,
    submissions: dict[int, list[dict]],
    *,
    roster_uids: tuple[int, ...] | list[int] | None = None,
    v1_results: dict[int, dict] | None = None,
    reference: dict | None = None,
    max_trucks: int = MAX_TRUCKS,
    validator_uid: int = VALIDATOR_UID,
) -> dict:
    """Settle one order under strict portfolio-v1 policy boundaries.

    - Runs protocol.validate(manifest).
    - Strictly enforces registered miner roster boundary (max 3 miner UIDs,
      rejects validator UID 0, duplicate UIDs, and unregistered UIDs).
    - Strictly caps distinct novel patterns at 3 per round.
    - Keeps v1 verdicts/scores separate from portfolio Shapley attribution.
    - Valid partial proposals with v1 score == 0 still participate as candidates.
    - Enforces phi >= 0, sum(phi) == b - U, null player == 0, LB <= U, and full
      concrete witness re-verification.
    """
    return _settle_portfolio_core(
        manifest,
        submissions,
        roster_uids=roster_uids,
        v1_results=v1_results,
        reference=reference,
        max_trucks=max_trucks,
        validator_uid=validator_uid,
        max_roster_size=MAX_POLICY_ROSTER_SIZE,
        max_novel_patterns=MAX_POLICY_NOVEL_PATTERNS,
    )


def settle_portfolio_generic(
    manifest: dict,
    submissions: dict[int, list[dict]],
    *,
    roster_uids: tuple[int, ...] | list[int],
    v1_results: dict[int, dict] | None = None,
    reference: dict | None = None,
    max_trucks: int = MAX_TRUCKS,
    max_novel_patterns: int = MAX_GENERIC_NOVEL_PATTERNS,
    validator_uid: int = VALIDATOR_UID,
) -> dict:
    """Generic exact Shapley coalition settlement helper for multi-UID family tests (e.g. 1/5/100 UIDs).

    Still rejects validator UID 0, duplicate UIDs, and unregistered UIDs outside roster_uids,
    while allowing >3 UIDs in the same pattern family for Sybil/family-sum invariance checks.
    """
    if max_novel_patterns < 1 or max_novel_patterns > MAX_GENERIC_NOVEL_PATTERNS:
        raise ValueError(f"max_novel_patterns must be in 1..{MAX_GENERIC_NOVEL_PATTERNS}")
    return _settle_portfolio_core(
        manifest,
        submissions,
        roster_uids=roster_uids,
        v1_results=v1_results,
        reference=reference,
        max_trucks=max_trucks,
        validator_uid=validator_uid,
        max_roster_size=None,
        max_novel_patterns=max_novel_patterns,
    )


def settle_transcript(row: dict, *, roster_uids: tuple[int, ...] | list[int] | None = None) -> dict:
    """Re-verify a validator_node.run() transcript via validator_node.settle and settle portfolio-v1.

    Scored miner layouts are derived strictly from authenticated reveal envelopes
    (never from unlinked submission fields).
    """
    manifest = row["manifest"]
    nonce = row["nonce"]
    validate(manifest)
    cid = digest("challenge", manifest, nonce)
    v1_results = validator_node.settle(row)

    miners_map = row["miners"]
    inferred_uids = sorted(int(k) for k in miners_map.keys())
    target_roster = list(roster_uids) if roster_uids is not None else inferred_uids
    target_set = set(target_roster)

    submissions: dict[int, list[dict]] = {}
    for uid in row["commit_order"]:
        if uid not in target_set:
            raise ValueError(f"Commit order UID {uid} outside policy roster {target_roster}")
        rec = miners_map[str(uid)]
        if "reveal" not in rec:
            continue
        if rec["reveal"] is None:
            if rec.get("reveal_status") == "missing" and isinstance(rec.get("error"), str) and rec["error"]:
                continue
            raise ValueError(f"Malformed null reveal envelope for UID {uid}")
        peer = validator_node.Peer(uid, rec["address"], "", 0)
        opening = validator_node.check_reply(peer, "reveal", rec["reveal"], cid, rec["reveal_nonce"])
        submissions[uid] = opening["layout"]

    return settle_portfolio(
        manifest,
        submissions,
        roster_uids=target_roster,
        v1_results=v1_results,
    )


def quantize_round_weights(
    scores_by_uid: dict[int, Fraction],
    *,
    version_key: int = 1,
    allowed_uids: tuple[int, ...] | list[int] | set[int] | None = None,
    validator_uid: int = VALIDATOR_UID,
) -> dict:
    """Quantize exact Fraction round totals into uint16 weights via round-half-to-even.

    - Never carries scores across rounds.
    - Rejects validator UID 0, out-of-range UIDs, and UIDs outside allowed_uids.
    - If sum(s) == 0 -> ABSTAIN (do not broadcast).
    - Cross-checks against existing incentive.weights_v4 unsigned plan.
    - Aborts on mismatch, positive score rounding to zero, or UID range violation.
    """
    if not scores_by_uid:
        return {
            "decision": "ABSTAIN",
            "abstained": True,
            "uids": [],
            "weights": [],
            "version_key": version_key,
            "signed": False,
            "broadcast": False,
            "weights_v4_matched": True,
        }

    allowed_set = set(allowed_uids) if allowed_uids is not None else None
    sorted_uids = sorted(scores_by_uid.keys())
    for uid in sorted_uids:
        if type(uid) is not int or not 1 <= uid <= 65535 or uid == validator_uid:
            raise ValueError(f"Miner UID out of allowed bounds or validator UID forbidden: {uid!r}")
        if allowed_set is not None and uid not in allowed_set:
            raise ValueError(f"UID {uid} outside allowed policy roster {sorted(allowed_set)}")
        val = scores_by_uid[uid]
        if not isinstance(val, Fraction) or val < 0:
            raise ValueError(f"Expected non-negative Fraction score for UID {uid}: {val!r}")

    total = sum(scores_by_uid.values(), Fraction(0))
    if total == 0:
        return {
            "decision": "ABSTAIN",
            "abstained": True,
            "uids": [],
            "weights": [],
            "version_key": version_key,
            "signed": False,
            "broadcast": False,
            "weights_v4_matched": True,
        }

    s_max = max(scores_by_uid.values())
    uids: list[int] = []
    weights: list[int] = []
    for uid in sorted_uids:
        s_i = scores_by_uid[uid]
        if s_i == 0:
            continue
        scaled = Fraction(65535) * s_i / s_max
        q_i = round_half_to_even(scaled.numerator, scaled.denominator)
        if q_i <= 0:
            raise ValueError(
                f"Positive score loss during uint16 quantization for UID {uid}: {s_i} -> {q_i}"
            )
        if q_i > 65535:
            raise ValueError(f"Quantized weight exceeds uint16 max for UID {uid}: {q_i}")
        uids.append(uid)
        weights.append(q_i)

    # Mandatory cross-check against existing weights_v4 unsigned quantization.
    v4_plan = weights_v4(
        sorted_uids,
        [float(scores_by_uid[u]) for u in sorted_uids],
        version_key,
    )
    if v4_plan["uids"] != uids or v4_plan["weights"] != weights:
        raise ValueError(
            f"Quantization mismatch vs weights_v4: exact={(uids, weights)} "
            f"vs weights_v4={(v4_plan['uids'], v4_plan['weights'])}"
        )

    return {
        "decision": "SET_WEIGHTS",
        "abstained": False,
        "uids": uids,
        "weights": weights,
        "version_key": version_key,
        "signed": False,
        "broadcast": False,
        "weights_v4_matched": True,
    }
