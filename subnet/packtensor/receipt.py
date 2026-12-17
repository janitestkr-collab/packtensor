"""Canonical ASCII receipts, chained portfolio roots, and hash-reveal anchor math.

Offline by default: zero RPC, zero wallet reads, zero signing/broadcasting.
All digest inputs are strictly validated: sorted ASCII JSON, no spaces,
no duplicate keys, no floats/NaN, rationals as [num, den], integers outside
JS safe-integer bounds encoded as decimal strings.
"""
from __future__ import annotations

from fractions import Fraction
import json
import re

from .incentive import digest

GENESIS_PREV_ROOT = "0" * 64
TEST_FINNEY_GENESIS = "0x8f9cf856bf558a14440e75569c9e58594757048d7b3a84b5d25f6bd978263105"
MAX_SAFE_JS_INT = 9_007_199_254_740_991  # 2**53 - 1
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
HASH0X_RE = re.compile(r"^0x[0-9a-f]{64}$")
EVIDENCE_TAGS = ("FIXTURE", "REPLAY", "ANCHORED")
EVIDENCE_RANK = {"FIXTURE": 0, "REPLAY": 1, "ANCHORED": 2}


def assert_canonical_value(obj, *, path: str = "$") -> None:
    """Reject floats, non-ASCII strings, non-JSON types, and unsafe JS integers."""
    if obj is None or type(obj) is bool:
        return
    if type(obj) is int:
        if abs(obj) > MAX_SAFE_JS_INT:
            raise ValueError(
                f"Integer exceeds JS safe range at {path}; encode big integers as decimal strings"
            )
        return
    if type(obj) is float:
        raise TypeError(f"Floats are forbidden in portfolio canonical digest at {path}")
    if type(obj) is str:
        if not obj.isascii():
            raise ValueError(f"Non-ASCII string forbidden in canonical digest at {path}")
        return
    if type(obj) in (list, tuple):
        for idx, item in enumerate(obj):
            assert_canonical_value(item, path=f"{path}[{idx}]")
        return
    if type(obj) is dict:
        for k, v in obj.items():
            if type(k) is not str or not k.isascii():
                raise ValueError(f"Dict keys must be ASCII strings at {path}")
            assert_canonical_value(v, path=f"{path}.{k}")
        return
    raise TypeError(f"Unsupported canonical type {type(obj).__name__} at {path}")


def normalize_for_digest(obj):
    """Convert Fraction -> [num, den] and big ints -> decimal strings, rejecting floats."""
    if obj is None or type(obj) is bool:
        return obj
    if isinstance(obj, Fraction):
        return [
            str(obj.numerator) if abs(obj.numerator) > MAX_SAFE_JS_INT else obj.numerator,
            str(obj.denominator) if abs(obj.denominator) > MAX_SAFE_JS_INT else obj.denominator,
        ]
    if type(obj) is int:
        return str(obj) if abs(obj) > MAX_SAFE_JS_INT else obj
    if type(obj) is float:
        raise TypeError("Floats are forbidden in canonical portfolio structures")
    if type(obj) is str:
        if not obj.isascii():
            raise ValueError("Non-ASCII string forbidden in canonical portfolio structures")
        return obj
    if type(obj) in (list, tuple):
        return [normalize_for_digest(v) for v in obj]
    if type(obj) is dict:
        out = {}
        for k in sorted(obj.keys()):
            if type(k) is not str or not k.isascii():
                raise ValueError("Dict keys must be ASCII strings")
            out[k] = normalize_for_digest(obj[k])
        return out
    raise TypeError(f"Unsupported type for canonical digest: {type(obj).__name__}")


def dumps_canonical(obj) -> str:
    """Compact sorted ASCII JSON matching incentive.digest & protocol.encode."""
    assert_canonical_value(obj)
    return json.dumps(
        obj,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
        ensure_ascii=True,
    )


def loads_strict(raw: bytes | str, *, forbid_float: bool = False):
    """Parse JSON strictly: reject duplicate keys, NaN/Infinity, and optionally floats."""
    text = raw.decode("utf-8") if isinstance(raw, (bytes, bytearray)) else raw

    def no_dups(pairs):
        d = {}
        for k, v in pairs:
            if k in d:
                raise ValueError(f"Duplicate JSON key: {k!r}")
            d[k] = v
        return d

    def bad_constant(val):
        raise ValueError(f"Non-JSON constant forbidden: {val!r}")

    def check_float(val):
        if forbid_float:
            raise ValueError(f"Float forbidden in strict JSON: {val!r}")
        return float(val)

    return json.loads(
        text,
        object_pairs_hook=no_dups,
        parse_constant=bad_constant,
        parse_float=check_float,
    )


