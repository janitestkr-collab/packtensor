"""Read-only public verifier for portfolio-v1 exported bundles.

Usage from subnet/:
    python -m packtensor.replay_portfolio --check exports/portfolio_v1/index.json

Strictly offline and read-only: never writes files, never accesses .keys/,
never performs network RPC. Exits non-zero on any mismatch.
"""
from __future__ import annotations

import argparse
from fractions import Fraction
from hashlib import sha256
from pathlib import Path
import sys

from . import benchmark_suite
from .bounds import verify_bound_witness
from .incentive import digest
from .portfolio import (
    MAX_TRUCKS,
    _check_complete_plan,
    build_reference,
    cover,
    fraction_to_pair,
    manifest_types,
    pattern,
    quantize_round_weights,
    settle_portfolio,
    witness_digest,
)
from .protocol import authenticate, validate
from .receipt import (
    EVIDENCE_RANK,
    EVIDENCE_TAGS,
    GENESIS_PREV_ROOT,
    H,
    case_digest,
    loads_strict,
    policy_digest,
    round_root,
    verify_anchor_proof,
)
from .season import _solve_complete_plan, draw_manifest
from . import validator_node
from .verifier import verify


def _check_file_sha(base_dir: Path, entry: dict) -> bytes:
    rel = entry.get("path")
    expected = entry.get("sha256")
    if not isinstance(rel, str) or not isinstance(expected, str):
        raise ValueError(f"Malformed file entry: {entry!r}")
    target = (base_dir / rel).resolve()
    if base_dir.resolve() not in target.parents and target != base_dir.resolve():
        raise ValueError(f"Path traversal rejected: {rel!r}")
    raw = target.read_bytes()
    actual = sha256(raw).hexdigest()
    if actual != expected:
        raise ValueError(f"SHA-256 mismatch for {rel}: {actual} != {expected}")
    return raw


def _verify_signed_transcript(
    manifest: dict,
    transcript: dict,
    roster: list[dict],
    *,
    expected_validator_address: str | None = None,
) -> tuple[dict[int, dict], dict[int, list[dict]]]:
    """Verify sr25519 requests/replies, roster snapshot, pre-close seals, and commit order.

    Returns (v1_results, verified_layouts) where verified_layouts is derived directly
    from authenticated signed reveal envelopes (never from unlinked submission fields).
    """
    if type(transcript) is not dict:
        raise ValueError("Malformed signed transcript: expected dict")

    val_addr = transcript.get("validator_address")
    nonce = transcript.get("nonce")
    cid = transcript.get("challenge")
    miners_map = transcript.get("miners")
    commit_order = transcript.get("commit_order")
    roster_snapshot = transcript.get("roster_snapshot")
    pre_close_seals = transcript.get("pre_close_seals")

    if not (
        isinstance(val_addr, str)
        and val_addr
        and isinstance(nonce, str)
        and nonce
        and isinstance(cid, str)
        and isinstance(miners_map, dict)
        and isinstance(commit_order, list)
        and isinstance(roster_snapshot, list)
        and isinstance(pre_close_seals, dict)
    ):
        raise ValueError("Malformed signed transcript: missing required top-level fields")

    if expected_validator_address is not None and val_addr != expected_validator_address:
        raise ValueError(
            f"Transcript validator_address mismatch: {val_addr!r} != {expected_validator_address!r}"
        )

    expected_cid = digest("challenge", manifest, nonce)
    if cid != expected_cid:
        raise ValueError(f"Transcript challenge mismatch: {cid} != {expected_cid}")

    expected_snapshot = [{"uid": int(r["uid"]), "address": r["address"]} for r in roster]
    if not expected_snapshot or roster_snapshot != expected_snapshot:
        raise ValueError("Transcript roster_snapshot missing or does not match round roster")

    roster_by_uid = {int(r["uid"]): r["address"] for r in roster}
    if set(miners_map.keys()) != {str(uid) for uid in roster_by_uid}:
        raise ValueError("Transcript miners keys do not match round roster UIDs")

    if len(set(commit_order)) != len(commit_order):
        raise ValueError("Duplicate UID in transcript commit_order")
    for uid in commit_order:
        if type(uid) is not int or uid not in roster_by_uid:
            raise ValueError(f"Invalid or unregistered UID in commit_order: {uid!r}")
    commit_order_set = set(commit_order)

    if set(pre_close_seals.keys()) != {str(uid) for uid in commit_order}:
        raise ValueError("Transcript pre_close_seals keys do not match commit_order")

    verified_layouts: dict[int, list[dict]] = {}
    sanitized_miners: dict[str, dict] = {}

    for uid, addr in roster_by_uid.items():
        key_uid = str(uid)
        rec = miners_map.get(key_uid)
        if not isinstance(rec, dict) or rec.get("address") != addr:
            raise ValueError(f"Transcript roster/address mismatch for UID {uid}")

        # Validator MUST have sent a signed commit_request to every roster miner.
        commit_req = rec.get("commit_request")
        if not isinstance(commit_req, dict):
            raise ValueError(f"Missing or null signed commit_request for UID {uid}")
        req = authenticate(val_addr, "commit", commit_req)
        if (
            req.get("uid") != uid
            or req.get("address") != addr
            or req.get("challenge") != cid
            or req.get("nonce") != nonce
            or req.get("manifest") != manifest
        ):
            raise ValueError(f"Commit request binding mismatch for UID {uid}")

        peer = validator_node.Peer(uid, addr, "", 0)
        s_entry: dict = {"address": addr}

        if uid in commit_order_set:
            commit_env = rec.get("commit")
            if not isinstance(commit_env, dict):
                raise ValueError(f"UID {uid} in commit_order but commit envelope missing/null")
            if rec.get("commit_status", "received") != "received":
                raise ValueError(f"Contradictory commit_status for committed UID {uid}")
            seal = validator_node.check_reply(peer, "commit", commit_env, cid, nonce)
            if pre_close_seals.get(key_uid) != seal["commit"]:
                raise ValueError(f"Pre-close seal mismatch for UID {uid}")
            s_entry["commit"] = commit_env

            reveal_req = rec.get("reveal_request")
            reveal_nonce = rec.get("reveal_nonce")
            if not isinstance(reveal_req, dict) or not isinstance(reveal_nonce, str) or not reveal_nonce:
                raise ValueError(f"Missing or null signed reveal_request/reveal_nonce for committed UID {uid}")
            rreq = authenticate(val_addr, "reveal", reveal_req)
            if (
                rreq.get("uid") != uid
                or rreq.get("address") != addr
                or rreq.get("challenge") != cid
                or rreq.get("nonce") != reveal_nonce
            ):
                raise ValueError(f"Reveal request binding mismatch for UID {uid}")
            s_entry["reveal_nonce"] = reveal_nonce

            reveal_env = rec.get("reveal")
            if reveal_env is None:
                # Explicit missing reveal MUST carry reveal_status=='missing' and a non-empty error.
                if rec.get("reveal_status") != "missing" or not (
                    isinstance(rec.get("error"), str) and rec["error"]
                ):
                    raise ValueError(
                        f"Malformed null reveal envelope for UID {uid}: missing explicit omission reason"
                    )
                s_entry["reveal"] = None
                s_entry["reveal_status"] = "missing"
                s_entry["error"] = rec["error"]
            elif isinstance(reveal_env, dict):
                if rec.get("reveal_status", "received") != "received":
                    raise ValueError(f"Contradictory reveal_status for revealed UID {uid}")
                opening = validator_node.check_reply(peer, "reveal", reveal_env, cid, reveal_nonce)
                verified_layouts[uid] = opening["layout"]
                s_entry["reveal"] = reveal_env
            else:
                raise ValueError(f"Malformed reveal envelope type for UID {uid}")
        else:
            # Explicit missing commit MUST carry commit_status=='missing' and a non-empty error.
            if rec.get("commit") is not None:
                raise ValueError(f"UID {uid} has commit envelope but is absent from commit_order")
            if rec.get("commit_status") != "missing" or not (
                isinstance(rec.get("error"), str) and rec["error"]
            ):
                raise ValueError(
                    f"UID {uid} absent from commit_order without explicit commit_status='missing' and error"
                )
            if rec.get("reveal_request") is not None or rec.get("reveal") is not None:
                raise ValueError(f"Uncommitted UID {uid} cannot carry reveal_request or reveal")
            if rec.get("reveal_status", "not_requested") != "not_requested":
                raise ValueError(f"Uncommitted UID {uid} has invalid reveal_status")
            s_entry["error"] = rec["error"]

        sanitized_miners[key_uid] = s_entry

    row_for_settle = {
        "manifest": manifest,
        "nonce": nonce,
        "challenge": cid,
        "commit_order": commit_order,
        "miners": sanitized_miners,
    }
    v1_results = validator_node.settle(row_for_settle)
    return v1_results, verified_layouts


