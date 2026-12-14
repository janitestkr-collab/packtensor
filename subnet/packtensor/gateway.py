"""Loopback 3PL API. Each truck must pass independent verification."""
import argparse
import asyncio
from time import perf_counter_ns

from .incentive import canonical, digest
from .protocol import hotkey, serve, validate
from .validator_node import Validator, arguments, peers
from .verifier import verify


class Gateway:
    def __init__(self, validator):
        self.validator = validator
        self.health = {"service":"pack"}

    async def pack(self, manifest):
        remaining = manifest
        trucks = []
        while remaining["boxes"]:
            row = await self.validator.run(remaining)
            choices = [(r["volume_mm3"], -int(uid), r) for uid,r in row["miners"].items()
                       if r["valid"]]
            if not choices:
                return 422, {"error":"no verified load for remaining inventory"}
            _, neg_uid, winner = max(choices)
            layout = winner["reveal"]["data"]["layout"]
            start = perf_counter_ns()
            verified = verify(remaining, layout)
            if not verified["valid"] or canonical(remaining, layout) != winner["layout_hash"]:
                return 422, {"error":"verification failed"}
            trucks.append(dict(layout=layout, winning_uid=-neg_uid,
                               canonical_sha256=winner["layout_hash"],
                               verify_ms=(perf_counter_ns()-start)/1e6,
                               fill_pct=100*verified["utilization"]))
            left = set(verified["stranded"])
            boxes = [b for b in remaining["boxes"] if b["id"] in left]
            remaining = dict(remaining, boxes=boxes, seed=digest("residual", boxes))
        if len(trucks) == 1:
            return 200, dict(trucks_required=1, **trucks[0])
        return 200, dict(trucks_required=len(trucks),
                         fill_pct=sum(t["fill_pct"] for t in trucks)/len(trucks),
                         verify_ms=sum(t["verify_ms"] for t in trucks),
                         winning_uid=[t["winning_uid"] for t in trucks],
                         canonical_sha256=digest("fleet", [t["canonical_sha256"] for t in trucks]),
                         layout=[t["layout"] for t in trucks])

    def post(self, path, data):
        if path != "/v1/pack":
            return 404, {"error":"unknown path"}
        manifest = dict(data, seed=digest("3pl", data["container"], data["boxes"]))
        validate(manifest)
        return asyncio.run(self.pack(manifest))


def main():
    p = argparse.ArgumentParser()
    arguments(p)
    p.add_argument("--port", type=int, default=8090)
    args = p.parse_args()
    serve(Gateway(Validator(hotkey("validator"), peers(args.peer), args.timeout)), args.port)


if __name__ == "__main__":
    main()
