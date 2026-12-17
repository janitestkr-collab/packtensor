"""Exact integer lower-bound certificates (volume, weight, and dual-grid cuts).

All divisions use exact integer ceiling arithmetic. No floating-point numbers
participate in any bound computation or witness verification.
"""
from __future__ import annotations

from math import prod

from . import vehicle_dynamics as vehicle
from .verifier import orientations

GRID_MAX_K = 8


def ceil_div(num: int, den: int) -> int:
    """Exact integer ceil(num / den) for num >= 0 and den > 0."""
    if type(num) is not int or type(den) is not int or num < 0 or den <= 0:
        raise ValueError(f"ceil_div expects int num>=0, den>0; got {num!r}, {den!r}")
    if num == 0:
        return 0
    return (num + den - 1) // den


def grid_plane_hits(side: int, length: int, k: int) -> int:
    """Minimum number of open-interval intersections with planes j*L/(k+1), j=1..k.

    g(d, L, k) = max(0, ceil((k + 1) * d / L) - 1).
    Face contacts do not count because the interval is open.
    """
    if (
        type(side) is not int
        or type(length) is not int
        or type(k) is not int
        or side <= 0
        or length <= 0
        or k <= 0
    ):
        raise ValueError("grid_plane_hits expects positive integers")
    hits = ceil_div((k + 1) * side, length) - 1
    return hits if hits > 0 else 0


def effective_container(manifest: dict) -> tuple[int, int, int]:
    """Container dimensions in mm with verifier-identical load_line height cap."""
    lx, ly, lz = manifest["container"]
    if any(type(v) is not int or v <= 0 for v in (lx, ly, lz)):
        raise ValueError("Container dimensions must be positive integers")
    red_line = vehicle.load_line(manifest)
    if red_line is not None:
        if type(red_line) is not int or red_line <= 0:
            raise ValueError("Invalid load_line")
        lz = min(lz, red_line)
    return (lx, ly, lz)


def _fitting_orientations(box: dict, eff_l: tuple[int, int, int]) -> list[tuple[int, int, int]]:
    lx, ly, lz = eff_l
    return sorted(
        o for o in orientations(box) if o[0] <= lx and o[1] <= ly and o[2] <= lz
    )


def evaluate_grid_k(
    manifest: dict,
    k: tuple[int, int, int],
    *,
    eff_l: tuple[int, int, int] | None = None,
    fitted: list[tuple[dict, list[tuple[int, int, int]]]] | None = None,
) -> dict:
    """Evaluate exact dual-grid bound G(k) and per-box minimizing orientation witness."""
    kx, ky, kz = k
    if any(type(v) is not int or not 1 <= v <= GRID_MAX_K for v in (kx, ky, kz)):
        raise ValueError(f"Grid k must be in {{1..{GRID_MAX_K}}}^3")
    if eff_l is None:
        eff_l = effective_container(manifest)
    lx, ly, lz = eff_l

    if fitted is None:
        fitted = [(b, _fitting_orientations(b, eff_l)) for b in manifest["boxes"]]

    total_a = 0
    per_box = []
    for box, orients in fitted:
        if not orients:
            raise ValueError(f"Box {box['id']} has no fitting orientation")
        best_a = None
        best_orient = None
        for dx, dy, dz in orients:
            a = (
                grid_plane_hits(dx, lx, kx)
                * grid_plane_hits(dy, ly, ky)
                * grid_plane_hits(dz, lz, kz)
            )
            if best_a is None or a < best_a:
                best_a = a
                best_orient = (dx, dy, dz)
                if best_a == 0:
                    break
        total_a += best_a
        per_box.append(
            {
                "id": box["id"],
                "a": best_a,
                "orientation": [best_orient[0], best_orient[1], best_orient[2]],
            }
        )
    den = kx * ky * kz
    return {
        "lb": ceil_div(total_a, den),
        "k": [kx, ky, kz],
        "num": total_a,
        "den": den,
        "per_box": per_box,
    }


