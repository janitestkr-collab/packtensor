"""Regression boundaries independent of the generated expected results."""
from copy import deepcopy
import json
from pathlib import Path

import pytest

from packtensor.erp import PARSERS, build_loading_sequence, parse_edi204, parse_shopify
from packtensor.gateway import Gateway
from packtensor.incentive import canonical
from packtensor.manifest import DRY, REEFER
from packtensor.protocol import validate
from packtensor.vectors import cases
from packtensor.verifier import LAWS, verify
from test_distributed_runtime import endpoint, network, request


ROOT = Path(__file__).resolve().parents[1]
FILES = {"edi204":"tender.edi", "shopify":"fulfillment.json", "csv":"wms.csv"}
VECTORS = {v["name"]: v for v in cases()}
REPLAY = json.loads((ROOT/"exports"/"epochs.json").read_text(encoding="utf8"))


def sample(fmt):
    return (ROOT/"samples"/FILES[fmt]).read_text(encoding="utf8")


@pytest.mark.parametrize("name,reason", [
    ("unknown","inventory"), ("outside","bounds"), ("illegal_rotation","orientation"),
    ("overlap_1mm","overlap"), ("touch",None),
    ("support_74pct","floating_gravity"), ("support_75pct",None),
    ("sub_micro_kg_over_zero","crush_fragile"),
    ("length_39pct","axle_balance"), ("length_40pct",None),
    ("width_66pct","axle_balance"), ("width_65pct",None),
    ("payload_at_limit",None), ("max_payload","max_payload"),
    ("road_tipping","road_tipping"), ("road_threshold",None),
    ("road_blocked_50",None), ("lateral_tip","road_tipping"), ("lateral_threshold",None),
    ("road_sliding","road_sliding"), ("strap_58","road_sliding"), ("strap_59",None),
    ("reefer_at_line",None), ("reefer_airflow","reefer_airflow"),
    ("lifo_blocked","lifo_blocked"), ("lifo_buried","lifo_blocked"), ("lifo_valid",None),
])
def test_law_boundaries(name, reason):
    v = VECTORS[name]
    r = verify(v["manifest"], v["layout"])
    assert r["valid"] == (reason is None)
    assert r.get("violation_type") == reason


def test_gate_and_unrestrained_floor_force():
    v = VECTORS["road_tipping"]
    m, layout = deepcopy(v["manifest"]), v["layout"]
    del m["road_securement"]
    assert verify(m,layout)["valid"]
    m["boxes"][0]["material"] = "wood_on_wood"
    assert verify(m,layout)["violation_type"] == "road_tipping"
    v = VECTORS["strap_59"]
    r = verify(v["manifest"],v["layout"])
    assert r["road_securement"]["units"]["b"]["lashing_daN"] == 59
    assert r["road_securement"]["lashing_daN"] == 60


@pytest.mark.parametrize("gap,width,height,valid", [
    (50,25,26,True), (51,25,26,False), (50,24,26,False), (50,25,25,False)
])
def test_neighbor_must_block_both_face_dimensions(gap,width,height,valid):
    a = dict(id="a",size=[80,100,101],kg=100,max_load_kg=0,rotations=2)
    b = dict(a,id="b",size=[30,width,height],kg=1)
    m = dict(container=[300,100,101],boxes=[a,b],road_securement=True)
    layout = [dict(id="a",pos=[110,0,0],size=a["size"]),
              dict(id="b",pos=[80-gap,0,0],size=b["size"])]
    r = verify(m,layout)
    assert r["valid"] == valid
    if not valid:
        assert r["violation_type"] == "road_tipping"


def test_separate_unloading_lanes_and_buried():
    v = VECTORS["lifo_blocked"]
    m, layout = deepcopy(v["manifest"]), deepcopy(v["layout"])
    for i, (box,p) in enumerate(zip(m["boxes"],layout)):
        box["size"][1] = p["size"][1] = 50
        p["pos"][1] = i*50
    assert verify(m,layout)["valid"]
    layout[1]["pos"][1] = 49
    assert verify(m,layout)["violation_type"] == "lifo_blocked"
    with pytest.raises(ValueError, match="lifo_blocked"):
        build_loading_sequence(m, layout)


def assert_sequence(m,layout,steps):
    boxes = {b["id"]:b for b in m["boxes"]}
    index = {s["box_id"]:s["step"] for s in steps}
    assert len(steps) == len(index) == len(layout)
    assert set(index) == {p["id"] for p in layout}
    assert [s["stop_seq"] for s in steps] == sorted([s["stop_seq"] for s in steps], reverse=True)
    mass = 0
    for n,s in enumerate(steps,1):
        mass += boxes[s["box_id"]]["kg"]
        assert s["cumulative_kg"] == mass and s["step"] == n
        assert s["lashing_daN"] >= 0 and set(s["blocking"]) == {"-x","+x","-y","+y"}
    for a in layout:
        for b in layout:
            if a is b:
                continue
            def overlaps(axis):
                return max(p["pos"][axis] for p in (a,b)) < min(
                    p["pos"][axis]+p["size"][axis] for p in (a,b))
            if not overlaps(1):
                continue
            for move, other in ((0,2),(2,0)):
                if overlaps(other) and a["pos"][move] < b["pos"][move]:
                    assert index[a["id"]] < index[b["id"]]