def _verify_single_host_comparison(
    idx: int,
    m: dict,
    ref: dict,
    recomputed: dict,
    roster: list[dict],
    submissions: dict[int, list[dict]],
    sh_cmp: dict,
    *,
    is_drawn: bool,
) -> tuple[int | None, int | None]:
    """Independently verify full-order solver witnesses, miner links, best_single, and union cover."""
    if type(sh_cmp) is not dict:
        raise ValueError(f"Case {idx} malformed single_host_comparison: expected dict")

    required_keys = {"single_solver_bins", "best_single_bins", "single_host_union_bins"}
    allowed_keys = required_keys | {"single_solver_witnesses"}
    sh_keys = set(sh_cmp.keys())
    if is_drawn:
        if sh_keys != allowed_keys:
            raise ValueError(
                f"Case {idx} malformed single_host_comparison keys: {sorted(sh_keys)}"
            )
    else:
        if not required_keys.issubset(sh_keys) or not sh_keys.issubset(allowed_keys):
            raise ValueError(
                f"Case {idx} malformed single_host_comparison keys: {sorted(sh_keys)}"
            )

    solver_bins = sh_cmp["single_solver_bins"]
    if type(solver_bins) is not dict:
        raise ValueError(f"Case {idx} malformed single_host_comparison.single_solver_bins")

    allowed_solvers = {"FFD", "BFD", "EP-Greedy", "SA+EP", "Beam+LNS"}
    unknown_solvers = set(solver_bins.keys()) - allowed_solvers
    if unknown_solvers:
        raise ValueError(
            f"Case {idx} unknown solver keys in single_solver_bins: {sorted(unknown_solvers)}"
        )

    has_witnesses_field = "single_solver_witnesses" in sh_cmp
    if has_witnesses_field:
        solver_witnesses = sh_cmp["single_solver_witnesses"]
        if type(solver_witnesses) is not dict:
            raise ValueError(f"Case {idx} malformed single_host_comparison.single_solver_witnesses")
        if set(solver_witnesses.keys()) != {"SA+EP", "Beam+LNS"}:
            raise ValueError(
                f"Case {idx} malformed single_solver_witnesses keys: {sorted(solver_witnesses.keys())}"
            )
    else:
        if "SA+EP" in solver_bins or "Beam+LNS" in solver_bins:
            raise ValueError(
                f"Case {idx} SA+EP/Beam+LNS counts require single_solver_witnesses"
            )
        solver_witnesses = {"SA+EP": None, "Beam+LNS": None}

    verified_solver_bins: dict[str, int] = {}
    for bname in ("FFD", "BFD", "EP-Greedy"):
        binfo = ref["baselines"][bname]
        if binfo["ok"] and binfo["bins"] is not None:
            bval = solver_bins.get(bname)
            if type(bval) is not int or bval != binfo["bins"]:
                raise ValueError(
                    f"Case {idx} single_solver_bins[{bname!r}] mismatch: "
                    f"{bval!r} != verified {binfo['bins']!r}"
                )
            verified_solver_bins[bname] = binfo["bins"]
        elif bname in solver_bins:
            raise ValueError(
                f"Case {idx} single_solver_bins contains failed baseline {bname!r}"
            )

    case_lb = recomputed["bound"]["lb"]
    verified_witnesses: dict[str, list[list[dict]] | None] = {}
    for sname in ("SA+EP", "Beam+LNS"):
        witness = solver_witnesses.get(sname)
        if witness is None:
            if sname in solver_bins:
                raise ValueError(
                    f"Case {idx} single_solver_bins[{sname!r}] present without witness"
                )
            if is_drawn and _solve_complete_plan(sname, m) is not None:
                raise ValueError(
                    f"Case {idx} {sname} witness is null but deterministic solver produces a valid plan"
                )
            verified_witnesses[sname] = None
            continue

        if type(witness) is not list or not witness:
            raise ValueError(
                f"Case {idx} malformed {sname} witness: expected non-empty list of bin layouts"
            )
        if any(type(lay) is not list for lay in witness):
            raise ValueError(f"Case {idx} malformed {sname} witness bin layout: expected list")

        ok, reason, verified_layouts = _check_complete_plan(
            m, [(m, lay) for lay in witness], max_trucks=MAX_TRUCKS
        )
        if not ok:
            raise ValueError(f"Case {idx} {sname} witness invalid: {reason}")
        w_bins = len(verified_layouts)
        if sname not in solver_bins:
            raise ValueError(f"Case {idx} {sname} witness present without single_solver_bins entry")
        sval = solver_bins[sname]
        if type(sval) is not int or sval != w_bins:
            raise ValueError(
                f"Case {idx} {sname} bin count mismatch: claimed {sval!r} != verified witness bins {w_bins}"
            )
        if case_lb is not None and w_bins < case_lb:
            raise ValueError(
                f"Case {idx} {sname} bin count {w_bins} violates verified lower bound LB={case_lb}"
            )
        verified_solver_bins[sname] = w_bins
        verified_witnesses[sname] = verified_layouts

    # Verify deterministic links between stored SA+EP / Beam+LNS witnesses and submitted miner layouts on drawn rounds.
    type_info = manifest_types(m)
    p0_set = set(ref["p0_witnesses"].keys())
    if is_drawn:
        ffd_fallback: list[dict] | None = None

        def _get_ffd() -> list[dict]:
            nonlocal ffd_fallback
            if ffd_fallback is None:
                ffd_fallback = benchmark_suite.propose("FFD", m, False)
            return ffd_fallback

        role_to_uid = {
            r.get("role"): int(r["uid"]) for r in roster if "role" in r and "uid" in r
        }

        uid_b = role_to_uid.get("portfolio_b")
        if uid_b is not None and uid_b in submissions:
            sa_w = verified_witnesses["SA+EP"]
            expected_b = None
            if sa_w is not None:
                for cand in sa_w:
                    if pattern(m, cand, type_info=type_info) not in p0_set:
                        expected_b = cand
                        break
            if expected_b is None:
                expected_b = _get_ffd()
            if submissions[uid_b] != expected_b:
                raise ValueError(
                    f"Case {idx} SA+EP witness link mismatch with Miner B (UID {uid_b}) submission"
                )

        uid_c = role_to_uid.get("portfolio_c")
        if uid_c is not None and uid_c in submissions:
            beam_w = verified_witnesses["Beam+LNS"]
            expected_c = None
            if beam_w is not None:
                for cand in reversed(beam_w):
                    if pattern(m, cand, type_info=type_info) not in p0_set:
                        expected_c = cand
                        break
            if expected_c is None:
                expected_c = _get_ffd()
            if submissions[uid_c] != expected_c:
                raise ValueError(
                    f"Case {idx} Beam+LNS witness link mismatch with Miner C (UID {uid_c}) submission"
                )

        uid_a = role_to_uid.get("portfolio_a")
        if uid_a is not None and uid_a in submissions and verified_witnesses["Beam+LNS"] is not None:
            first_c = verified_witnesses["Beam+LNS"][0]
            packed_c = {pl["id"] for pl in first_c}
            remaining_c = [b for b in m["boxes"] if b["id"] not in packed_c]
            expected_a = None
            if remaining_c:
                rem_m = dict(m, boxes=remaining_c)
                for algo in ("BFD", "EP-Greedy"):
                    cand = benchmark_suite.propose(algo, rem_m, False)
                    if verify(m, cand)["valid"]:
                        expected_a = cand
                        break
            if expected_a is None:
                expected_a = _get_ffd()
            if submissions[uid_a] != expected_a:
                raise ValueError(
                    f"Case {idx} Beam+LNS witness link mismatch with Miner A (UID {uid_a}) residual submission"
                )

    recomputed_best_single = min(verified_solver_bins.values()) if verified_solver_bins else None
    claimed_best = sh_cmp.get("best_single_bins")
    if (
        (recomputed_best_single is None and claimed_best is not None)
        or (recomputed_best_single is not None and (type(claimed_best) is not int or claimed_best != recomputed_best_single))
    ):
        raise ValueError(
            f"Case {idx} single_host_comparison.best_single_bins mismatch: "
            f"{claimed_best!r} != recomputed min {recomputed_best_single!r}"
        )

    union_val = sh_cmp.get("single_host_union_bins")
    verified_union_bins: int | None = None
    if recomputed["comparable"]:
        union_map: dict[tuple[int, ...], str] = {
            p: w["witness_digest"] for p, w in ref["p0_witnesses"].items()
        }
        for plan in (verified_witnesses["SA+EP"], verified_witnesses["Beam+LNS"]):
            if plan:
                for layout in plan:
                    p = pattern(m, layout, type_info=type_info)
                    wd = witness_digest(layout)
                    if p not in union_map or wd < union_map[p]:
                        union_map[p] = wd
        for layout in submissions.values():
            if verify(m, layout)["valid"]:
                p = pattern(m, layout, type_info=type_info)
                wd = witness_digest(layout)
                if p not in union_map or wd < union_map[p]:
                    union_map[p] = wd
        union_res = cover(type_info["demand"], list(union_map.items()), max_trucks=MAX_TRUCKS)
        recomputed_union = union_res[0] if union_res is not None else None
        if type(union_val) is not int or not 1 <= union_val <= MAX_TRUCKS:
            raise ValueError(
                f"Case {idx} invalid single_host_union_bins for comparable order: {union_val!r}"
            )
        if recomputed["u"] is not None and union_val > recomputed["u"]:
            raise ValueError(
                f"Case {idx} single_host_union_bins {union_val} exceeds portfolio u={recomputed['u']}"
            )
        if recomputed_best_single is not None and union_val > recomputed_best_single:
            raise ValueError(
                f"Case {idx} single_host_union_bins {union_val} exceeds best_single_bins={recomputed_best_single}"
            )
        if case_lb is not None and union_val < case_lb:
            raise ValueError(
                f"Case {idx} single_host_union_bins {union_val} violates verified lower bound LB={case_lb}"
            )
        if union_val != recomputed_union:
            raise ValueError(
                f"Case {idx} single_host_union_bins mismatch: "
                f"{union_val!r} != recomputed union cover {recomputed_union!r}"
            )
        verified_union_bins = recomputed_union
    elif union_val is not None:
        raise ValueError(
            f"Case {idx} incomparable order must have single_host_union_bins=None, got {union_val!r}"
        )

    return recomputed_best_single, verified_union_bins


