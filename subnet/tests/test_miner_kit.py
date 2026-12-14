"""Local miner protocol and proof binding. No wallet, RPC or chain signatures."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from datetime import datetime, timezone
import json
from pathlib import Path
import secrets
import subprocess
import sys

import pytest
from substrateinterface import Keypair

from packtensor.validator_node import Peer, Validator, manifest, settle
from scripts import testnet_deploy as deploy


ROOT = Path(__file__).resolve().parents[1]
STARTER = [sys.executable, str(ROOT / "examples/custom_miner_template.py")]
REPLAY = ROOT / "exports/epochs.json"


def test_self_test():
    result = subprocess.run([*STARTER, "--self-test"], capture_output=True, text=True,
                            check=True, timeout=15)
    assert "PASS 10/10 laws, BED-BPP 20 orders" in result.stdout


def test_signed_miner_process():
    validator = Keypair.create_from_seed(secrets.token_bytes(32))
    cmd = [*STARTER, "--serve", "--port", "0", "--validator", validator.ss58_address]
    with subprocess.Popen(cmd, stdout=subprocess.PIPE, text=True) as miner:
        with ThreadPoolExecutor(1) as pool:
            try:
                info = json.loads(pool.submit(miner.stdout.readline).result(timeout=20))
                assert info["validator"] == validator.ss58_address
                peer = Peer(4, info["address"], "127.0.0.1", info["port"])
                load = manifest("0x" + "ab" * 32, "cd" * 32, 0)
                row = asyncio.run(Validator(validator, [peer]).run(load))
                assert row["commit_order"] == [4]
                assert row["miners"]["4"]["valid"] and settle(row)[4]["valid"]
                row["miners"]["4"]["reveal"]["data"]["pid"] += 1
                with pytest.raises(PermissionError, match="signature"):
                    settle(row)
                imposter = Keypair.create_from_seed(secrets.token_bytes(32))
                rejected = asyncio.run(Validator(imposter, [peer]).run(load))
                assert not rejected["commit_order"]
            finally:
                miner.terminate()
                miner.wait(timeout=10)


@pytest.fixture
def exports(tmp_path):
    path = tmp_path / "exports"
    path.mkdir()
    snapshot = json.loads(REPLAY.read_bytes())
    snapshot["onchain_live"] = None
    (path / "epochs.json").write_text(json.dumps(snapshot, indent=2) + "\n", encoding="utf-8")
    return path


def proof_fixture():
    steps = []
    for i, fn in enumerate(("commit_weights", "reveal_weights"), 1):
        steps.append(dict(call_function=fn, event=deploy.EVENT[fn], signer="test-validator",
                          block_number=100 + i, block_hash="0x" + str(i) * 64,
                          extrinsic_hash="0x" + str(i + 2) * 64, decoded_roundtrip_ok=True,
                          attributes=["test-validator", 7, "0x" + "f" * 64]))
    return dict(signed=True, completed=True, broadcast=True, network="test.finney",
                genesis=deploy.GENESIS, version=4, netuid=7, mode="hash-reveal",
                validator_uid=0, miner_uids={"A": 3, "B": 1, "C": 2},
                weights_readback=[[1, 365], [2, 65535]], steps=steps)


def test_unfunded_dry_run_is_offline(exports, monkeypatch, capsys):
    if not REPLAY.with_name("onchain_proof.json").exists():
        assert json.loads(REPLAY.read_bytes())["onchain_live"] is None
    monkeypatch.setattr(deploy, "SUBNET_DIR", exports.parent)
    original = (exports / "epochs.json").read_bytes()
    for name in ("connect_testnet", "load_public_addresses", "execute_live_testnet"):
        monkeypatch.setattr(deploy, name, lambda *a, **kw: pytest.fail("unexpected access"))
    assert deploy.main(["--dry-run-bind"]) == 0
    assert json.loads(capsys.readouterr().out) == dict(
        dry_run=True, bound=False, proof_present=False, signed=False, broadcast=False,
        onchain_live=None)
    assert (exports / "epochs.json").read_bytes() == original


def test_only_finalized_execution_binds(exports, monkeypatch):
    original = (exports / "epochs.json").read_bytes()
    proof = proof_fixture()
    (exports / "onchain_proof.json").write_text(json.dumps(proof))
    preview = deploy.bind_onchain(exports)
    assert preview["schema_valid"] and not preview["bound"] and preview["onchain_live"] is None
    with pytest.raises(deploy.GateError):
        deploy.bind_onchain(exports, dry_run=False)
    altered = deepcopy(proof)
    altered["steps"][1]["extrinsic_hash"] = "0x" + "c" * 64
    with pytest.raises(deploy.GateError):
        deploy.bind_onchain(exports, dry_run=False, verified_result=altered)
    assert (exports / "epochs.json").read_bytes() == original

    # Simulate only the already-finalized return, never build a chain transaction.
    monkeypatch.setattr(deploy, "SUBNET_DIR", exports.parent)
    monkeypatch.setattr(deploy, "execute_live_testnet", lambda *a, **kw: proof)
    assert deploy.main(["--reveal", "--confirm-live-testnet"]) == 0
    after = json.loads((exports / "epochs.json").read_bytes())
    live = after.pop("onchain_live")
    assert dict(after, onchain_live=None) == json.loads(original)
    assert deploy.bind_onchain(exports)["onchain_live"] == live
    assert datetime.fromisoformat(live.pop("verified_at_utc")).tzinfo == timezone.utc
    assert live == dict(network="test.finney", netuid=7, finalized_block=102,
                        uid_count=4, epochs_finalized=1,
                        extrinsic_hashes=[step["extrinsic_hash"] for step in proof["steps"]])


@pytest.mark.parametrize("change", [
    {"completed": False}, {"broadcast": False}, {"signed": 1}, {"pending_reveal": True},
    {"network": "finney"}, {"genesis": "wrong"}, {"netuid": True},
    {"validator_uid": 1}, {"weights_readback": [[9, 500]]}, {"steps": []},
    {"steps": proof_fixture()["steps"][:1]}, {"private_key": "forbidden-field"},
])
def test_malformed_proof_cannot_bind(exports, change):
    proof = dict(proof_fixture(), **change)
    (exports / "onchain_proof.json").write_text(json.dumps(proof))
    with pytest.raises(RuntimeError):
        deploy.bind_onchain(exports, dry_run=False, verified_result=proof)
    assert json.loads((exports / "epochs.json").read_bytes())["onchain_live"] is None


def test_bad_extrinsic_in_dry_run(exports):
    proof = proof_fixture()
    proof["steps"][0]["extrinsic_hash"] = "not-a-hash"
    (exports / "onchain_proof.json").write_text(json.dumps(proof))
    with pytest.raises(deploy.GateError):
        deploy.bind_onchain(exports)
    assert json.loads((exports / "epochs.json").read_bytes())["onchain_live"] is None
