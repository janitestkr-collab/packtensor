"""Offline unit tests for PackTensor Bittensor test.finney 1-Click Deployment Kit."""
from __future__ import annotations

from hashlib import blake2b
import json
from pathlib import Path
import sys
from types import SimpleNamespace

import pytest
from scalecodec.base import RuntimeConfiguration

SUBNET_DIR = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = SUBNET_DIR / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import testnet_deploy as td


def test_rao_tao_conversions():
    assert td.rao_to_tao(1_000_000_000) == 1.0
    assert td.rao_to_tao(500_000_000) == 0.5
    assert td.tao_to_rao(2.0) == 2_000_000_000
    assert td.tao_to_rao(0.0) == 0
    with pytest.raises(ValueError):
        td.tao_to_rao(-0.1)


def test_commit_weight_hash_matches_scalecodec_blake2b256():
    """Verify pure-Python SCALE encoding matches scalecodec tuple encoding byte-for-byte."""
    hotkey_pub = bytes(range(32))
    netuid = 715
    uids = [0, 1]
    values = [16384, 65535]
    salt = [101, 202, 303, 404]
    version_key = 7

    got = td.compute_commit_weight_hash(hotkey_pub, netuid, uids, values, salt, version_key)

    rc = RuntimeConfiguration()
    rc.update_type_registry({
        "types": {
            "CommitTuple": "([u8; 32], u16, Vec<u16>, Vec<u16>, Vec<u16>, u64)",
        }
    })
    encoded = rc.create_scale_object("CommitTuple").encode((
        list(hotkey_pub),
        netuid,
        uids,
        values,
        salt,
        version_key,
    ))
    expected = "0x" + blake2b(bytes(encoded.data), digest_size=32).hexdigest()
    assert got == expected
    assert len(got) == 66


def test_ensure_testnet_wallet_idempotent_and_no_secret_leak(tmp_path: Path):
    res1 = td.ensure_testnet_wallet(tmp_path)
    res2 = td.ensure_testnet_wallet(tmp_path)

    assert res1["created"] == ["packtensor_owner", "validator", "miner1", "miner2", "miner3"]
    assert res2["created"] == []
    assert res1["public"] == res2["public"]

    cold_addr = res1["public"]["coldkey"]["ss58_address"]
    val_addr = res1["public"]["hotkeys"]["validator"]["ss58_address"]
    miner_addr = res1["public"]["hotkeys"]["miner1"]["ss58_address"]
    for addr in (cold_addr, val_addr, miner_addr):
        assert addr.startswith("5")
        assert len(addr) >= 46
    assert len({cold_addr, val_addr, miner_addr}) == 3

    # Verify public_addresses.json contains zero secrets
    pub_raw = Path(res1["public_file"]).read_text(encoding="utf-8")
    for forbidden in ("secretPhrase", "secretSeed", "mnemonic", "private_key"):
        assert forbidden not in pub_raw
    td.assert_no_secrets(json.loads(pub_raw))

    # Verify secret files exist locally
    assert (tmp_path / "packtensor_owner" / "coldkey.json").exists()
    assert (tmp_path / "packtensor_owner" / "hotkeys" / "validator.json").exists()
    assert (tmp_path / "packtensor_owner" / "hotkeys" / "miner1.json").exists()


def test_assert_no_secrets_catches_nested_secret():
    with pytest.raises(RuntimeError, match="SECURITY VIOLATION"):
        td.assert_no_secrets({"ok": [{"secretPhrase": "do not leak"}]})


def test_funding_sufficiency_gate():
    under = td.check_funding_sufficiency(balance_rao=1_400_000_000, lock_cost_rao=1_000_000_000, buffer_tao=0.5)
    assert under["sufficient"] is False
    assert under["required_tao"] == 1.5
    assert under["deficit_tao"] == pytest.approx(0.1)

    ok = td.check_funding_sufficiency(balance_rao=2_000_000_000, lock_cost_rao=1_000_000_000, buffer_tao=0.5)
    assert ok["sufficient"] is True
    assert ok["deficit_tao"] == 0.0