def compute_lower_bound(manifest: dict) -> dict:
    """Compute LB = max(vol_lb, weight_lb, max_{k in {1..8}^3} G(k)) with exact witness."""
    eff_l = effective_container(manifest)
    lx, ly, lz = eff_l
    cap = vehicle.payload_limit(manifest)
    if type(cap) is not int or cap <= 0:
        raise ValueError("Invalid payload limit")
    boxes = manifest["boxes"]
    if not boxes:
        raise ValueError("Empty manifest")

    infeasible_ids = []
    fitted = []
    for b in boxes:
        orients = _fitting_orientations(b, eff_l)
        if not orients or b["kg"] > cap:
            infeasible_ids.append(b["id"])
        fitted.append((b, orients))

    if infeasible_ids:
        return {
            "feasible": False,
            "infeasible_box_ids": sorted(infeasible_ids),
            "effective_container": [lx, ly, lz],
            "load_line_mm": vehicle.load_line(manifest),
            "max_payload_kg": cap,
            "lb": None,
            "sources": [],
            "volume_bound": None,
            "weight_bound": None,
            "grid_bound": None,
        }

    total_vol = sum(prod(b["size"]) for b in boxes)
    eff_vol = lx * ly * lz
    vol_lb = ceil_div(total_vol, eff_vol)

    total_kg = sum(b["kg"] for b in boxes)
    weight_lb = ceil_div(total_kg, cap)

    # Precompute g(d, L, k) tables per axis to evaluate all 512 triples quickly.
    # For deterministic witness generation, iterate k in {1..8}^3 in sorted order.
    g_cache_x: dict[tuple[int, int], int] = {}
    g_cache_y: dict[tuple[int, int], int] = {}
    g_cache_z: dict[tuple[int, int], int] = {}
    for _, orients in fitted:
        for dx, dy, dz in orients:
            for k_val in range(1, GRID_MAX_K + 1):
                if (dx, k_val) not in g_cache_x:
                    g_cache_x[(dx, k_val)] = grid_plane_hits(dx, lx, k_val)
                if (dy, k_val) not in g_cache_y:
                    g_cache_y[(dy, k_val)] = grid_plane_hits(dy, ly, k_val)
                if (dz, k_val) not in g_cache_z:
                    g_cache_z[(dz, k_val)] = grid_plane_hits(dz, lz, k_val)

    best_key = None  # (-lb, den, kx, ky, kz)
    best_k = (1, 1, 1)
    for kx in range(1, GRID_MAX_K + 1):
        for ky in range(1, GRID_MAX_K + 1):
            for kz in range(1, GRID_MAX_K + 1):
                total_a = 0
                for _, orients in fitted:
                    min_a = None
                    for dx, dy, dz in orients:
                        a = (
                            g_cache_x[(dx, kx)]
                            * g_cache_y[(dy, ky)]
                            * g_cache_z[(dz, kz)]
                        )
                        if min_a is None or a < min_a:
                            min_a = a
                            if min_a == 0:
                                break
                    total_a += min_a
                den = kx * ky * kz
                val = ceil_div(total_a, den)
                cand_key = (-val, den, kx, ky, kz)
                if best_key is None or cand_key < best_key:
                    best_key = cand_key
                    best_k = (kx, ky, kz)

    grid_witness = evaluate_grid_k(manifest, best_k, eff_l=eff_l, fitted=fitted)
    lb = max(vol_lb, weight_lb, grid_witness["lb"])
    sources = [
        name
        for name, val in (
            ("volume", vol_lb),
            ("weight", weight_lb),
            ("grid", grid_witness["lb"]),
        )
        if val == lb
    ]
    return {
        "feasible": True,
        "infeasible_box_ids": [],
        "effective_container": [lx, ly, lz],
        "load_line_mm": vehicle.load_line(manifest),
        "max_payload_kg": cap,
        "lb": lb,
        "sources": sources,
        "volume_bound": {"lb": vol_lb, "num": total_vol, "den": eff_vol},
        "weight_bound": {"lb": weight_lb, "num": total_kg, "den": cap},
        "grid_bound": grid_witness,
    }


