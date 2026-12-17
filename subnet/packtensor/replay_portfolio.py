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

from .bounds import verify_bound_witness
from .portfolio import (
    MAX_TRUCKS,
    quantize_round_weights,
    settle_portfolio,
)
from .protocol import authenticate, validate
from .receipt import (
    EVIDENCE_TAGS,
    GENESIS_PREV_ROOT,
    case_digest,
    loads_strict,
    policy_digest,
    round_root,
    verify_anchor_proof,
)
from .season import draw_manifest
from . import validator_node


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


def _verify_signed_transcript(manifest: dict, transcript: dict, roster: list[dict]) -> dict[int, dict]:
    """Verify sr25519 requests/replies and recompute v1 settlement via validator_node.settle."""
    val_addr = transcript.get("validator_address")
    nonce = transcript.get("nonce")
    cid = transcript.get("challenge")
    miners_map = transcript.get("miners")
    commit_order = transcript.get("commit_order")
    if not (isinstance(val_addr, str) and isinstance(nonce, str) and isinstance(cid, str)
            and isinstance(miners_map, dict) and isinstance(commit_order, list)):
        raise ValueError("Malformed signed transcript")

    roster_by_uid = {int(r["uid"]): r["address"] for r in roster}
    for uid, addr in roster_by_uid.items():
        rec = miners_map.get(str(uid))
        if not isinstance(rec, dict) or rec.get("address") != addr:
            raise ValueError(f"Transcript roster/address mismatch for UID {uid}")
        if rec.get("commit_request") is not None:
            req = authenticate(val_addr, "commit", rec["commit_request"])
            if req.get("uid") != uid or req.get("challenge") != cid or req.get("nonce") != nonce:
                raise ValueError(f"Commit request binding mismatch for UID {uid}")
            if req.get("manifest") != manifest:
                raise ValueError(f"Commit request manifest mismatch for UID {uid}")
        if rec.get("reveal_request") is not None:
            rreq = authenticate(val_addr, "reveal", rec["reveal_request"])
            if rreq.get("uid") != uid or rreq.get("challenge") != cid or rreq.get("nonce") != rec.get("reveal_nonce"):
                raise ValueError(f"Reveal request binding mismatch for UID {uid}")

    row_for_settle = {
        "manifest": manifest,
        "nonce": nonce,
        "challenge": cid,
        "commit_order": commit_order,
        "miners": miners_map,
    }
    return validator_node.settle(row_for_settle)


def verify_round_doc(
    doc: dict,
    *,
    expected_policy_hash: str,
    expected_prev_root: str,
    is_drawn: bool = True,
    commitment_fn=None,
) -> dict:
    """Recompute and verify every case, witness, bound, Shapley score, q, and chained root."""
    tag = doc.get("evidence_tag")
    if tag not in EVIDENCE_TAGS:
        raise ValueError(f"Invalid evidence_tag: {tag!r}")
    if doc.get("policy_hash") != expected_policy_hash:
        raise ValueError("Round policy_hash mismatch")
    if doc.get("prev_root") != expected_prev_root:
        raise ValueError(f"prev_root chain break: {doc.get('prev_root')} != {expected_prev_root}")

    slot_e = doc["slot_e"]
    block = doc["block"]
    roster = doc["roster"]
    roster_uids = [int(r["uid"]) for r in roster]
    cases = doc["cases"]
    ordered_digests = doc["ordered_case_digests"]
    if len(cases) != len(ordered_digests):
        raise ValueError("Case count does not match ordered_case_digests")

    round_scores = {uid: Fraction(0) for uid in roster_uids}
    recomputed_digests = []

    for idx, case_wrap in enumerate(cases):
        claimed_dig = case_wrap["case_digest"]
        data = case_wrap["data"]
        actual_dig = case_digest(data)
        if actual_dig != claimed_dig or actual_dig != ordered_digests[idx]:
            raise ValueError(f"Case {idx} digest mismatch: {actual_dig} != {claimed_dig}")
        recomputed_digests.append(actual_dig)

        m = data["manifest"]
        validate(m)

        if is_drawn:
            expected_m, expected_d = draw_manifest(
                expected_policy_hash,
                slot_e,
                data["case_j"],
                block["height"],
                block["finalized_hash"],
            )
            if data["draw_digest"] != expected_d or m != expected_m:
                raise ValueError(f"Case {idx} manifest/draw_digest mismatch")

        v1_results = None
        if tag in ("REPLAY", "ANCHORED"):
            transcript = data.get("transcript")
            if not isinstance(transcript, dict):
                raise ValueError(f"Case {idx} missing signed transcript for {tag}")
            v1_results = _verify_signed_transcript(m, transcript, roster)

        submissions = {int(k): v for k, v in data["submissions"].items()}
        recomputed = settle_portfolio(
            m,
            submissions,
            roster_uids=roster_uids,
            v1_results=v1_results,
            max_trucks=MAX_TRUCKS,
        )

        # Verify lower-bound witness independently in O(N).
        bcheck = verify_bound_witness(m, data["bound"])
        if not bcheck["valid"]:
            raise ValueError(f"Case {idx} bound witness invalid: {bcheck.get('reason')}")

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

        if recomputed["scored"]:
            for uid in roster_uids:
                num, den = recomputed["phi_by_uid"][str(uid)]
                round_scores[uid] += Fraction(num, den)

    q_plan = quantize_round_weights(round_scores)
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

    if tag == "ANCHORED":
        anchor = doc.get("anchor")
        if q_plan["decision"] == "SET_WEIGHTS":
            achk = verify_anchor_proof(
                expected_root,
                q_expected,
                anchor,
                commitment_fn=commitment_fn,
            )
            if not achk["valid"]:
                raise ValueError(f"Anchor verification failed: {achk.get('reason')}")

    return {
        "valid": True,
        "evidence_tag": tag,
        "root": expected_root,
        "cases_verified": len(cases),
        "decision": q_plan["decision"],
        "q": q_expected,
    }


