from collections import Counter
import json
from math import sqrt
from statistics import median
from time import perf_counter_ns

import pytest

from packtensor.arena import hazmat_attack
from packtensor.carbon import savings
from packtensor.gateway import Gateway
from packtensor.protocol import validate
from packtensor.real_benchmarks import (CACHE, REPORT, ROOT, SAMPLES, SOURCES, boxes,
                                        digest, orders_for, run, summary, upright)
from packtensor.vectors import cases, carbon_cases
from packtensor.vehicle_dynamics import bridge_limit_lb
from packtensor.verifier import verify
from test_distributed_runtime import endpoint, network, request


V = {v["name"]:v for v in cases()}
E = json.loads((ROOT/"exports/epochs.json").read_bytes())


@pytest.mark.parametrize("a,b", [
    ("2.1","3"),("2.1","5.1"),("2.1","6.1_PG1_ZA"),("3","5.1"),
    ("3","6.1_PG1_ZA"),("5.1","8"),("5.1","6.1_PG1_ZA"),
    ("8","6.1_PG1_ZA"),("FOOD_PHARMA","6.1_PG1_ZA")])
def test_x_is_per_container(a,b):
    v = V["hazmat_X"]
    m = dict(v["manifest"],boxes=[dict(x,hazmat_class=k) for x,k in zip(v["manifest"]["boxes"],(a,b))])
    validate(m)
    for layout in (v["layout"],v["layout"][::-1]):
        r = verify(m,layout)
        assert r["violation_type"] == "hazmat_segregation_prohibited" and r["score"] == 0
    assert verify(dict(m,container=[20,100,100]),v["layout"][:1])["valid"]


@pytest.mark.parametrize("a,b,gap",[
    ("2.1","8",600),("3","8",600),("3","FOOD_PHARMA",1000),
    ("5.1","FOOD_PHARMA",1000),("8","FOOD_PHARMA",1000)])
def test_o_clearance_and_stacking(a,b,gap):
    v = V["hazmat_X"]
    m = dict(v["manifest"],boxes=[dict(x,hazmat_class=k) for x,k in zip(v["manifest"]["boxes"],(a,b))])
    first,second = v["layout"]
    for x in (gap+19,gap+20):
        r = verify(dict(m,container=[20+x,100,100]),[dict(second,pos=[x,0,0]),first])
        assert r["valid"] == (x==gap+20)
    stacked = [first,dict(second,pos=[0,0,1])]
    assert verify(dict(m,container=[20,100,100]),stacked)["violation_type"]=="hazmat_separation_violation"


def test_attack_replay_and_fail_closed():
    attack = hazmat_attack()
    assert attack["n"] == 100 and attack["verify_ms"] == median(attack["samples_ms"]) < .1
    m,layout = attack["manifest"],attack["layout"]
    assert attack["layout"] == E["attacks"]["hazmat_segregation"]["layout"]
    times = []
    for _ in range(100):
        start = perf_counter_ns()
        r = verify(m,layout)
        times.append((perf_counter_ns()-start)/1e6)
        assert not r["valid"] and r["score"] == 0
    print("hazmat median ms",median(times))
    assert median(times)<.1
    m["boxes"][0]["hazmat_class"]="UNKNOWN"
    with pytest.raises(ValueError):
        validate(m)
    assert verify(m,layout)["violation_type"]=="invalid_hazmat_class"


def test_bridge_groups():
    assert bridge_limit_lb(51,5)==80000
    assert bridge_limit_lb(35,4)==65500
    assert V["bridge_inner_2500"]["expected"]["valid"]
    bad = V["bridge_inner_2540"]["expected"]
    assert bad["violation_type"]=="bridge_overload"
    d = bad["vehicle_dynamics"]
    assert d["axles"]["passed"] and d["axles"]["gvw_kg"] < 36287
    groups = d["bridge"]["groups"]
    assert len(groups)==10 and [k for k,v in groups.items() if not v["pass"]]==["2-5"]
    assert groups["2-5"]["bridge_limit_kg"]==pytest.approx(66000*.45359237)
    assert groups["2-5"]["actual_kg"]==pytest.approx(d["axles"]["gvw_kg"]-d["axles"]["steer_kg"])
    for key in ("2-3","4-5"):
        assert groups[key]["L_ft"]==4.25 and groups[key]["bridge_limit_lb"]==34000
    for phase in d["fuel_states"].values():
        assert phase["bridge"]["groups"]["1-5"]["actual_kg"]==pytest.approx(phase["axles"]["gvw_kg"])


def test_grade_boundary():
    flat = V["grade_flat_interstate"]["expected"]
    down = V["grade_i70_eisenhower"]["expected"]
    assert flat["valid"] and flat["road_securement"]["lashing_daN"]==50
    assert down["violation_type"]=="road_sliding" and down["lashing_daN"]==56
    g = E["epochs"][0]["grade_profiles"]
    assert g["i70_eisenhower"]["braking_g"]==pytest.approx(.8+.07/sqrt(1+.07**2))
    assert g["i70_eisenhower"]["cos_theta"]==pytest.approx(1/sqrt(1+.07**2))
    assert g["i70_eisenhower"]["forward_lashing_daN"]>g["flat_interstate"]["forward_lashing_daN"]
    with pytest.raises(ValueError):
        validate(dict(V["grade_flat_interstate"]["manifest"],grade_profile="up"))


