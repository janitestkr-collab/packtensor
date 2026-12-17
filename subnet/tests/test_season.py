"""Unit tests for Section 3C/3D offline season, receipts, anchor proofs, and guardrails."""
from __future__ import annotations

from copy import deepcopy
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest
from substrateinterface import Keypair

from packtensor.receipt import (
    GENESIS_PREV_ROOT,
    TEST_FINNEY_GENESIS,
    H,
    anchor_salt,
    case_digest,
    default_runtime_commitment,
    loads_strict,
    round_root,
    verify_anchor_proof,
)
from packtensor.replay_portfolio import main as replay_main, verify_bundle, verify_round_doc
from packtensor import validator_node
from packtensor.season import (
    MAX_PAIR_WORST_RAO,
    MAX_TOTAL_WORST_RAO,
    SeasonGuard,
    build_fixture_6box,
    build_policy,
    compute_schedule_heights,
    draw_manifest,
    run_in_memory_signed_round,
)

SUBNET_DIR = Path(__file__).resolve().parents[1]


def _ephemeral_key(label: str) -> Keypair:
    seed = bytes.fromhex(H("pt/test-key/1", label))
    return Keypair.create_from_seed(seed)


def test_canonical_receipt_rejects_floats_dups_and_non_ascii():
    with pytest.raises(TypeError, match="Floats"):
        H("pt/test/1", 1.5)
    with pytest.raises(ValueError, match="Non-ASCII"):
        H("pt/test/1", "한글")
    with pytest.raises(ValueError, match="safe range"):
        H("pt/test/1", 2**60)
    with pytest.raises(ValueError, match="Duplicate"):
        loads_strict('{"a":1,"a":2}')
    with pytest.raises(ValueError, match="Float"):
        loads_strict('{"a":1.25}', forbid_float=True)
    with pytest.raises(ValueError, match="Non-JSON"):
        loads_strict('{"a":NaN}')


def test_draw_manifest_determinism_and_seed_preservation():
    _, p_hash = build_policy()
    h_hash = "0x" + H("pt/test-block/1", 100)
    m_even, d_even = draw_manifest(p_hash, 1, 2, 100, h_hash)
    m_odd, d_odd = draw_manifest(p_hash, 1, 3, 100, h_hash)

    assert m_even["epoch"] == 14 and m_even["block_hash"] == h_hash
    assert m_odd["epoch"] == 15 and m_odd["block_hash"] == h_hash
    assert m_odd["seed"] == f"holdout-{d_odd}"
    assert d_even != d_odd
    assert draw_manifest(p_hash, 1, 2, 100, h_hash) == (m_even, d_even)


def test_cross_process_pythonhashseed_determinism():
    code = (
        "import json; "
        "from packtensor.season import build_policy, build_fixture_6box, draw_manifest; "
        "from packtensor.receipt import H; "
        "_, ph = build_policy(); "
        "fx = build_fixture_6box(ph); "
        "m0, d0 = draw_manifest(ph, 0, 0, 7, '0x' + H('pt/pilot/1', 7)); "
        "m1, d1 = draw_manifest(ph, 0, 1, 7, '0x' + H('pt/pilot/1', 7)); "
        "print(json.dumps({'ph': ph, 'fx_root': fx['root'], 'd0': d0, 'd1': d1, 'm0_seed': m0['seed'], 'm1_seed': m1['seed']}, sort_keys=True))"
    )
    outputs = []
    for seed in ("1", "42", "99991"):
        env = dict(os.environ, PYTHONHASHSEED=seed, OMP_NUM_THREADS="1")
        out = subprocess.check_output(
            [sys.executable, "-c", code],
            cwd=str(SUBNET_DIR),
            env=env,
            text=True,
        ).strip()
        outputs.append(out)
    assert outputs[0] == outputs[1] == outputs[2]


def test_in_memory_signed_replay_and_tamper_rejection():
    val_key = _ephemeral_key("validator-0")
    miner_keys = {
        1: _ephemeral_key("miner-c-1"),
        2: _ephemeral_key("miner-b-2"),
        3: _ephemeral_key("miner-a-3"),
    }
    roster = [
        {"uid": 1, "role": "portfolio_c", "address": miner_keys[1].ss58_address},
        {"uid": 2, "role": "portfolio_b", "address": miner_keys[2].ss58_address},
        {"uid": 3, "role": "portfolio_a", "address": miner_keys[3].ss58_address},
    ]
    policy_body, p_hash = build_policy(
        validator_address=val_key.ss58_address,
        roster=roster,
        cases_per_round=2,
        mode="in_memory_test_replay",
    )
    block_hash = "0x" + H("pt/test-replay-block/1", 0)
    rd = run_in_memory_signed_round(
        policy_body=policy_body,
        policy_hash=p_hash,
        slot_e=0,
        prev_root=GENESIS_PREV_ROOT,
        block_height=1000,
        finalized_hash=block_hash,
        validator_key=val_key,
        miner_keys=miner_keys,
        case_count=2,
    )
    assert rd["evidence_tag"] == "REPLAY"
    assert rd["chain_signed"] is False and rd["broadcast"] is False

    ok = verify_round_doc(rd, expected_policy_hash=p_hash, expected_prev_root=GENESIS_PREV_ROOT, is_drawn=True)
    assert ok["valid"] is True and ok["cases_verified"] == 2

    # 1. Tamper miner commit signature -> MUST fail!
    bad_sig = deepcopy(rd)
    sig_hex = bad_sig["cases"][0]["data"]["transcript"]["miners"]["1"]["commit"]["signature"]
    bad_sig["cases"][0]["data"]["transcript"]["miners"]["1"]["commit"]["signature"] = (
        ("0" if sig_hex[0] != "0" else "1") + sig_hex[1:]
    )
    with pytest.raises(ValueError):
        verify_round_doc(bad_sig, expected_policy_hash=p_hash, expected_prev_root=GENESIS_PREV_ROOT, is_drawn=True)

    # 2. Tamper commit_order -> MUST fail!
    bad_order = deepcopy(rd)
    bad_order["cases"][0]["data"]["transcript"]["commit_order"].reverse()
    with pytest.raises(ValueError):
        verify_round_doc(bad_order, expected_policy_hash=p_hash, expected_prev_root=GENESIS_PREV_ROOT, is_drawn=True)

    # 3. Tamper root -> MUST fail!
    bad_root = deepcopy(rd)
    bad_root["root"] = ("a" if rd["root"][0] != "a" else "b") + rd["root"][1:]
    with pytest.raises(ValueError):
        verify_round_doc(bad_root, expected_policy_hash=p_hash, expected_prev_root=GENESIS_PREV_ROOT, is_drawn=True)


