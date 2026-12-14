"""Read-only test.finney bridge and deliberately unsigned transaction plans."""
import argparse
import json
from http.client import HTTPException
import re
from urllib.request import Request, build_opener, HTTPRedirectHandler
from hashlib import sha256

RPC = "https://test.finney.opentensor.ai"
OFFLINE = "0x" + sha256(b"PackTensor offline reference v1").hexdigest()


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def finalized(offline=False):
    result = dict(source="offline", block_hash=None, seed_hash=OFFLINE, endpoint=RPC)
    if offline:
        return result
    packet = dict(jsonrpc="2.0", id=1, method="chain_getFinalizedHead", params=[])
    request = Request(RPC, json.dumps(packet).encode(), {"Content-Type":"application/json"})
    try:
        with build_opener(NoRedirect()).open(request, timeout=8) as response:
            payload = json.loads(response.read(4096))
        if (not isinstance(payload, dict) or payload.get("id") != 1 or
                payload.get("jsonrpc") != "2.0" or "error" in payload or
                not re.fullmatch(r"0x[0-9a-f]{64}", str(payload.get("result")))):
            raise ValueError("Invalid RPC result")
        result.update(source="test.finney", block_hash=payload["result"], seed_hash=payload["result"])
    except (ValueError, OSError, HTTPException) as exc:
        result["error"] = type(exc).__name__
    return result


def main():
    parser = argparse.ArgumentParser(description="Read-only testnet planner")
    parser.add_argument("action", choices=["head","register-subnet","register","set-weights"])
    parser.add_argument("--netuid",type=int)
    parser.add_argument("--weights",help="JSON object mapping miner UIDs to utility")
    parser.add_argument("--version-key",type=int,default=0)
    parser.add_argument("--schedule",help="Optional JSON epoch schedule for local drand encryption")
    parser.add_argument("--public-id",help="32-byte public hotkey hex only")
    args = parser.parse_args()
    if args.action == "head":
        print(json.dumps(finalized()))
        return
    if args.action != "register-subnet" and (args.netuid is None or not 1 <= args.netuid <= 65535):
        parser.error("A non-root testnet netuid is required")
    plan = dict(network="test", endpoint=RPC, action=args.action, netuid=args.netuid,
                signed=False, broadcast=False)
    if args.action == "set-weights":
        from .incentive import weights_v4
        if not args.weights:
            parser.error("Supply --weights")
        votes = json.loads(args.weights)
        plan.update(weights_v4(list(map(int,votes)), list(votes.values()), args.version_key,
                               json.loads(args.schedule) if args.schedule else None,
                               bytes.fromhex(args.public_id) if args.public_id else None))
        plan["call"] = "commit_timelocked_weights" if plan["encrypted"] else None
    else:
        plan.update(call="register_network" if args.action == "register-subnet" else "burned_register",
                    required=["testnet owner", "public hotkey", "runtime metadata and fee review"])
    print(json.dumps(plan, indent=2))


if __name__ == "__main__":
    main()
