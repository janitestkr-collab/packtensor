"""Portfolio-v1 cooperative single-truck miner strategies using existing Miner solver hook.

No miner ever inspects another miner's live response prior to reveal.
- Miner B (UID 2): first novel pattern from a complete SA+EP plan.
- Miner C (UID 1): last novel pattern from a complete Beam+LNS plan.
- Miner A (UID 3): locally reproduces public Beam+LNS truck 1, then returns first
  valid residual proposal from BFD -> EP-Greedy on the remaining boxes.
- Any solver without a valid candidate falls back to original MinerA_FFD().solve(m).
"""
from __future__ import annotations

from copy import deepcopy

from . import benchmark_suite
from .miner_server import Miner
from .portfolio import (
    MAX_TRUCKS,
    _check_complete_plan,
    build_reference,
    manifest_types,
    pattern,
)
from .solvers import MinerA_FFD
from .verifier import verify


def _public_p0_patterns(manifest: dict, *, max_trucks: int = MAX_TRUCKS) -> tuple[dict, set[tuple[int, ...]]]:
    type_info = manifest_types(manifest)
    ref = build_reference(manifest, max_trucks=max_trucks)
    return type_info, set(ref["p0_witnesses"].keys())


def _fallback_ffd(manifest: dict) -> list[dict]:
    return MinerA_FFD().solve(manifest)


def _public_beam_first_truck(manifest: dict) -> list[dict] | None:
    layout = benchmark_suite.propose("Beam+LNS", manifest, False)
    if verify(manifest, layout)["valid"]:
        return layout
    turned = [
        dict(b, size=sorted(b["size"][:2], reverse=True) + b["size"][2:])
        for b in manifest["boxes"]
    ]
    retry = benchmark_suite.propose("Beam+LNS", dict(manifest, boxes=turned), False)
    if verify(manifest, retry)["valid"]:
        return retry
    return None


class MinerB_Portfolio:
    """First novel pattern from complete SA+EP plan; FFD fallback if none/incomplete."""

    role = "portfolio_b"

    def solve_with_meta(self, manifest: dict, *, p0_set: set[tuple[int, ...]] | None = None) -> tuple[list[dict], dict]:
        type_info = manifest_types(manifest)
        if p0_set is None:
            _, p0_set = _public_p0_patterns(manifest)
        try:
            loads, rejected = benchmark_suite.solve("SA+EP", manifest, False)
        except ValueError as exc:
            return _fallback_ffd(manifest), {
                "status": "incomplete_solver",
                "reason": str(exc),
                "fallback": "FFD",
            }
        ok, reason, layouts = _check_complete_plan(manifest, loads, max_trucks=MAX_TRUCKS)
        if not ok:
            return _fallback_ffd(manifest), {
                "status": "incomplete_solver",
                "reason": reason,
                "fallback": "FFD",
                "rejected_proposals": rejected,
            }
        for idx, layout in enumerate(layouts):
            p = pattern(manifest, layout, type_info=type_info)
            if p not in p0_set:
                return deepcopy(layout), {
                    "status": "novel_candidate",
                    "truck_index": idx,
                    "plan_trucks": len(layouts),
                    "fallback": None,
                }
        return _fallback_ffd(manifest), {
            "status": "no_novel_pattern",
            "plan_trucks": len(layouts),
            "fallback": "FFD",
        }

    def solve(self, manifest: dict) -> list[dict]:
        layout, _ = self.solve_with_meta(manifest)
        return layout


class MinerC_Portfolio:
    """Last novel pattern from complete Beam+LNS plan; FFD fallback if none/incomplete."""

    role = "portfolio_c"

    def solve_with_meta(self, manifest: dict, *, p0_set: set[tuple[int, ...]] | None = None) -> tuple[list[dict], dict]:
        type_info = manifest_types(manifest)
        if p0_set is None:
            _, p0_set = _public_p0_patterns(manifest)
        try:
            loads, rejected = benchmark_suite.solve("Beam+LNS", manifest, False)
        except ValueError as exc:
            return _fallback_ffd(manifest), {
                "status": "incomplete_solver",
                "reason": str(exc),
                "fallback": "FFD",
            }
        ok, reason, layouts = _check_complete_plan(manifest, loads, max_trucks=MAX_TRUCKS)
        if not ok:
            return _fallback_ffd(manifest), {
                "status": "incomplete_solver",
                "reason": reason,
                "fallback": "FFD",
                "rejected_proposals": rejected,
            }
        for idx in range(len(layouts) - 1, -1, -1):
            layout = layouts[idx]
            p = pattern(manifest, layout, type_info=type_info)
            if p not in p0_set:
                return deepcopy(layout), {
                    "status": "novel_candidate",
                    "truck_index": idx,
                    "plan_trucks": len(layouts),
                    "fallback": None,
                }
        return _fallback_ffd(manifest), {
            "status": "no_novel_pattern",
            "plan_trucks": len(layouts),
            "fallback": "FFD",
        }

    def solve(self, manifest: dict) -> list[dict]:
        layout, _ = self.solve_with_meta(manifest)
        return layout


class MinerA_Portfolio:
    """Reproduce public Beam+LNS truck 1 locally, then BFD -> EP-Greedy on residual."""

    role = "portfolio_a"

    def solve_with_meta(self, manifest: dict, *, p0_set: set[tuple[int, ...]] | None = None) -> tuple[list[dict], dict]:
        first_c = _public_beam_first_truck(manifest)
        if first_c is None:
            return _fallback_ffd(manifest), {
                "status": "no_public_c_first",
                "fallback": "FFD",
            }
        packed = {pl["id"] for pl in first_c}
        remaining = [b for b in manifest["boxes"] if b["id"] not in packed]
        if not remaining:
            return _fallback_ffd(manifest), {
                "status": "public_c_single_truck",
                "fallback": "FFD",
            }
        rem_manifest = dict(manifest, boxes=remaining)
        for algo in ("BFD", "EP-Greedy"):
            cand = benchmark_suite.propose(algo, rem_manifest, False)
            if verify(manifest, cand)["valid"]:
                return deepcopy(cand), {
                    "status": "residual_candidate",
                    "residual_solver": algo,
                    "fallback": None,
                }
        return _fallback_ffd(manifest), {
            "status": "no_valid_residual",
            "fallback": "FFD",
        }

    def solve(self, manifest: dict) -> list[dict]:
        layout, _ = self.solve_with_meta(manifest)
        return layout


PORTFOLIO_SOLVERS = {
    1: MinerC_Portfolio,  # C = UID 1
    2: MinerB_Portfolio,  # B = UID 2
    3: MinerA_Portfolio,  # A = UID 3
}

PORTFOLIO_ROLES = {
    "portfolio_c": MinerC_Portfolio,
    "portfolio_b": MinerB_Portfolio,
    "portfolio_a": MinerA_Portfolio,
}


def make_portfolio_miner(key, validator_address: str, role: str) -> Miner:
    """Construct a standard PackTensor Miner using its existing solver injection hook."""
    if role not in PORTFOLIO_ROLES:
        raise ValueError(f"Unknown portfolio role: {role!r}")
    strategy = PORTFOLIO_ROLES[role]()
    return Miner(key, validator_address, role, solver=strategy.solve)