def test_carbon_factors():
    r = savings(2,1,907.18474,160.9344,10)
    assert r["gallons_saved"]==pytest.approx(10)
    assert r["liters_saved"]==pytest.approx(37.85411784)
    assert r["co2_ttw_kg_saved"]==pytest.approx(101.8)
    assert r["co2e_wtw_kg_saved"]==pytest.approx(122.16)
    assert r["baseline_intensity_g_co2_per_ton_mile"]==pytest.approx(2036)
    assert savings(1,2,100)["gallons_saved"]<0
    assert not savings(None,1,100)["comparison_available"]
    for e in E["epochs"]:
        assert e["carbon"]["trucks_saved"]==1
        assert e["carbon"]["payload_kg"]==sum(b["kg"] for b in e["manifest"]["boxes"])
    assert json.loads((ROOT/"exports/verifier_vectors.json").read_bytes())["carbon_cases"]==list(carbon_cases())


def test_pack_api(network):
    box = dict(id="a",size=[100,100,100],kg=30,max_load_kg=0,rotations=2,
               item_class="carton",hazmat_class="FOOD_PHARMA")
    m = dict(container=[100,100,100],boxes=[box],lane_km=160.9344,mpg=10,grade_profile="i70_eisenhower")
    with endpoint(Gateway(network)) as port:
        code,r = request(port,"/v1/pack",m)
        assert code==200 and r["carbon"]["gallons_used"]==pytest.approx(10)
        assert r["carbon"]["trucks_saved"]==0 and r["laws_10"]["hazmat_segregation"]=="passed"
        assert r["verification"]["road_securement"]["grade"]["grade_pct"]==7
        for override in (dict(mpg=True),dict(lane_km=0),dict(boxes=[dict(box,hazmat_class="3.1")])):
            assert request(port,"/v1/pack",{**m,**override})[0]==400


def test_sample_integrity_and_replay():
    report = json.loads(REPORT.read_bytes())
    assert summary()==E["real_benchmarks"]
    for name,d in report["datasets"].items():
        if name=="wtpack":
            assert d["raw_sha256"]==SOURCES[name]["raw_sha256"]
            assert not (SAMPLES/"wtpack_sample.json").exists()
            assert "wtpack" not in json.loads((SAMPLES/"sha256.json").read_bytes())
            assert d["order_count"]==5 and "orders" not in d and "types" not in d
            for r in d["miners"].values():
                assert "orders" not in r and "layouts_sha256" not in r
                assert r["items_packed"]==736 and r["verified_bins"]==r["bins_used"]
                assert 0 < r["fill_rate"] <= r["first_bin_fill_rate"] <= 1
            continue
        data = (SAMPLES/f"{name}_sample.json").read_bytes()
        assert len(data)<150000 and digest(data)==d["sample_sha256"]
        sample = json.loads(data)
        assert sample["raw_sha256"]==d["raw_sha256"] and sample["source_url"].startswith("https://")
        expected = Counter({o["id"]:len(list(boxes(o))) for o in sample["orders"]})
        assert len(expected)==d["order_count"]
        for uid,r in d["miners"].items():
            assert r["items_packed"]==sum(expected.values())
            assert r["items_packed"]==658 and r["max_bins_per_order"]<=2
            assert r["verified_bins"]==r["bins_used"]==sum(o["bins_used"] for o in r["orders"])
            assert {o["order_id"]:o["items_packed"] for o in r["orders"]}==expected
            assert run(name,sample["orders"][0],uid)[0]["layouts_sha256"]==r["orders"][0]["layouts_sha256"]


def test_bed_carton_assumption():
    orders = orders_for("bed_bpp")
    assert len(orders)==20 and len(orders[0]["items"])>24
    for o in orders:
        assert all(b["max_load_kg"]==max(15,5*b["kg"]) for b in boxes(o))
    assert "Modeled" in SOURCES["bed_bpp"]["assumptions"]


def test_rating_follows_permitted_upright_axis():
    # Synthetic example. Only width may be vertical, so use the middle rating.
    t = "70 0 40 1 30 0 10 10.4 0.50 0.015 0.70".split()
    assert upright(t)==(11,31,[700,300,400])
    if (CACHE/"wtpack1.txt").exists():
        orders = orders_for("wtpack")
        assert sum(len(list(boxes(o))) for o in orders)==736
        assert max(len(list(boxes(o))) for o in orders)>200
        for uid in "ABC":
            row,times = run("wtpack",orders[0],uid)
            assert row["items_packed"]>24 and row["bins_used"]==len(times)