def test_anchor_salt_and_tamper_rejection():
    root_e = H("pt/test-root/1", "sample")
    r_hex = H("pt/test-secret-r/1", "one-time")
    salt = anchor_salt(root_e, r_hex)
    assert len(salt) == 16 and all(0 <= v <= 65535 for v in salt)

    q = {"uids": [1, 2], "weights": [65535, 65535]}
    signer = _ephemeral_key("anchor-val").ss58_address
    commit_hash = default_runtime_commitment(
        network="test.finney",
        netuid=730,
        signer=signer,
        uids=q["uids"],
        weights=q["weights"],
        version_key=1,
        salt=salt,
    )
    anchor = {
        "network": "test.finney",
        "netuid": 730,
        "signer": signer,
        "version_key": 1,
        "r_hex": r_hex,
        "salt": salt,
        "commit_hash": commit_hash,
        "commit_event": {
            "block_number": 9000100,
            "block_hash": "0x" + H("pt/test-cb/1", 9000100),
            "commit_hash": commit_hash,
            "success": True,
        },
        "reveal_event": {
            "block_number": 9000250,
            "block_hash": "0x" + H("pt/test-rb/1", 9000250),
            "commit_hash": commit_hash,
            "success": True,
        },
        "storage_readback": {
            "block_hash": "0x" + H("pt/test-rb/1", 9000250),
            "weights": [[1, 65535], [2, 65535]],
        },
    }
    assert (
        verify_anchor_proof(
            root_e,
            q,
            anchor,
            expected_signer=signer,
            commitment_fn=default_runtime_commitment,
        )["valid"]
        is True
    )

    # Fail-closed: missing commitment_fn, missing expected_signer, empty/ABSTAIN weights, missing chain_verifier
    assert verify_anchor_proof(root_e, q, anchor, expected_signer=signer, commitment_fn=None)["valid"] is False
    assert (
        verify_anchor_proof(
            root_e, q, anchor, expected_signer=None, commitment_fn=default_runtime_commitment
        )["valid"]
        is False
    )
    assert (
        verify_anchor_proof(
            root_e,
            {"uids": [], "weights": []},
            anchor,
            expected_signer=signer,
            commitment_fn=default_runtime_commitment,
        )["valid"]
        is False
    )
    assert (
        verify_anchor_proof(
            root_e,
            q,
            anchor,
            expected_signer=signer,
            commitment_fn=default_runtime_commitment,
            require_chain_verifier=True,
        )["valid"]
        is False
    )

    # Tampered salt
    bad_salt = deepcopy(anchor)
    bad_salt["salt"][0] ^= 1
    assert (
        verify_anchor_proof(
            root_e, q, bad_salt, expected_signer=signer, commitment_fn=default_runtime_commitment
        )["valid"]
        is False
    )

    # Tampered r_hex
    bad_r = deepcopy(anchor)
    bad_r["r_hex"] = ("f" if r_hex[0] != "f" else "0") + r_hex[1:]
    assert (
        verify_anchor_proof(
            root_e, q, bad_r, expected_signer=signer, commitment_fn=default_runtime_commitment
        )["valid"]
        is False
    )

    # Tampered storage readback weights
    bad_store = deepcopy(anchor)
    bad_store["storage_readback"]["weights"] = [[1, 65535]]
    assert (
        verify_anchor_proof(
            root_e, q, bad_store, expected_signer=signer, commitment_fn=default_runtime_commitment
        )["valid"]
        is False
    )

    # Tampered reveal event commit_hash
    bad_ev = deepcopy(anchor)
    bad_ev["reveal_event"]["commit_hash"] = "0x" + "1" * 64
    assert (
        verify_anchor_proof(
            root_e, q, bad_ev, expected_signer=signer, commitment_fn=default_runtime_commitment
        )["valid"]
        is False
    )