def H(tag: str, *fields) -> str:
    """Domain-separated SHA-256 matching incentive.digest(tag, *fields) on strict canonical ASCII."""
    if type(tag) is not str or not tag or not tag.isascii():
        raise ValueError("Digest tag must be a non-empty ASCII string")
    for idx, field in enumerate(fields):
        assert_canonical_value(field, path=f"$[{idx}]")
    return digest(tag, *fields)


def policy_digest(policy_body: dict) -> str:
    return H("pt/policy/1", policy_body)


def draw_digest(
    policy_hash: str,
    slot_e: int,
    case_j: int,
    block_height: int,
    finalized_hash: str,
) -> str:
    if not HEX64_RE.fullmatch(policy_hash):
        raise ValueError("Invalid policy_hash")
    if type(slot_e) is not int or slot_e < 0:
        raise ValueError("Invalid slot_e")
    if type(case_j) is not int or not 0 <= case_j < 12:
        raise ValueError("Invalid case_j")
    if type(block_height) is not int or block_height < 0:
        raise ValueError("Invalid block_height")
    if not HASH0X_RE.fullmatch(finalized_hash):
        raise ValueError("Invalid finalized_hash")
    return H("pt/draw/1", policy_hash, slot_e, case_j, block_height, finalized_hash)


def case_digest(case_payload: dict) -> str:
    return H("pt/case/1", case_payload)


def round_root(
    policy_hash: str,
    slot_e: int,
    prev_root: str,
    block: dict,
    roster: list[dict],
    ordered_case_digests: list[str],
    q: dict,
    decision: str,
) -> str:
    """Compute root_e = H('pt/receipt/1', policyHash, e, prevRoot, block, roster, orderedCaseDigests, q, decision)."""
    if not HEX64_RE.fullmatch(policy_hash) or not HEX64_RE.fullmatch(prev_root):
        raise ValueError("Invalid policy_hash or prev_root")
    if decision not in ("SET_WEIGHTS", "ABSTAIN"):
        raise ValueError(f"Invalid round decision: {decision!r}")
    for d in ordered_case_digests:
        if not HEX64_RE.fullmatch(d):
            raise ValueError(f"Invalid case digest: {d!r}")
    return H(
        "pt/receipt/1",
        policy_hash,
        slot_e,
        prev_root,
        block,
        roster,
        ordered_case_digests,
        q,
        decision,
    )


def anchor_salt(root_e: str, r_hex: str) -> list[int]:
    """Derive 16 x u16LE salt from one-time 32-byte secret r_hex after root_e is frozen."""
    if not HEX64_RE.fullmatch(root_e):
        raise ValueError("Invalid root_e")
    if not HEX64_RE.fullmatch(r_hex):
        raise ValueError("Secret r_hex must be 64 lowercase hex characters (32 bytes)")
    raw = bytes.fromhex(H("pt/anchor/1", root_e, r_hex))
    return [int.from_bytes(raw[2 * i : 2 * i + 2], "little") for i in range(16)]


def default_runtime_commitment(
    *,
    network: str,
    netuid: int,
    signer: str,
    uids: list[int],
    weights: list[int],
    version_key: int,
    salt: list[int],
) -> str:
    """Deterministic local reference commitment for offline anchor-verification tests.

    Real on-chain anchoring MUST supply the live runtime's exact commitment formula
    and NEVER assume this local reference matches an unverified runtime.
    """
    return "0x" + H(
        "pt/runtime-commit-ref/1",
        network,
        netuid,
        signer,
        uids,
        weights,
        version_key,
        salt,
    )