def verify_bound_witness(manifest: dict, bound_record: dict) -> dict:
    """Independently verify a published lower-bound witness in O(N) without grid search."""
    eff_l = effective_container(manifest)
    cap = vehicle.payload_limit(manifest)
    boxes = manifest["boxes"]
    if not boxes:
        return {"valid": False, "reason": "empty_manifest"}

    infeasible_ids = sorted(
        b["id"]
        for b in boxes
        if not _fitting_orientations(b, eff_l) or b["kg"] > cap
    )
    if infeasible_ids:
        if (
            bound_record.get("feasible") is False
            and bound_record.get("infeasible_box_ids") == infeasible_ids
            and bound_record.get("lb") is None
        ):
            return {"valid": True, "feasible": False, "lb": None}
        return {"valid": False, "reason": "infeasible_mismatch"}

    if bound_record.get("feasible") is not True:
        return {"valid": False, "reason": "expected_feasible"}
    if bound_record.get("effective_container") != list(eff_l):
        return {"valid": False, "reason": "effective_container_mismatch"}
    if bound_record.get("max_payload_kg") != cap:
        return {"valid": False, "reason": "payload_limit_mismatch"}

    total_vol = sum(prod(b["size"]) for b in boxes)
    eff_vol = prod(eff_l)
    vol_expected = {"lb": ceil_div(total_vol, eff_vol), "num": total_vol, "den": eff_vol}
    if bound_record.get("volume_bound") != vol_expected:
        return {"valid": False, "reason": "volume_bound_mismatch"}

    total_kg = sum(b["kg"] for b in boxes)
    wt_expected = {"lb": ceil_div(total_kg, cap), "num": total_kg, "den": cap}
    if bound_record.get("weight_bound") != wt_expected:
        return {"valid": False, "reason": "weight_bound_mismatch"}

    gb = bound_record.get("grid_bound")
    if type(gb) is not dict or type(gb.get("k")) is not list or len(gb["k"]) != 3:
        return {"valid": False, "reason": "invalid_grid_witness"}
    try:
        recomputed_grid = evaluate_grid_k(manifest, tuple(gb["k"]), eff_l=eff_l)
    except ValueError as exc:
        return {"valid": False, "reason": f"grid_eval_error:{exc}"}
    if gb != recomputed_grid:
        return {"valid": False, "reason": "grid_witness_mismatch"}

    expected_lb = max(vol_expected["lb"], wt_expected["lb"], recomputed_grid["lb"])
    if bound_record.get("lb") != expected_lb:
        return {"valid": False, "reason": "lb_mismatch"}

    return {"valid": True, "feasible": True, "lb": expected_lb}


def optimality_status(
    bound_record: dict,
    upper_bound_u: int | None,
    *,
    witnesses_verified: bool,
) -> dict:
    """Combine verified lower bound LB and verified upper bound U.

    Aborts if LB > U (mathematical contradiction indicating verifier/bound bug).
    """
    if not bound_record.get("feasible"):
        return {
            "status": "INFEASIBLE",
            "proven_minimum": False,
            "lb": None,
            "u": upper_bound_u,
            "gap": None,
            "label": "Infeasible under container or payload limits",
        }
    lb = bound_record["lb"]
    if upper_bound_u is None:
        return {
            "status": "UNSOLVED",
            "proven_minimum": False,
            "lb": lb,
            "u": None,
            "gap": None,
            "label": f"Lower bound {lb}; no verified upper bound",
        }
    if lb > upper_bound_u:
        raise ValueError(
            f"Bound contradiction: lower bound LB={lb} exceeds upper bound U={upper_bound_u}"
        )
    gap = upper_bound_u - lb
    if gap == 0 and witnesses_verified:
        return {
            "status": "PROVEN_MINIMUM",
            "proven_minimum": True,
            "lb": lb,
            "u": upper_bound_u,
            "gap": 0,
            "label": "Minimum proven under this model",
        }
    return {
        "status": "BOUNDED_RANGE",
        "proven_minimum": False,
        "lb": lb,
        "u": upper_bound_u,
        "gap": gap,
        "label": f"Proven range [{lb}, {upper_bound_u}] (gap {gap})",
    }


