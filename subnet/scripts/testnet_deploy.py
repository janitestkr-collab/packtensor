"""PackTensor Bittensor test.finney 1-Click Deployment Kit.

Supports:
  --init-keys : Idempotently generate testnet-only sr25519 coldkey + hotkeys in .keys/
  --status    : Query live test.finney finalized block, lock cost, and wallet balances
  --dry-run   : Build & SCALE-validate unsigned calls against live test.finney metadata
  --dry-run-bind : Offline proof schema check, no wallet, RPC, or file writes
  --execute   : Live test.finney registration & weight submission (requires --confirm-live-testnet)

Security invariant: NEVER print, log, or export mnemonics, seeds, or private keys.
Only public SS58 addresses (5...) are ever emitted.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
from hashlib import blake2b
import json
import os
import re
from pathlib import Path
import stat
import struct
import subprocess
import sys
from typing import Any

# Ensure `packtensor` package is importable when invoked as `python scripts/testnet_deploy.py`
SUBNET_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = SUBNET_DIR.parent
if str(SUBNET_DIR) not in sys.path:
    sys.path.insert(0, str(SUBNET_DIR))

from packtensor.incentive import weights_v4

TESTNET_WS = "wss://test.finney.opentensor.ai:443"
SS58_FORMAT = 42
RAO_PER_TAO = 1_000_000_000
DEFAULT_BUFFER_TAO = 0.5
DEFAULT_STAKE_TAO = 0.1
DEFAULT_WALLET_NAME = "packtensor_owner"
HOTKEY_NAMES = ("validator", "miner1", "miner2", "miner3")

SECRET_KEYS = frozenset({
    "secretPhrase",
    "secretSeed",
    "private_key",
    "privateKey",
    "mnemonic",
    "seed",
})


def rao_to_tao(rao: int) -> float:
    return round(int(rao) / RAO_PER_TAO, 9)


def tao_to_rao(tao: float) -> int:
    if tao < 0:
        raise ValueError("TAO amount cannot be negative")
    return int(round(tao * RAO_PER_TAO))


def assert_no_secrets(obj: Any, path: str = "$") -> None:
    """Recursively verify that no secret key fields appear in an output payload."""
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in SECRET_KEYS:
                raise RuntimeError(f"SECURITY VIOLATION: secret field {k!r} at {path}")
            assert_no_secrets(v, f"{path}.{k}")
    elif isinstance(obj, (list, tuple)):
        for i, item in enumerate(obj):
            assert_no_secrets(item, f"{path}[{i}]")


def scale_encode_compact_u32(n: int) -> bytes:
    """Minimal SCALE compact integer encoder for lengths and u32 values."""
    if n < 0:
        raise ValueError("Compact integer must be non-negative")
    if n < 1 << 6:
        return bytes([n << 2])
    if n < 1 << 14:
        return struct.pack("<H", (n << 2) | 0b01)
    if n < 1 << 30:
        return struct.pack("<I", (n << 2) | 0b10)
    raw = n.to_bytes((n.bit_length() + 7) // 8, "little")
    return bytes([((len(raw) - 4) << 2) | 0b11]) + raw


def compute_commit_weight_hash(
    hotkey_public_key: bytes,
    netuid: int,
    uids: list[int],
    values: list[int],
    salt: list[int],
    version_key: int,
) -> str:
    """Compute exact Subtensor CRv2 BlakeTwo256 commit_hash for commit_weights/reveal_weights.

    Matches opentensor/subtensor `pallets/subtensor/src/subnets/weights.rs`:
        BlakeTwo256::hash_of(&(who, netuid, uids, values, salt, version_key))
    where types are:
        who: [u8; 32], netuid: u16, uids: Vec<u16>, values: Vec<u16>,
        salt: Vec<u16>, version_key: u64
    """
    if len(hotkey_public_key) != 32:
        raise ValueError("hotkey_public_key must be exactly 32 bytes")
    if not (0 <= netuid <= 65535):
        raise ValueError("netuid must be u16")
    if len(uids) != len(values) or not uids:
        raise ValueError("uids and values must be non-empty and equal length")

    def _enc_vec_u16(items: list[int]) -> bytes:
        buf = bytearray(scale_encode_compact_u32(len(items)))
        for x in items:
            if not (0 <= x <= 65535):
                raise ValueError(f"u16 out of range: {x}")
            buf.extend(struct.pack("<H", x))
        return bytes(buf)

    payload = (
        bytes(hotkey_public_key)
        + struct.pack("<H", netuid)
        + _enc_vec_u16(uids)
        + _enc_vec_u16(values)
        + _enc_vec_u16(salt)
        + struct.pack("<Q", version_key)
    )
    return "0x" + blake2b(payload, digest_size=32).hexdigest()


def _restrict_permissions(path: Path) -> None:
    """Only the current SID may have an access rule. Fail before writing data."""
    if path.is_symlink() or path.is_junction():
        raise PermissionError("Refusing redirected key path")
    if os.name != "nt":
        mode = 0o700 if path.is_dir() else 0o600
        path.chmod(mode)
        if stat.S_IMODE(path.stat().st_mode) != mode or path.stat().st_uid != os.getuid():
            raise PermissionError("Unsafe key permissions")
        return
    script = """
$ErrorActionPreference = 'Stop'
$p = $env:PACKTENSOR_ACL_TARGET
$id = [Security.Principal.WindowsIdentity]::GetCurrent().User
$item = if ([IO.Directory]::Exists($p)) { [IO.DirectoryInfo]::new($p) } else { [IO.FileInfo]::new($p) }
$acl = $item.GetAccessControl()
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $id) { throw 'owner' }
$acl.SetAccessRuleProtection($true,$false)
foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) { $acl.RemoveAccessRuleSpecific($rule) }
$inherit = if ($item -is [IO.DirectoryInfo]) { 3 } else { 0 }
$rule = [Security.AccessControl.FileSystemAccessRule]::new($id,'FullControl',$inherit,0,'Allow')
$acl.AddAccessRule($rule)
$item.SetAccessControl($acl)
$read = $item.GetAccessControl()
$rules = $read.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
if (!$read.AreAccessRulesProtected -or $rules.Count -ne 1 -or
    $rules[0].IdentityReference -ne $id -or $rules[0].AccessControlType -ne 'Allow' -or
    [int]$rules[0].InheritanceFlags -ne $inherit -or
    $rules[0].FileSystemRights -ne 'FullControl') { throw 'ACL readback' }