def verify_anchor_proof(
    root_e: str,
    q: dict,
    anchor: dict,
    *,
    expected_network: str = "test.finney",
    expected_netuid: int = 730,
    expected_signer: str | None = None,
    commitment_fn=None,
    chain_verifier=None,
    require_chain_verifier: bool = False,
) -> dict:
    """Verify hash-reveal anchor proof linking root_e and quantized weights q to chain events.

    Fail-closed requirements:
    - expected_signer MUST be explicitly provided (policy validator SS58 address).
    - commitment_fn MUST be explicitly provided (never silently falls back to local reference).
    - q must contain non-empty quantized weights (ABSTAIN rounds cannot be anchored).
    - When require_chain_verifier=True (default for ANCHORED promotion), an explicit
      external chain_verifier(anchor) callback must validate chain inclusion & storage.
    """
    if not isinstance(expected_signer, str) or not expected_signer:
        return {"valid": False, "reason": "missing_expected_signer"}
    if not callable(commitment_fn):
        return {"valid": False, "reason": "missing_runtime_commitment_verifier"}
    if require_chain_verifier and not callable(chain_verifier):
        return {"valid": False, "reason": "missing_chain_verifier"}

    if (
        type(q) is not dict
        or type(q.get("uids")) is not list
        or type(q.get("weights")) is not list
        or len(q["uids"]) == 0
        or len(q["uids"]) != len(q["weights"])
    ):
        return {"valid": False, "reason": "empty_weights_cannot_anchor"}

    required = {
        "r_hex",
        "salt",
        "commit_hash",
        "commit_event",
        "reveal_event",
        "storage_readback",
        "version_key",
        "signer",
        "network",
        "netuid",
    }
    if type(anchor) is not dict or not required <= set(anchor.keys()):
        return {"valid": False, "reason": "incomplete_anchor_record"}

    if anchor["network"] != expected_network or anchor["netuid"] != expected_netuid:
        return {"valid": False, "reason": "network_or_netuid_mismatch"}
    if anchor["signer"] != expected_signer:
        return {"valid": False, "reason": "signer_mismatch"}

    try:
        expected_salt = anchor_salt(root_e, anchor["r_hex"])
    except ValueError as exc:
        return {"valid": False, "reason": f"invalid_salt_input:{exc}"}
    if anchor["salt"] != expected_salt:
        return {"valid": False, "reason": "salt_mismatch"}

    ce = anchor["commit_event"]
    re_ev = anchor["reveal_event"]
    if not (isinstance(ce, dict) and isinstance(re_ev, dict)):
        return {"valid": False, "reason": "malformed_events"}
    if ce.get("success") is not True or re_ev.get("success") is not True:
        return {"valid": False, "reason": "unsuccessful_chain_event"}
    if ce.get("commit_hash") != anchor["commit_hash"] or re_ev.get("commit_hash") != anchor["commit_hash"]:
        return {"valid": False, "reason": "event_commit_hash_mismatch"}
    if not (HASH0X_RE.fullmatch(str(ce.get("block_hash", ""))) and HASH0X_RE.fullmatch(str(re_ev.get("block_hash", "")))):
        return {"valid": False, "reason": "invalid_event_block_hash"}
    if (
        type(ce.get("block_number")) is not int
        or type(re_ev.get("block_number")) is not int
        or re_ev["block_number"] <= ce["block_number"]
    ):
        return {"valid": False, "reason": "reveal_not_after_commit"}

    expected_commit = commitment_fn(
        network=anchor["network"],
        netuid=anchor["netuid"],
        signer=anchor["signer"],
        uids=q["uids"],
        weights=q["weights"],
        version_key=anchor["version_key"],
        salt=expected_salt,
    )
    if expected_commit != anchor["commit_hash"]:
        return {"valid": False, "reason": "commitment_recompute_mismatch"}

    expected_pairs = [[u, w] for u, w in zip(q["uids"], q["weights"])]
    readback = anchor["storage_readback"]
    if not isinstance(readback, dict) or readback.get("block_hash") != re_ev["block_hash"]:
        return {"valid": False, "reason": "storage_block_hash_mismatch"}
    if readback.get("weights") != expected_pairs:
        return {"valid": False, "reason": "storage_weights_mismatch"}

    if callable(chain_verifier):
        cv = chain_verifier(anchor)
        if not (isinstance(cv, dict) and cv.get("valid") is True):
            reason = cv.get("reason", "chain_verifier_rejected") if isinstance(cv, dict) else "chain_verifier_rejected"
            return {"valid": False, "reason": reason}

    return {
        "valid": True,
        "commit_hash": expected_commit,
        "commit_block": ce["block_number"],
        "reveal_block": re_ev["block_number"],
    }