def test_season_guard_blocks_wrong_genesis_head_sub_replay_late_reveal_and_cost_caps():
    uid_map = {0: "addr0", 1: "addr1", 2: "addr2", 3: "addr3"}
    guard = SeasonGuard(expected_uids=uid_map)
    good_meta = {
        "genesis": TEST_FINNEY_GENESIS,
        "netuid": 730,
        "active": True,
        "uid_map": uid_map,
        "validator_permit": True,
        "commit_reveal_supported": True,
        "public_decode_supported": True,
    }
    guard.check_preflight(good_meta)

    # Wrong genesis
    with pytest.raises(ValueError, match="Genesis"):
        guard.check_preflight(dict(good_meta, genesis="0x" + "0" * 64))

    # Wrong UID map
    with pytest.raises(ValueError, match="UID"):
        guard.check_preflight(dict(good_meta, uid_map={0: "addr0", 1: "wrong"}))

    # Missing explicit hash-reveal support -> offline stop
    with pytest.raises(ValueError, match="hash-reveal"):
        guard.check_preflight(dict(good_meta, commit_reveal_supported=False))

    # Schedule math
    sched = compute_schedule_heights(finalized_height=8_700_000, tempo=360, weight_rate_limit=100, max_reveal_blocks=360)
    assert sched["h0"] == 8_700_000 + 720
    assert len(set(sched["subnet_epochs"])) == 3

    # Calls before schedule registration (scheduled==0) MUST be rejected
    with pytest.raises(ValueError, match="scheduled == 0"):
        guard.begin_round(0, sched["h0"])
    with pytest.raises(ValueError, match="scheduled == 0"):
        guard.reserve_and_commit(
            slot_e=0,
            target_height=sched["h0"],
            commit_block=sched["h0"] + 5,
            commit_worst_rao=1,
            reveal_worst_rao=1,
            open_block=sched["h0"] + 200,
            close_block=sched["h0"] + 400,
        )

    guard.register_schedule(sched)
    assert guard.counters["scheduled"] == 3

    # Head substitution blocked
    fin_h = "0x" + H("pt/test-fin/1", sched["h0"])
    latest_h = "0x" + H("pt/test-latest/1", sched["h0"] + 5)
    with pytest.raises(ValueError, match="Head substitution"):
        guard.check_block_finality(
            slot_e=0,
            target_height=sched["h0"],
            supplied_hash=latest_h,
            finalized_hash_at_height=fin_h,
            latest_head_hash=latest_h,
        )

    guard.check_block_finality(
        slot_e=0,
        target_height=sched["h0"],
        supplied_hash=fin_h,
        finalized_hash_at_height=fin_h,
        latest_head_hash=latest_h,
    )
    guard.begin_round(0, sched["h0"])

    # Re-execution blocked
    with pytest.raises(ValueError, match="Re-execution"):
        guard.check_block_finality(
            slot_e=0,
            target_height=sched["h0"],
            supplied_hash=fin_h,
            finalized_hash_at_height=fin_h,
        )

    # Zero cost bound rejected (no blind signing)
    with pytest.raises(ValueError, match="zero cost"):
        guard.reserve_and_commit(
            slot_e=0,
            target_height=sched["h0"],
            commit_block=sched["h0"] + 10,
            commit_worst_rao=0,
            reveal_worst_rao=10_000_000,
            open_block=sched["h0"] + 200,
            close_block=sched["h0"] + 400,
        )

    # Pair cap exceeded (>0.16 testTAO)
    with pytest.raises(ValueError, match="Pair worst-case"):
        guard.reserve_and_commit(
            slot_e=0,
            target_height=sched["h0"],
            commit_block=sched["h0"] + 10,
            commit_worst_rao=100_000_000,
            reveal_worst_rao=70_000_000,
            open_block=sched["h0"] + 200,
            close_block=sched["h0"] + 400,
        )

    # Commit past deadline (> h_e + 120)
    with pytest.raises(ValueError, match="deadline"):
        guard.reserve_and_commit(
            slot_e=0,
            target_height=sched["h0"],
            commit_block=sched["h0"] + 121,
            commit_worst_rao=50_000_000,
            reveal_worst_rao=50_000_000,
            open_block=sched["h0"] + 200,
            close_block=sched["h0"] + 400,
        )

    # Valid commit reserves reveal cost and locks pending_commit
    guard.reserve_and_commit(
        slot_e=0,
        target_height=sched["h0"],
        commit_block=sched["h0"] + 15,
        commit_worst_rao=80_000_000,
        reveal_worst_rao=80_000_000,
        open_block=sched["h0"] + 200,
        close_block=sched["h0"] + 400,
    )

    # Pending commit blocks starting round 1!
    with pytest.raises(ValueError, match="pending commit"):
        guard.begin_round(1, sched["heights"][1])

    # Early reveal & late reveal rejected
    with pytest.raises(ValueError, match="Early reveal"):
        guard.finalize_reveal(reveal_block=sched["h0"] + 199, success=True)
    with pytest.raises(ValueError, match="Late reveal"):
        guard.finalize_reveal(reveal_block=sched["h0"] + 401, success=True)

    # Partial failure (reveal fails) keeps pending lock!
    with pytest.raises(ValueError, match="Reveal failed"):
        guard.finalize_reveal(reveal_block=sched["h0"] + 210, success=False)
    assert guard.pending_commit is not None

    # Successful reveal clears pending lock
    guard.finalize_reveal(reveal_block=sched["h0"] + 215, success=True)
    assert guard.pending_commit is None
    assert guard.counters["commit_finalized"] == 1
    assert guard.counters["reveal_verified"] == 1

    # Total budget cap (>max_total_rao) independently blocks before 3 pairs complete
    g2 = SeasonGuard(expected_uids=uid_map, max_total_rao=250_000_000)
    g2.check_preflight(good_meta)
    g2.register_schedule(sched)
    for e in range(2):
        h = sched["heights"][e]
        fh = "0x" + H("pt/test-fin-g2/1", h)
        g2.check_block_finality(slot_e=e, target_height=h, supplied_hash=fh, finalized_hash_at_height=fh)
        g2.begin_round(e, h)
        g2.reserve_and_commit(
            slot_e=e,
            target_height=h,
            commit_block=h + 5,
            commit_worst_rao=60_000_000,
            reveal_worst_rao=60_000_000,
            open_block=h + 200,
            close_block=h + 400,
        )
        g2.finalize_reveal(reveal_block=h + 210, success=True)
    h2 = sched["heights"][2]
    fh2 = "0x" + H("pt/test-fin-g2/1", h2)
    g2.check_block_finality(slot_e=2, target_height=h2, supplied_hash=fh2, finalized_hash_at_height=fh2)
    g2.begin_round(2, h2)
    with pytest.raises(ValueError, match="Total projected cost"):
        g2.reserve_and_commit(
            slot_e=2,
            target_height=h2,
            commit_block=h2 + 5,
            commit_worst_rao=10_000_000,
            reveal_worst_rao=10_000_000,
            open_block=h2 + 200,
            close_block=h2 + 400,
        )


