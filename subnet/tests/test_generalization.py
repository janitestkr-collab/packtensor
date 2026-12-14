import json
from pathlib import Path
from statistics import mean

from packtensor.manifest import held_out
from packtensor.solvers import RotatingFFD, MinerC_WallBeamLNS
from packtensor.vectors import cases
from packtensor.verifier import verify


def test_shared_vectors():
    vectors = json.loads((Path(__file__).parents[1]/"exports/verifier_vectors.json").read_text())
    assert vectors["cases"] == list(cases())
    by_name = {v["name"]:v["expected"] for v in vectors["cases"]}
    assert by_name["sub_micro_kg_over_zero"]["violation_type"] == "crush_fragile"
    assert by_name["support_75pct"]["valid"] and not by_name["support_74pct"]["valid"]
    assert by_name["cumulative_payload"]["load_kg"]["a"] == 5


def comparison():
    rows = []
    for i in range(12):
        m = held_out(i)
        assert len({tuple(b["size"][:2]) for b in m["boxes"]}) == len(m["boxes"])
        pair = []
        for solver in (RotatingFFD(), MinerC_WallBeamLNS()):
            verdict = verify(m, solver.solve(m))
            pair.append(verdict.get("utilization",0))
        rows.append(pair)
    return (tuple(round(100*mean(col), 4) for col in zip(*rows)),
            tuple(col.count(0) for col in zip(*rows)),
            (sum(c>a for a,c in rows),sum(c==a for a,c in rows),sum(c<a for a,c in rows)))


def test_irregular_rotating_baseline():
    metrics = comparison()
    print("mean fill %, invalid, C wins/ties/losses", metrics)
    assert metrics == ((57.6102,60.2835), (0,0), (10,0,2))
