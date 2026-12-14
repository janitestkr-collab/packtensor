"""Single-sheet rectangular nesting with zero kerf and in-plane rotation."""
from hashlib import sha256
import json
from math import prod

from .solvers import MinerA_FFD, MinerB_ExtremePointsSA, MinerC_WallBeamLNS
from .verifier import verify


def sheet_manifest(length, width, cuts):
    """Represent planar area as volume at unit thickness. Mass equals area."""
    boxes = []
    for index, (a,b) in enumerate(cuts):
        boxes.append(dict(id=str(index),size=[a,b,1],rotations=2,kg=a*b,
                          max_load_kg=0,item_class="sheet"))
    seed = sha256(json.dumps([length,width,boxes],sort_keys=True).encode()).hexdigest()
    return dict(name="Sheet",container=[length,width,1],boxes=boxes,seed=seed,
                max_payload_kg=length*width)


def nest(m):
    if m["container"][2] != 1:
        raise ValueError("Expected a unit-thickness sheet")
    best = None
    for solver in (MinerA_FFD(),MinerB_ExtremePointsSA(),MinerC_WallBeamLNS()):
        layout = solver.solve(m)
        # Retain the conservative center constraint for shared verification.
        report = verify(m,layout)
        if report["valid"] and (best is None or report["score"] > best["score"]):
            best = dict(**report,layout=layout,waste_mm2=prod(m["container"])-report["volume_mm3"])
    return best
