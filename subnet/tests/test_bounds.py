"""Unit tests for Section 3B exact integer dual-grid lower-bound certificates."""
from __future__ import annotations

from copy import deepcopy
import json
from pathlib import Path

import pytest

from packtensor.bounds import (
    ceil_div,
    compute_lower_bound,
    effective_container,
    grid_plane_hits,
    optimality_status,
    synthetic_grid_beats_volume_manifest,
    synthetic_six_box_manifest,
    synthetic_six_box_proposals,
    synthetic_touching_500_manifest,
    verify_bound_witness,
)
from packtensor.manifest import held_out
from packtensor.portfolio import settle_portfolio
from packtensor.solvers import MinerC_WallBeamLNS
from packtensor.verifier import verify

EXPORTS = Path(__file__).resolve().parents[1] / "exports"


def test_integer_boundary_plus_minus_1mm():
    # k=1 plane at L/2=500: d=500 -> 0 hits (contact only), d=501 -> 1 hit.
    assert grid_plane_hits(500, 1000, 1) == 0
    assert grid_plane_hits(501, 1000, 1) == 1
    assert grid_plane_hits(499, 1000, 1) == 0

    # k=2 planes at 1000/3 and 2000/3: d=333 -> 0 hits, d=334 -> 1 hit; d=666 -> 1, d=667 -> 2.
    assert grid_plane_hits(333, 1000, 2) == 0
    assert grid_plane_hits(334, 1000, 2) == 1
    assert grid_plane_hits(666, 1000, 2) == 1
    assert grid_plane_hits(667, 1000, 2) == 2

    # k=3 planes at 250, 500, 750: d=250 -> 0, d=251 -> 1.
    assert grid_plane_hits(250, 1000, 3) == 0
    assert grid_plane_hits(251, 1000, 3) == 1

    # Container fit boundary +/-1mm
    m_fit = {
        "container": [1000, 1000, 1000],
        "boxes": [
            {"id": "B1", "size": [1000, 1000, 1000], "kg": 100, "rotations": 2, "max_load_kg": 0, "item_class": "c"}
        ],
        "seed": "fit-1000",
    }
    b_fit = compute_lower_bound(m_fit)
    assert b_fit["feasible"] is True and b_fit["lb"] == 1
    assert verify_bound_witness(m_fit, b_fit)["valid"]

    m_over = deepcopy(m_fit)
    m_over["boxes"][0]["size"] = [1001, 1000, 1000]
    b_over = compute_lower_bound(m_over)
    assert b_over["feasible"] is False and b_over["infeasible_box_ids"] == ["B1"] and b_over["lb"] is None
    assert verify_bound_witness(m_over, b_over)["valid"]


def test_510_grid_beats_volume_and_500_touching_control():
    m510 = synthetic_grid_beats_volume_manifest()
    b510 = compute_lower_bound(m510)
    assert b510["feasible"] is True
    assert b510["volume_bound"]["lb"] == 1
    assert b510["grid_bound"]["lb"] == 2
    assert b510["grid_bound"]["k"] == [1, 1, 1]
    assert b510["grid_bound"]["num"] == 2 and b510["grid_bound"]["den"] == 1
    assert b510["lb"] == 2
    assert "grid" in b510["sources"] and "volume" not in b510["sources"]
    assert verify_bound_witness(m510, b510)["valid"]

    # Two 500^3 cubes in 1000^3 only touch on the center plane -> cannot claim LB=2.
    m500 = synthetic_touching_500_manifest()
    b500 = compute_lower_bound(m500)
    assert b500["feasible"] is True
    assert b500["volume_bound"]["lb"] == 1
    assert b500["grid_bound"]["lb"] <= 1
    assert b500["lb"] == 1
    assert verify_bound_witness(m500, b500)["valid"]


def test_rotations_2_vs_6_minimization():
    # Container 1000x1000x1000; boxes 510x510x400.
    # With rotations=2 (only xy swaps, z fixed at 400): along z, g(400,1000,1)=0,
    # while for k=(1,1,2), g(400,1000,2)=ceil(1200/1000)-1=1 -> a=1*1*1=1, den=2.
    # With rotations=2 and container 1000x1000x700, 3 boxes of 510x510x400:
    # - rotations=2 keeps z=400>350 so g(400,700,1)=1 -> a=1 for k=(1,1,1) -> LB=3!
    # - rotations=6 allows (400,510,510) where g(400,1000,1)=0 -> a=0 for k=(1,1,1)!
    boxes_r2 = [
        {"id": f"R{i}", "size": [510, 510, 400], "kg": 10, "rotations": 2, "max_load_kg": 0, "item_class": "c"}
        for i in range(3)
    ]
    boxes_r6 = [dict(b, rotations=6) for b in boxes_r2]
    m2 = {"container": [1000, 1000, 700], "boxes": boxes_r2, "seed": "rot-2"}
    m6 = {"container": [1000, 1000, 700], "boxes": boxes_r6, "seed": "rot-6"}

    b2 = compute_lower_bound(m2)
    b6 = compute_lower_bound(m6)
    assert b2["feasible"] and b6["feasible"]
    assert b2["lb"] == 3 and b2["grid_bound"]["k"] == [1, 1, 1]
    assert b6["lb"] < b2["lb"]  # 6-rotation unlocks (400,510,510) orientation
    assert verify_bound_witness(m2, b2)["valid"]
    assert verify_bound_witness(m6, b6)["valid"]


