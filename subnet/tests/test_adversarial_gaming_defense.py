"""Offline regression cases for the existing verifier and settlement contract."""
from copy import deepcopy
from itertools import permutations
import json
from math import fsum, nextafter
from pathlib import Path

import pytest

from packtensor.incentive import Epoch, commitment, yuma
from packtensor.verifier import HAZMAT_POLICY, verify

EXPORTS = Path(__file__).resolve().parents[1] / "exports"
VECTORS = {v["name"]: v for v in json.loads((EXPORTS / "verifier_vectors.json").read_bytes())["cases"]}


def settle(m, layouts, seals=None):
    inbox = Epoch(m, allow_empty_reference=True)
    for uid, layout in layouts.items():
        seal = (seals or {}).get(uid, commitment(m, uid, layout, "test"))
        inbox.commit(uid, seal)
    inbox.close()
    for uid in reversed(layouts):
        inbox.reveal(uid, layouts[uid], "test")
    return inbox.settle()


def rejected(m, layout, reason):
    # Direct physics and actual settlement must agree, even in reverse input order.
    result = verify(m, layout)
    assert result == verify(m, layout)
    assert not result["valid"] and result["score"] == 0.0
    assert result["violation_type"] == reason
    for row in settle(m, {"forward": layout, "reverse": layout[::-1]}).values():
        assert not row["valid"] and row["score"] == 0.0
        assert row["violation_type"] == reason
    return result


@pytest.mark.parametrize("x", [50.0, 49.5, nextafter(50.0, 0), nextafter(50.0, 51), 49])
def test_integer_mm_contact_boundary(x):
    v = VECTORS["touch"]
    m, layout = v["manifest"], deepcopy(v["layout"])
    assert verify(m, layout)["valid"]
    layout[1]["pos"][0] = x
    r = rejected(m, layout, "overlap" if type(x) is int else "bounds")
    if type(x) is int:
        assert r["overlap_cm3"] == 0.1


