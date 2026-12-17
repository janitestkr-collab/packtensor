"""Offline deterministic portfolio-v1 season engine, guardrails, and 30-seed pilot.

Strictly offline by default: zero RPC, zero wallet/.keys reads, zero live signing
or broadcasting. In-memory signed replay uses explicit ephemeral test keypairs.
"""
from __future__ import annotations

import argparse
import asyncio
from copy import deepcopy
from fractions import Fraction
from hashlib import sha256
from importlib import metadata as importlib_metadata
import json
from pathlib import Path
import platform
from time import perf_counter_ns, process_time_ns

from . import benchmark_suite
from .bounds import (
    ceil_div,
    synthetic_six_box_manifest,
    synthetic_six_box_proposals,
)
from .manifest import generate, held_out
from .portfolio import (
    DEFAULT_ROSTER_UIDS,
    MAX_TRUCKS,
    POLICY_ID,
    _check_complete_plan,
    build_reference,
    cover,
    fraction_to_pair,
    manifest_types,
    pattern,
    quantize_round_weights,
    settle_portfolio,
    settle_transcript,
    witness_digest,
)
from .portfolio_miners import (
    MinerA_Portfolio,
    MinerB_Portfolio,
    MinerC_Portfolio,
    make_portfolio_miner,
)
from .protocol import encode, validate
from .receipt import (
    GENESIS_PREV_ROOT,
    HASH0X_RE,
    HEX64_RE,
    TEST_FINNEY_GENESIS,
    H,
    case_digest,
    draw_digest,
    dumps_canonical,
    policy_digest,
    round_root,
)
from .validator_node import Peer, Validator
from .verifier import verify

PKG_DIR = Path(__file__).resolve().parent
SUBNET_DIR = PKG_DIR.parent
DEFAULT_EXPORT_DIR = SUBNET_DIR / "exports" / "portfolio_v1"

CORE_CODE_FILES = (
    "benchmark_suite.py",
    "bounds.py",
    "incentive.py",
    "manifest.py",
    "portfolio.py",
    "portfolio_miners.py",
    "protocol.py",
    "receipt.py",
    "replay_portfolio.py",
    "season.py",
    "solvers.py",
    "validator_node.py",
    "vehicle_dynamics.py",
    "verifier.py",
)

PINNED_RUNTIME_PACKAGES = (
    "numpy",
    "pytest",
    "scalecodec",
    "substrate-interface",
)

# Section 3D.6 hard budget limits in rao (1 TAO = 10^9 rao)
RAO_PER_TAO = 1_000_000_000
MAX_PAIR_WORST_RAO = 160_000_000   # 0.16 testTAO
MAX_TOTAL_WORST_RAO = 480_000_000  # 0.48 testTAO
ABSOLUTE_CAP_RAO = 500_000_000     # 0.50 testTAO
COMMIT_DEADLINE_BLOCKS = 120
MAX_SEASON_ROUNDS = 3
MAX_COMMIT_REVEAL_PAIRS = 3


def code_hashes() -> dict[str, str]:
    """Deterministic SHA-256 hashes of core subnet modules and requirements.txt (no local paths)."""
    out = {}
    for name in sorted(CORE_CODE_FILES):
        raw = (PKG_DIR / name).read_bytes()
        out[name] = sha256(raw).hexdigest()
    req_path = SUBNET_DIR / "requirements.txt"
    if req_path.exists():
        out["requirements.txt"] = sha256(req_path.read_bytes()).hexdigest()
    return out


def runtime_dependencies() -> dict[str, str]:
    """Deterministic ASCII snapshot of Python and key dependency versions for reproducibility."""
    deps = {
        "python": platform.python_version(),
    }
    for pkg in sorted(PINNED_RUNTIME_PACKAGES):
        try:
            deps[pkg] = importlib_metadata.version(pkg)
        except importlib_metadata.PackageNotFoundError:
            deps[pkg] = "not_installed"
    return deps


def default_offline_roster() -> list[dict]:
    """Offline roster placeholder labels for UIDs 1, 2, 3 (never reads .keys/)."""
    return [
        {"uid": 1, "role": "portfolio_c", "label": "Miner C (Beam+LNS last novel)", "address": "offline:uid1"},
        {"uid": 2, "role": "portfolio_b", "label": "Miner B (SA+EP first novel)", "address": "offline:uid2"},
        {"uid": 3, "role": "portfolio_a", "label": "Miner A (Residual BFD->EP)", "address": "offline:uid3"},
    ]


def build_policy(
    *,
    genesis: str = TEST_FINNEY_GENESIS,
    netuid: int = 730,
    validator_uid: int = 0,
    validator_address: str = "offline:validator0",
    roster: list[dict] | None = None,
    future_heights: list[int] | None = None,
    cases_per_round: int = 12,
    expected_rounds: int | None = None,
    pre_committed_public_record: str | None = None,
    mode: str = "offline_pilot",
) -> tuple[dict, str]:
    """Build deterministic portfolio-v1 policy document and its SHA-256 policyHash."""
    if not HASH0X_RE.fullmatch(genesis):
        raise ValueError("Invalid genesis hash")
    if roster is None:
        roster = default_offline_roster()
    rules = {
        "cases_per_round": int(cases_per_round),
        "max_trucks": MAX_TRUCKS,
        "max_roster_miners": 3,
        "max_novel_patterns": 3,
        "validator_uid_excluded": True,
        "baselines": ["FFD", "BFD", "EP-Greedy"],
        "phase_timeout_s": 8,
        "ttl_s": 60,
        "packet_limit_bytes": 262144,
        "scoring": "exact_fraction_shapley_no_carryover",
        "quantization": "round_half_to_even_uint16_abstain_on_zero",
        "bounds": "exact_integer_vol_weight_dual_grid_k_1_to_8",
    }
    if expected_rounds is not None:
        rules["expected_rounds"] = int(expected_rounds)
    elif mode == "offline_pilot":
        rules["expected_rounds"] = 30
    elif future_heights:
        rules["expected_rounds"] = len(future_heights)
    body = {
        "policy_id": POLICY_ID,
        "mode": mode,
        "genesis": genesis,
        "netuid": int(netuid),
        "validator": {"uid": int(validator_uid), "address": validator_address},
        "roster": roster,
        "code_hashes": code_hashes(),
        "runtime_dependencies": runtime_dependencies(),
        "rules": rules,
        "algorithm_budgets": {
            "FFD": "first_fit_decreasing_shelves",
            "BFD": "best_fit_decreasing_shelves",
            "EP-Greedy": "extreme_points_deterministic_order",
            "SA+EP": "starts=6,steps=80",
            "Beam+LNS": "beam_width=8,rounds=10",
        },
        "future_heights": list(future_heights) if future_heights is not None else [],
        "pre_committed_public_record": pre_committed_public_record,
        "signed": False,
        "broadcast": False,
    }
    return body, policy_digest(body)


