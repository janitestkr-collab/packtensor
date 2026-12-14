from itertools import permutations
import pytest

from packtensor.verifier import verify


def case(*items, container=(100,100,100)):
    boxes, layout = [], []
    for i,(p,d,kg,limit) in enumerate(items):
        boxes.append(dict(id=str(i),size=d,kg=kg,max_load_kg=limit,rotations=2))
        layout.append(dict(id=str(i),pos=list(p),size=list(d)))
    return dict(boxes=boxes,container=container),layout


def failure(result, kind):
    assert not result["valid"] and result["score"] == 0
    assert result["violation_type"] == kind
    assert {"overlap_cm3","offending_box_ids","crush_ratio","support_pct"} <= result.keys()


@pytest.mark.parametrize("pos", [(-1,0,0),(1,0,0),(0,1,0),(0,0,1),
                                  (None,0,0),(0,True,0),(0,0,0.0),(10**40,0,0)])
def test_bounds_and_types(pos):
    m,l = case((pos,(100,100,100),1,0))
    failure(verify(m,l),"bounds")


def test_faces_and_one_mm_cube():
    m,l = case(((0,0,0),(51,51,51),1,0),((50,50,50),(50,50,50),1,0))
    r = verify(m,l)
    failure(r,"overlap")
    assert r["overlap_cm3"] == .001
    assert r["offending_box_ids"] == ["0","1"]
    m,l = case(((0,0,0),(50,100,100),1,0),((50,0,0),(50,100,100),1,0))
    assert verify(m,l)["valid"]


@pytest.mark.parametrize("rot",list(permutations([80,90,100])))
def test_rotations(rot):
    m,l = case(((0,0,0),(80,90,100),1,0))
    l[0]["size"] = rot
    assert verify(m,l)["valid"] == (rot[-1] == 100)
    m["boxes"][0]["rotations"] = 6
    assert verify(m,l)["valid"]


@pytest.mark.parametrize("x,y,valid", [(30,25,True),(50,55,True),(29,40,False),
                                       (51,40,False),(40,24,False),(40,56,False)])
def test_both_axles(x,y,valid):
    m,l = case(((x,y,0),(20,20,20),5,0))
    r = verify(m,l)
    if valid:
        assert r["valid"]
    else:
        failure(r,"axle_balance")


@pytest.mark.parametrize("start,width,contact", [(50,49,49),(50,50,50),(50,51,50),(49,51,51)])
def test_bridge_support(start,width,contact):
    m,l = case(((0,0,0),(25,100,10),1,100),
               ((start,0,0),(width,100,10),1,100),
               ((0,0,10),(100,100,10),90,0),container=(101,100,100))
    r = verify(m,l)
    if width == 49:
        failure(r,"floating_gravity")
        assert r["support_pct"] == 74
    else:
        assert r["valid"] and r["support_pct"]["2"] == 25+contact
        assert r["load_kg"]["0"] == pytest.approx(90*25/(25+contact))
        assert sum(r["load_kg"].values()) == pytest.approx(90)


def test_multi_level_exact_limit_and_overload():
    m,l = case(((0,0,0),(100,100,10),10,90),
               ((0,0,10),(25,100,10),10,20),
               ((25,0,10),(75,100,10),10,60),
               ((0,0,20),(100,100,10),70,0))
    assert verify(m,l[::-1])["load_kg"]["0"] == 90
    m["boxes"][0]["max_load_kg"] = 45
    r = verify(m,l)
    failure(r,"crush_fragile")
    assert r["offending_box_ids"] == ["0"] and r["crush_ratio"] == 2


def test_cycle_and_fake_support_rejected():
    m,l = case(((0,0,0),(100,100,20),1,3),((0,0,20),(100,100,20),1,3))
    l[0]["supports"] = ["1"]
    failure(verify(m,l),"schema")
    del l[0]["supports"]
    l[0]["size"][-1] = 0
    failure(verify(m,l),"orientation")
    l[0]["size"][-1] = -20
    failure(verify(m,l),"orientation")


def test_inventory_and_empty():
    m,l = case(((0,0,0),(50,100,100),1,0),((50,0,0),(50,100,100),1,0))
    for bad in ([],[l[0],l[0]],[dict(l[0],id="other")],[dict(l[0],id=[])]):
        failure(verify(m,bad),"inventory")
    failure(verify(m,[dict(l[0],kg=0)]),"schema")