@pytest.mark.parametrize("scenario",range(3))
def test_full_replay(scenario):
    e = REPLAY["epochs"][scenario]
    m, c = e["manifest"], e["miners"]["C"]
    validate(m)
    assert m["container"] == list(REEFER if scenario==2 else DRY)
    assert m["max_payload_kg"] == (27700 if scenario==2 else 26480)
    assert {b["stop_seq"] for b in m["boxes"]} == ({1,2,3} if scenario==1 else {1,2})
    assert set(e["laws_9"]) == set(LAWS) and len(LAWS)==9
    assert e["miners"]["A"]["trucks"] == 2 and c["trucks"] == 1 and not c["stranded"]
    assert canonical(m,c["layout"][::-1]) == c["layout_hash"]
    assert c["road_securement"]["enabled"] and c["axle_weights_verified"]
    assert c["loading_sequence"] == build_loading_sequence(m,c["layout"][::-1])
    assert_sequence(m,c["layout"],c["loading_sequence"])
    assert e["attacks"]["clone_replay"]["first_uid"] == "C"
    mirror = deepcopy(c["layout"])
    for p in mirror:
        p["pos"][0] = m["container"][0]-p["pos"][0]-p["size"][0]
    assert verify(m,mirror)["violation_type"] == "lifo_blocked"
    attacks = {"road_tipping":"road_tipping", "lifo_violation":"lifo_blocked"}
    if scenario == 2:
        attacks["reefer_airflow_block"] = "reefer_airflow"
    for k,reason in attacks.items():
        attack = e["attacks"][k]
        assert attack["score"] == 0 and verify(m,attack["layout"])["violation_type"] == reason


def test_artifact_measurements():
    b = REPLAY["benchmark"]
    assert len(VECTORS) >= 32
    assert b["n"] == len(b["samples_ms"]) == 100
    assert b["median_ms"] < 2 and b["p95_ms"] == sorted(b["samples_ms"])[94]
    assert b["max_ms"] == max(b["samples_ms"])
    assert REPLAY["reference_freight_rates"]["reference_only"]


def test_edi_units_and_control():
    raw = sample("edi204")
    m = parse_edi204(raw.replace("K*320","L*320"))
    assert m["name"] == "LD-204-7782" and m["reefer_max_load_height_mm"] == 2420
    assert m["boxes"][0]["kg"] == 146 and m["boxes"][0]["stop_seq"] == 2
    assert parse_edi204(raw.replace("*RE*","*DV*"))["container"] == list(DRY)


def test_shopify_conservative_rounding_and_fragile():
    m = parse_shopify(sample("shopify"))
    assert m["name"] == "452913" and len(m["boxes"]) == 5
    assert m["boxes"][0]["kg"] == 13 and m["boxes"][0]["max_load_kg"] == 0
    assert m["boxes"][-1]["size"] == [800,600,480]


@pytest.mark.parametrize("fmt,before,after", [
    ("edi204","ST*204","ST*210"), ("edi204","SE*15","SE*14"),
    ("edi204","*RE*","*XX*"), ("edi204","1140 MM","unknown"),
    ("shopify","12850","true"), ("shopify","12850","0"),
    ("shopify","dimensions_mm","unknown"), ("shopify","quantity\": 3","quantity\": 41"),
    ("csv","qty","units"), ("csv","wood_on_wood","ice"), ("csv","2,3,wood","2,0,wood"),
    ("csv","520","0.5"), ("csv","GMA-BULK,2","GMA-BULK,41"),
])
def test_reject_partner_input(fmt,before,after):
    raw = sample(fmt)
    assert before in raw
    assert Gateway(None).post("/v1/pack",dict(format=fmt,data=raw.replace(before,after)))[0] == 400


@pytest.mark.parametrize("fmt,count", [("edi204",4), ("shopify",5), ("csv",8)])
def test_http_erp(network,fmt,count):
    raw = sample(fmt)
    m = PARSERS[fmt](raw)
    data = json.loads(raw) if fmt=="shopify" else raw
    with endpoint(Gateway(network)) as port:
        status, res = request(port,"/v1/pack",dict(format=fmt,payload=data))
    assert status == 200 and res["trucks_required"] == 1
    assert len(res["layout"]) == count and res["verification"]["valid"]
    assert res["reference_freight_rates"]["reference_only"] and len(res["laws_9"]) == 9
    assert res["verification"] == verify(m,res["layout"])
    assert res["vehicle_dynamics"] == res["verification"]["vehicle_dynamics"]
    assert_sequence(m,res["layout"],res["loading_sequence"])


def test_http_payload_split(network):
    m = parse_shopify(sample("shopify"))
    # A stack would fit geometrically, but would exceed the truck limit.
    m.update(max_payload_kg=18, boxes=m["boxes"][-2:])
    with endpoint(Gateway(network)) as port:
        status, res = request(port,"/v1/pack",m)
    assert status == 200 and res["trucks_required"] == 2
    assert all(t["payload_kg"] == 18 for t in res["verification"])
    assert res["vehicle_dynamics"] == [t["vehicle_dynamics"] for t in res["verification"]]
    for steps,layout in zip(res["loading_sequence"],res["layout"]):
        assert_sequence(m,layout,steps)
