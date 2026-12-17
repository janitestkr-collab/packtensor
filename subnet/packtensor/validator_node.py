"""Two time-bounded HTTP rounds, signed receipts and deterministic settlement."""
import argparse
import asyncio
import json
import math
import secrets
import time
from dataclasses import dataclass
from pathlib import Path

from substrateinterface import Keypair
from .incentive import Epoch, digest, yuma
from .manifest import generate, held_out, SCENARIOS
from .protocol import (HEX, LIMIT, ROOT, authenticate, decode, encode, hotkey,
                       public, sign, validate)
from .testnet import finalized


@dataclass(frozen=True)
class Peer:
    uid: int
    address: str
    host: str
    port: int


def peers(specs):
    # Endpoint configuration is operator-owned, never obtained from cargo.
    result = []
    for spec in specs:
        uid, name, host, port = spec.split(":")
        address = public()[name] if name in ("miner1","miner2","miner3") else name
        Keypair(ss58_address=address, ss58_format=42)
        if not 0 < int(uid) <= 65535 or not 0 < int(port) <= 65535 or not host:
            raise ValueError("invalid peer")
        result.append(Peer(int(uid), address, host, int(port)))
    return result


def manifest(head, salt, index):
    if not HEX.fullmatch(salt) or not head.startswith("0x") or not HEX.fullmatch(head[2:]):
        raise ValueError("invalid entropy")
    mixed = digest("freight-v1", head, salt, index)
    if index % 2:
        m = held_out(mixed)
        m.update(epoch=index, block_hash=head)
        return m
    return generate("0x" + mixed, index // 2 % len(SCENARIOS), index)


async def exchange(peer, phase, packet):
    reader, writer = await asyncio.open_connection(peer.host, peer.port)
    try:
        body = encode(packet)
        headers = (f"POST /v1/{phase} HTTP/1.0\r\nHost: {peer.host}\r\n"
                   f"Content-Type: application/json\r\nContent-Length: {len(body)}\r\n\r\n")
        writer.write(headers.encode("ascii") + body)
        await writer.drain()
        header = await reader.readuntil(b"\r\n\r\n")
        lines = header.split(b"\r\n")
        if lines[0].split()[1] != b"200":
            raise ValueError("peer rejected request")
        sizes = [int(line.partition(b":")[2]) for line in lines
                 if line.lower().startswith(b"content-length:")]
        if len(sizes) != 1 or not 0 < sizes[0] <= LIMIT:
            raise ValueError("invalid length")
        return decode(await reader.readexactly(sizes[0]))
    finally:
        writer.close()


def check_reply(peer, phase, packet, cid, nonce):
    reply = authenticate(peer.address, phase + "-reply", packet)
    fields = {"uid","challenge","request_nonce","pid"}
    fields.update(["commit"] if phase == "commit" else ["layout","nonce"])
    if (reply.keys() != fields or type(reply["pid"]) is not int or reply["pid"] <= 0
            or type(reply["uid"]) is not int or reply["uid"] != peer.uid
            or reply["challenge"] != cid or reply["request_nonce"] != nonce
            or not HEX.fullmatch(reply["commit" if phase == "commit" else "nonce"])):
        raise ValueError("wrong response")
    return reply


def settle(row):
    """Recheck the transcript without trusting claimed scores or weights."""
    m, nonce = row["manifest"], row["nonce"]
    validate(m)
    cid = digest("challenge", m, nonce)
    inbox = Epoch(m, allow_empty_reference=True)
    miners = row["miners"]
    for uid in row["commit_order"]:
        r = miners[str(uid)]
        peer = Peer(uid, r["address"], "", 0)
        seal = check_reply(peer, "commit", r["commit"], cid, nonce)
        inbox.commit(uid, seal["commit"])
    inbox.close()
    for uid in inbox.seals:
        r = miners[str(uid)]
        if "reveal" in r:
            if r["reveal"] is None:
                if r.get("reveal_status") == "missing" and isinstance(r.get("error"), str) and r["error"]:
                    continue
                raise ValueError("malformed reveal envelope")
            peer = Peer(uid, r["address"], "", 0)
            opening = check_reply(peer, "reveal", r["reveal"], cid, r["reveal_nonce"])
            inbox.reveal(uid, opening["layout"], opening["nonce"])
    return inbox.settle()


class Validator:
    def __init__(self, key, nodes, timeout=8, *, transport=None, record_transcript=False):
        if (not 1 <= len(nodes) <= 64 or len({p.uid for p in nodes}) != len(nodes)
                or len({p.address for p in nodes} | {key.ss58_address}) != len(nodes)+1
                or not math.isfinite(timeout) or not 0 < timeout <= 25):
            raise ValueError("invalid roster or phase timeout")
        self.key, self.nodes, self.timeout = key, nodes, timeout
        self.transport = transport or exchange
        self.record_transcript = bool(record_transcript)

    async def run(self, m):
        validate(m)
        nonce = secrets.token_hex(32)
        cid = digest("challenge", m, nonce)
        miners = {str(p.uid):dict(address=p.address) for p in self.nodes}
        order = []
        row = dict(manifest=m, nonce=nonce, challenge=cid, miners=miners, commit_order=order,
                   started_at=int(time.time()), phase_timeout_s=self.timeout)
        transcript_packets = {} if self.record_transcript else None

        async def round_trip(phase, peer, start):
            record = miners[str(peer.uid)]
            token = nonce if phase == "commit" else secrets.token_hex(32)
            request = dict(uid=peer.uid, address=peer.address, timestamp=int(time.time()),
                           nonce=token, challenge=cid)
            if phase == "commit":
                request["manifest"] = m
            else:
                record["reveal_nonce"] = token
            try:
                packet = sign(self.key, phase, request)
                if transcript_packets is not None:
                    transcript_packets.setdefault(str(peer.uid), {})[phase + "_request"] = packet
                response = await self.transport(peer, phase, packet)
                check_reply(peer, phase, response, cid, token)
                if time.perf_counter() - start >= self.timeout:
                    raise TimeoutError()
                record[phase] = response
                if phase == "commit":
                    order.append(peer.uid)
            except (TimeoutError, asyncio.CancelledError):
                record["error"] = phase + "_timeout"
            except PermissionError:
                record["error"] = phase + "_signature"
            except (OSError, ValueError, KeyError, IndexError, TypeError, RecursionError,
                    asyncio.IncompleteReadError, asyncio.LimitOverrunError):
                record["error"] = phase + "_invalid"
            finally:
                record[phase + "_ms"] = round((time.perf_counter()-start)*1000, 3)

        async def phase(name, nodes):
            if not nodes:
                return
            start = time.perf_counter()
            tasks = [asyncio.create_task(round_trip(name, p, start)) for p in nodes]
            _, pending = await asyncio.wait(tasks, timeout=self.timeout)
            for task in pending:
                task.cancel()
            await asyncio.gather(*tasks)

        await phase("commit", self.nodes)
        row["closed_at_ns"] = time.time_ns()
        pre_close_seals = (
            {str(uid): miners[str(uid)]["commit"]["data"]["commit"] for uid in order}
            if self.record_transcript else None
        )
        await phase("reveal", [p for p in self.nodes if p.uid in order])
        results = settle(row)
        scores = []
        for p in self.nodes:
            r = miners[str(p.uid)]
            verdict = results.get(p.uid, {})
            r["valid"] = verdict.get("valid", False)
            if not r["valid"]:
                r.setdefault("error", verdict.get("violation_type", "no_commit"))
            for field in ("layout_hash","verify_ms","volume_mm3","stranded","utilization"):
                if field in verdict:
                    r[field] = verdict[field]
            r["score"] = verdict.get("score", 0.)
            scores.append(r["score"])
        row["weights"] = dict(zip(miners, yuma([scores], [1])))
        row["abstained"] = not any(scores)
        if self.record_transcript:
            row["transcript"] = {
                "validator_address": self.key.ss58_address,
                "roster_snapshot": [
                    {"uid": p.uid, "address": p.address} for p in self.nodes
                ],
                "commit_order": list(order),
                "pre_close_seals": pre_close_seals,
                "requests": transcript_packets,
                "status_by_uid": {
                    str(p.uid): {
                        "valid": miners[str(p.uid)]["valid"],
                        "error": miners[str(p.uid)].get("error"),
                    }
                    for p in self.nodes
                },
            }
        return row


def arguments(p):
    p.add_argument("--peer", action="append", required=True, metavar="UID:HOTKEY_OR_SS58:HOST:PORT")
    p.add_argument("--timeout", type=float, default=8, help="seconds per phase")


def main(argv=None):
    p = argparse.ArgumentParser()
    arguments(p)
    p.add_argument("--epochs", type=int, default=5, help="0 runs continuously")
    p.add_argument("--output", type=Path, default=ROOT/"exports/live_runtime_proof.json")
    p.add_argument("--offline", action="store_true", help="explicit offline seed for testing")
    args = p.parse_args(argv)
    if args.epochs < 0:
        p.error("invalid epoch count")
    validator = Validator(hotkey("validator"), peers(args.peer), args.timeout)
    proof = dict(validator=validator.key.ss58_address, epochs=[], broadcast=False, chain_signed=False)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    i = 0
    while not args.epochs or i < args.epochs:
        chain = finalized(args.offline)
        if not args.offline and chain["source"] != "test.finney":
            raise RuntimeError("finalized head unavailable")
        salt = secrets.token_hex(32)
        row = asyncio.run(validator.run(manifest(chain["seed_hash"], salt, i)))
        row.update(source=chain["source"], head=chain["seed_hash"], salt=salt, epoch=i)
        proof["epochs"].append(sign(validator.key, "receipt", row))
        if not args.epochs:
            proof["epochs"] = proof["epochs"][-100:]
        tmp = args.output.with_suffix(".json.tmp")
        tmp.write_bytes(encode(proof))
        tmp.replace(args.output)
        print(json.dumps(dict(epoch=i, weights=row["weights"])), flush=True)
        i += 1


if __name__ == "__main__":
    main()
