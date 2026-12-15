"""Independent reproduction of the nine-wall Stage 6 counterexample."""
from itertools import combinations_with_replacement, islice
import json
from math import fsum
from pathlib import Path

import pytest

from packtensor.incentive import Epoch, commitment, yuma


@pytest.mark.parametrize("scenario", range(3))
@pytest.mark.parametrize("delta", [4, 8])
@pytest.mark.parametrize("reverse", [False, True])
def test_two_sided_wall_splits(scenario, delta, reverse):
    data = json.loads((Path(__file__).parents[1]/"exports"/"epochs.json").read_bytes())
    epoch = data["epochs"][scenario]
    m = epoch["manifest"]
    c = epoch["miners"]["C"]["layout"]
    walls = sorted({p["pos"][0] for p in c})
    assert len(walls) == 9
    first = [tuple(-delta if j < q else delta for j in range(9)) for q in range(1, 6)]
    remaining = (v for v in combinations_with_replacement(range(-delta, delta+1), 9)
                 if v[0] == -delta and v[-1] > -delta and v not in first)
    shifts = first + list(islice(remaining, 95))
    assert len(set(shifts)) == 100
    layouts = {"B": epoch["miners"]["B"]["layout"]}
    for uid, vector in enumerate(shifts):
        layouts[uid] = [dict(p, pos=[x+vector[walls.index(x)], y, z])
                        for p in c for x,y,z in [p["pos"]]]

    for n in (1, 5, 100):
        ids = ["B", *range(n)]
        if reverse:
            ids.reverse()
        inbox = Epoch(m)
        for uid in ids:
            inbox.commit(uid, commitment(m, uid, layouts[uid], str(uid)))
        inbox.close()
        for uid in reversed(ids):
            inbox.reveal(uid, layouts[uid], str(uid))
        results = inbox.settle()
        assert len(results) == n+1
        assert all(r["valid"] and not r["stranded"] and r["score"] > 0 for r in results.values())
        assert len({r["volume_mm3"] for r in results.values()}) == 1
        ranks = yuma([[results[i]["score"] for i in ids]], [1])
        collective = fsum(rank for uid,rank in zip(ids,ranks) if uid != "B")
        assert collective == pytest.approx(.5, abs=1e-12)
        assert ranks[ids.index("B")] == pytest.approx(.5, abs=1e-12)
        assert all(rank == pytest.approx(.5/n, abs=1e-12)
                   for uid,rank in zip(ids,ranks) if uid != "B")
    proof = data["sybil_invariance"][scenario]
    assert proof["passed"] and proof["wall_count"] == 9
    assert proof["normalized_cluster_rewards"] == pytest.approx([.5]*3, abs=1e-12)