def test_p1_4_season_guard_enforces_unique_slots_fixed_heights_and_hard_3_pair_cap():
    uid_map = {0: "addr0", 1: "addr1", 2: "addr2", 3: "addr3"}
    good_meta = {
        "genesis": TEST_FINNEY_GENESIS,
        "netuid": 730,
        "active": True,
        "uid_map": uid_map,
        "validator_permit": True,
        "commit_reveal_supported": True,
        "public_decode_supported": True,
    }
    sched = compute_schedule_heights(finalized_height=8_700_000, tempo=360, weight_rate_limit=100, max_reveal_blocks=360)

    # 1. Duplicate slot 0 on fake heights 100..103 with tiny 1+1 rao cost MUST fail!
    g_low = SeasonGuard(expected_uids=uid_map)
    g_low.check_preflight(good_meta)
    g_low.register_schedule(sched)
    with pytest.raises(ValueError, match="Unscheduled slot/height"):
        g_low.begin_round(0, 100)
    with pytest.raises(ValueError, match="active begin_round"):
        g_low.reserve_and_commit(
            slot_e=0,
            target_height=100,
            commit_block=101,
            commit_worst_rao=1,
            reveal_worst_rao=1,
            open_block=110,
            close_block=120,
        )

    # 2. Complete all 3 scheduled rounds at tiny 1+1 rao cost (total 6 rao << 480M cap).
    for e in range(3):
        h = sched["heights"][e]
        fh = "0x" + H("pt/test-fin-low/1", h)
        g_low.check_block_finality(slot_e=e, target_height=h, supplied_hash=fh, finalized_hash_at_height=fh)
        g_low.begin_round(e, h)
        g_low.reserve_and_commit(
            slot_e=e,
            target_height=h,
            commit_block=h + 2,
            commit_worst_rao=1,
            reveal_worst_rao=1,
            open_block=h + 200,
            close_block=h + 400,
        )
        g_low.finalize_reveal(reveal_block=h + 210, success=True)

    assert g_low.counters["scheduled"] == 3
    assert g_low.counters["executed"] == 3
    assert g_low.counters["commit_finalized"] == 3
    assert g_low.counters["reveal_verified"] == 3
    assert g_low.total_committed_or_spent_rao == 6

    # 3. 4th low-cost commit (either repeating slot 0 or slot 3) MUST fail after completion!
    with pytest.raises(ValueError, match="Season already completed"):
        g_low.begin_round(0, sched["heights"][0])
    with pytest.raises(ValueError, match="Season already completed"):
        g_low.begin_round(3, sched["heights"][2] + sched["step"])
    with pytest.raises(ValueError, match="Season already completed"):
        g_low.reserve_and_commit(
            slot_e=0,
            target_height=sched["heights"][0],
            commit_block=sched["heights"][0] + 2,
            commit_worst_rao=1,
            reveal_worst_rao=1,
            open_block=sched["heights"][0] + 200,
            close_block=sched["heights"][0] + 400,
        )