def test_execute_refuses_without_confirm_flag(tmp_path: Path, capsys):
    with pytest.raises(PermissionError, match="--confirm-live-testnet"):
        td.execute_live_testnet(keys_dir=tmp_path, confirm_live_testnet=False)

    rc = td.main(["--execute", "--keys-dir", str(tmp_path)])
    assert rc == 2
    err = json.loads(capsys.readouterr().err)
    assert err["executed"] is False
    assert "--confirm-live-testnet" in err["error"]


@pytest.fixture(scope="module")
def public_wallet(tmp_path_factory):
    root = tmp_path_factory.mktemp("wallet")
    return td.ensure_testnet_wallet(root)["public"]


class Chain:
    token_symbol = "testTAO"
    token_decimals = 9
    genesis = td.GENESIS
    balance = 3_000_000_000
    netuid = 716
    epoch = 10
    fail = None
    bad_event = None
    bad_finality = False
    corrupt_call = False
    bad_weights = False
    permit = True
    cr = True
    stake = 0
    commits = None
    rows = None
    burn = 100_000_000
    fee = 10

    def __init__(self,pub):
        self.cold = pub["coldkey"]["ss58_address"]
        self.val,self.c,self.b = [pub["hotkeys"][k]["ss58_address"] for k in
                                  ("validator","miner1","miner2")]
        self.a = pub["hotkeys"]["miner3"]["ss58_address"]
        self.ids = {self.val:0,self.b:7,self.c:12,self.a:14}
        self.sent = []
        self.calls = []
        self.metadata = SimpleNamespace(get_metadata_pallet=lambda module:
            SimpleNamespace(calls=[SimpleNamespace(name=k) for k in td.EVENT]))

    def rpc_request(self, method, params):
        if method == "chain_getBlockHash":
            assert params == [0]
            return dict(result=self.genesis)
        if method == "state_getRuntimeVersion":
            return dict(result={"specVersion":502})
        assert method == "subnetInfo_getLockCost"
        return dict(result=1_000_000_000)

    def get_chain_finalised_head(self):
        return "head"

    def get_block_number(self,block):
        return 123

    def query(self,module,storage,params=None,block_hash=None):
        if module == "System":
            value = {"data":{"free":self.balance}}
        elif storage == "Uids":
            value = self.ids.get(params[1])
        elif storage == "Keys":
            value = {i:k for k,i in self.ids.items()}.get(params[1])
        else:
            value = {"CommitRevealWeightsVersion":4,"SubnetOwner":self.cold,"Owner":self.cold,
                     "TotalNetworks":715, "WeightsVersionKey":3,"Burn":self.burn,
                     "TotalHotkeyAlpha":self.stake, "CommitRevealWeightsEnabled":self.cr,
                     "ValidatorPermit":[self.permit],"MinAllowedWeights":1,
                     "WeightCommits":self.commits,"SubnetEpochIndex":self.epoch,
                     "RevealPeriodEpochs":1,"Weights":self.rows}[storage]
        return SimpleNamespace(value=value)

    def compose_call(self,call_module,call_function,call_params):
        self.calls.append(call_function)
        self.decoded = dict(call_module=call_module,call_function=call_function,
                            call_args=[dict(name=k,value=v) for k,v in call_params.items()])
        if self.corrupt_call:
            self.decoded["call_args"][-1]["value"] = "wrong"
        return SimpleNamespace(fn=call_function,params=call_params,
                               encode=lambda: SimpleNamespace(data=bytes(4)))

    def create_scale_object(self,kind):
        return SimpleNamespace(decode=lambda data:self.decoded)

    def get_payment_info(self,call,keypair):
        return dict(partialFee=self.fee)

    def create_signed_extrinsic(self,call,keypair):
        self.sent.append(call.fn)
        return call

    def submit_extrinsic(self,tx,wait_for_inclusion,wait_for_finalization):
        assert wait_for_inclusion and wait_for_finalization
        fn,p,n = tx.fn,tx.params,self.netuid
        if fn == "register_network":
            attrs = [n,1]
            self.ids = {self.val:0}
        elif fn == "burned_register":
            hk = p["hotkey"]
            self.ids[hk] = {self.b:7,self.c:12,self.a:14}[hk]
            attrs = [n,self.ids[hk],hk]
        elif fn == "add_stake":
            self.stake += p["amount_staked"]
            attrs = [self.cold,self.val,self.stake,self.stake,n,0]
        elif fn == "sudo_set_commit_reveal_weights_enabled":
            self.cr = False
            attrs = [n,False]
        elif fn == "commit_weights":
            self.commits = [(p["commit_hash"],self.epoch,123,0)]
            attrs = [self.val,n,p["commit_hash"]]
        elif fn == "reveal_weights":
            self.rows = list(zip(p["uids"],p["values"]))
            attrs = [self.val,n,self.commits[0][0]]
            self.commits = None
        else:
            assert fn == "set_weights" and not self.cr
            attrs = [n,0]
            self.rows = list(zip(p["dests"],p["weights"]))
        if self.bad_weights:
            self.rows = [(1,0)]
        event = dict(module_id=td.PALLET,event_id=td.EVENT[fn],attributes=attrs)
        return SimpleNamespace(finalized=not self.bad_finality,block_hash="block",
            extrinsic_hash="tx",is_success=fn!=self.fail,triggered_events=[] if fn==self.bad_event
            else [SimpleNamespace(value=event)])