def test_reefer_effective_load_line_height():
    # Container height 2544, reefer_max_load_height_mm = 2420.
    # Two boxes of height 1211: cannot stack under 2420 (1211*2=2422 > 2420),
    # even though 2422 <= 2544. With x=y=510 in 1000x1000:
    # Under effective height 2420, g(1211, 2420, 1) = ceil(2422/2420)-1 = 1 -> LB=2!
    # Without reefer load line, g(1211, 2544, 1) = ceil(2422/2544)-1 = 0 -> LB=1.
    boxes = [
        {"id": "RF1", "size": [510, 510, 1211], "kg": 50, "rotations": 2, "max_load_kg": 100, "item_class": "insulated"},
        {"id": "RF2", "size": [510, 510, 1211], "kg": 50, "rotations": 2, "max_load_kg": 100, "item_class": "insulated"},
    ]
    m_dry = {"container": [1000, 1000, 2544], "boxes": boxes, "seed": "dry-height"}
    m_reefer = dict(m_dry, reefer_max_load_height_mm=2420, seed="reefer-height")

    assert effective_container(m_dry) == (1000, 1000, 2544)
    assert effective_container(m_reefer) == (1000, 1000, 2420)
    b_dry = compute_lower_bound(m_dry)
    b_reefer = compute_lower_bound(m_reefer)
    assert b_dry["lb"] == 1
    assert b_reefer["lb"] == 2
    assert b_reefer["grid_bound"]["k"] == [1, 1, 1]
    assert verify_bound_witness(m_reefer, b_reefer)["valid"]

    # Single box 1 mm above reefer load line -> infeasible
    m_too_tall = {
        "container": [1000, 1000, 2544],
        "reefer_max_load_height_mm": 2420,
        "boxes": [
            {"id": "TALL", "size": [500, 500, 2421], "kg": 50, "rotations": 2, "max_load_kg": 0, "item_class": "insulated"}
        ],
        "seed": "reefer-tall",
    }
    b_tall = compute_lower_bound(m_too_tall)
    assert b_tall["feasible"] is False and b_tall["infeasible_box_ids"] == ["TALL"]


def test_weight_limit_bound_and_infeasibility():
    boxes = [
        {"id": f"W{i}", "size": [100, 100, 100], "kg": 400, "rotations": 2, "max_load_kg": 0, "item_class": "crate"}
        for i in range(6)
    ]
    m = {"container": [5000, 2000, 2000], "max_payload_kg": 1000, "boxes": boxes, "seed": "weight-lb"}
    b = compute_lower_bound(m)
    assert b["feasible"] is True
    assert b["volume_bound"]["lb"] == 1
    assert b["weight_bound"] == {"lb": 3, "num": 2400, "den": 1000}
    assert b["lb"] == 3 and "weight" in b["sources"]
    assert verify_bound_witness(m, b)["valid"]

    m_heavy = deepcopy(m)
    m_heavy["boxes"][0]["kg"] = 1001
    b_heavy = compute_lower_bound(m_heavy)
    assert b_heavy["feasible"] is False and b_heavy["infeasible_box_ids"] == ["W0"]


def test_witness_tamper_and_lb_gt_u_abort():
    m = synthetic_grid_beats_volume_manifest()
    b = compute_lower_bound(m)
    assert verify_bound_witness(m, b)["valid"]

    tampered = deepcopy(b)
    tampered["grid_bound"]["num"] += 1
    assert verify_bound_witness(m, tampered)["valid"] is False

    tampered_lb = deepcopy(b)
    tampered_lb["lb"] = 3
    assert verify_bound_witness(m, tampered_lb)["valid"] is False

    with pytest.raises(ValueError, match="contradiction"):
        optimality_status(b, 1, witnesses_verified=True)

    proven = optimality_status(b, 2, witnesses_verified=True)
    assert proven["proven_minimum"] is True
    assert proven["label"] == "Minimum proven under this model"

    unproven = optimality_status(b, 3, witnesses_verified=True)
    assert unproven["proven_minimum"] is False
    assert unproven["gap"] == 1


def test_lb_le_u_across_real_verified_witnesses():
    # Mandatory 6-box example
    m6 = synthetic_six_box_manifest()
    s6 = settle_portfolio(m6, synthetic_six_box_proposals(), roster_uids=[1, 2, 3])
    assert s6["bound"]["lb"] == 2 and s6["u"] == 2
    assert s6["optimality"]["proven_minimum"] is True
    assert verify_bound_witness(m6, s6["bound"])["valid"]

    # All 3 checked-in epochs.json scenarios
    epochs_doc = json.loads((EXPORTS / "epochs.json").read_bytes())
    for ep in epochs_doc["epochs"]:
        m = ep["manifest"]
        b = compute_lower_bound(m)
        assert b["feasible"] is True
        assert verify_bound_witness(m, b)["valid"]
        u_c = ep["miners"]["C"]["trucks"]
        assert b["lb"] <= u_c

    # Sample held-out irregular instances
    for idx in range(5):
        m = held_out(f"bounds-check-{idx}")
        b = compute_lower_bound(m)
        assert b["feasible"] is True
        assert verify_bound_witness(m, b)["valid"]
        # Pack greedily with Beam+LNS residual count
        rem = m["boxes"]
        trucks = 0
        while rem:
            sub = dict(m, boxes=rem)
            layout = MinerC_WallBeamLNS().solve(sub)
            assert verify(m, layout)["valid"]
            packed = {p["id"] for p in layout}
            rem = [box for box in rem if box["id"] not in packed]
            trucks += 1
        assert b["lb"] <= trucks
