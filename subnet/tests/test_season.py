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
    default_runtime_commitment,
    loads_strict,
    verify_anchor_proof,
)
from packtensor.replay_portfolio import verify_bundle, verify_round_doc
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
    assert verify_anchor_proof(root_e, q, anchor, expected_signer=signer)["valid"] is True

    # Tampered salt
    bad_salt = deepcopy(anchor)
    bad_salt["salt"][0] ^= 1
    assert verify_anchor_proof(root_e, q, bad_salt, expected_signer=signer)["valid"] is False

    # Tampered r_hex
    bad_r = deepcopy(anchor)
    bad_r["r_hex"] = ("f" if r_hex[0] != "f" else "0") + r_hex[1:]
    assert verify_anchor_proof(root_e, q, bad_r, expected_signer=signer)["valid"] is False

    # Tampered storage readback weights
    bad_store = deepcopy(anchor)
    bad_store["storage_readback"]["weights"] = [[1, 65535]]
    assert verify_anchor_proof(root_e, q, bad_store, expected_signer=signer)["valid"] is False

    # Tampered reveal event commit_hash
    bad_ev = deepcopy(anchor)
    bad_ev["reveal_event"]["commit_hash"] = "0x" + "1" * 64
    assert verify_anchor_proof(root_e, q, bad_ev, expected_signer=signer)["valid"] is False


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

    # Total budget cap (>0.48 testTAO across 3 pairs)
    g2 = SeasonGuard(expected_uids=uid_map, max_total_rao=MAX_TOTAL_WORST_RAO)
    for e in range(3):
        h = sched["heights"][e]
        g2.begin_round(e, h)
        g2.reserve_and_commit(
            slot_e=e,
            target_height=h,
            commit_block=h + 5,
            commit_worst_rao=MAX_PAIR_WORST_RAO // 2,
            reveal_worst_rao=MAX_PAIR_WORST_RAO // 2,
            open_block=h + 200,
            close_block=h + 400,
        )
        g2.finalize_reveal(reveal_block=h + 210, success=True)
    # 4th pair exceeds 0.48 testTAO cap
    g2.begin_round(3, sched["heights"][2] + sched["step"])
    with pytest.raises(ValueError, match="Total projected cost"):
        g2.reserve_and_commit(
            slot_e=3,
            target_height=sched["heights"][2] + sched["step"],
            commit_block=sched["heights"][2] + sched["step"] + 5,
            commit_worst_rao=10_000_000,
            reveal_worst_rao=10_000_000,
            open_block=sched["heights"][2] + sched["step"] + 200,
            close_block=sched["heights"][2] + sched["step"] + 400,
        )


def test_exported_portfolio_v1_bundle_verifies_readonly():
    index_path = SUBNET_DIR / "exports" / "portfolio_v1" / "index.json"
    if not index_path.exists():
        pytest.skip("portfolio_v1 export not generated yet")
    res = verify_bundle(index_path)
    assert res["valid"] is True
    assert res["evidence_tag"] == "FIXTURE"
    assert res["rounds_checked"] == 30
    assert res["cases_verified"] == 360