def verify_round_doc(
    doc: dict,
    *,
    expected_policy_hash: str,
    expected_prev_root: str,
    is_drawn: bool = True,
    expected_cases_per_round: int | None = None,
    expected_roster: list[dict] | None = None,
    expected_validator_address: str | None = None,
    expected_network: str = "test.finney",
    expected_netuid: int = 730,
    require_single_host_comparison: bool = False,
    commitment_fn=None,
    chain_verifier=None,
) -> dict:
    """Recompute and verify every case, witness, bound, Shapley score, q, root, and evidence tier.

    Strictly derives verified_evidence_tag from actual completed checks and rejects
    whenever declared evidence_tag exceeds verified evidence.
    """
    if type(doc) is not dict:
        raise ValueError("Round document must be a JSON object")
    declared_tag = doc.get("evidence_tag")
    if declared_tag not in EVIDENCE_TAGS:
        raise ValueError(f"Invalid evidence_tag: {declared_tag!r}")
    if doc.get("policy_hash") != expected_policy_hash:
        raise ValueError("Round policy_hash mismatch")
    if doc.get("prev_root") != expected_prev_root:
        raise ValueError(f"prev_root chain break: {doc.get('prev_root')} != {expected_prev_root}")

    if declared_tag == "FIXTURE":
        if doc.get("signed") is not False or doc.get("broadcast") is not False:
            raise ValueError("FIXTURE round must declare signed=False and broadcast=False")
    elif declared_tag == "REPLAY":
        if doc.get("signed") is not True or doc.get("broadcast") is not False:
            raise ValueError("REPLAY round must declare signed=True and broadcast=False")
    elif declared_tag == "ANCHORED":
        if doc.get("signed") is not True or doc.get("broadcast") is not True:
            raise ValueError("ANCHORED round must declare signed=True and broadcast=True")

    slot_e = doc["slot_e"]
    block = doc["block"]
    roster = doc["roster"]
    if not isinstance(roster, list) or not roster:
        raise ValueError("Round roster must be a non-empty list")
    if expected_roster is not None and roster != expected_roster:
        raise ValueError("Round roster does not match policy roster")

    roster_uids = [int(r["uid"]) for r in roster]
    cases = doc["cases"]
    ordered_digests = doc["ordered_case_digests"]
    if not isinstance(cases, list) or not isinstance(ordered_digests, list):
        raise ValueError("Round cases and ordered_case_digests must be lists")
    if len(cases) == 0:
        raise ValueError("Round contains zero cases")
    if len(cases) != len(ordered_digests):
        raise ValueError("Case count does not match ordered_case_digests")
    if is_drawn and expected_cases_per_round is not None and len(cases) != expected_cases_per_round:
        raise ValueError(
            f"Round case count {len(cases)} != required {expected_cases_per_round}"
        )
    if not is_drawn and len(cases) != 1:
        raise ValueError(f"Synthetic fixture must contain exactly 1 case, got {len(cases)}")

    round_scores = {uid: Fraction(0) for uid in roster_uids}
    recomputed_digests = []
    all_cases_signed_verified = True

    comparable_orders = 0
    positive_saving_orders = 0
    cooperative_multi_pattern_orders = 0
    proven_minimum_orders = 0
    round_savings = 0
    total_trucks_b = 0
    total_trucks_u = 0
    total_trucks_best_single = 0
    total_trucks_single_host_union = 0
    portfolio_beats_best_single = 0
    portfolio_matches_single_host = 0
    baseline_failures = {"FFD": 0, "BFD": 0, "EP-Greedy": 0}

    for idx, case_wrap in enumerate(cases):
        claimed_dig = case_wrap["case_digest"]
        data = case_wrap["data"]
        actual_dig = case_digest(data)
        if actual_dig != claimed_dig or actual_dig != ordered_digests[idx]:
            raise ValueError(f"Case {idx} digest mismatch: {actual_dig} != {claimed_dig}")
        recomputed_digests.append(actual_dig)

        if data.get("slot_e") != slot_e:
            raise ValueError(f"Case {idx} slot_e mismatch: {data.get('slot_e')} != {slot_e}")
        if data.get("case_j") != idx:
            raise ValueError(f"Case {idx} case_j sequence mismatch: {data.get('case_j')} != {idx}")

        m = data["manifest"]
        validate(m)

        if is_drawn:
            expected_m, expected_d = draw_manifest(
                expected_policy_hash,
                slot_e,
                idx,
                block["height"],
                block["finalized_hash"],
            )
            if data["draw_digest"] != expected_d or m != expected_m:
                raise ValueError(f"Case {idx} manifest/draw_digest mismatch")

        v1_results = None
        transcript = data.get("transcript")
        require_signed = declared_tag in ("REPLAY", "ANCHORED") or doc.get("signed") is True
        if require_signed:
            if not isinstance(transcript, dict):
                raise ValueError(f"Case {idx} missing signed transcript for {declared_tag}")
            v1_results, verified_layouts = _verify_signed_transcript(
                m,
                transcript,
                roster,
                expected_validator_address=expected_validator_address,
            )
            expected_subs_json = {str(u): verified_layouts[u] for u in sorted(verified_layouts.keys())}
            if data.get("submissions") != expected_subs_json:
                raise ValueError(
                    f"Case {idx} submissions field does not match verified signed reveal layouts"
                )
            submissions = verified_layouts
        else:
            if isinstance(transcript, dict):
                v1_results, verified_layouts = _verify_signed_transcript(
                    m,
                    transcript,
                    roster,
                    expected_validator_address=expected_validator_address,
                )
                expected_subs_json = {str(u): verified_layouts[u] for u in sorted(verified_layouts.keys())}
                if data.get("submissions") != expected_subs_json:
                    raise ValueError(
                        f"Case {idx} submissions field does not match verified signed reveal layouts"
                    )
                submissions = verified_layouts
            else:
                all_cases_signed_verified = False
                raw_subs = data.get("submissions")
                if not isinstance(raw_subs, dict):
                    raise ValueError(f"Case {idx} submissions must be a dict")
                submissions = {int(k): v for k, v in raw_subs.items()}

        ref = build_reference(m, max_trucks=MAX_TRUCKS)
        recomputed = settle_portfolio(
            m,
            submissions,
            roster_uids=roster_uids,
            v1_results=v1_results,
            reference=ref,
            max_trucks=MAX_TRUCKS,
        )

        # Verify lower-bound witness independently in O(N).
        bcheck = verify_bound_witness(m, data["bound"])
        if not bcheck["valid"]:
            raise ValueError(f"Case {idx} bound witness invalid: {bcheck.get('reason')}")

        expected_baselines = {
            name: {
                "ok": info["ok"],
                "reason": info["reason"],
                "bins": info["bins"],
                "patterns": info["patterns"],
            }
            for name, info in sorted(recomputed["baselines"].items())
        }
        if data.get("baselines") != expected_baselines:
            raise ValueError(f"Case {idx} recomputed baselines mismatch")

        for bname, binfo in expected_baselines.items():
            if not binfo["ok"] and bname in baseline_failures:
                baseline_failures[bname] += 1

        if data.get("p0_patterns", []) != recomputed.get("p0_patterns", []):
            raise ValueError(f"Case {idx} recomputed p0_patterns mismatch")

        for field in (
            "comparable",
            "scored",
            "reason",
            "types",
            "demand",
            "p0_count",
            "b",
            "u",
            "savings",
            "bound",
            "optimality",
            "v1",
            "novel_patterns",
            "subset_costs",
            "phi_by_uid",
            "delta_by_uid",
            "trucks_without_uid",
            "baseline_trucks",
            "portfolio_trucks",
            "counterfactual_covers",
            "miner_patterns",
        ):
            if data.get(field) != recomputed.get(field):
                raise ValueError(f"Case {idx} recomputed {field} mismatch")

        if data.get("cooperative_multi_pattern", False) != recomputed.get("cooperative_multi_pattern", False):
            raise ValueError(f"Case {idx} recomputed cooperative_multi_pattern mismatch")

        sh_cmp = data.get("single_host_comparison")
        if require_single_host_comparison and type(sh_cmp) is not dict:
            raise ValueError(f"Case {idx} missing required single_host_comparison record")
        recomputed_best_single: int | None = None
        verified_union_bins: int | None = None
        if sh_cmp is not None:
            recomputed_best_single, verified_union_bins = _verify_single_host_comparison(
                idx, m, ref, recomputed, roster, submissions, sh_cmp, is_drawn=is_drawn
            )

        if recomputed["scored"]:
            comparable_orders += 1
            total_trucks_b += recomputed["b"]
            total_trucks_u += recomputed["u"]
            if recomputed_best_single is not None:
                total_trucks_best_single += recomputed_best_single
                if recomputed["u"] < recomputed_best_single:
                    portfolio_beats_best_single += 1
            if verified_union_bins is not None:
                total_trucks_single_host_union += verified_union_bins
                if recomputed["u"] == verified_union_bins:
                    portfolio_matches_single_host += 1
            if recomputed["optimality"]["proven_minimum"]:
                proven_minimum_orders += 1
            if recomputed["savings"] > 0:
                positive_saving_orders += 1
                round_savings += recomputed["savings"]
            if recomputed.get("cooperative_multi_pattern"):
                cooperative_multi_pattern_orders += 1
            for uid in roster_uids:
                num, den = recomputed["phi_by_uid"][str(uid)]
                round_scores[uid] += Fraction(num, den)

    expected_scores_json = {str(u): fraction_to_pair(round_scores[u]) for u in sorted(round_scores)}
    if doc.get("scores_by_uid") != expected_scores_json:
        raise ValueError(f"Round scores_by_uid mismatch: {doc.get('scores_by_uid')} != {expected_scores_json}")
    if "round_savings" in doc and doc["round_savings"] != round_savings:
        raise ValueError(f"Round round_savings mismatch: {doc['round_savings']} != {round_savings}")
    if (
        "cooperative_multi_pattern_orders" in doc
        and doc["cooperative_multi_pattern_orders"] != cooperative_multi_pattern_orders
    ):
        raise ValueError("Round cooperative_multi_pattern_orders mismatch")

    q_plan = quantize_round_weights(round_scores, allowed_uids=roster_uids)
    q_expected = {"uids": q_plan["uids"], "weights": q_plan["weights"]}
    if doc["q"] != q_expected:
        raise ValueError(f"Round q mismatch: {doc['q']} != {q_expected}")
    if doc["decision"] != q_plan["decision"]:
        raise ValueError(f"Round decision mismatch: {doc['decision']} != {q_plan['decision']}")

    expected_root = round_root(
        expected_policy_hash,
        slot_e,
        expected_prev_root,
        block,
        roster,
        recomputed_digests,
        q_expected,
        q_plan["decision"],
    )
    if doc["root"] != expected_root:
        raise ValueError(f"Round root mismatch: {doc['root']} != {expected_root}")

    # Strictly derive verified_evidence_tag bottom-up from actual verified evidence.
    verified_tag = "FIXTURE"
    if all_cases_signed_verified and doc.get("signed") is True:
        verified_tag = "REPLAY"

    # Never skip anchor verification when ANCHORED is claimed (even on ABSTAIN rounds!).
    anchor_checked = False
    if declared_tag == "ANCHORED" or doc.get("anchor") is not None:
        anchor_checked = True
        achk = verify_anchor_proof(
            expected_root,
            q_expected,
            doc.get("anchor"),
            expected_network=expected_network,
            expected_netuid=expected_netuid,
            expected_signer=expected_validator_address,
            commitment_fn=commitment_fn,
            chain_verifier=chain_verifier,
            require_chain_verifier=True,
        )
        if achk["valid"]:
            if verified_tag == "REPLAY" and doc.get("broadcast") is True:
                verified_tag = "ANCHORED"
        elif declared_tag == "ANCHORED":
            raise ValueError(
                f"Anchor verification failed for declared ANCHORED round (decision={q_plan['decision']}): "
                f"{achk.get('reason')}"
            )

    if EVIDENCE_RANK[declared_tag] > EVIDENCE_RANK[verified_tag]:
        raise ValueError(
            f"Declared round evidence_tag {declared_tag!r} exceeds verified evidence {verified_tag!r}"
        )

    return {
        "valid": True,
        "evidence_tag": verified_tag,
        "verified_evidence_tag": verified_tag,
        "declared_evidence_tag": declared_tag,
        "anchor_checked": anchor_checked,
        "root": expected_root,
        "cases_verified": len(cases),
        "decision": q_plan["decision"],
        "q": q_expected,
        "round_scores": round_scores,
        "comparable_orders": comparable_orders,
        "positive_saving_orders": positive_saving_orders,
        "cooperative_multi_pattern_orders": cooperative_multi_pattern_orders,
        "proven_minimum_orders": proven_minimum_orders,
        "round_savings": round_savings,
        "total_trucks_b": total_trucks_b,
        "total_trucks_u": total_trucks_u,
        "total_trucks_best_single": total_trucks_best_single,
        "total_trucks_single_host_union": total_trucks_single_host_union,
        "portfolio_beats_best_single": portfolio_beats_best_single,
        "portfolio_matches_single_host": portfolio_matches_single_host,
        "baseline_failures": baseline_failures,
    }