def _pack_1d_centered(boxes: list[dict], container_length: int) -> list[dict]:
    """Pack full-width, full-height boxes flush along x and centered in container."""
    total_x = sum(b["size"][0] for b in boxes)
    if total_x > container_length:
        raise ValueError("Boxes exceed container length")
    shift = (container_length - total_x) // 2
    x = shift
    layout = []
    for b in boxes:
        dx, dy, dz = b["size"]
        layout.append({"id": b["id"], "pos": [x, 0, 0], "size": [dx, dy, dz]})
        x += dx
    return layout


def synthetic_six_box_manifest() -> dict:
    """Mandatory 6-box synthetic cooperative example (Section 3B).

    Container 10000x1000x1000 mm, box lengths [6,5,3,2,2,2]*1000 mm,
    width=1000, height=1000, kg=length_unit*100, rotations=2, max_load_kg=0,
    same item_class, vehicle/road models disabled.
    Excluded from performance and on-chain samples.
    """
    units = (6, 5, 3, 2, 2, 2)
    boxes = [
        {
            "id": f"S{i + 1}",
            "size": [u * 1000, 1000, 1000],
            "kg": u * 100,
            "rotations": 2,
            "max_load_kg": 0,
            "item_class": "crate",
        }
        for i, u in enumerate(units)
    ]
    return {
        "name": "Synthetic 6-box cooperative fixture",
        "container": [10000, 1000, 1000],
        "boxes": boxes,
        "seed": "fixture-six-box-v1",
        "road_securement": False,
        "epoch": 0,
        "block_hash": None,
    }


def synthetic_six_box_proposals() -> dict[int, list[dict]]:
    """Mandatory 6-box proposals: B(UID 2)=[6,2,2], C(UID 1)=[5,3,2], A(UID 3)=[6,3]."""
    m = synthetic_six_box_manifest()
    by_id = {b["id"]: b for b in m["boxes"]}
    length = m["container"][0]
    return {
        1: _pack_1d_centered([by_id["S2"], by_id["S3"], by_id["S6"]], length),  # C: [5,3,2]
        2: _pack_1d_centered([by_id["S1"], by_id["S4"], by_id["S5"]], length),  # B: [6,2,2]
        3: _pack_1d_centered([by_id["S1"], by_id["S3"]], length),               # A: [6,3] (public P0)
    }


def synthetic_grid_beats_volume_manifest() -> dict:
    """Two 510^3 boxes in 1000^3 container: volume LB=1, grid G(1,1,1)=2."""
    boxes = [
        {
            "id": f"G{i + 1}",
            "size": [510, 510, 510],
            "kg": 100,
            "rotations": 6,
            "max_load_kg": 0,
            "item_class": "cube",
        }
        for i in range(2)
    ]
    return {
        "name": "Dual-grid beats volume (2x510mm in 1000mm)",
        "container": [1000, 1000, 1000],
        "boxes": boxes,
        "seed": "fixture-grid-510-v1",
        "road_securement": False,
    }


def synthetic_touching_500_manifest() -> dict:
    """Two 500^3 boxes in 1000^3 container: face contact only -> LB=1 (cannot claim 2)."""
    boxes = [
        {
            "id": f"T{i + 1}",
            "size": [500, 500, 500],
            "kg": 100,
            "rotations": 6,
            "max_load_kg": 0,
            "item_class": "cube",
        }
        for i in range(2)
    ]
    return {
        "name": "Touching 500mm boundary control",
        "container": [1000, 1000, 1000],
        "boxes": boxes,
        "seed": "fixture-touch-500-v1",
        "road_securement": False,
    }
