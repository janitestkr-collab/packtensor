"""Single-writer HTTP miner. A reveal consumes an opening exactly once."""
import argparse
import os
import secrets
import time

from substrateinterface import Keypair
from .incentive import commitment, digest
from .protocol import HEX, TTL, authenticate, hotkey, public, serve, sign, validate
from .solvers import MinerA_FFD, MinerB_ExtremePointsSA, MinerC_WallBeamLNS

SOLVERS = {"baseline": MinerA_FFD, "sa_ep": MinerB_ExtremePointsSA,
           "beam_lns": MinerC_WallBeamLNS, "cheater": MinerA_FFD}


class Miner:
    def __init__(self, key, validator, role, *, solver=None):
        self.key, self.validator = key, validator
        self.health = dict(role=role, address=key.ss58_address)
        self.role = role
        self.solver = solver
        self.seen = {}
        self.pending = {}

    def post(self, path, packet):
        if path not in ("/v1/commit", "/v1/reveal"):
            return 404, {"error":"unknown path"}
        phase = path.split("/")[-1]
        req = authenticate(self.validator, phase, packet)
        now = time.time()
        fields = {"uid","address","timestamp","challenge","nonce"}
        if phase == "commit":
            fields.add("manifest")
        if (req.keys() != fields or type(req["timestamp"]) is not int
                or type(req["uid"]) is not int or not 0 < req["uid"] <= 65535
                or not HEX.fullmatch(req["nonce"]) or not HEX.fullmatch(req["challenge"])):
            raise ValueError()
        nonce, cid, uid = req["nonce"], req["challenge"], req["uid"]
        if (not -3 <= now - req["timestamp"] < TTL or req["address"] != self.key.ss58_address):
            raise PermissionError()
        self.seen = {k:v for k,v in self.seen.items() if v > now}
        self.pending = {k:v for k,v in self.pending.items() if v[0] > now}
        if nonce in self.seen or len(self.seen) >= 4096:
            raise PermissionError()
        self.seen[nonce] = req["timestamp"] + TTL
        if phase == "commit":
            m = req["manifest"]
            validate(m)
            if digest("challenge", m, nonce) != cid or cid in self.pending:
                raise ValueError()
            layout = (self.solver or SOLVERS[self.role]().solve)(m)
            if self.role == "cheater" and layout:
                layout[0]["pos"][0] = m["container"][0]
            opening = dict(layout=layout, nonce=secrets.token_hex(32))
            self.pending[cid] = (req["timestamp"] + TTL, uid, opening)
            result = dict(commit=commitment(m, uid, **opening))
        else:
            if cid not in self.pending or self.pending[cid][1] != uid:
                raise PermissionError()
            _, _, result = self.pending.pop(cid)
        reply = dict(uid=uid, challenge=cid, request_nonce=nonce, pid=os.getpid(), **result)
        return 200, sign(self.key, phase + "-reply", reply)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--role", choices=SOLVERS, required=True)
    p.add_argument("--port", type=int, required=True)
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--hotkey", choices=["miner1","miner2","miner3","ephemeral"], required=True)
    p.add_argument("--validator", help="Pinned validator SS58 for isolated processes")
    args = p.parse_args()
    key = (Keypair.create_from_seed(secrets.token_bytes(32)) if args.hotkey == "ephemeral"
           else hotkey(args.hotkey))
    serve(Miner(key, args.validator or public()["validator"], args.role), args.port, args.host)


if __name__ == "__main__":
    main()