def verify_bundle(index_path: Path) -> dict:
    """Read-only end-to-end verification of a portfolio_v1 index.json bundle."""
    index_path = Path(index_path).resolve()
    base_dir = index_path.parent
    index_doc = loads_strict(index_path.read_bytes())

    if index_doc.get("schema") != "packtensor/portfolio_v1/index/1":
        raise ValueError(f"Unsupported index schema: {index_doc.get('schema')!r}")
    if index_doc.get("evidence_tag") not in EVIDENCE_TAGS:
        raise ValueError(f"Invalid index evidence_tag: {index_doc.get('evidence_tag')!r}")

    policy_raw = _check_file_sha(base_dir, index_doc["policy_file"])
    policy_wrap = loads_strict(policy_raw, forbid_float=True)
    p_hash = policy_digest(policy_wrap["policy"])
    if p_hash != policy_wrap["policy_hash"] or p_hash != index_doc["policy_hash"]:
        raise ValueError("Policy SHA-256 mismatch")

    # Verify mandatory 6-box synthetic fixture.
    fixture_raw = _check_file_sha(base_dir, index_doc["fixture_6box_file"])
    fixture_doc = loads_strict(fixture_raw, forbid_float=True)
    if fixture_doc.get("evidence_tag") != "FIXTURE":
        raise ValueError("Synthetic 6-box fixture must be tagged FIXTURE")
    fix_res = verify_round_doc(
        fixture_doc,
        expected_policy_hash=p_hash,
        expected_prev_root=GENESIS_PREV_ROOT,
        is_drawn=False,
    )

    # Verify pilot summary file integrity.
    summary_raw = _check_file_sha(base_dir, index_doc["pilot_summary_file"])
    summary_doc = loads_strict(summary_raw)
    if summary_doc.get("policy_hash") != p_hash:
        raise ValueError("Pilot summary policy_hash mismatch")

    # Verify every round in chained root order.
    prev_root = GENESIS_PREV_ROOT
    total_cases = 0
    rounds_checked = 0
    abstained = 0
    for entry in index_doc["rounds"]:
        rd_raw = _check_file_sha(base_dir, entry)
        rd_doc = loads_strict(rd_raw)
        res = verify_round_doc(
            rd_doc,
            expected_policy_hash=p_hash,
            expected_prev_root=prev_root,
            is_drawn=True,
        )
        if entry.get("root") != res["root"] or entry.get("prev_root") != prev_root:
            raise ValueError(f"Index root summary mismatch for {entry['path']}")
        if entry.get("decision") != res["decision"] or entry.get("q") != res["q"]:
            raise ValueError(f"Index decision/q mismatch for {entry['path']}")
        prev_root = res["root"]
        total_cases += res["cases_verified"]
        rounds_checked += 1
        if res["decision"] == "ABSTAIN":
            abstained += 1

    if index_doc.get("final_root") != prev_root:
        raise ValueError(f"Final root mismatch: {index_doc.get('final_root')} != {prev_root}")

    return {
        "valid": True,
        "evidence_tag": index_doc["evidence_tag"],
        "policy_hash": p_hash,
        "fixture_root": fix_res["root"],
        "rounds_checked": rounds_checked,
        "cases_verified": total_cases,
        "abstained_rounds": abstained,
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
        f"PASS replay_portfolio [{res['evidence_tag']}] | "
        f"rounds={res['rounds_checked']} (abstained={res['abstained_rounds']}) | "
        f"cases={res['cases_verified']} | policy={res['policy_hash'][:12]} | "
        f"final_root={res['final_root'][:12]}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