def test_p0_01_and_p1_1_tampered_evidence_tag_empty_truncated_and_summary_rejected(tmp_path):
    src_dir = SUBNET_DIR / "exports" / "portfolio_v1"
    # Copy lightweight bundle references by copying directory into tmp_path
    import shutil

    dst = tmp_path / "portfolio_v1"
    shutil.copytree(src_dir, dst)
    idx_path = dst / "index.json"

    # Baseline passes
    assert verify_bundle(idx_path)["verified_evidence_tag"] == "FIXTURE"

    # 1. P0-01: Flip ONLY index evidence_tag to ANCHORED on unsigned 360 orders -> MUST FAIL (exit != 0)!
    orig_index = json.loads(idx_path.read_text(encoding="utf-8"))
    tampered_idx = deepcopy(orig_index)
    tampered_idx["evidence_tag"] = "ANCHORED"
    idx_path.write_text(json.dumps(tampered_idx, sort_keys=True), encoding="utf-8")
    with pytest.raises(ValueError, match="exceeds verified evidence"):
        verify_bundle(idx_path)
    assert replay_main(["--check", str(idx_path)]) != 0

    # 2. P1-1: Empty rounds [] with final_root = 0*64 -> MUST FAIL!
    empty_idx = deepcopy(orig_index)
    empty_idx["rounds"] = []
    empty_idx["final_root"] = GENESIS_PREV_ROOT
    idx_path.write_text(json.dumps(empty_idx, sort_keys=True), encoding="utf-8")
    with pytest.raises(ValueError, match="empty"):
        verify_bundle(idx_path)

    # 3. P1-1: Truncated rounds (only round 0 with matching final_root) -> MUST FAIL!
    trunc_idx = deepcopy(orig_index)
    trunc_idx["rounds"] = [orig_index["rounds"][0]]
    trunc_idx["final_root"] = orig_index["rounds"][0]["root"]
    idx_path.write_text(json.dumps(trunc_idx, sort_keys=True), encoding="utf-8")
    with pytest.raises(ValueError, match="round count mismatch"):
        verify_bundle(idx_path)

    # 4. P1-1: Tampered pilot_summary gate status (FROZEN_OFFLINE -> CANDIDATE_FOR_P0_REVIEW) with updated sha -> MUST FAIL!
    from hashlib import sha256

    idx_path.write_text(json.dumps(orig_index, sort_keys=True), encoding="utf-8")
    sum_path = dst / "pilot_summary.json"
    bad_sum = json.loads(sum_path.read_text(encoding="utf-8"))
    bad_sum["gates_3d1"]["status"] = "CANDIDATE_FOR_P0_REVIEW"
    raw_bad_sum = (json.dumps(bad_sum, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
    sum_path.write_bytes(raw_bad_sum)
    sum_tampered_idx = deepcopy(orig_index)
    sum_tampered_idx["pilot_summary_file"]["sha256"] = sha256(raw_bad_sum).hexdigest()
    sum_tampered_idx["pilot_summary_file"]["bytes"] = len(raw_bad_sum)
    idx_path.write_text(json.dumps(sum_tampered_idx, sort_keys=True), encoding="utf-8")
    with pytest.raises(ValueError, match="Pilot summary mismatch"):
        verify_bundle(idx_path)


def test_p0_01_abstain_round_cannot_claim_anchored_and_p1_2_null_commit_seal_and_missing_reveal():
    val_key = _ephemeral_key("validator-p12")
    miner_keys = {
        1: _ephemeral_key("miner-p12-1"),
        2: _ephemeral_key("miner-p12-2"),
        3: _ephemeral_key("miner-p12-3"),
    }
    roster = [
        {"uid": 1, "role": "portfolio_c", "address": miner_keys[1].ss58_address},
        {"uid": 2, "role": "portfolio_b", "address": miner_keys[2].ss58_address},
        {"uid": 3, "role": "portfolio_a", "address": miner_keys[3].ss58_address},
    ]
    policy_body, p_hash = build_policy(
        validator_address=val_key.ss58_address,
        roster=roster,
        cases_per_round=1,
        expected_rounds=1,
        mode="in_memory_test_replay",
    )
    block_hash = "0x" + H("pt/test-p12-block/1", 0)
    rd = run_in_memory_signed_round(
        policy_body=policy_body,
        policy_hash=p_hash,
        slot_e=0,
        prev_root=GENESIS_PREV_ROOT,
        block_height=1000,
        finalized_hash=block_hash,
        validator_key=val_key,
        miner_keys=miner_keys,
        case_count=1,
    )

    def _rehash_round(doc_copy: dict) -> dict:
        c0 = doc_copy["cases"][0]
        new_dig = case_digest(c0["data"])
        c0["case_digest"] = new_dig
        doc_copy["ordered_case_digests"] = [new_dig]
        doc_copy["root"] = round_root(
            doc_copy["policy_hash"],
            doc_copy["slot_e"],
            doc_copy["prev_root"],
            doc_copy["block"],
            doc_copy["roster"],
            doc_copy["ordered_case_digests"],
            doc_copy["q"],
            doc_copy["decision"],
        )
        return doc_copy

    # 1. P1-2: Null commit_request + empty pre_close_seals + empty roster_snapshot WITH recomputed hashes -> MUST FAIL!
    bad_req = _rehash_round(deepcopy(rd))
    t0 = bad_req["cases"][0]["data"]["transcript"]
    t0["miners"]["1"]["commit_request"] = None
    t0["pre_close_seals"] = {}
    t0["roster_snapshot"] = []
    bad_req = _rehash_round(bad_req)
    with pytest.raises(ValueError, match="roster_snapshot|commit_request|pre_close_seals"):
        verify_round_doc(
            bad_req,
            expected_policy_hash=p_hash,
            expected_prev_root=GENESIS_PREV_ROOT,
            is_drawn=True,
            expected_cases_per_round=1,
            expected_validator_address=val_key.ss58_address,
        )

    # 2. P1-2: Unlinked submissions altered relative to signed reveal (even with recomputed hashes) -> MUST FAIL!
    bad_sub = deepcopy(rd)
    bad_sub["cases"][0]["data"]["submissions"]["1"] = []
    bad_sub = _rehash_round(bad_sub)
    with pytest.raises(ValueError, match="verified signed reveal layouts"):
        verify_round_doc(
            bad_sub,
            expected_policy_hash=p_hash,
            expected_prev_root=GENESIS_PREV_ROOT,
            is_drawn=True,
            expected_cases_per_round=1,
            expected_validator_address=val_key.ss58_address,
        )

    # 3. P1-2: Explicit missing reveal vs malformed null reveal in validator_node.settle
    tr = deepcopy(rd["cases"][0]["data"]["transcript"])
    row_missing = {
        "manifest": rd["cases"][0]["data"]["manifest"],
        "nonce": tr["nonce"],
        "challenge": tr["challenge"],
        "commit_order": tr["commit_order"],
        "miners": deepcopy(tr["miners"]),
    }
    row_missing["miners"]["1"]["reveal"] = None
    row_missing["miners"]["1"]["reveal_status"] = "missing"
    row_missing["miners"]["1"]["error"] = "reveal_timeout"
    settled_missing = validator_node.settle(row_missing)
    assert settled_missing[1]["valid"] is False
    assert settled_missing[1]["violation_type"] == "no_reveal"

    row_malformed = deepcopy(row_missing)
    row_malformed["miners"]["1"]["reveal_status"] = "received"
    row_malformed["miners"]["1"]["error"] = None
    with pytest.raises(ValueError, match="malformed reveal envelope"):
        validator_node.settle(row_malformed)

    # 4. P0-01: ABSTAIN round claiming ANCHORED MUST fail even with explicit commitment_fn & chain_verifier!
    # Guarantee an ABSTAIN check deterministically regardless of case 0 outcome.
    assert rd["decision"] in ("ABSTAIN", "SET_WEIGHTS")
    if rd["decision"] == "ABSTAIN":
        anchored_abstain = deepcopy(rd)
        anchored_abstain["evidence_tag"] = "ANCHORED"
        anchored_abstain["broadcast"] = True
        with pytest.raises(ValueError, match="Anchor verification failed"):
            verify_round_doc(
                anchored_abstain,
                expected_policy_hash=p_hash,
                expected_prev_root=GENESIS_PREV_ROOT,
                is_drawn=True,
                expected_cases_per_round=1,
                expected_validator_address=val_key.ss58_address,
                commitment_fn=default_runtime_commitment,
                chain_verifier=lambda _a: {"valid": True},
            )
    else:
        # Even for SET_WEIGHTS, claiming ANCHORED without commitment_fn / chain_verifier MUST fail!
        anchored_no_verifier = deepcopy(rd)
        anchored_no_verifier["evidence_tag"] = "ANCHORED"
        anchored_no_verifier["broadcast"] = True
        with pytest.raises(ValueError, match="Anchor verification failed"):
            verify_round_doc(
                anchored_no_verifier,
                expected_policy_hash=p_hash,
                expected_prev_root=GENESIS_PREV_ROOT,
                is_drawn=True,
                expected_cases_per_round=1,
                expected_validator_address=val_key.ss58_address,
            )

    # Also test an explicit unsigned ABSTAIN fixture round claiming ANCHORED -> MUST fail!
    fx_abstain = build_fixture_6box(p_hash)
    fx_abstain["evidence_tag"] = "ANCHORED"
    fx_abstain["broadcast"] = True
    fx_abstain["signed"] = True
    with pytest.raises(ValueError, match="missing signed transcript|Anchor verification failed"):
        verify_round_doc(
            fx_abstain,
            expected_policy_hash=p_hash,
            expected_prev_root=GENESIS_PREV_ROOT,
            is_drawn=False,
            expected_validator_address=val_key.ss58_address,
            commitment_fn=default_runtime_commitment,
            chain_verifier=lambda _a: {"valid": True},
        )


def test_exported_portfolio_v1_bundle_verifies_readonly():
    index_path = SUBNET_DIR / "exports" / "portfolio_v1" / "index.json"
    assert index_path.exists(), "portfolio_v1 export index.json missing"
    res = verify_bundle(index_path)
    assert res["valid"] is True
    assert res["evidence_tag"] == "FIXTURE"
    assert res["rounds_checked"] == 30
    assert res["cases_verified"] == 360


def test_r3_p0_01_summary_flags_and_p1_1_best_single_recompute_rejected(tmp_path):
    from hashlib import sha256
    import shutil

    src_dir = SUBNET_DIR / "exports" / "portfolio_v1"
    dst = tmp_path / "portfolio_v1"
    shutil.copytree(src_dir, dst)
    idx_path = dst / "index.json"
    sum_path = dst / "pilot_summary.json"
    orig_index = json.loads(idx_path.read_text(encoding="utf-8"))
    orig_sum_bytes = sum_path.read_bytes()

    # 1. P0-01: Mutate pilot_summary.json signed=True, broadcast=True (even with recomputed SHA!) -> MUST FAIL!
    for signed_flag, broadcast_flag in ((True, True), (True, False), (False, True)):
        bad_sum = json.loads(orig_sum_bytes.decode("utf-8"))
        bad_sum["signed"] = signed_flag
        bad_sum["broadcast"] = broadcast_flag
        raw_bad_sum = (json.dumps(bad_sum, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
        sum_path.write_bytes(raw_bad_sum)
        tampered_idx = deepcopy(orig_index)
        tampered_idx["pilot_summary_file"]["sha256"] = sha256(raw_bad_sum).hexdigest()
        tampered_idx["pilot_summary_file"]["bytes"] = len(raw_bad_sum)
        idx_path.write_text(json.dumps(tampered_idx, sort_keys=True), encoding="utf-8")
        with pytest.raises(ValueError, match="Pilot summary signed/broadcast mismatch"):
            verify_bundle(idx_path)
        assert replay_main(["--check", str(idx_path)]) != 0

    # Restore clean summary & index before P1-1 tamper
    sum_path.write_bytes(orig_sum_bytes)
    idx_path.write_text(json.dumps(orig_index, sort_keys=True), encoding="utf-8")

    # 2. P1-1: Mutate best_single_bins (+1) in round_29 case 0 AND recompute all case/round/index/summary hashes -> MUST FAIL!
    rd29_path = dst / "rounds" / "round_29.json"
    rd29 = json.loads(rd29_path.read_text(encoding="utf-8"))
    target_idx = next(i for i, c in enumerate(rd29["cases"]) if c["data"]["scored"])
    target_case = rd29["cases"][target_idx]
    old_best = target_case["data"]["single_host_comparison"]["best_single_bins"]
    new_best = old_best + 1
    target_case["data"]["single_host_comparison"]["best_single_bins"] = new_best

    new_case_dig = case_digest(target_case["data"])
    target_case["case_digest"] = new_case_dig
    rd29["ordered_case_digests"][target_idx] = new_case_dig
    rd29["root"] = round_root(
        rd29["policy_hash"],
        rd29["slot_e"],
        rd29["prev_root"],
        rd29["block"],
        rd29["roster"],
        rd29["ordered_case_digests"],
        rd29["q"],
        rd29["decision"],
    )
    raw_rd29 = (json.dumps(rd29, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
    rd29_path.write_bytes(raw_rd29)

    tampered_sum = json.loads(orig_sum_bytes.decode("utf-8"))
    tampered_sum["totals"]["best_single_solver_trucks"] += 1
    if target_case["data"]["u"] < new_best and not (target_case["data"]["u"] < old_best):
        tampered_sum["totals"]["portfolio_beats_best_single_orders"] += 1
    raw_tampered_sum = (json.dumps(tampered_sum, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
    sum_path.write_bytes(raw_tampered_sum)

    tampered_idx = deepcopy(orig_index)
    tampered_idx["rounds"][29]["sha256"] = sha256(raw_rd29).hexdigest()
    tampered_idx["rounds"][29]["bytes"] = len(raw_rd29)
    tampered_idx["rounds"][29]["root"] = rd29["root"]
    tampered_idx["final_root"] = rd29["root"]
    tampered_idx["pilot_summary_file"]["sha256"] = sha256(raw_tampered_sum).hexdigest()
    tampered_idx["pilot_summary_file"]["bytes"] = len(raw_tampered_sum)
    idx_path.write_text(json.dumps(tampered_idx, sort_keys=True), encoding="utf-8")

    with pytest.raises(ValueError, match="best_single_bins mismatch"):
        verify_bundle(idx_path)
    assert replay_main(["--check", str(idx_path)]) != 0


def test_r3_p1_4_season_guard_blocks_pre_target_commit_and_out_of_order_slots():
    uid_map = {0: "addr0", 1: "addr1", 2: "addr2", 3: "addr3"}
    good_meta = {
        "genesis": TEST_FINNEY_GENESIS,
        "netuid": 730,
        "active": True,
        "uid_map": uid_map,
        "validator_permit": True,
        "commit_reveal_supported": True,
        "public_decode_supported": True,
    }
    guard = SeasonGuard(expected_uids=uid_map)
    guard.check_preflight(good_meta)
    guard.register_schedule([100, 200, 300])

    h100 = "0x" + H("pt/test-r3-seq/1", 100)
    h300 = "0x" + H("pt/test-r3-seq/1", 300)

    # 1. Starting or finality-checking slot 2 before slots 0 & 1 are resolved MUST fail!
    with pytest.raises(ValueError, match="Out-of-order slot 2 rejected"):
        guard.check_block_finality(
            slot_e=2,
            target_height=300,
            supplied_hash=h300,
            finalized_hash_at_height=h300,
        )
    with pytest.raises(ValueError, match="Out-of-order slot 2 rejected"):
        guard.begin_round(2, 300)
    with pytest.raises(ValueError, match="Out-of-order slot 2 rejected"):
        guard.record_skip(2, 300, "cannot_skip_out_of_order")

    # 2. Empty skip reason rejected
    with pytest.raises(ValueError, match="non-empty reason"):
        guard.record_skip(0, 100, "   ")

    # 3. Resolve slot 0 via abstain, slot 1 via explicit skip -> slot 2 now permitted
    guard.check_block_finality(slot_e=0, target_height=100, supplied_hash=h100, finalized_hash_at_height=h100)
    guard.begin_round(0, 100)
    guard.record_abstain(0, 100)

    # Slot 2 still blocked because slot 1 is unresolved
    with pytest.raises(ValueError, match="Out-of-order slot 2 rejected"):
        guard.check_block_finality(slot_e=2, target_height=300, supplied_hash=h300, finalized_hash_at_height=h300)

    guard.record_skip(1, 200, "offline_maintenance_window")
    assert guard.skipped_slots[1] == "offline_maintenance_window"
    assert guard.counters["skipped"] == 1

    guard.check_block_finality(slot_e=2, target_height=300, supplied_hash=h300, finalized_hash_at_height=h300)
    guard.begin_round(2, 300)

    # 4. Pre-target commit_block=90 (and 299) when target_height=300 MUST be rejected!
    for bad_commit_block in (90, 299):
        with pytest.raises(ValueError, match="Commit before target height rejected"):
            guard.reserve_and_commit(
                slot_e=2,
                target_height=300,
                commit_block=bad_commit_block,
                commit_worst_rao=1,
                reveal_worst_rao=1,
                open_block=bad_commit_block + 1,
                close_block=bad_commit_block + 3,
            )
    assert guard.counters["commit_finalized"] == 0
    assert guard.counters["reveal_verified"] == 0

    # 5. Valid commit_block >= target_height succeeds
    guard.reserve_and_commit(
        slot_e=2,
        target_height=300,
        commit_block=300,
        commit_worst_rao=1,
        reveal_worst_rao=1,
        open_block=301,
        close_block=303,
    )
    guard.finalize_reveal(reveal_block=301, success=True)
    assert guard.counters["commit_finalized"] == 1
    assert guard.counters["reveal_verified"] == 1


def test_r4_p1_1_witness_verified_single_host_comparison_rejects_r3_mutations(tmp_path):
    """R4 regression for Blind G3 R3 P1-1: both exact R3 mutations + forged/nulled SA+EP witnesses MUST fail."""
    from hashlib import sha256
    import shutil

    src_dir = SUBNET_DIR / "exports" / "portfolio_v1"
    dst = tmp_path / "portfolio_v1"
    shutil.copytree(src_dir, dst)
    idx_path = dst / "index.json"
    sum_path = dst / "pilot_summary.json"
    rd29_path = dst / "rounds" / "round_29.json"

    orig_index = json.loads(idx_path.read_text(encoding="utf-8"))
    orig_sum_bytes = sum_path.read_bytes()
    orig_rd29_bytes = rd29_path.read_bytes()
    orig_rd29 = json.loads(orig_rd29_bytes.decode("utf-8"))

    # Pick a scored comparable case in round_29 with u >= 2, all 5 solvers == u, union == u (preferring LB < u).
    target_idx = None
    for prefer_lb_lt_u in (True, False):
        for i, cw in enumerate(orig_rd29["cases"]):
            d = cw["data"]
            sh = d.get("single_host_comparison") or {}
            sb = sh.get("single_solver_bins") or {}
            if (
                d.get("scored")
                and d.get("u", 0) >= 2
                and sh.get("best_single_bins") == d["u"]
                and sh.get("single_host_union_bins") == d["u"]
                and set(sb.keys()) == {"FFD", "BFD", "EP-Greedy", "SA+EP", "Beam+LNS"}
                and all(v == d["u"] for v in sb.values())
                and (not prefer_lb_lt_u or (d["bound"]["lb"] is not None and d["bound"]["lb"] < d["u"]))
            ):
                target_idx = i
                break
        if target_idx is not None:
            break
    assert target_idx is not None, "Expected a scored >=2-truck case with all 5 solvers equal in round_29"

    def _write_rehashed_round29(rd_doc: dict, sum_doc: dict) -> None:
        cw = rd_doc["cases"][target_idx]
        new_dig = case_digest(cw["data"])
        cw["case_digest"] = new_dig
        rd_doc["ordered_case_digests"][target_idx] = new_dig
        rd_doc["root"] = round_root(
            rd_doc["policy_hash"],
            rd_doc["slot_e"],
            rd_doc["prev_root"],
            rd_doc["block"],
            rd_doc["roster"],
            rd_doc["ordered_case_digests"],
            rd_doc["q"],
            rd_doc["decision"],
        )
        raw_rd = (json.dumps(rd_doc, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
        rd29_path.write_bytes(raw_rd)

        raw_sum = (json.dumps(sum_doc, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
        sum_path.write_bytes(raw_sum)

        tampered_idx = deepcopy(orig_index)
        tampered_idx["rounds"][29]["sha256"] = sha256(raw_rd).hexdigest()
        tampered_idx["rounds"][29]["bytes"] = len(raw_rd)
        tampered_idx["rounds"][29]["root"] = rd_doc["root"]
        tampered_idx["final_root"] = rd_doc["root"]
        tampered_idx["pilot_summary_file"]["sha256"] = sha256(raw_sum).hexdigest()
        tampered_idx["pilot_summary_file"]["bytes"] = len(raw_sum)
        idx_path.write_text(json.dumps(tampered_idx, sort_keys=True), encoding="utf-8")

    # (a) R3 Mutation 1: single_host_union_bins 2->1 while keeping all 5 solver counts at 2 (+ rehashed) -> MUST FAIL!
    rd_a = json.loads(orig_rd29_bytes.decode("utf-8"))
    sum_a = json.loads(orig_sum_bytes.decode("utf-8"))
    old_u = rd_a["cases"][target_idx]["data"]["u"]
    rd_a["cases"][target_idx]["data"]["single_host_comparison"]["single_host_union_bins"] = old_u - 1
    sum_a["totals"]["single_host_union_trucks"] -= 1
    sum_a["totals"]["portfolio_matches_single_host_orders"] -= 1
    _write_rehashed_round29(rd_a, sum_a)

    with pytest.raises(ValueError, match="single_host_union_bins mismatch"):
        verify_bundle(idx_path)
    assert replay_main(["--check", str(idx_path)]) != 0

    # (b) R3 Mutation 2: SA+EP + best_single_bins + single_host_union_bins all 2->1 together (+ rehashed) -> MUST FAIL!
    rd_b = json.loads(orig_rd29_bytes.decode("utf-8"))
    sum_b = json.loads(orig_sum_bytes.decode("utf-8"))
    sh_b = rd_b["cases"][target_idx]["data"]["single_host_comparison"]
    sh_b["single_solver_bins"]["SA+EP"] = old_u - 1
    sh_b["best_single_bins"] = old_u - 1
    sh_b["single_host_union_bins"] = old_u - 1
    sum_b["totals"]["best_single_solver_trucks"] -= 1
    sum_b["totals"]["single_host_union_trucks"] -= 1
    sum_b["totals"]["portfolio_matches_single_host_orders"] -= 1
    _write_rehashed_round29(rd_b, sum_b)

    with pytest.raises(ValueError, match=r"SA\+EP bin count mismatch"):
        verify_bundle(idx_path)
    assert replay_main(["--check", str(idx_path)]) != 0

    # (c) Forged incomplete 1-bin SA+EP witness matching claimed SA+EP=1 (+ rehashed) -> MUST FAIL!
    rd_c = deepcopy(rd_b)
    sh_c = rd_c["cases"][target_idx]["data"]["single_host_comparison"]
    sh_c["single_solver_witnesses"]["SA+EP"] = sh_c["single_solver_witnesses"]["SA+EP"][: old_u - 1]
    _write_rehashed_round29(rd_c, sum_b)

    with pytest.raises(ValueError, match=r"SA\+EP witness invalid"):
        verify_bundle(idx_path)
    assert replay_main(["--check", str(idx_path)]) != 0

    # (d) Nulled SA+EP witness trying to hide feasible SA+EP solver (+ rehashed) -> MUST FAIL!
    rd_d = json.loads(orig_rd29_bytes.decode("utf-8"))
    sum_d = json.loads(orig_sum_bytes.decode("utf-8"))
    sh_d = rd_d["cases"][target_idx]["data"]["single_host_comparison"]
    del sh_d["single_solver_bins"]["SA+EP"]
    sh_d["single_solver_witnesses"]["SA+EP"] = None
    _write_rehashed_round29(rd_d, sum_d)

    with pytest.raises(ValueError, match=r"SA\+EP witness is null"):
        verify_bundle(idx_path)
    assert replay_main(["--check", str(idx_path)]) != 0