"""
    subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
                   env={**os.environ, "PACKTENSOR_ACL_TARGET": str(path.absolute())},
                   capture_output=True, check=True)


def _save_json(path, obj, private=False, exclusive=False):
    """Write only inside an already restricted directory for private documents."""
    if private:
        _restrict_permissions(path.parent)
    else:
        assert_no_secrets(obj)
    temp = path.with_name(path.name+"."+os.urandom(8).hex()+".tmp")
    try:
        with temp.open("x", encoding="utf-8") as f:
            if private:
                _restrict_permissions(temp)
            json.dump(obj, f, indent=2, allow_nan=False)
            f.flush()
            os.fsync(f.fileno())
        if exclusive:
            os.link(temp, path)
        else:
            temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def _write_key_json(path: Path, keypair: Any, role: str) -> dict[str, str]:
    """Write a Bittensor-compatible keypair JSON file locally and return public-only metadata."""
    path.parent.mkdir(parents=True, exist_ok=True)
    pub_hex = "0x" + bytes(keypair.public_key).hex()
    secret_doc = {
        "network": "test.finney",
        "role": role,
        "cryptoType": "sr25519",
        "ss58Format": SS58_FORMAT,
        "accountId": pub_hex,
        "publicKey": pub_hex,
        "ss58Address": keypair.ss58_address,
        "secretPhrase": keypair.mnemonic,
        "secretSeed": "0x" + bytes(keypair.seed_hex if isinstance(keypair.seed_hex, (bytes, bytearray)) else bytes.fromhex(str(keypair.seed_hex).removeprefix("0x"))).hex(),
    }
    _save_json(path, secret_doc, private=True, exclusive=True)
    return {
        "role": role,
        "ss58_address": keypair.ss58_address,
        "public_key_hex": pub_hex,
        "crypto_type": "sr25519",
        "ss58_format": SS58_FORMAT,
    }


def ensure_testnet_wallet(
    keys_dir: Path,
    wallet_name: str = DEFAULT_WALLET_NAME,
) -> dict[str, Any]:
    """Idempotently generate 1 coldkey + 4 hotkeys in keys_dir.

    Returns ONLY public addresses and metadata. Never exposes secrets.
    """
    from substrateinterface import Keypair, KeypairType

    keys_dir.mkdir(parents=True, exist_ok=True)
    _restrict_permissions(keys_dir)

    wallet_dir = keys_dir / wallet_name
    hotkeys_dir = wallet_dir / "hotkeys"
    wallet_dir.mkdir(parents=True, exist_ok=True)
    hotkeys_dir.mkdir(parents=True, exist_ok=True)
    _restrict_permissions(wallet_dir)
    _restrict_permissions(hotkeys_dir)

    pub_file = wallet_dir / "public_addresses.json"
    coldkey_path = wallet_dir / "coldkey.json"
    created: list[str] = []

    def _load_public_from_secret(p: Path, role: str) -> dict[str, Any]:
        _restrict_permissions(p)
        raw = json.loads(p.read_text(encoding="utf-8"))
        return {
            "role": role,
            "ss58_address": raw["ss58Address"],
            "public_key_hex": raw["publicKey"],
            "crypto_type": raw.get("cryptoType", "sr25519"),
            "ss58_format": raw.get("ss58Format", SS58_FORMAT),
        }

    if coldkey_path.exists():
        cold_pub = _load_public_from_secret(coldkey_path, "coldkey")
    else:
        kp = Keypair.create_from_mnemonic(
            Keypair.generate_mnemonic(words=12),
            ss58_format=SS58_FORMAT,
            crypto_type=KeypairType.SR25519,
        )
        cold_pub = _write_key_json(coldkey_path, kp, "coldkey")
        created.append(wallet_name)

    hot_pubs: dict[str, dict[str, Any]] = {}
    for hk in HOTKEY_NAMES:
        hk_path = hotkeys_dir / f"{hk}.json"
        if hk_path.exists():
            hot_pubs[hk] = _load_public_from_secret(hk_path, f"hotkey:{hk}")
        else:
            kp = Keypair.create_from_mnemonic(
                Keypair.generate_mnemonic(words=12),
                ss58_format=SS58_FORMAT,
                crypto_type=KeypairType.SR25519,
            )
            hot_pubs[hk] = _write_key_json(hk_path, kp, f"hotkey:{hk}")
            created.append(hk)

    public_doc = {
        "network": "test.finney",
        "testnet_only": True,
        "wallet_name": wallet_name,
        "ss58_format": SS58_FORMAT,
        "coldkey": cold_pub,
        "hotkeys": hot_pubs,
    }
    assert_no_secrets(public_doc)
    _save_json(pub_file, public_doc)
    return {"public": public_doc, "created": created, "public_file": str(pub_file)}


def load_public_addresses(
    keys_dir: Path,
    wallet_name: str = DEFAULT_WALLET_NAME,
) -> dict[str, Any]:
    """Read ONLY public_addresses.json (never touches secret key files)."""
    pub_file = keys_dir / wallet_name / "public_addresses.json"
    if not pub_file.exists():
        raise FileNotFoundError(
            f"Public address manifest not found at {pub_file}. Run with --init-keys first."
        )
    doc = json.loads(pub_file.read_text(encoding="utf-8"))
    assert_no_secrets(doc)
    return doc


def _load_keypair_for_signing(key_file: Path) -> Any:
    """Load sr25519 Keypair strictly inside live --execute path."""
    from substrateinterface import Keypair, KeypairType

    raw = json.loads(key_file.read_text(encoding="utf-8"))
    return Keypair.create_from_mnemonic(
        raw["secretPhrase"],
        ss58_format=SS58_FORMAT,
        crypto_type=KeypairType.SR25519,
    )


MINERS = {"B": "miner2", "C": "miner1", "A": "miner3"}
GENESIS = "0x8f9cf856bf558a14440e75569c9e58594757048d7b3a84b5d25f6bd978263105"
PALLET = "SubtensorModule"


class GateError(RuntimeError):
    """Only fixed, locally authored guard messages may be displayed."""


def require(ok, message):
    if not ok:
        raise GateError(message)


def check_chain(sub):
    require(sub.rpc_request("chain_getBlockHash", [0]).get("result") == GENESIS,
            "Wrong test.finney genesis")
    require(sub.token_symbol == "testTAO" and sub.token_decimals == 9, "Wrong token")


def verified_scores(path=None):
    """Re-open the exported receipts and re-run settlement. Do not trust stored votes."""
    from packtensor.incentive import Epoch
    from packtensor.manifest import generate, SCENARIOS

    data = json.loads((path or SUBNET_DIR/"exports/epochs.json").read_text(encoding="utf-8"))
    require(len(data["epochs"]) == len(SCENARIOS), "Incomplete replay")
    index = len(data["epochs"])-1
    row = data["epochs"][index]
    m = row["manifest"]
    require(m == generate(data["chain"]["seed_hash"], index, m["epoch"]), "Bad manifest")
    inbox = Epoch(m)
    for name in "ABC":
        inbox.commit(name, row["miners"][name]["commit"])
    inbox.close()
    for name in "ABC":
        record = row["miners"][name]
        inbox.reveal(name, record["layout"], record["nonce"])
    results = inbox.settle()
    scores, seals = {}, {}
    for name in MINERS:
        rec = row["miners"][name]
        r = results[name]
        require(r["valid"] and rec["valid"] is True and
                (r["score"] == 0 if name == "A" else r["score"] > 0) and
                rec["score"] == r["score"] and rec["layout_hash"] == r["layout_hash"],
                "Missing or invalid miner score")
        scores[name], seals[name] = r["score"], rec["commit"]
    return dict(scenario_index=index, epoch=m["epoch"], scores=scores, seals=seals)


def load_epoch_weights(epochs_path=None, *, verified_uids=None, version_key=0, replay=None):
    replay = replay or verified_scores(epochs_path)
    require(verified_uids and verified_uids.keys() == MINERS.keys(), "Missing or unknown UID")
    ids = [verified_uids[k] for k in MINERS]
    require(all(type(i) is int and 0 < i <= 65535 for i in ids), "Invalid miner UID")
    scores = [replay["scores"][k] for k in MINERS]
    require(any(scores) and all(x >= 0 for x in scores), "No eligible score")
    plan = weights_v4(ids, scores, version_key)
    require(plan["uids"] == [i for i,x in zip(ids,scores) if x > 0]
            and min(plan["weights"]) > 0, "Unrepresentable weight")
    plan.update(scenario_index=replay["scenario_index"], epoch=replay["epoch"],
                source=replay.get("source","local-replay"))
    return plan


def check_funding_sufficiency(
    balance_rao: int,
    lock_cost_rao: int,
    buffer_tao: float = DEFAULT_BUFFER_TAO,
) -> dict[str, Any]:
    required_rao = int(lock_cost_rao) + tao_to_rao(buffer_tao)
    deficit_rao = max(0, required_rao - int(balance_rao))
    return {
        "balance_rao": int(balance_rao),
        "balance_tao": rao_to_tao(balance_rao),
        "lock_cost_rao": int(lock_cost_rao),
        "lock_cost_tao": rao_to_tao(lock_cost_rao),
        "buffer_tao": buffer_tao,
        "required_rao": required_rao,
        "required_tao": rao_to_tao(required_rao),
        "sufficient": int(balance_rao) >= required_rao,
        "deficit_tao": rao_to_tao(deficit_rao),
    }


def connect_testnet(endpoint: str = TESTNET_WS) -> Any:
    from substrateinterface import SubstrateInterface

    substrate = SubstrateInterface(url=endpoint, ss58_format=SS58_FORMAT)
    check_chain(substrate)
    substrate.init_runtime()
    return substrate


def query_lock_cost_rao(substrate: Any) -> tuple[int, str]:
    """Query live subnet lock cost via `subnetInfo_getLockCost`, falling back to storage."""
    try:
        resp = substrate.rpc_request("subnetInfo_getLockCost", [])
        if isinstance(resp, dict) and isinstance(resp.get("result"), int):
            return int(resp["result"]), "rpc:subnetInfo_getLockCost"
    except Exception:
        pass
    val = substrate.query("SubtensorModule", "NetworkLastLockCost").value
    return int(val), "storage:SubtensorModule.NetworkLastLockCost"


def query_account_free_rao(substrate: Any, ss58_address: str) -> int:
    acc = substrate.query("System", "Account", [ss58_address]).value
    if isinstance(acc, dict) and isinstance(acc.get("data"), dict):
        return int(acc["data"].get("free", 0))
    return 0


def query_status(substrate: Any, public_addrs: dict[str, Any]) -> dict[str, Any]:
    """Read live test.finney block, runtime info, lock cost, and wallet balances."""
    check_chain(substrate)
    finalized_hash = substrate.get_chain_finalised_head()
    finalized_block = substrate.get_block_number(finalized_hash)
    rv_resp = substrate.rpc_request("state_getRuntimeVersion", [])
    rv = rv_resp.get("result", {}) if isinstance(rv_resp, dict) else {}

    lock_cost_rao, lock_cost_source = query_lock_cost_rao(substrate)
    total_networks = int(substrate.query("SubtensorModule", "TotalNetworks").value)
    subnet_limit = int(substrate.query("SubtensorModule", "SubnetLimit").value)
    cr_version = int(substrate.query("SubtensorModule", "CommitRevealWeightsVersion").value)
    default_cr = bool(substrate.query("SubtensorModule", "CommitRevealWeightsEnabled", [9999]).value)

    cold_addr = public_addrs["coldkey"]["ss58_address"]
    cold_rao = query_account_free_rao(substrate, cold_addr)

    hotkeys_status: dict[str, Any] = {}
    for name, info in public_addrs["hotkeys"].items():
        addr = info["ss58_address"]
        bal = query_account_free_rao(substrate, addr)
        hotkeys_status[name] = {
            "ss58_address": addr,
            "free_rao": bal,
            "free_tao": rao_to_tao(bal),
        }

    funding = check_funding_sufficiency(cold_rao, lock_cost_rao, DEFAULT_BUFFER_TAO+DEFAULT_STAKE_TAO)
    funding["scope"] = "lower bound with default stake, excludes registration burns and fees"
    result = {
        "timestamp_utc": datetime.now(timezone.utc).isoformat(),
        "network": "test.finney",
        "endpoint": substrate.url,
        "chain": substrate.chain,
        "token_symbol": substrate.token_symbol,
        "token_decimals": substrate.token_decimals,
        "runtime": {
            "spec_name": rv.get("specName"),
            "spec_version": rv.get("specVersion"),
            "transaction_version": rv.get("transactionVersion"),
        },
        "finalized_block": finalized_block,
        "finalized_hash": finalized_hash,
        "lock_cost_rao": lock_cost_rao,
        "lock_cost_tao": rao_to_tao(lock_cost_rao),
        "lock_cost_source": lock_cost_source,
        "total_networks": total_networks,
        "subnet_limit": subnet_limit,
        "commit_reveal_weights_version": cr_version,
        "unregistered_storage_default_cr": default_cr,
        "genesis": GENESIS,
        "wallet": {
            "wallet_name": public_addrs["wallet_name"],
            "coldkey": {
                "ss58_address": cold_addr,
                "free_rao": cold_rao,
                "free_tao": rao_to_tao(cold_rao),
            },
            "hotkeys": hotkeys_status,
        },
        "funding_check": funding,
        "signed": False,
        "broadcast": False,
    }
    assert_no_secrets(result)
    return result


def specs(pub, n, plan, stake, salt, unsafe=False, new=True, missing=tuple(MINERS), disable=True):
    from substrateinterface import Keypair
    hot = pub["hotkeys"]
    v = hot["validator"]
    require(Keypair(public_key=bytes.fromhex(v["public_key_hex"][2:]),ss58_format=42).ss58_address
            == v["ss58_address"], "Validator public key mismatch")
    if new:
        yield "register_network", dict(hotkey=v["ss58_address"])
    for name in missing:
        yield "burned_register", dict(netuid=n, hotkey=hot[MINERS[name]]["ss58_address"])
    if stake:
        yield "add_stake", dict(hotkey=v["ss58_address"], netuid=n, amount_staked=stake)
    uids, values, key = plan["uids"], plan["weights"], plan["version_key"]
    if unsafe:
        if disable:
            yield "sudo_set_commit_reveal_weights_enabled", dict(netuid=n, enabled=False)
        yield "set_weights", dict(netuid=n, dests=uids, weights=values, version_key=key)
    else:
        h = compute_commit_weight_hash(bytes.fromhex(v["public_key_hex"][2:]), n,
                                       uids, values, salt, key)
        yield "commit_weights", dict(netuid=n, commit_hash=h)
        yield "reveal_weights", dict(netuid=n, uids=uids, values=values, salt=salt,
                                     version_key=key)


def checked_call(sub, fn, params):
    module = "AdminUtils" if fn.startswith("sudo_") else PALLET
    expected = json.dumps(params, sort_keys=True, allow_nan=False)
    call = sub.compose_call(call_module=module, call_function=fn, call_params=params)
    encoded = call.encode()
    raw = bytes(encoded.data)
    decoded = sub.create_scale_object("Call").decode(encoded)
    args = decoded["call_args"]
    values = {a["name"]: a["value"] for a in args}
    require(decoded["call_module"] == module and decoded["call_function"] == fn and
            len(args) == len(values) and json.dumps(values, sort_keys=True) == expected,
            "SCALE argument mismatch")
    return call, dict(call_module=module, call_function=fn, call_index="0x"+raw[:2].hex(),
                      scale_bytes=len(raw), decoded_roundtrip_ok=True)


def cr_version(sub):
    version = sub.query(PALLET, "CommitRevealWeightsVersion").value
    require(version == 4, "Unreviewed commit-reveal version")
    names = {c.name for c in sub.metadata.get_metadata_pallet(PALLET).calls}
    require({"commit_weights","reveal_weights"} <= names, "Incomplete hash CR runtime")
    return version


def build_unsigned_call_plan(substrate, public_addrs, netuid, stake_tao=DEFAULT_STAKE_TAO,
                             unsafe_disable_cr=False, existing=False, runtime_proof=None):
    """New-subnet examples are schema fixtures only, with no authenticated UIDs."""
    sub = substrate
    check_chain(sub)
    version = cr_version(sub)
    pub = json.loads(json.dumps(public_addrs))
    require(len({pub["coldkey"]["ss58_address"],
                 *(pub["hotkeys"][k]["ss58_address"] for k in HOTKEY_NAMES)}) == 5,
            "Need distinct testnet accounts")
    head = sub.get_chain_finalised_head()
    require(0 < netuid <= 65535, "Invalid netuid")
    uid_map, missing, enabled, key = {"A":3,"B":2,"C":1}, list(MINERS), True, 0
    if existing:
        q = reader(sub, head)
        _, uid_map = identities(q, netuid, pub)
        missing = []
        enabled = q("CommitRevealWeightsEnabled", netuid)
        require(enabled is True or unsafe_disable_cr, "Commit reveal disabled")
        key = q("WeightsVersionKey", netuid)
    replay = None
    if runtime_proof is not None:
        doc = json.loads(runtime_proof.read_text(encoding="utf-8"))
        replay = checked_runtime_scores(sub, head, pub, doc["epochs"][-1])
    plan = load_epoch_weights(verified_uids=uid_map, version_key=key, replay=replay)
    calls = [checked_call(sub, fn, args)[1] for fn,args in specs(
        pub, netuid, plan, tao_to_rao(stake_tao), list(range(8)), unsafe_disable_cr,
        not existing, missing, enabled)]
    require(calls and all(c["decoded_roundtrip_ok"] for c in calls), "Invalid call(s)")
    return dict(mode="dry-run", network="test.finney", genesis=GENESIS,
                runtime_spec_version=sub.rpc_request("state_getRuntimeVersion",[])["result"]["specVersion"],
                finalized_block=sub.get_block_number(head), sample_netuid=netuid,
                metadata_fixture=not existing, authenticated_submissions=replay is not None,
                source=plan["source"],
                hotkeys={k:pub["hotkeys"][k]["ss58_address"] for k in HOTKEY_NAMES},
                miner_uids=uid_map,
                scenario_index=plan["scenario_index"], epoch=plan["epoch"], uids=plan["uids"],
                weights=plan["weights"], commit_reveal_weights_version=version,
                all_calls_valid=True, signed=False, broadcast=False, calls=calls)


def reader(sub, block):
    def query(storage, *params):
        return sub.query(PALLET, storage, list(params), block_hash=block).value
    return query


def identities(q, n, pub, allow_missing=False):
    cold = pub["coldkey"]["ss58_address"]
    require(q("SubnetOwner", n) == cold, "Wrong subnet owner")
    found = {}
    for name,role in [("validator","validator"), *MINERS.items()]:
        hk = pub["hotkeys"][role]["ss58_address"]
        uid = q("Uids", n, hk)
        if uid is None and allow_missing and name in MINERS:
            continue
        require(type(uid) is int and 0 <= uid <= 65535 and uid not in found.values()
                and (name == "validator" or uid > 0) and q("Keys", n, uid) == hk
                and q("Owner", hk) == cold, "Unknown or inconsistent UID or owner")
        found[name] = uid
    return found.pop("validator"), found


def runtime_scores(pub, packet):
    """Recompute live votes and map prototype UIDs by pinned SS58 before chain lookup."""
    from packtensor.protocol import authenticate
    from packtensor.manifest import SCENARIOS
    from packtensor.validator_node import manifest, settle
    hot = pub["hotkeys"]
    row = authenticate(hot["validator"]["ss58_address"], "receipt", packet)
    i = row["epoch"]
    require(row["source"] == "test.finney" and type(i) is int and i >= 0
            and row["manifest"] == manifest(row["head"], row["salt"], i),
            "Unverified challenge")
    results = settle(row)
    names = {hot[role]["ss58_address"]: name for name,role in MINERS.items()}
    scores, seals = {}, {}
    for uid, result in results.items():
        miner = row["miners"][str(uid)]
        name = names.get(miner["address"])
        if name is None and not result["valid"]:
            continue  # Deliberately invalid demonstration peer, no vote.
        require(name and name not in scores and result["valid"], "Invalid miner receipt")
        scores[name] = result["score"]
        seals[name] = miner["commit"]["data"]["commit"]
    require(scores.keys() == MINERS.keys() and any(scores.values()), "No complete live vote")
    return dict(source="live-runtime", head=row["head"], epoch=i, seals=seals, scores=scores,
                scenario_index=None if i % 2 else i // 2 % len(SCENARIOS))


def checked_runtime_scores(sub, head, pub, packet):
    replay = runtime_scores(pub, packet)
    height = sub.get_block_number(replay["head"])
    require(type(height) is int and 0 <= height <= sub.get_block_number(head)
            and sub.get_block_hash(height) == replay["head"], "Unverified testnet block")
    return replay


def authenticated(pub, replay, signatures):
    """Bind each locally replayed submission to its actual testnet hotkey."""
    from substrateinterface import Keypair
    require(signatures and signatures.keys() == MINERS.keys(), "Missing miner attestations")
    for name, role in MINERS.items():
        hk = pub["hotkeys"][role]["ss58_address"]
        message = f'PackTensor/v1/{GENESIS}/{name}/{replay["seals"][name]}'
        require(Keypair(ss58_address=hk, ss58_format=42).verify(message.encode(),signatures[name]),
                "Invalid miner attestation")


EVENT = dict(register_network="NetworkAdded", burned_register="NeuronRegistered",
             add_stake="StakeAdded", sudo_set_commit_reveal_weights_enabled="CommitRevealEnabled",
             commit_weights="WeightsCommitted", reveal_weights="WeightsRevealed",
             set_weights="WeightsSet")


def _submit_and_record(sub, signer, call, step):
    tx = sub.create_signed_extrinsic(call=call, keypair=signer)
    receipt = sub.submit_extrinsic(tx, wait_for_inclusion=True, wait_for_finalization=True)
    require(receipt.finalized is True and receipt.block_hash and receipt.extrinsic_hash,
            "Unfinalized transaction")
    step.update(block_hash=receipt.block_hash, extrinsic_hash=receipt.extrinsic_hash,
                block_number=sub.get_block_number(receipt.block_hash))
    require(receipt.is_success is True, "Transaction failed")
    name = EVENT[step["call_function"]]
    events = [ev.value["attributes"] for ev in receipt.triggered_events
              if ev.value["module_id"] == PALLET and ev.value["event_id"] == name]
    require(len(events) == 1 and isinstance(events[0], (tuple,list)), "Missing or ambiguous event")
    step.update(event=name, attributes=list(events[0]))
    return reader(sub, receipt.block_hash), step["attributes"]


def _balance(sub, who, head):
    return sub.query("System", "Account", [who], block_hash=head).value["data"]["free"]


def _commits(q, n, val, h):
    return [entry for entry in (q("WeightCommits", n, val) or []) if entry[0] == h]


def check_weights(q, n, validator, plan):
    rows = [list(pair) for pair in q("Weights", n, validator)]
    expected = sorted(map(list,zip(plan["uids"],plan["weights"])))
    require(sorted(rows) == expected, "Stored weights mismatch")
    return rows


def execute_live_testnet(keys_dir, endpoint=TESTNET_WS, confirm_live_testnet=False,
                         existing_netuid=None, stake_tao=DEFAULT_STAKE_TAO,
                         unsafe_disable_cr=False, proof_path=None, substrate=None,
                         reveal=False, signatures=None, max_spend_tao=2.0):
    if confirm_live_testnet is not True:
        raise PermissionError("Requires --confirm-live-testnet")
    out = proof_path or SUBNET_DIR/"exports/onchain_proof.json"
    out.parent.mkdir(exist_ok=True,parents=True)
    attempt = dict(steps=[], completed=False)
    try:
        result = _execute(keys_dir, endpoint, existing_netuid, tao_to_rao(stake_tao),
                          unsafe_disable_cr, substrate, reveal, signatures,
                          tao_to_rao(max_spend_tao), attempt)
        if result["completed"]:
            _save_json(out, result)
        return result
    except Exception as exc:
        attempt.update(completed=False, failure=str(exc) if isinstance(exc,GateError) else type(exc).__name__)
        _save_json(out.with_name("failed_attempt.json"), attempt)
        raise


def _execute(keys, endpoint, n, stake, unsafe, substrate, reveal, signatures, cap, attempt):
    require(type(unsafe) is bool and type(reveal) is bool, "Invalid deployment mode")
    require(not reveal or (n is not None and not unsafe), "Reveal requires protected netuid")
    require(n is None or 0 < n <= 65535, "Invalid netuid")
    sub = substrate or connect_testnet(endpoint)
    check_chain(sub)
    version = cr_version(sub)
    pub = load_public_addresses(keys)
    cold = pub["coldkey"]["ss58_address"]
    hot = pub["hotkeys"]
    val = hot["validator"]["ss58_address"]
    head = sub.get_chain_finalised_head()
    q = reader(sub, head)
    new = n is None
    lock = sub.rpc_request("subnetInfo_getLockCost", [])["result"] if new else 0
    require(type(lock) is int and lock >= 0 and 0 < cap <= 2*RAO_PER_TAO, "Bad budget")
    reserve = tao_to_rao(DEFAULT_BUFFER_TAO)
    require(_balance(sub,cold,head) >= lock+reserve+(0 if reveal else stake),
            "Insufficient test TAO")
    require(all(r in hot for r in MINERS.values()) and
            len({cold, val, *[hot[r]["ss58_address"] for r in MINERS.values()]}) == 5,
            "Need distinct validator and miner accounts")
    if isinstance(signatures, Path):
        signatures = json.loads(signatures.read_text(encoding="utf-8"))
        if "epochs" in signatures:
            signatures = {"receipt": signatures["epochs"][-1]}
    attempt.update(network="test.finney", genesis=GENESIS, netuid=n, version=version)
    if reveal:
        state_path = keys/f"cr_state_{n}.json"
        _restrict_permissions(keys)
        _restrict_permissions(state_path)
        state = json.loads(state_path.read_text(encoding="utf-8"))
        require(state["pending"] and state["netuid"] == n and state["validator"] == val
                and state["genesis"] == GENESIS,
                "Wrong saved commitment")
        signatures = state["signatures"]
        attempt.update(steps=state["steps"])
        stake = 0
        cap = min(cap,state["cap"])
    if isinstance(signatures, dict) and signatures.keys() == {"receipt"}:
        replay = checked_runtime_scores(sub, head, pub, signatures["receipt"])
    else:
        replay = verified_scores()
        authenticated(pub,replay,signatures)
    require(not reveal or state["replay"] == replay, "Changed saved replay")
    attempt.update(scenario_index=replay["scenario_index"], epoch=replay["epoch"],
                   source=replay.get("source","local-replay"))
    wallet = keys/DEFAULT_WALLET_NAME
    spent = state["spent"] if reveal else 0
    current = q

    def send(fn, params, principal=0):
        nonlocal spent
        check_chain(sub)
        call, step = checked_call(sub,fn,params)
        is_vote = fn in ("commit_weights","reveal_weights","set_weights")
        who = val if is_vote else cold
        file = wallet/("hotkeys/validator.json" if is_vote else "coldkey.json")
        signer = _load_keypair_for_signing(file)
        require(signer.ss58_address == who, "Signer mismatch")
        fees = sub.get_payment_info(call=call,keypair=signer)
        fee = fees.get("partialFee",fees.get("partial_fee"))
        require(type(fee) is int and fee >= 0 and type(principal) is int and principal >= 0,
                "Unverified cost")
        cost = principal+fee
        require(spent+cost <= cap, "Spend cap exceeded")
        block = sub.get_chain_finalised_head()
        now = reader(sub,block)
        if fn == "register_network":
            require(sub.rpc_request("subnetInfo_getLockCost",[])["result"] == principal,
                    "Registration lock changed")
        else:
            require(now("SubnetOwner",n) == cold, "Owner changed")
            if fn == "burned_register":
                require(now("Burn",n) == principal and now("Uids",n,params["hotkey"]) is None,
                        "Burn or registration changed")
            else:
                require(identities(now,n,pub) == (validator,ids), "UID changed before signing")
            if is_vote:
                require(now("ValidatorPermit",n)[validator] is True and
                        now("CommitRevealWeightsEnabled",n) is (fn != "set_weights") and
                        now("WeightsVersionKey",n) == plan["version_key"],
                        "Voting conditions changed")
        require(_balance(sub,who,block) >= cost and _balance(sub,cold,block) >= reserve+
                (0 if is_vote else cost), "Insufficient test TAO for step")
        step.update(signer=who, principal_rao=principal, estimated_fee_rao=fee)
        attempt["steps"].append(step)
        spent += cost
        return _submit_and_record(sub,signer,call,step)

    if new:
        require(lock+stake <= cap, "Spend cap exceeded")
        # Validate the entire call format before registering anything.
        sample = q("TotalNetworks")
        build_unsigned_call_plan(sub,pub,sample,rao_to_tao(stake),unsafe)
        lock = sub.rpc_request("subnetInfo_getLockCost", [])["result"]
        require(type(lock) is int and lock+stake <= cap, "Registration cost changed")
        current,event = send("register_network",dict(hotkey=val),lock)
        n = event[0]
        require(type(n) is int and 0 < n <= 65535, "Bad registration event")
        attempt["netuid"] = n
    validator, ids = identities(current,n,pub,allow_missing=new)
    enabled = current("CommitRevealWeightsEnabled",n)
    require(type(enabled) is bool and (unsafe or enabled), "Protected mode unavailable")
    path = keys/f"cr_state_{n}.json"
    if not reveal and path.exists():
        require(json.loads(path.read_text(encoding="utf-8"))["pending"] is False,
                "Unfinished commitment, use --reveal")
    for name,role in MINERS.items():
        if name in ids:
            continue
        hk = hot[role]["ss58_address"]
        fresh = reader(sub,sub.get_chain_finalised_head())
        require(fresh("SubnetOwner",n) == cold and fresh("Uids",n,hk) is None, "UID changed")
        burn = fresh("Burn",n)
        require(type(burn) is int and spent+burn+stake <= cap, "Burn outside budget")
        current,event = send("burned_register",dict(netuid=n,hotkey=hk),burn)
        _, ids = identities(current,n,pub,allow_missing=True)
        require(event == [n,ids[name],hk], "Registration readback failed")
    validator, ids = identities(current,n,pub)
    if stake:
        before = current("TotalHotkeyAlpha",val,n)
        current,event = send("add_stake",dict(hotkey=val,netuid=n,amount_staked=stake),stake)
        require(event[:2] == [cold,val] and event[4] == n and
                event[3] > 0 and current("TotalHotkeyAlpha",val,n) > before, "Stake readback failed")

    def checked_vote():
        now = reader(sub,sub.get_chain_finalised_head())
        require(identities(now,n,pub) == (validator,ids), "UID changed")
        require(now("ValidatorPermit",n)[validator] is True, "Validator permit missing")
        require(now("MinAllowedWeights",n) <= sum(x > 0 for x in replay["scores"].values()),
                "Insufficient destinations")
        require(now("CommitRevealWeightsEnabled",n) is enabled, "CR state changed")
        return now

    current = checked_vote()
    plan = load_epoch_weights(verified_uids=ids,replay=replay,version_key=current("WeightsVersionKey",n))
    salt = state["salt"] if reveal else list(struct.unpack("<8H",os.urandom(16)))
    calls = list(specs(pub,n,plan,0,salt,unsafe,new=False,missing=(),disable=enabled))
    for fn,args in calls:
        checked_call(sub,fn,args)
    attempt.update(validator_uid=validator, miner_uids=ids)
    if unsafe:
        if enabled:
            current,event = send(*calls[0])
            require(event == [n,False] and current("CommitRevealWeightsEnabled",n) is False,
                    "CR change unverified")
            enabled = False
            checked_vote()
        current,event = send(*calls[-1])
        require(event == [n,validator], "Weight event mismatch")
    else:
        h = calls[0][1]["commit_hash"]
        if not reveal:
            require(not current("WeightCommits",n,val), "Prior commitment pending")
            state = dict(pending=True, genesis=GENESIS, netuid=n, validator=val,
                         salt=salt, replay=replay, signatures=signatures, commit_hash=h,
                         plan=plan, steps=attempt["steps"], spent=spent, cap=cap)
            _save_json(path,state,private=True,exclusive=not path.exists())
            current,event = send(*calls[0])
            require(event == [val,n,h] and len(_commits(current,n,val,h)) == 1,
                    "Commit readback failed")
            state.update(spent=spent, finalized_commit=True)
            _save_json(path,state,private=True)
            return dict(**attempt, pending_reveal=True)
        require(state.get("finalized_commit") is True and state["commit_hash"] == h
                and state["plan"] == plan, "Unverified saved commitment")
        commits = _commits(current,n,val,h)
        require(len(commits) == 1, "No matching live commitment")
        require(current("SubnetEpochIndex",n) == commits[0][1]+current("RevealPeriodEpochs",n),
                "Outside reveal epoch")
        current,event = send(*calls[-1])
        require(event == [val,n,h] and not _commits(current,n,val,h), "Reveal readback failed")
    require(identities(current,n,pub) == (validator,ids), "Final identity mismatch")
    rows = check_weights(current,n,validator,plan)
    if reveal:
        _save_json(path,dict(pending=False,commit_hash=h),private=True)
    return dict(attempt, completed=True, weights_readback=rows, signed=True, broadcast=True,
                mode="unsafe-plain" if unsafe else "hash-reveal")


def _unique_fields(pairs):
    data = dict(pairs)
    require(len(data) == len(pairs), "Duplicate JSON field")
    return data


def _proof_summary(proof):
    """Check the deploy receipt shape. Only the live caller can attest its origin."""
    assert_no_secrets(proof)
    require(proof["network"] == "test.finney" and proof["genesis"] == GENESIS
            and proof["version"] == 4 and not proof.get("pending_reveal")
            and not proof.get("failure")
            and all(proof[k] is True for k in ("completed", "signed", "broadcast")),
            "Incomplete testnet proof")
    n, validator, miners = proof["netuid"], proof["validator_uid"], proof["miner_uids"]
    require(type(n) is int and 0 < n <= 65535 and type(validator) is int
            and 0 <= validator <= 65535 and miners.keys() == MINERS.keys()
            and all(type(v) is int and 0 < v <= 65535 for v in miners.values())
            and len({validator, *miners.values()}) == 4, "Invalid proof identities")
    rows = proof["weights_readback"]
    require(isinstance(rows, list) and rows and all(
        type(uid) is int and uid in miners.values() and type(weight) is int
        and 0 < weight <= 65535 for uid, weight in rows)
        and len({row[0] for row in rows}) == len(rows), "Invalid weight readback")

    steps = proof["steps"]
    hashes, height, votes = [], 0, []
    for step in steps:
        fn = step["call_function"]
        tx = step["extrinsic_hash"]
        require(step["decoded_roundtrip_ok"] is True and EVENT.get(fn) == step["event"]
                and fn in EVENT and type(step["block_number"]) is int
                and 0 < step["block_number"] >= height
                and all(re.fullmatch(r"0x[0-9a-f]{64}", h) and int(h, 16)
                        for h in (tx, step["block_hash"]))
                and tx not in hashes, "Invalid finalized step")
        height = step["block_number"]
        hashes.append(tx)
        if fn in ("commit_weights", "reveal_weights", "set_weights"):
            votes.append(fn)
    require(steps and votes and steps[-1]["call_function"] == votes[-1],
            "Missing final weight transaction")
    if proof["mode"] == "hash-reveal":
        require(votes == ["commit_weights", "reveal_weights"]
                and steps[-2]["call_function"] == "commit_weights"
                and steps[-2]["attributes"] == steps[-1]["attributes"]
                and steps[-1]["attributes"][:2] == [steps[-1]["signer"], n],
                "Unmatched reveal")
    else:
        require(proof["mode"] == "unsafe-plain" and votes == ["set_weights"]
                and steps[-1]["attributes"] == [n, validator], "Invalid weight event")
    # Each completed deployment receipt proves one vote and four participating UIDs.
    return dict(netuid=n, network="test.finney", finalized_block=height,
                extrinsic_hashes=hashes, uid_count=1 + len(miners), epochs_finalized=1)


def bind_onchain(exports, *, dry_run=True, verified_result=None):
    """Only bind the exact receipt just returned by the finalized execution path.

    Never promote a standalone JSON file to live status on the strength of flags.
    Dry runs inspect the schema offline and never modify either file.
    """
    target, source = exports / "epochs.json", exports / "onchain_proof.json"
    require(not exports.is_symlink() and not source.is_symlink() and not target.is_symlink(),
            "Redirected proof path")
    original = target.read_bytes()
    replay = json.loads(original, object_pairs_hook=_unique_fields)
    require(replay["schema_version"] == 1 and replay["mode"] == "local-replay"
            and isinstance(replay["epochs"], list) and replay["epochs"],
            "Invalid replay")
    result = dict(dry_run=dry_run, bound=False, proof_present=source.exists(),
                  signed=False, broadcast=False)
    if not result["proof_present"]:
        require(dry_run and "onchain_live" in replay and replay["onchain_live"] is None,
                "Missing live proof")
        return dict(result, onchain_live=None)
    proof = json.loads(source.read_bytes(), object_pairs_hook=_unique_fields)
    summary = _proof_summary(proof)
    previous = replay.get("onchain_live")
    if dry_run:
        if previous is not None:
            require({k: previous[k] for k in summary} == summary
                    and datetime.fromisoformat(previous["verified_at_utc"]).tzinfo == timezone.utc,
                    "Live summary mismatch")
        return dict(result, schema_valid=True, live_rechecked=False, onchain_live=previous)

    require(dry_run is False and verified_result is not None
            and json.dumps(proof, sort_keys=True, allow_nan=False)
            == json.dumps(verified_result, sort_keys=True, allow_nan=False),
            "Proof differs from finalized result")
    if previous is not None:
        require(previous["network"] == summary["network"] and previous["netuid"] == summary["netuid"]
                and previous["finalized_block"] <= summary["finalized_block"],
                "Refusing chain switch or rollback")
    summary["verified_at_utc"] = datetime.now(timezone.utc).isoformat()
    replay["onchain_live"] = summary
    # Do not pass the replay to the wallet writer: challenge seeds are public.
    newline = "\r\n" if b"\r\n" in original else "\n"
    temp = target.with_name(target.name + "." + os.urandom(8).hex() + ".tmp")
    try:
        with temp.open("x", encoding="utf-8", newline=newline) as handle:
            json.dump(replay, handle, indent=2, allow_nan=False)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        require(target.read_bytes() == original, "Replay changed during bind")
        temp.replace(target)
    finally:
        temp.unlink(missing_ok=True)
    return dict(result, bound=True, onchain_live=summary)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="PackTensor Bittensor test.finney 1-Click Deployment Kit"
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--init-keys", action="store_true", help="Idempotently generate testnet-only keys in .keys/")
    mode.add_argument("--status", action="store_true", help="Query live test.finney block, lock cost, and balances")
    mode.add_argument("--dry-run", action="store_true", help="Validate SCALE-encoded unsigned calls against live test.finney")
    mode.add_argument("--dry-run-bind", action="store_true", help="Check proof and replay without RPC or writes")
    mode.add_argument("--execute", action="store_true", help="Execute live test.finney deploy (requires --confirm-live-testnet)")

    parser.add_argument("--confirm-live-testnet", action="store_true", help="Required safety gate for --execute")
    parser.add_argument("--endpoint", default=TESTNET_WS, help=f"Subtensor WS endpoint (default: {TESTNET_WS})")
    parser.add_argument("--keys-dir", type=Path, default=REPO_ROOT / ".keys", help="Path to testnet .keys directory")
    parser.add_argument("--netuid", type=int, default=None, help="Existing owned netuid")
    parser.add_argument("--stake-tao", type=float, default=DEFAULT_STAKE_TAO, help="Stake TAO for validator UID")
    parser.add_argument("--unsafe-disable-cr",action="store_true")
    evidence = parser.add_mutually_exclusive_group()
    evidence.add_argument("--attestations",type=Path,help="A/B/C signed commitment JSON")
    evidence.add_argument("--runtime-proof",type=Path,help="Signed live runtime proof JSON")
    parser.add_argument("--max-spend-tao",type=float,default=2.0)
    mode.add_argument("--reveal",action="store_true",help="Resume a finalized hash commitment")
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        if args.dry_run_bind:
            result = bind_onchain(SUBNET_DIR / "exports")
        elif args.init_keys:
            require(args.keys_dir.name == ".keys", "Use a dedicated .keys directory")
            result = ensure_testnet_wallet(args.keys_dir)
        elif args.status or args.dry_run:
            sub = connect_testnet(args.endpoint)
            pub = load_public_addresses(args.keys_dir)
            if args.status:
                result = query_status(sub,pub)
            else:
                n = args.netuid if args.netuid is not None else sub.query(PALLET,"TotalNetworks").value
                result = build_unsigned_call_plan(sub,pub,n,args.stake_tao,args.unsafe_disable_cr,
                                                  existing=args.netuid is not None,
                                                  runtime_proof=args.runtime_proof)
                require(result.get("all_calls_valid") is True, "Dry run failed")
        else:
            result = execute_live_testnet(args.keys_dir,args.endpoint,args.confirm_live_testnet,
                                          args.netuid,args.stake_tao,args.unsafe_disable_cr,
                                          reveal=args.reveal,signatures=args.runtime_proof or args.attestations,
                                          max_spend_tao=args.max_spend_tao)
            if result["completed"]:
                # A bind failure must never be reported as a failed transaction.
                try:
                    bind_onchain(SUBNET_DIR / "exports", dry_run=False, verified_result=result)
                except Exception as exc:
                    print(json.dumps(dict(completed=True, signed=True, broadcast=True,
                                          bound=False, error=type(exc).__name__,
                                          warning="Proof saved. Do not resubmit.")), file=sys.stderr)
                    return 3
        assert_no_secrets(result)
        print(json.dumps(result,indent=2))
        return 0
    except Exception as exc:
        error = ("Requires --confirm-live-testnet" if not args.confirm_live_testnet
                 and (args.execute or args.reveal) else type(exc).__name__)
        if isinstance(exc,GateError):
            error = str(exc)
        print(json.dumps(dict(executed=None if args.confirm_live_testnet else False,
                              error=error)), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