@pytest.fixture
def env(tmp_path,monkeypatch,public_wallet):
    chain = Chain(public_wallet)
    monkeypatch.setattr(td,"load_public_addresses",lambda root:public_wallet)
    monkeypatch.setattr(td,"_load_keypair_for_signing",lambda path:SimpleNamespace(
        ss58_address=chain.cold if path.name=="coldkey.json" else chain.val))
    monkeypatch.setattr(td,"authenticated",lambda *args:None)
    proof = tmp_path/"onchain_proof.json"
    def run(**kw):
        return td.execute_live_testnet(tmp_path, confirm_live_testnet=True, substrate=chain,
                                       proof_path=proof,**kw)
    return chain,run,proof


def test_hash_commit_reveal_resume(env,public_wallet):
    chain,run,proof = env
    dry = td.build_unsigned_call_plan(chain,public_wallet,715)
    assert dry["metadata_fixture"] and not dry["signed"] and not dry["broadcast"]
    assert run()["pending_reveal"] and not proof.exists()
    state = proof.parent/"cr_state_716.json"
    assert state.exists() and "salt" in json.loads(state.read_text())
    with pytest.raises(RuntimeError,match="Outside reveal epoch"):
        run(existing_netuid=716,reveal=True)
    assert not proof.exists()
    chain.epoch += 1
    result = run(existing_netuid=716,reveal=True)
    assert result["completed"] and "salt" not in proof.read_text()
    assert result["miner_uids"] == {"B":7,"C":12,"A":14}
    assert chain.sent.count("burned_register") == 3
    assert chain.sent == [c["call_function"] for c in dry["calls"]]
    assert chain.cr and [r[0] for r in result["weights_readback"]] == [7,12]
    assert json.loads(state.read_text())["pending"] is False


def test_explicit_unsafe_only(env,public_wallet):
    chain,run,proof = env
    dry = td.build_unsigned_call_plan(chain,public_wallet,715,unsafe_disable_cr=True)
    assert run(unsafe_disable_cr=True)["completed"]
    assert chain.sent == [c["call_function"] for c in dry["calls"]]
    assert not chain.cr and chain.sent[-1] == "set_weights"