def verify_bundle(
    index_path: Path,
    *,
    commitment_fn=None,
    chain_verifier=None,
) -> dict:
    """Read-only end-to-end verification of a portfolio_v1 index.json bundle."""
    index_path = Path(index_path).resolve()
    base_dir = index_path.parent
    index_doc = loads_strict(index_path.read_bytes())

    if index_doc.get("schema") != "packtensor/portfolio_v1/index/1":
        raise ValueError(f"Unsupported index schema: {index_doc.get('schema')!r}")
    declared_index_tag = index_doc.get("evidence_tag")
    if declared_index_tag not in EVIDENCE_TAGS:
        raise ValueError(f"Invalid index evidence_tag: {declared_index_tag!r}")

    policy_raw = _check_file_sha(base_dir, index_doc["policy_file"])
    policy_wrap = loads_strict(policy_raw, forbid_float=True)
    policy_body = policy_wrap["policy"]
    p_hash = policy_digest(policy_body)
    if p_hash != policy_wrap["policy_hash"] or p_hash != index_doc["policy_hash"]:
        raise ValueError("Policy SHA-256 mismatch")

    policy_mode = policy_body.get("mode")
    policy_rules = policy_body.get("rules", {})
    policy_roster = policy_body.get("roster")
    policy_validator_addr = (
        policy_body.get("validator", {}).get("address")
        if isinstance(policy_body.get("validator"), dict)
        else None
    )
    policy_netuid = policy_body.get("netuid", 730)
    cases_per_round = int(policy_rules.get("cases_per_round", 12))

    # Verify mandatory 6-box synthetic fixture.
    fixture_raw = _check_file_sha(base_dir, index_doc["fixture_6box_file"])
    fixture_doc = loads_strict(fixture_raw, forbid_float=True)
    if fixture_doc.get("evidence_tag") != "FIXTURE":
        raise ValueError("Synthetic 6-box fixture must be tagged FIXTURE")
    if fixture_doc.get("excluded_from_pilot") is not True or fixture_doc.get("excluded_from_chain_samples") is not True:
        raise ValueError("Synthetic 6-box fixture must explicitly declare exclusion from pilot and chain samples")
    fix_res = verify_round_doc(
        fixture_doc,
        expected_policy_hash=p_hash,
        expected_prev_root=GENESIS_PREV_ROOT,
        is_drawn=False,
        expected_roster=policy_roster,
    )

    # Verify pilot summary file integrity (contents cross-checked below against recomputed totals).
    summary_raw = _check_file_sha(base_dir, index_doc["pilot_summary_file"])
    summary_doc = loads_strict(summary_raw)
    if summary_doc.get("policy_hash") != p_hash:
        raise ValueError("Pilot summary policy_hash mismatch")

    rounds_entries = index_doc.get("rounds")
    if not isinstance(rounds_entries, list) or len(rounds_entries) == 0:
        raise ValueError("Bundle rounds list is empty; at least one verified round is required")

    # Enforce required round count per mode.
    if policy_mode == "offline_pilot":
        expected_rounds = int(policy_rules.get("expected_rounds", 30))
        if expected_rounds < 1:
            raise ValueError(f"Invalid expected_rounds in policy: {expected_rounds}")
        if len(rounds_entries) != expected_rounds:
            raise ValueError(
                f"Pilot bundle round count mismatch: got {len(rounds_entries)}, expected {expected_rounds}"
            )
    elif policy_body.get("future_heights"):
        expected_rounds = len(policy_body["future_heights"])
        if len(rounds_entries) != expected_rounds:
            raise ValueError(
                f"Scheduled bundle round count mismatch: got {len(rounds_entries)}, expected {expected_rounds}"
            )
    elif "expected_rounds" in policy_rules:
        expected_rounds = int(policy_rules["expected_rounds"])
        if len(rounds_entries) != expected_rounds:
            raise ValueError(
                f"Bundle round count mismatch: got {len(rounds_entries)}, expected {expected_rounds}"
            )

    # Verify every round in chained root order and aggregate exact summary totals.
    prev_root = GENESIS_PREV_ROOT
    total_cases = 0
    rounds_checked = 0
    abstained = 0
    rounds_with_positive_savings = 0
    comparable_orders = 0
    positive_saving_orders = 0
    cooperative_multi_pattern_orders = 0
    proven_minimum_orders = 0
    total_trucks_b = 0
    total_trucks_u = 0
    total_trucks_best_single = 0
    total_trucks_single_host_union = 0
    portfolio_beats_best_single = 0
    portfolio_matches_single_host = 0
    baseline_failures = {"FFD": 0, "BFD": 0, "EP-Greedy": 0}
    roster_uids = [int(r["uid"]) for r in policy_roster]
    cumulative_phi_by_uid = {uid: Fraction(0) for uid in roster_uids}
    round_verified_tags: list[str] = []

    for i, entry in enumerate(rounds_entries):
        rd_raw = _check_file_sha(base_dir, entry)
        rd_doc = loads_strict(rd_raw)

        if policy_mode == "offline_pilot":
            expected_slot = i % 3
            expected_seed_hash = "0x" + H("pt/pilot/1", i)
            if entry.get("pilot_seed_index") != i or rd_doc.get("pilot_seed_index") != i:
                raise ValueError(f"Pilot seed index mismatch at round {i}")
            if entry.get("slot_e") != expected_slot or rd_doc.get("slot_e") != expected_slot:
                raise ValueError(f"Pilot slot_e sequence mismatch at round {i}")
            blk = rd_doc.get("block", {})
            if (
                blk.get("height") != i
                or blk.get("pilot_seed_index") != i
                or blk.get("finalized_hash") != expected_seed_hash
            ):
                raise ValueError(f"Pilot block seed/height mismatch at round {i}")
        elif policy_body.get("future_heights"):
            exp_h = policy_body["future_heights"][i]
            if rd_doc.get("slot_e") != i or rd_doc.get("block", {}).get("height") != exp_h:
                raise ValueError(f"Scheduled slot/height mismatch at round {i}")

        res = verify_round_doc(
            rd_doc,
            expected_policy_hash=p_hash,
            expected_prev_root=prev_root,
            is_drawn=True,
            expected_cases_per_round=cases_per_round,
            expected_roster=policy_roster,
            expected_validator_address=policy_validator_addr,
            expected_netuid=policy_netuid,
            require_single_host_comparison=(policy_mode == "offline_pilot"),
            commitment_fn=commitment_fn,
            chain_verifier=chain_verifier,
        )
        if entry.get("root") != res["root"] or entry.get("prev_root") != prev_root:
            raise ValueError(f"Index root summary mismatch for {entry['path']}")
        if entry.get("decision") != res["decision"] or entry.get("q") != res["q"]:
            raise ValueError(f"Index decision/q mismatch for {entry['path']}")
        if "round_savings" in entry and entry["round_savings"] != res["round_savings"]:
            raise ValueError(f"Index round_savings mismatch for {entry['path']}")
        if (
            "cooperative_multi_pattern_orders" in entry
            and entry["cooperative_multi_pattern_orders"] != res["cooperative_multi_pattern_orders"]
        ):
            raise ValueError(f"Index cooperative_multi_pattern_orders mismatch for {entry['path']}")

        prev_root = res["root"]
        total_cases += res["cases_verified"]
        rounds_checked += 1
        round_verified_tags.append(res["verified_evidence_tag"])
        if res["decision"] == "ABSTAIN":
            abstained += 1
        if res["round_savings"] > 0:
            rounds_with_positive_savings += 1
        comparable_orders += res["comparable_orders"]
        positive_saving_orders += res["positive_saving_orders"]
        cooperative_multi_pattern_orders += res["cooperative_multi_pattern_orders"]
        proven_minimum_orders += res["proven_minimum_orders"]
        total_trucks_b += res["total_trucks_b"]
        total_trucks_u += res["total_trucks_u"]
        total_trucks_best_single += res["total_trucks_best_single"]
        total_trucks_single_host_union += res["total_trucks_single_host_union"]
        portfolio_beats_best_single += res["portfolio_beats_best_single"]
        portfolio_matches_single_host += res["portfolio_matches_single_host"]
        for bname, cnt in res["baseline_failures"].items():
            baseline_failures[bname] += cnt
        for uid in roster_uids:
            cumulative_phi_by_uid[uid] += res["round_scores"][uid]

    if index_doc.get("final_root") != prev_root:
        raise ValueError(f"Final root mismatch: {index_doc.get('final_root')} != {prev_root}")

    # Derive verified bundle evidence tier strictly from verified rounds.
    verified_bundle_tag = min(round_verified_tags, key=lambda t: EVIDENCE_RANK[t])
    if EVIDENCE_RANK[declared_index_tag] > EVIDENCE_RANK[verified_bundle_tag]:
        raise ValueError(
            f"Declared index evidence_tag {declared_index_tag!r} exceeds verified evidence {verified_bundle_tag!r}"
        )
    if declared_index_tag != verified_bundle_tag:
        raise ValueError(
            f"Index evidence_tag {declared_index_tag!r} does not match verified evidence {verified_bundle_tag!r}"
        )
    expected_signed = verified_bundle_tag in ("REPLAY", "ANCHORED")
    expected_broadcast = verified_bundle_tag == "ANCHORED"
    if index_doc.get("signed") is not expected_signed or index_doc.get("broadcast") is not expected_broadcast:
        raise ValueError(
            f"Index signed/broadcast mismatch for verified {verified_bundle_tag!r}: "
            f"signed={index_doc.get('signed')!r}, broadcast={index_doc.get('broadcast')!r}"
        )

    # Recompute and verify pilot_summary.json aggregates & FROZEN_OFFLINE gate directly from verified cases.
    comparable_rate = comparable_orders / total_cases if total_cases else 0.0
    total_phi = sum(cumulative_phi_by_uid.values(), Fraction(0))
    if total_phi > 0:
        shares = {u: float(cumulative_phi_by_uid[u] / total_phi) for u in roster_uids}
        hhi = sum(v * v for v in shares.values())
        max_share = max(shares.values())
    else:
        shares = {u: 0.0 for u in roster_uids}
        hhi = 0.0
        max_share = 0.0

    gate_comparable = comparable_rate >= 0.90
    gate_positive_rounds = rounds_with_positive_savings >= 3
    gate_coop_order = cooperative_multi_pattern_orders >= 1
    pilot_passed = gate_comparable and gate_positive_rounds and gate_coop_order
    expected_gate_status = "CANDIDATE_FOR_P0_REVIEW" if pilot_passed else "FROZEN_OFFLINE"

    if summary_doc.get("evidence_tag") != verified_bundle_tag:
        raise ValueError(
            f"Pilot summary evidence_tag {summary_doc.get('evidence_tag')!r} != verified {verified_bundle_tag!r}"
        )
    if summary_doc.get("signed") is not expected_signed or summary_doc.get("broadcast") is not expected_broadcast:
        raise ValueError(
            f"Pilot summary signed/broadcast mismatch for verified {verified_bundle_tag!r}: "
            f"signed={summary_doc.get('signed')!r}, broadcast={summary_doc.get('broadcast')!r}"
        )
    expected_summary_fields = {
        "num_seeds": rounds_checked,
        "cases_per_round": cases_per_round,
        "total_orders": total_cases,
        "comparable_orders": comparable_orders,
        "comparable_rate": round(comparable_rate, 6),
        "rounds_with_positive_savings": rounds_with_positive_savings,
        "abstained_rounds": abstained,
        "positive_saving_orders": positive_saving_orders,
        "cooperative_multi_pattern_orders": cooperative_multi_pattern_orders,
        "proven_minimum_orders": proven_minimum_orders,
        "baseline_failures": baseline_failures,
        "cumulative_phi_by_uid": {
            str(u): fraction_to_pair(cumulative_phi_by_uid[u]) for u in sorted(roster_uids)
        },
        "contribution_concentration": {
            "share_by_uid": {str(u): round(shares[u], 6) for u in sorted(roster_uids)},
            "max_uid_share": round(max_share, 6),
            "hhi": round(hhi, 6),
        },
        "gates_3d1": {
            "comparable_rate_ge_90pct": gate_comparable,
            "positive_rounds_ge_3": gate_positive_rounds,
            "cooperative_multi_pattern_ge_1": gate_coop_order,
            "all_passed": pilot_passed,
            "status": expected_gate_status,
        },
    }
    for k, expected_v in expected_summary_fields.items():
        if summary_doc.get(k) != expected_v:
            raise ValueError(f"Pilot summary mismatch on {k!r}: {summary_doc.get(k)!r} != {expected_v!r}")

    expected_totals = {
        "p0_trucks": total_trucks_b,
        "portfolio_trucks": total_trucks_u,
        "trucks_saved_vs_p0": total_trucks_b - total_trucks_u,
        "best_single_solver_trucks": total_trucks_best_single,
        "single_host_union_trucks": total_trucks_single_host_union,
        "portfolio_beats_best_single_orders": portfolio_beats_best_single,
        "portfolio_matches_single_host_orders": portfolio_matches_single_host,
    }
    if summary_doc.get("totals") != expected_totals:
        raise ValueError(f"Pilot summary totals mismatch: {summary_doc.get('totals')!r} != {expected_totals!r}")

    return {
        "valid": True,
        "evidence_tag": verified_bundle_tag,
        "verified_evidence_tag": verified_bundle_tag,
        "declared_evidence_tag": declared_index_tag,
        "policy_hash": p_hash,
        "fixture_root": fix_res["root"],
        "rounds_checked": rounds_checked,
        "cases_verified": total_cases,
        "abstained_rounds": abstained,
        "comparable_orders": comparable_orders,
        "proven_minimum_orders": proven_minimum_orders,
        "gate_status": expected_gate_status,
        "final_root": prev_root,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", type=Path, required=True, help="Path to portfolio_v1/index.json")
    args = parser.parse_args(argv)
    try:
        res = verify_bundle(args.check)
    except Exception as exc:
        print(f"FAIL replay_portfolio: {exc}", file=sys.stderr)
        return 1
    print(
        f"PASS replay_portfolio [{res['verified_evidence_tag']}] | "
        f"rounds={res['rounds_checked']} (abstained={res['abstained_rounds']}) | "
        f"cases={res['cases_verified']} | comparable={res['comparable_orders']} | "
        f"proven_min={res['proven_minimum_orders']} | gate={res['gate_status']} | "
        f"policy={res['policy_hash'][:12]} | final_root={res['final_root'][:12]}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