def draw_manifest(
    policy_hash: str,
    slot_e: int,
    case_j: int,
    block_height: int,
    finalized_hash: str,
) -> tuple[dict, str]:
    """Deterministically draw case j in slot e from finalized block hash.

    d = H("pt/draw/1", policyHash, e, j, h_e, finalizedHash(h_e))
    Even j: generate("0x"+d, (j//2)%3, 12*e+j)
    Odd j:  held_out(d)
    Both preserve original manifest.seed while pinning epoch=12*e+j and block_hash=finalizedHash.
    """
    d = draw_digest(policy_hash, slot_e, case_j, block_height, finalized_hash)
    epoch_num = 12 * slot_e + case_j
    if case_j % 2 == 0:
        m = generate("0x" + d, (case_j // 2) % 3, epoch_num)
        m["block_hash"] = finalized_hash
    else:
        m = held_out(d)
        m["epoch"] = epoch_num
        m["block_hash"] = finalized_hash
    validate(m)
    return m, d


def compute_schedule_heights(
    finalized_height: int,
    tempo: int,
    weight_rate_limit: int,
    max_reveal_blocks: int,
) -> dict:
    """Section 3D.4 future height schedule with distinct subnet epochs."""
    if any(type(v) is not int for v in (finalized_height, tempo, weight_rate_limit, max_reveal_blocks)):
        raise ValueError("Schedule parameters must be integers")
    if finalized_height < 0 or tempo <= 0 or weight_rate_limit < 0 or max_reveal_blocks <= 0:
        raise ValueError("Invalid schedule bounds")
    h0 = finalized_height + max(600, 2 * tempo)
    step = tempo * ceil_div(
        COMMIT_DEADLINE_BLOCKS + max_reveal_blocks + weight_rate_limit + 2 * tempo,
        tempo,
    )
    heights = [h0, h0 + step, h0 + 2 * step]
    epochs = [h // tempo for h in heights]
    if len(set(epochs)) != 3:
        raise ValueError(f"Scheduled heights do not fall in distinct subnet epochs: {epochs}")
    return {
        "base_finalized_height": finalized_height,
        "tempo": tempo,
        "weight_rate_limit": weight_rate_limit,
        "max_reveal_blocks": max_reveal_blocks,
        "h0": h0,
        "step": step,
        "heights": heights,
        "subnet_epochs": epochs,
    }


class SeasonGuard:
    """Pure offline state-machine enforcing Section 3D.3-3D.8 safety invariants.

    Never performs RPC or signs extrinsics; binds preflight, fixed pre-scheduled
    heights, unique slot execution, block finality, active-round transitions,
    hard <=3 commit-reveal pair limits (independent of cost cap exhaustion),
    pending commit locks, and strict testTAO fee caps.
    """

    def __init__(
        self,
        *,
        expected_genesis: str = TEST_FINNEY_GENESIS,
        expected_netuid: int = 730,
        expected_uids: dict[int, str] | None = None,
        max_pair_rao: int = MAX_PAIR_WORST_RAO,
        max_total_rao: int = MAX_TOTAL_WORST_RAO,
        absolute_cap_rao: int = ABSOLUTE_CAP_RAO,
        max_rounds: int = MAX_SEASON_ROUNDS,
    ):
        if type(max_rounds) is not int or not 1 <= max_rounds <= MAX_SEASON_ROUNDS:
            raise ValueError(f"max_rounds must be in 1..{MAX_SEASON_ROUNDS}")
        self.expected_genesis = expected_genesis
        self.expected_netuid = expected_netuid
        self.expected_uids = dict(expected_uids or {})
        self.max_pair_rao = max_pair_rao
        self.max_total_rao = max_total_rao
        self.absolute_cap_rao = absolute_cap_rao
        self.max_rounds = max_rounds
        self.preflight_ok = False
        self.scheduled_heights: dict[int, int] = {}
        self.finalized_checked: dict[int, tuple[int, str]] = {}
        self.active_round: tuple[int, int] | None = None
        self.executed_slots: set[int] = set()
        self.executed_heights: set[int] = set()
        self.completed_slots: set[int] = set()
        self.skipped_slots: dict[int, str] = {}
        self.pending_commit: dict | None = None
        self.total_committed_or_spent_rao = 0
        self.counters = {
            "scheduled": 0,
            "executed": 0,
            "abstained": 0,
            "skipped": 0,
            "commit_finalized": 0,
            "reveal_verified": 0,
            "emission_observed": 0,
        }

    def check_preflight(self, meta: dict) -> None:
        if meta.get("genesis") != self.expected_genesis:
            raise ValueError(f"Genesis mismatch: {meta.get('genesis')} != {self.expected_genesis}")
        if meta.get("netuid") != self.expected_netuid or not meta.get("active"):
            raise ValueError("NetUID mismatch or subnet inactive")
        if self.expected_uids and meta.get("uid_map") != self.expected_uids:
            raise ValueError("UID-to-SS58 roster mismatch")
        if not meta.get("validator_permit"):
            raise ValueError("Validator permit missing")
        if meta.get("commit_reveal_supported") is not True or meta.get("public_decode_supported") is not True:
            raise ValueError("Runtime lacks explicit hash-reveal or public decode support")
        self.preflight_ok = True

    def register_schedule(self, schedule: list[int] | dict) -> None:
        """Bind immutable pre-scheduled future block heights (at most 3 unique slots)."""
        if not self.preflight_ok:
            raise ValueError("Preflight check must pass before registering fixed schedule")
        if self.counters["scheduled"] > 0:
            raise ValueError("Schedule already registered; mid-season rescheduling forbidden")
        heights = schedule["heights"] if isinstance(schedule, dict) else list(schedule)
        if (
            type(heights) is not list
            or not 1 <= len(heights) <= self.max_rounds
            or any(type(h) is not int or h <= 0 for h in heights)
        ):
            raise ValueError(f"Schedule must provide 1..{self.max_rounds} positive integer heights")
        if heights != sorted(set(heights)):
            raise ValueError("Scheduled heights must be strictly increasing and unique")
        self.scheduled_heights = {slot_e: h for slot_e, h in enumerate(heights)}
        self.counters["scheduled"] = len(heights)

    def _require_ready_and_open(self) -> None:
        if not self.preflight_ok:
            raise ValueError("Preflight check not completed")
        if self.counters["scheduled"] == 0:
            raise ValueError("No fixed schedule registered (scheduled == 0)")
        if len(self.completed_slots) >= self.counters["scheduled"] and self.active_round is None:
            raise ValueError("Season already completed; further rounds or commits forbidden")

    def _require_prior_slots_resolved(self, slot_e: int) -> None:
        missing_prior = [
            s
            for s in sorted(self.scheduled_heights.keys())
            if s < slot_e and s not in self.completed_slots
        ]
        if missing_prior:
            raise ValueError(
                f"Out-of-order slot {slot_e} rejected: prior slots {missing_prior} must complete, abstain, or be explicitly skipped first"
            )

    def check_block_finality(
        self,
        *,
        slot_e: int,
        target_height: int,
        supplied_hash: str,
        finalized_hash_at_height: str,
        latest_head_hash: str | None = None,
    ) -> None:
        self._require_ready_and_open()
        if slot_e not in self.scheduled_heights or self.scheduled_heights[slot_e] != target_height:
            raise ValueError(
                f"Unscheduled slot/height rejected: slot {slot_e} height {target_height} "
                f"not in fixed schedule {self.scheduled_heights}"
            )
        self._require_prior_slots_resolved(slot_e)
        if not HASH0X_RE.fullmatch(supplied_hash):
            raise ValueError("Malformed supplied block hash")
        if supplied_hash != finalized_hash_at_height:
            if latest_head_hash is not None and supplied_hash == latest_head_hash:
                raise ValueError("Head substitution rejected: latest head cannot replace finalized h_e")
            raise ValueError("Finalized block hash mismatch at h_e")
        if slot_e in self.executed_slots or target_height in self.executed_heights:
            raise ValueError(f"Re-execution rejected for slot {slot_e} height {target_height}")
        self.finalized_checked[slot_e] = (target_height, finalized_hash_at_height)

    def begin_round(self, slot_e: int, target_height: int) -> None:
        self._require_ready_and_open()
        if self.pending_commit is not None:
            raise ValueError(
                f"Blocked: pending commit in slot {self.pending_commit['slot_e']} must reveal first"
            )
        if self.active_round is not None:
            raise ValueError(
                f"Blocked: active round slot {self.active_round[0]} must abstain or reveal first"
            )
        if self.counters["executed"] >= self.max_rounds:
            raise ValueError(f"Hard round limit exceeded: max {self.max_rounds} rounds per season")
        if slot_e not in self.scheduled_heights or self.scheduled_heights[slot_e] != target_height:
            raise ValueError(
                f"Unscheduled slot/height rejected: slot {slot_e} height {target_height}"
            )
        self._require_prior_slots_resolved(slot_e)
        if slot_e in self.executed_slots or target_height in self.executed_heights:
            raise ValueError(f"Duplicate slot/height execution blocked for slot {slot_e} height {target_height}")
        fin = self.finalized_checked.get(slot_e)
        if fin is None or fin[0] != target_height:
            raise ValueError(
                f"Finalized block check required before begin_round for slot {slot_e} height {target_height}"
            )
        self.executed_slots.add(slot_e)
        self.executed_heights.add(target_height)
        self.active_round = (slot_e, target_height)
        self.counters["executed"] += 1

    def record_skip(self, slot_e: int, target_height: int, reason: str) -> None:
        """Explicitly skip a scheduled slot in sequential order with a recorded reason."""
        self._require_ready_and_open()
        if self.pending_commit is not None:
            raise ValueError("Cannot skip a slot while a commit is pending reveal")
        if self.active_round is not None:
            raise ValueError(
                f"Blocked: active round slot {self.active_round[0]} must abstain or reveal before skipping slot {slot_e}"
            )
        if slot_e not in self.scheduled_heights or self.scheduled_heights[slot_e] != target_height:
            raise ValueError(
                f"Unscheduled slot/height rejected: slot {slot_e} height {target_height}"
            )
        if slot_e in self.executed_slots or slot_e in self.completed_slots or target_height in self.executed_heights:
            raise ValueError(f"Slot {slot_e} height {target_height} already executed or resolved")
        self._require_prior_slots_resolved(slot_e)
        if not isinstance(reason, str) or not reason.strip():
            raise ValueError("Skipping a scheduled slot requires a non-empty reason")
        self.skipped_slots[slot_e] = reason.strip()
        self.executed_slots.add(slot_e)
        self.executed_heights.add(target_height)
        self.completed_slots.add(slot_e)
        self.counters["skipped"] += 1

    def record_abstain(self, slot_e: int, target_height: int) -> None:
        self._require_ready_and_open()
        if self.pending_commit is not None:
            raise ValueError("Cannot abstain while a commit is pending reveal")
        if self.active_round != (slot_e, target_height):
            raise ValueError("record_abstain requires matching active round")
        self.completed_slots.add(slot_e)
        self.active_round = None
        self.counters["abstained"] += 1

    def reserve_and_commit(
        self,
        *,
        slot_e: int,
        target_height: int,
        commit_block: int,
        commit_worst_rao: int,
        reveal_worst_rao: int,
        open_block: int,
        close_block: int,
    ) -> None:
        self._require_ready_and_open()
        if self.pending_commit is not None:
            raise ValueError("Parallel pending commits forbidden")
        if self.active_round != (slot_e, target_height):
            raise ValueError(
                f"Reserve/commit requires matching active begin_round for scheduled slot {slot_e} height {target_height}"
            )
        if self.counters["commit_finalized"] >= MAX_COMMIT_REVEAL_PAIRS:
            raise ValueError(
                f"Hard commit-reveal pair cap reached: max {MAX_COMMIT_REVEAL_PAIRS} pairs per season"
            )
        if any(
            type(v) is not int
            for v in (commit_block, commit_worst_rao, reveal_worst_rao, open_block, close_block)
        ):
            raise ValueError("Commit block, reveal window, and rao bounds must be integers")
        if commit_block < target_height:
            raise ValueError(
                f"Commit before target height rejected: commit_block {commit_block} < target_height {target_height}"
            )
        if commit_block > target_height + COMMIT_DEADLINE_BLOCKS:
            raise ValueError(
                f"Commit past deadline: {commit_block} > {target_height + COMMIT_DEADLINE_BLOCKS}"
            )
        if commit_worst_rao <= 0 or reveal_worst_rao <= 0:
            raise ValueError("Unenforceable zero cost upper bound; refusing to sign")
        pair_worst = commit_worst_rao + reveal_worst_rao
        if pair_worst > self.max_pair_rao:
            raise ValueError(f"Pair worst-case cost {pair_worst} exceeds {self.max_pair_rao} rao")
        projected = self.total_committed_or_spent_rao + pair_worst
        if projected > self.max_total_rao or projected > self.absolute_cap_rao:
            raise ValueError(
                f"Total projected cost {projected} exceeds cap ({self.max_total_rao}/{self.absolute_cap_rao} rao)"
            )
        if close_block < open_block or open_block <= commit_block:
            raise ValueError("Invalid reveal window recomputed from commit inclusion block")
        self.total_committed_or_spent_rao += pair_worst
        self.pending_commit = {
            "slot_e": slot_e,
            "target_height": target_height,
            "commit_block": commit_block,
            "open_block": open_block,
            "close_block": close_block,
            "reserved_reveal_rao": reveal_worst_rao,
        }
        self.counters["commit_finalized"] += 1

    def finalize_reveal(self, *, reveal_block: int, success: bool) -> None:
        if self.pending_commit is None:
            raise ValueError("No pending commit to reveal")
        if type(reveal_block) is not int:
            raise ValueError("reveal_block must be an integer")
        win = self.pending_commit
        if reveal_block < win["open_block"]:
            raise ValueError(f"Early reveal rejected: {reveal_block} < open {win['open_block']}")
        if reveal_block > win["close_block"]:
            raise ValueError(f"Late reveal rejected: {reveal_block} > close {win['close_block']}")
        if not success:
            raise ValueError("Reveal failed; keeping pending lock to prevent unsafe next round")
        self.completed_slots.add(win["slot_e"])
        self.pending_commit = None
        self.active_round = None
        self.counters["reveal_verified"] += 1


def make_in_memory_transport(miners_by_uid: dict[int, object]):
    """In-memory async transport connecting Validator directly to Miner.post (zero sockets)."""
    async def transport(peer: Peer, phase: str, packet: dict) -> dict:
        miner = miners_by_uid.get(peer.uid)
        if miner is None:
            raise OSError(f"No in-memory miner for UID {peer.uid}")
        code, reply = miner.post(f"/v1/{phase}", deepcopy(packet))
        if code != 200:
            raise ValueError(f"In-memory miner rejected request with {code}: {reply}")
        return deepcopy(reply)

    return transport


def _compact_case_record(
    *,
    slot_e: int,
    case_j: int,
    draw_d: str,
    manifest: dict,
    settlement: dict,
    submissions: dict[int, list[dict]],
    single_host_cmp: dict | None = None,
    transcript: dict | None = None,
) -> tuple[dict, str]:
    """Build deterministic ASCII-only case record (zero floats, zero wall timings) + caseDigest."""
    deterministic = {
        "slot_e": slot_e,
        "case_j": case_j,
        "draw_digest": draw_d,
        "manifest": manifest,
        "submissions": {str(uid): submissions[uid] for uid in sorted(submissions.keys())},
        "comparable": settlement["comparable"],
        "scored": settlement["scored"],
        "reason": settlement["reason"],
        "baselines": {
            name: {
                "ok": info["ok"],
                "reason": info["reason"],
                "bins": info["bins"],
                "patterns": info["patterns"],
            }
            for name, info in sorted(settlement["baselines"].items())
        },
        "types": settlement["types"],
        "demand": settlement["demand"],
        "p0_count": settlement["p0_count"],
        "p0_patterns": settlement.get("p0_patterns", []),
        "b": settlement["b"],
        "u": settlement["u"],
        "savings": settlement["savings"],
        "bound": settlement["bound"],
        "optimality": settlement["optimality"],
        "v1": settlement["v1"],
        "miner_patterns": settlement["miner_patterns"],
        "novel_patterns": settlement["novel_patterns"],
        "subset_costs": settlement["subset_costs"],
        "phi_by_uid": settlement["phi_by_uid"],
        "delta_by_uid": settlement["delta_by_uid"],
        "trucks_without_uid": settlement["trucks_without_uid"],
        "baseline_trucks": settlement["baseline_trucks"],
        "portfolio_trucks": settlement["portfolio_trucks"],
        "counterfactual_covers": settlement["counterfactual_covers"],
        "cooperative_multi_pattern": settlement.get("cooperative_multi_pattern", False),
    }
    if single_host_cmp is not None:
        deterministic["single_host_comparison"] = single_host_cmp
    if transcript is not None:
        deterministic["transcript"] = transcript
    digest_hex = case_digest(deterministic)
    return deterministic, digest_hex


def _single_host_union_comparison(
    manifest: dict,
    reference: dict,
    miner_submissions: dict[int, list[dict]],
    *,
    sa_plan: list[list[dict]] | None,
    beam_plan: list[list[dict]] | None,
) -> dict:
    """Section 3D.2 comparison: best single solver vs P0 vs portfolio vs single-host union."""
    type_info = manifest_types(manifest)
    demand = type_info["demand"]

    single_bins = {}
    for name, info in reference["baselines"].items():
        if info["ok"] and info["bins"] is not None:
            single_bins[name] = info["bins"]
    if sa_plan is not None:
        single_bins["SA+EP"] = len(sa_plan)
    if beam_plan is not None:
        single_bins["Beam+LNS"] = len(beam_plan)

    best_single = min(single_bins.values()) if single_bins else None
    solver_witnesses = {
        "SA+EP": deepcopy(sa_plan) if sa_plan is not None else None,
        "Beam+LNS": deepcopy(beam_plan) if beam_plan is not None else None,
    }

    if not reference["comparable"]:
        return {
            "single_solver_bins": single_bins,
            "single_solver_witnesses": solver_witnesses,
            "best_single_bins": best_single,
            "single_host_union_bins": None,
        }

    # Union of P0 + all patterns from SA+EP, Beam+LNS, and Miner A's residual proposal.
    union_map: dict[tuple[int, ...], str] = {
        p: w["witness_digest"] for p, w in reference["p0_witnesses"].items()
    }
    for plan in (sa_plan, beam_plan):
        if plan:
            for layout in plan:
                if verify(manifest, layout)["valid"]:
                    p = pattern(manifest, layout, type_info=type_info)
                    wd = witness_digest(layout)
                    if p not in union_map or wd < union_map[p]:
                        union_map[p] = wd
    for layout in miner_submissions.values():
        if verify(manifest, layout)["valid"]:
            p = pattern(manifest, layout, type_info=type_info)
            wd = witness_digest(layout)
            if p not in union_map or wd < union_map[p]:
                union_map[p] = wd

    res = cover(demand, list(union_map.items()), max_trucks=MAX_TRUCKS)
    return {
        "single_solver_bins": single_bins,
        "single_solver_witnesses": solver_witnesses,
        "best_single_bins": best_single,
        "single_host_union_bins": res[0] if res is not None else None,
    }


def _solve_complete_plan(name: str, manifest: dict) -> list[list[dict]] | None:
    try:
        loads, _ = benchmark_suite.solve(name, manifest, False)
    except ValueError:
        return None
    ok, _, layouts = _check_complete_plan(manifest, loads, max_trucks=MAX_TRUCKS)
    return layouts if ok else None


def run_in_memory_signed_round(
    *,
    policy_body: dict,
    policy_hash: str,
    slot_e: int,
    prev_root: str,
    block_height: int,
    finalized_hash: str,
    validator_key,
    miner_keys: dict[int, object],
    case_count: int = 12,
    timeout: float = 8.0,
) -> dict:
    """Execute one full signed commit-reveal round in memory using explicit test keypairs.

    Produces a REPLAY-tagged round record with full signed request/reply transcripts.
    Never opens network sockets or touches .keys/.
    """
    role_by_uid = {1: "portfolio_c", 2: "portfolio_b", 3: "portfolio_a"}
    peers = [Peer(uid, miner_keys[uid].ss58_address, "in-memory", 0) for uid in sorted(miner_keys.keys())]
    miners = {
        uid: make_portfolio_miner(miner_keys[uid], validator_key.ss58_address, role_by_uid[uid])
        for uid in sorted(miner_keys.keys())
    }
    validator = Validator(
        validator_key,
        peers,
        timeout=timeout,
        transport=make_in_memory_transport(miners),
        record_transcript=True,
    )
    roster = [{"uid": p.uid, "address": p.address, "role": role_by_uid[p.uid]} for p in peers]
    block = {"height": block_height, "finalized_hash": finalized_hash}

    cases = []
    case_digests = []
    round_scores: dict[int, Fraction] = {p.uid: Fraction(0) for p in peers}

    for j in range(case_count):
        m, d = draw_manifest(policy_hash, slot_e, j, block_height, finalized_hash)
        row = asyncio.run(validator.run(m))
        settlement = settle_transcript(row, roster_uids=[p.uid for p in peers])
        submissions = {}
        for p in peers:
            rec = row["miners"][str(p.uid)]
            if "reveal" in rec and isinstance(rec["reveal"], dict):
                submissions[p.uid] = rec["reveal"]["data"]["layout"]

        # Preserve signed packets & deterministic transcript (excluding wall-clock timings).
        transcript_miners = {}
        for p in peers:
            key_uid = str(p.uid)
            mrec = row["miners"][key_uid]
            reqs = row["transcript"]["requests"].get(key_uid, {})
            has_commit = p.uid in row["commit_order"] and isinstance(mrec.get("commit"), dict)
            has_reveal = has_commit and isinstance(mrec.get("reveal"), dict)
            entry = {
                "address": mrec["address"],
                "commit_request": reqs.get("commit_request"),
                "commit_status": "received" if has_commit else "missing",
                "commit": mrec.get("commit") if has_commit else None,
                "reveal_nonce": mrec.get("reveal_nonce"),
                "reveal_request": reqs.get("reveal_request"),
                "reveal_status": (
                    "received" if has_reveal else ("missing" if has_commit else "not_requested")
                ),
                "reveal": mrec.get("reveal") if has_reveal else None,
                "error": mrec.get("error"),
            }
            transcript_miners[key_uid] = entry

        signed_transcript = {
            "validator_address": row["transcript"]["validator_address"],
            "roster_snapshot": row["transcript"]["roster_snapshot"],
            "nonce": row["nonce"],
            "challenge": row["challenge"],
            "commit_order": row["commit_order"],
            "pre_close_seals": row["transcript"]["pre_close_seals"],
            "miners": transcript_miners,
            "order_and_omission_scope": "validator_claimed_not_network_consensus",
        }
        rec, c_dig = _compact_case_record(
            slot_e=slot_e,
            case_j=j,
            draw_d=d,
            manifest=m,
            settlement=settlement,
            submissions=submissions,
            transcript=signed_transcript,
        )
        cases.append({"case_digest": c_dig, "data": rec})
        case_digests.append(c_dig)
        if settlement["scored"]:
            for p in peers:
                num, den = settlement["phi_by_uid"][str(p.uid)]
                round_scores[p.uid] += Fraction(num, den)

    q_plan = quantize_round_weights(round_scores)
    q_compact = {"uids": q_plan["uids"], "weights": q_plan["weights"]}
    decision = q_plan["decision"]
    root_e = round_root(
        policy_hash,
        slot_e,
        prev_root,
        block,
        roster,
        case_digests,
        q_compact,
        decision,
    )
    return {
        "evidence_tag": "REPLAY",
        "policy_hash": policy_hash,
        "slot_e": slot_e,
        "prev_root": prev_root,
        "root": root_e,
        "block": block,
        "roster": roster,
        "ordered_case_digests": case_digests,
        "scores_by_uid": {str(u): fraction_to_pair(round_scores[u]) for u in sorted(round_scores)},
        "q": q_compact,
        "decision": decision,
        "signed": True,
        "chain_signed": False,
        "broadcast": False,
        "cases": cases,
    }


def build_fixture_6box(policy_hash: str) -> dict:
    """Build mandatory synthetic 6-box cooperative fixture (excluded from pilot/chain samples)."""
    m = synthetic_six_box_manifest()
    proposals = synthetic_six_box_proposals()
    settlement = settle_portfolio(m, proposals, roster_uids=list(DEFAULT_ROSTER_UIDS))
    roster = default_offline_roster()
    rec, c_dig = _compact_case_record(
        slot_e=0,
        case_j=0,
        draw_d="0" * 64,
        manifest=m,
        settlement=settlement,
        submissions=proposals,
    )
    scores = {
        uid: Fraction(*settlement["phi_by_uid"][str(uid)])
        for uid in DEFAULT_ROSTER_UIDS
    }
    q_plan = quantize_round_weights(scores)
    q_compact = {"uids": q_plan["uids"], "weights": q_plan["weights"]}
    block = {"height": 0, "finalized_hash": "0x" + "0" * 64, "kind": "synthetic_fixture"}
    root_e = round_root(
        policy_hash,
        0,
        GENESIS_PREV_ROOT,
        block,
        roster,
        [c_dig],
        q_compact,
        q_plan["decision"],
    )
    return {
        "evidence_tag": "FIXTURE",
        "excluded_from_pilot": True,
        "excluded_from_chain_samples": True,
        "policy_hash": policy_hash,
        "slot_e": 0,
        "prev_root": GENESIS_PREV_ROOT,
        "root": root_e,
        "block": block,
        "roster": roster,
        "ordered_case_digests": [c_dig],
        "scores_by_uid": {str(u): fraction_to_pair(scores[u]) for u in sorted(scores)},
        "q": q_compact,
        "decision": q_plan["decision"],
        "signed": False,
        "broadcast": False,
        "cases": [{"case_digest": c_dig, "data": rec}],
    }


def run_offline_pilot(
    num_seeds: int = 30,
    *,
    cases_per_round: int = 12,
    out_dir: Path | None = None,
    verbose: bool = False,
) -> dict:
    """Run Section 3D.1 & 3D.2 30-seed offline pilot (H('pt/pilot/1', i), i=0..29).

    Strictly offline, zero wallet/RPC, signed=False, broadcast=False, evidence_tag='FIXTURE'.
    """
    policy_body, p_hash = build_policy(
        cases_per_round=cases_per_round,
        expected_rounds=num_seeds,
        mode="offline_pilot",
        pre_committed_public_record=None,
    )
    roster = policy_body["roster"]
    miner_a = MinerA_Portfolio()
    miner_b = MinerB_Portfolio()
    miner_c = MinerC_Portfolio()

    prev_root = GENESIS_PREV_ROOT
    rounds: list[dict] = []

    total_orders = 0
    comparable_orders = 0
    positive_saving_orders = 0
    cooperative_multi_pattern_orders = 0
    rounds_with_positive_savings = 0
    abstained_rounds = 0
    proven_minimum_orders = 0
    total_trucks_b = 0
    total_trucks_u = 0
    total_trucks_best_single = 0
    total_trucks_single_host_union = 0
    portfolio_matches_single_host = 0
    portfolio_beats_best_single = 0
    baseline_failures: dict[str, int] = {"FFD": 0, "BFD": 0, "EP-Greedy": 0}
    cumulative_phi_by_uid = {1: Fraction(0), 2: Fraction(0), 3: Fraction(0)}

    solve_wall_samples_ms: list[float] = []
    solve_cpu_samples_ms: list[float] = []
    ref_build_samples_ms: list[float] = []
    combine_samples_ms: list[float] = []
    estimated_serialized_bytes_total = 0

    for i in range(num_seeds):
        seed_hash = "0x" + H("pt/pilot/1", i)
        slot_e = i % 3
        block_h = i
        block = {"height": block_h, "finalized_hash": seed_hash, "pilot_seed_index": i}

        round_cases = []
        round_case_digests = []
        round_timings = []
        round_scores = {1: Fraction(0), 2: Fraction(0), 3: Fraction(0)}
        round_savings = 0
        round_coop_orders = 0

        for j in range(cases_per_round):
            total_orders += 1
            m, d = draw_manifest(p_hash, slot_e, j, block_h, seed_hash)
            t_ref0 = perf_counter_ns()
            ref = build_reference(m, max_trucks=MAX_TRUCKS)
            ref_build_ms = (perf_counter_ns() - t_ref0) / 1e6
            p0_set = set(ref["p0_witnesses"].keys())
            type_info = manifest_types(m)
            for bname, binfo in ref["baselines"].items():
                if not binfo["ok"]:
                    baseline_failures[bname] += 1

            # Solve miners independently (reusing public P0 set & already-run complete plans
            # to avoid redundant identical solves; never peeking at another miner's choice).
            wall0 = perf_counter_ns()
            cpu0 = process_time_ns()

            sa_plan = _solve_complete_plan("SA+EP", m)
            beam_plan = _solve_complete_plan("Beam+LNS", m)
            ffd_fallback = None

            def get_ffd():
                nonlocal ffd_fallback
                if ffd_fallback is None:
                    ffd_fallback = benchmark_suite.propose("FFD", m, False)
                return deepcopy(ffd_fallback)

            # Miner B: first novel pattern from SA+EP complete plan (FFD fallback if none/incomplete)
            layout_b = None
            if sa_plan is not None:
                for cand in sa_plan:
                    if pattern(m, cand, type_info=type_info) not in p0_set:
                        layout_b = deepcopy(cand)
                        break
            if layout_b is None:
                layout_b = get_ffd()

            # Miner C: last novel pattern from Beam+LNS complete plan (FFD fallback if none/incomplete)
            layout_c = None
            if beam_plan is not None:
                for cand in reversed(beam_plan):
                    if pattern(m, cand, type_info=type_info) not in p0_set:
                        layout_c = deepcopy(cand)
                        break
            if layout_c is None:
                layout_c = get_ffd()

            # Miner A: locally reproduce public Beam+LNS first truck, then BFD -> EP-Greedy on residual
            if beam_plan is not None:
                first_c = beam_plan[0]
                packed_c = {pl["id"] for pl in first_c}
                remaining_c = [b for b in m["boxes"] if b["id"] not in packed_c]
                layout_a = None
                if remaining_c:
                    rem_m = dict(m, boxes=remaining_c)
                    for algo in ("BFD", "EP-Greedy"):
                        cand = benchmark_suite.propose(algo, rem_m, False)
                        if verify(m, cand)["valid"]:
                            layout_a = deepcopy(cand)
                            break
                if layout_a is None:
                    layout_a = get_ffd()
            else:
                layout_a, _ = miner_a.solve_with_meta(m, p0_set=p0_set)

            solve_wall_ms = (perf_counter_ns() - wall0) / 1e6
            solve_cpu_ms = (process_time_ns() - cpu0) / 1e6

            submissions = {1: layout_c, 2: layout_b, 3: layout_a}
            estimated_serialized_bytes = sum(len(encode(submissions[u])) for u in (1, 2, 3)) + len(encode(m)) * 3
            estimated_serialized_bytes_total += estimated_serialized_bytes

            t_settle0 = perf_counter_ns()
            settlement = settle_portfolio(
                m,
                submissions,
                roster_uids=list(DEFAULT_ROSTER_UIDS),
                reference=ref,
                max_trucks=MAX_TRUCKS,
            )
            combine_ms = (perf_counter_ns() - t_settle0) / 1e6

            sh_cmp = _single_host_union_comparison(
                m, ref, submissions, sa_plan=sa_plan, beam_plan=beam_plan
            )

            rec, c_dig = _compact_case_record(
                slot_e=slot_e,
                case_j=j,
                draw_d=d,
                manifest=m,
                settlement=settlement,
                submissions=submissions,
                single_host_cmp=sh_cmp,
            )
            round_cases.append({"case_digest": c_dig, "data": rec})
            round_case_digests.append(c_dig)
            round_timings.append(
                {
                    "case_j": j,
                    "solve_wall_ms": round(solve_wall_ms, 3),
                    "solve_cpu_ms": round(solve_cpu_ms, 3),
                    "reference_build_ms": round(ref_build_ms, 3),
                    "combine_and_verify_ms": round(combine_ms, 3),
                    "estimated_serialized_bytes": estimated_serialized_bytes,
                }
            )
            solve_wall_samples_ms.append(solve_wall_ms)
            solve_cpu_samples_ms.append(solve_cpu_ms)
            ref_build_samples_ms.append(ref_build_ms)
            combine_samples_ms.append(combine_ms)

            if settlement["scored"]:
                comparable_orders += 1
                total_trucks_b += settlement["b"]
                total_trucks_u += settlement["u"]
                if sh_cmp["best_single_bins"] is not None:
                    total_trucks_best_single += sh_cmp["best_single_bins"]
                    if settlement["u"] < sh_cmp["best_single_bins"]:
                        portfolio_beats_best_single += 1
                if sh_cmp["single_host_union_bins"] is not None:
                    total_trucks_single_host_union += sh_cmp["single_host_union_bins"]
                    if settlement["u"] == sh_cmp["single_host_union_bins"]:
                        portfolio_matches_single_host += 1
                if settlement["optimality"]["proven_minimum"]:
                    proven_minimum_orders += 1
                if settlement["savings"] > 0:
                    positive_saving_orders += 1
                    round_savings += settlement["savings"]
                if settlement.get("cooperative_multi_pattern"):
                    cooperative_multi_pattern_orders += 1
                    round_coop_orders += 1
                for uid in (1, 2, 3):
                    num, den = settlement["phi_by_uid"][str(uid)]
                    val = Fraction(num, den)
                    round_scores[uid] += val
                    cumulative_phi_by_uid[uid] += val

        q_plan = quantize_round_weights(round_scores)
        q_compact = {"uids": q_plan["uids"], "weights": q_plan["weights"]}
        decision = q_plan["decision"]
        if decision == "ABSTAIN":
            abstained_rounds += 1
        if round_savings > 0:
            rounds_with_positive_savings += 1

        root_i = round_root(
            p_hash,
            slot_e,
            prev_root,
            block,
            roster,
            round_case_digests,
            q_compact,
            decision,
        )
        round_doc = {
            "evidence_tag": "FIXTURE",
            "pilot_seed_index": i,
            "policy_hash": p_hash,
            "slot_e": slot_e,
            "prev_root": prev_root,
            "root": root_i,
            "block": block,
            "roster": roster,
            "ordered_case_digests": round_case_digests,
            "scores_by_uid": {str(u): fraction_to_pair(round_scores[u]) for u in (1, 2, 3)},
            "q": q_compact,
            "decision": decision,
            "round_savings": round_savings,
            "cooperative_multi_pattern_orders": round_coop_orders,
            "signed": False,
            "broadcast": False,
            "cases": round_cases,
            "timings": round_timings,
        }
        rounds.append(round_doc)
        prev_root = root_i
        if verbose:
            print(
                f"seed {i + 1:02d}/{num_seeds} | slot={slot_e} | {decision} | "
                f"savings={round_savings} | coop={round_coop_orders} | q={q_compact['weights']}",
                flush=True,
            )

    fixture_6box = build_fixture_6box(p_hash)
    comparable_rate = comparable_orders / total_orders if total_orders else 0.0
    total_phi = sum(cumulative_phi_by_uid.values(), Fraction(0))
    if total_phi > 0:
        shares = {u: float(cumulative_phi_by_uid[u] / total_phi) for u in (1, 2, 3)}
        hhi = sum(v * v for v in shares.values())
        max_share = max(shares.values())
    else:
        shares = {1: 0.0, 2: 0.0, 3: 0.0}
        hhi = 0.0
        max_share = 0.0

    gate_comparable = comparable_rate >= 0.90
    gate_positive_rounds = rounds_with_positive_savings >= 3
    gate_coop_order = cooperative_multi_pattern_orders >= 1
    pilot_passed = gate_comparable and gate_positive_rounds and gate_coop_order

    pilot_summary = {
        "evidence_tag": "FIXTURE",
        "policy_hash": p_hash,
        "signed": False,
        "broadcast": False,
        "num_seeds": num_seeds,
        "cases_per_round": cases_per_round,
        "total_orders": total_orders,
        "comparable_orders": comparable_orders,
        "comparable_rate": round(comparable_rate, 6),
        "rounds_with_positive_savings": rounds_with_positive_savings,
        "abstained_rounds": abstained_rounds,
        "positive_saving_orders": positive_saving_orders,
        "cooperative_multi_pattern_orders": cooperative_multi_pattern_orders,
        "proven_minimum_orders": proven_minimum_orders,
        "totals": {
            "p0_trucks": total_trucks_b,
            "portfolio_trucks": total_trucks_u,
            "trucks_saved_vs_p0": total_trucks_b - total_trucks_u,
            "best_single_solver_trucks": total_trucks_best_single,
            "single_host_union_trucks": total_trucks_single_host_union,
            "portfolio_beats_best_single_orders": portfolio_beats_best_single,
            "portfolio_matches_single_host_orders": portfolio_matches_single_host,
        },
        "baseline_failures": baseline_failures,
        "cumulative_phi_by_uid": {
            str(u): fraction_to_pair(cumulative_phi_by_uid[u]) for u in (1, 2, 3)
        },
        "contribution_concentration": {
            "share_by_uid": {str(u): round(shares[u], 6) for u in (1, 2, 3)},
            "max_uid_share": round(max_share, 6),
            "hhi": round(hhi, 6),
        },
        "gates_3d1": {
            "comparable_rate_ge_90pct": gate_comparable,
            "positive_rounds_ge_3": gate_positive_rounds,
            "cooperative_multi_pattern_ge_1": gate_coop_order,
            "all_passed": pilot_passed,
            "status": "CANDIDATE_FOR_P0_REVIEW" if pilot_passed else "FROZEN_OFFLINE",
        },
        "timings_summary": {
            "solve_wall_ms_total": round(sum(solve_wall_samples_ms), 2),
            "solve_cpu_ms_total": round(sum(solve_cpu_samples_ms), 2),
            "reference_build_ms_total": round(sum(ref_build_samples_ms), 2),
            "combine_and_verify_ms_total": round(sum(combine_samples_ms), 2),
            "estimated_serialized_bytes_total": estimated_serialized_bytes_total,
            "measurement_scope": {
                "serialized_bytes": "offline_canonical_json_length_estimate_not_network_wire_bytes",
                "reference_build_ms": "public_baseline_p0_build_and_verify_excluding_miner_solve_and_combine",
                "combine_and_verify_ms": "portfolio_dp_shapley_and_witness_reverification",
                "single_host_comparison": "reuses_same_miner_solver_candidates_not_independent_equal_budget_rerun;replay_check_independently_verifies_sa_beam_full_order_witnesses_miner_links_best_single_min_and_recomputed_union_cover",
            },
        },
    }

    if out_dir is not None:
        out_dir = Path(out_dir)
        rounds_dir = out_dir / "rounds"
        rounds_dir.mkdir(parents=True, exist_ok=True)

        def write_json(rel_path: str, payload: dict) -> dict:
            target = out_dir / rel_path
            target.parent.mkdir(parents=True, exist_ok=True)
            encoded = (json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False, ensure_ascii=True) + "\n").encode("utf-8")
            target.write_bytes(encoded)
            return {"path": rel_path, "sha256": sha256(encoded).hexdigest(), "bytes": len(encoded)}

        policy_entry = write_json("policy.json", {"policy": policy_body, "policy_hash": p_hash})
        fixture_entry = write_json("fixture_6box.json", fixture_6box)
        summary_entry = write_json("pilot_summary.json", pilot_summary)
        round_entries = []
        for rd in rounds:
            idx = rd["pilot_seed_index"]
            entry = write_json(f"rounds/round_{idx:02d}.json", rd)
            entry.update(
                {
                    "pilot_seed_index": idx,
                    "slot_e": rd["slot_e"],
                    "root": rd["root"],
                    "prev_root": rd["prev_root"],
                    "decision": rd["decision"],
                    "q": rd["q"],
                    "round_savings": rd["round_savings"],
                    "cooperative_multi_pattern_orders": rd["cooperative_multi_pattern_orders"],
                }
            )
            round_entries.append(entry)

        index_doc = {
            "schema": "packtensor/portfolio_v1/index/1",
            "policy_id": POLICY_ID,
            "evidence_tag": "FIXTURE",
            "signed": False,
            "broadcast": False,
            "policy_hash": p_hash,
            "final_root": prev_root,
            "policy_file": policy_entry,
            "fixture_6box_file": fixture_entry,
            "pilot_summary_file": summary_entry,
            "rounds": round_entries,
        }
        write_json("index.json", index_doc)

    return {
        "policy": policy_body,
        "policy_hash": p_hash,
        "fixture_6box": fixture_6box,
        "pilot_summary": pilot_summary,
        "rounds": rounds,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pilot", action="store_true", help="Run Section 3D.1/3D.2 30-seed offline pilot")
    parser.add_argument("--seeds", type=int, default=30, help="Number of pilot seeds (default 30)")
    parser.add_argument("--out", type=Path, default=DEFAULT_EXPORT_DIR, help="Output directory")
    args = parser.parse_args(argv)
    if not args.pilot:
        parser.error("Only --pilot offline execution is enabled here")
    result = run_offline_pilot(num_seeds=args.seeds, out_dir=args.out, verbose=True)
    print(json.dumps(result["pilot_summary"], indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