@pytest.mark.parametrize("field,value",[
    ("genesis","wrong"),("token_symbol","TAO"),("balance",0),("fee",3_000_000_000),
    ("bad_finality",True),("bad_event","add_stake"),("bad_weights",True),("permit",False),
    ("corrupt_call",True),("burn",2_000_000_000),
    *[("fail",fn) for fn in td.EVENT if fn!="reveal_weights"]])
def test_fail_closed(env,field,value):
    chain,run,proof = env
    setattr(chain,field,value)
    with pytest.raises(RuntimeError):
        run(unsafe_disable_cr=value!="commit_weights")
    assert not proof.exists()
    assert not json.loads((proof.parent/"failed_attempt.json").read_text())["completed"]
    if field in ("genesis","token_symbol","balance","fee","corrupt_call"):
        assert not chain.sent
    if field=="fail":
        assert chain.sent[-1] == value


@pytest.mark.parametrize("uid",[None,0,-1,True,65536,7])
def test_unknown_or_colliding_uid(env,uid):
    chain,run,proof = env
    chain.ids[chain.c] = uid
    with pytest.raises(RuntimeError):
        run(existing_netuid=716)
    assert not chain.sent and not proof.exists()


def test_missing_validator(env):
    chain,run,proof = env
    del chain.ids[chain.val]
    with pytest.raises(RuntimeError):
        run(existing_netuid=716)
    assert not chain.sent


def test_reveal_failure_keeps_state(env):
    chain,run,proof = env
    run(existing_netuid=716)
    chain.epoch += 1
    chain.fail = "reveal_weights"
    with pytest.raises(RuntimeError):
        run(existing_netuid=716,reveal=True)
    assert not proof.exists() and (proof.parent/"cr_state_716.json").exists()


def test_acl_failure_prevents_secret_creation(monkeypatch,tmp_path):
    def denied(path):
        raise PermissionError("ACL denied")
    monkeypatch.setattr(td,"_restrict_permissions",denied)
    with pytest.raises(PermissionError):
        td.ensure_testnet_wallet(tmp_path)
    assert not list(tmp_path.rglob("*.json"))


def test_cli_fails_on_argument_mismatch(monkeypatch,public_wallet):
    chain = Chain(public_wallet)
    chain.corrupt_call = True
    monkeypatch.setattr(td,"connect_testnet",lambda endpoint:chain)
    monkeypatch.setattr(td,"load_public_addresses",lambda keys:public_wallet)
    assert td.main(["--dry-run"]) != 0 and not chain.sent


def test_authenticated_submissions_required(public_wallet):
    with pytest.raises(RuntimeError):
        td.authenticated(public_wallet,td.verified_scores(),None)


def test_load_epoch_weights_from_committed_replay(tmp_path):
    path = SUBNET_DIR/"exports"/"epochs.json"
    plan = td.load_epoch_weights(path,verified_uids={"B":7,"C":12,"A":14})
    assert plan["uids"] == [7,12] and plan["epoch"] == 0 and plan["scenario_index"] == 2
    assert not plan["broadcast"] and min(plan["weights"]) > 0
    with pytest.raises(RuntimeError):
        td.load_epoch_weights(path)
    data = json.loads(path.read_text())
    for value in (0, None, -1, 0.75):
        data["epochs"][-1]["miners"]["B"]["score"] = value
        edited = tmp_path/"bad.json"
        edited.write_text(json.dumps(data))
        with pytest.raises(RuntimeError):
            td.load_epoch_weights(edited, verified_uids={"B":7,"C":12,"A":14})


def test_gitignore_protects_keys_and_secrets():
    gi = (SUBNET_DIR.parent / ".gitignore").read_text(encoding="utf-8")
    for pattern in (".keys/", "*.pem", "*.seed", "node_modules/", ".venv/", "__pycache__/",
                    "tmp/","npm-cache/",".npm-cache/","preview-*.png","web/dist/"):
        assert pattern in gi.splitlines()