@pytest.mark.parametrize("delta", [4, 8])
@pytest.mark.parametrize("count", [1, 2, 4, 8])
@pytest.mark.parametrize("reverse", [False, True])
def test_interchangeable_ids_jitter_and_receipt_order(delta, count, reverse):
    # Six identical cartons, two distinct orientation multisets, same complete load.
    boxes = [dict(id=str(i), size=[1000, 1200, 500], kg=10, item_class="carton",
                  max_load_kg=0, rotations=2) for i in range(6)]
    m = dict(container=[4600, 2000, 500], boxes=boxes, seed="symmetric-cartons")

    def position(i, x, y, turn=True):
        return dict(id=str(i), pos=[x, y, 0], size=[1200, 1000, 500] if turn else boxes[i]["size"])

    other = [position(i, 100+1200*(i//2), 1000*(i%2)) for i in range(4)]
    other += [position(4, 2500, 400, False), position(5, 3500, 400, False)]
    layouts = {"other": other}
    for member in range(count):
        # Unequal wall spacings distinguish relative movements from mirror replays.
        signs = [-1, 1, *[1 if member & bit else -1 for bit in (1, 2, 4)], 1]
        layouts[member] = [
            position((i + member) % 6, (400, 1650, 3000)[i//2] + sign*delta, (i%2)*1000)
            for i, sign in enumerate(signs)]
    if reverse:
        layouts = dict(reversed(layouts.items()))
    # Identical geometry with an ID permutation must never claim an extra share.
    layouts["clone"] = [dict(p, id=str(5-i)) for i, p in enumerate(layouts[0])][::-1]
    result = settle(m, layouts)
    clone = result["clone"]
    assert not clone["valid"] and clone["violation_type"] == "clone_replay"
    assert clone["score"] == 0.0 and clone["first_uid"] == 0
    assert all(r["valid"] and not r["stranded"] and r["score"] > 0
               for uid, r in result.items() if uid != "clone")
    shares = dict(zip(layouts, yuma([[result[k]["score"] for k in layouts]], [1])))
    assert shares["other"] == fsum(shares[i] for i in range(count)) == 0.5
    assert all(shares[i] == 0.5 / count for i in range(count))


def test_legal_gross_weight_does_not_override_axle_moment():
    v = VECTORS["axle_overload"]
    control = VECTORS["axle_balanced"]
    ok = verify(control["manifest"], control["layout"])
    assert ok["valid"] and ok["payload_kg"] == 20000
    r = rejected(v["manifest"], v["layout"], "axle_overload")
    ax = r["vehicle_dynamics"]["axles"]
    assert ax["gvw_kg"] == ok["vehicle_dynamics"]["axles"]["gvw_kg"] < 36287
    assert ax["violations"] == ["drive_tandem_kg"] and ax["drive_tandem_kg"] > 15422
    assert not r["axle_weights_verified"]


def test_five_axle_bridge_group_independent_of_gross_and_tandem_checks():
    """Local 23 CFR 658.17 / 23 USC 127 screening model, including inner groups."""
    control = VECTORS["bridge_inner_2500"]
    assert verify(control["manifest"], control["layout"])["valid"]
    v = VECTORS["bridge_inner_2540"]
    d = rejected(v["manifest"], v["layout"], "bridge_overload")["vehicle_dynamics"]
    ax, groups = d["axles"], d["bridge"]["groups"]
    assert ax["passed"] and ax["gvw_kg"] < 36287 and len(groups) == 10
    assert {k for k, g in groups.items() if not g["pass"]} == {"2-5"}
    inner = groups["2-5"]
    assert inner["N"] == 4 and inner["bridge_limit_lb"] == 66000
    assert inner["actual_kg"] == pytest.approx(ax["drive_tandem_kg"] + ax["trailer_tandem_kg"])
    assert inner["actual_kg"] > 66000 * 0.45359237


@pytest.mark.parametrize("limit", [0, 4])
def test_three_level_force_survives_input_permutations(limit):
    # A zero-rated support fails even direct loading. At 4 kg only the sum fails.
    boxes = [dict(id=str(i), kg=kg, max_load_kg=cap, size=[100, 100, 50],
                  rotations=2, item_class="carton")
             for i, (kg, cap) in enumerate(((8, limit), (3, 2), (2, 0)))]
    m = dict(boxes=boxes, container=[100, 100, 150], seed="three-tier")
    layout = [dict(id=b["id"], size=b["size"], pos=[0, 0, 50*i]) for i, b in enumerate(boxes)]
    assert verify(m, layout[:2])["valid"] == (limit == 4)
    assert verify(m, [dict(p, pos=[0, 0, 50*i]) for i, p in enumerate(layout[1:])])["valid"]
    for order in permutations(layout):
        r = rejected(m, list(order), "crush_fragile")
        assert r["offending_box_ids"] == ["0"]
        assert r["load_kg"] == 5 and r["max_load_kg"] == limit
        assert r["crush_ratio"] == (1.25 if limit else None)


def test_reefer_plenum_one_mm_over_local_load_line():
    control = VECTORS["reefer_at_line"]
    assert verify(control["manifest"], control["layout"])["valid"]
    v = VECTORS["reefer_airflow"]
    r = rejected(v["manifest"], v["layout"], "reefer_airflow")
    assert (r["top_mm"], r["limit_mm"]) == (2421, 2420)


@pytest.mark.parametrize("case,obstruction", [("lifo_blocked", "rear"), ("lifo_buried", "above")])
def test_multistop_unloading_order(case, obstruction):
    control = VECTORS["lifo_valid"]
    assert verify(control["manifest"], control["layout"])["valid"]
    v = VECTORS[case]
    assert rejected(v["manifest"], v["layout"], "lifo_blocked")["obstruction"] == obstruction


def test_federal_annotation_does_not_relax_3pl_screening():
    v = VECTORS["hazmat_X"]
    m, layout = v["manifest"], v["layout"]
    assert [b["hazmat_class"] for b in m["boxes"]] == ["3", "5.1"]
    assert layout[1]["pos"][0] - sum((layout[0]["pos"][0], layout[0]["size"][0])) == 1000
    assert verify(dict(m, boxes=[dict(b, hazmat_class="NONE") for b in m["boxes"]]), layout)["valid"]
    r = rejected(m, layout, "hazmat_segregation_prohibited")
    assert "177.848" in HAZMAT_POLICY["federal_reference"]
    assert (r["policy"], r["federal_symbol"], r["project_symbol"]) == ("PackTensor 3PL", "O", "X")


def test_changed_commitment_does_not_reserve_the_original_layout():
    epoch = json.loads((EXPORTS / "epochs.json").read_bytes())["epochs"][0]
    m, layout = epoch["manifest"], epoch["miners"]["C"]["layout"]
    seal = commitment(m, "changed", layout, "test")
    altered = format(int(seal, 16) ^ 1, "064x")
    rows = settle(m, dict(changed=layout, original=layout, duplicate=layout), {"changed": altered})
    assert rows["original"]["valid"] and rows["original"]["score"] > 0
    for uid, reason in (("changed", "commit_mismatch"), ("duplicate", "clone_replay")):
        assert not rows[uid]["valid"] and rows[uid]["score"] == 0.0
        assert rows[uid]["violation_type"] == reason
    assert rows["duplicate"]["first_uid"] == "original"
