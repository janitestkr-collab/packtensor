"""Generate shared raw JSON fixtures for independent verifier implementations."""
import json
from pathlib import Path

from .verifier import verify
from .manifest import equipment, heavy_freight
from .solvers import MinerA_FFD, MinerD_Cheater
from .carbon import savings


def cases():
    def unit(key="a", size=(20,100,1), kg=1, limit=100):
        return dict(id=key, size=list(size), kg=kg, max_load_kg=limit,
                    rotations=2, item_class="test")

    def place(box, x=0, y=0, z=0, size=None):
        return dict(id=box["id"], pos=[x,y,z], size=list(size or box["size"]))

    def case(name, boxes, layout, container=(100,100,100), **profile):
        m = dict(name=name, container=list(container), boxes=boxes,
                 seed="0"*64, block_hash=None, epoch=0, **profile)
        return dict(name=name, manifest=m, layout=layout, expected=verify(m,layout))

    a,b = unit(),unit("b")
    yield case("empty",[a],[])
    yield case("fractional",[a],[place(a,40.5)])
    yield case("unknown",[a],[place(b,40)])
    yield case("duplicate",[a,b],[place(a,30),place(a,50)])
    yield case("partial_inventory",[a,b],[place(a,40)])
    yield case("zero_height_cycle",[a,b],[place(i,40,z=1,size=(20,100,0)) for i in (a,b)])
    yield case("illegal_rotation",[a],[place(a,40,size=(20,1,100))])
    yield case("touch",[a,b],[place(a,30),place(b,50)])
    yield case("overlap_1mm",[a,b],[place(a,30),place(b,49)])
    yield case("outside",[a],[place(a,81)])
    yield case("floating",[a],[place(a,40,z=1)])
    for x in (1,29,30,50,51):
        yield case(f"length_{x+10}pct",[a],[place(a,x)])
    for y in (24,25,55,56):
        yield case(f"width_{y+10}pct",[a],[place(a,y=y,size=(100,20,1))])
    for span in (74,75):
        bottom,top = unit(size=(span,100,1),limit=1),unit("b",(100,100,1))
        yield case(f"support_{span}pct",[bottom,top],
                   [place(bottom,(100-span)//2),place(top,z=1)])
    foot = unit(size=(1,1,1),limit=0)
    other = unit("b",(2000,1000,1),kg=100)
    slab = unit("c",(2001,1000,1))
    yield case("sub_micro_kg_over_zero",[foot,other,slab],
               [place(foot),place(other,1),place(slab,z=1)],(2001,1000,2))
    stack = [unit(k,kg=i+1) for i,k in enumerate("abc")]
    yield case("cumulative_payload",stack,[place(b,40,z=i) for i,b in enumerate(stack)])

    for name, dx, dy, dz, gap in (
        ("road_tipping", 80, 100, 101, 51), ("road_threshold", 80, 100, 100, 51),
        ("road_blocked_50", 80, 100, 101, 50), ("lateral_tip", 100, 50, 101, 51),
        ("lateral_threshold", 100, 50, 100, 51)):
        box = unit(size=(dx,dy,dz), kg=100)
        yield case(name, [box], [place(box,gap,51)], (2*gap+dx,102+dy,120), road_securement=True)
    a = unit(size=(100,100,50))
    b = dict(unit("b",(100,100,50),100), material="steel_on_steel")
    for name, cap in (("road_sliding",None), ("strap_58",58), ("strap_59",59)):
        extras = {} if cap is None else {"lashing_capacity_daN":cap}
        yield case(name,[a,b],[place(a,60),place(b,60,z=50)],(220,100,100),**extras)
    for top in (2420,2421):
        a = unit(size=(1200,800,top))
        yield case("reefer_airflow" if top>2420 else "reefer_at_line", [a],
                   [place(a,5191,743)], (11583,2286,2544), reefer_max_load_height_mm=2420)
    a,b = [dict(unit(k,(50,100,50)),stop_seq=i) for i,k in enumerate("ab",1)]
    yield case("lifo_blocked",[a,b],[place(a),place(b,50)])
    yield case("lifo_valid",[a,b],[place(b),place(a,50)])
    yield case("lifo_buried",[a,b],[place(a,25),place(b,25,z=50)])
    for kg in (26480,26481):
        a = unit(kg=kg)
        yield case("max_payload" if kg>26480 else "payload_at_limit",[a],[place(a,40)],
                   max_payload_kg=26480)

    m = heavy_freight()
    baseline = MinerA_FFD().solve(m)
    for name, layout in (("axle_balanced",baseline),
                         ("axle_overload",MinerD_Cheater().solve(m,baseline,"axle_overload"))):
        yield dict(name=name,manifest=m,layout=layout,expected=verify(m,layout))
    a = dict(unit(size=(4000,1400,800),kg=14000),material="anti_slip_mat")
    yield case("tire_overload",[a],[place(a,4016,136)],**equipment())
    a = unit(size=(1000,1000,800),kg=4501)
    yield case("floor_bearing",[a],[place(a,5516,676)],**equipment())
    a = unit(size=(1500,1300,800),kg=6500)
    yield case("lashing_overload",[a],[place(a,5266,526)],**equipment())
    a = unit(size=(1200,1000,800),kg=500,limit=600)
    b = unit("b",(1200,1000,800),kg=300)
    for name in ("air_ride","leaf_spring"):
        yield case(name,[a,b],[place(a,5416,676),place(b,5416,676,800)],
                   suspension=name,**equipment())

    for left,right,gap,label in (
            ("3","5.1",1000,"hazmat_X"),("3","8",599,"hazmat_O_599"),
            ("3","8",600,"hazmat_O_600"),("8","FOOD_PHARMA",999,"hazmat_food_999"),
            ("8","FOOD_PHARMA",1000,"hazmat_food_1000")):
        a,b = dict(unit(),hazmat_class=left),dict(unit("b"),hazmat_class=right)
        yield case(label,[a,b],[place(a),place(b,20+gap)],(40+gap,100,100))

    a = dict(unit(size=(100,100,50),kg=100),lashing_capacity_daN=51)
    for profile in ("flat_interstate","i80_donner_pass","i80_donner_pass_east","i70_eisenhower"):
        yield case("grade_"+profile,[a],[place(a,100)],(300,100,100),grade_profile=profile)
    for kg in (2500,2540):
        m = heavy_freight()
        for b in m["boxes"]:
            b["kg"] = kg
        layout = [place(b,2200+1000*i,126) for i,b in enumerate(m["boxes"])]
        yield dict(name="bridge_inner_"+str(kg),manifest=m,layout=layout,expected=verify(m,layout))


def carbon_cases():
    for base,trucks,km,mpg in ((2,1,1000,7),(1,1,160.9344,10),(1,2,160.9344,10)):
        inputs = dict(baseline_trucks=base,trucks=trucks,lane_km=km,mpg=mpg,payload_kg=10000)
        yield dict(name=f"co2_{base}_to_{trucks}",inputs=inputs,expected=savings(**inputs))


if __name__ == "__main__":
    out = Path(__file__).resolve().parents[1]/"exports"/"verifier_vectors.json"
    out.write_text(json.dumps(dict(schema_version=1, cases=list(cases()),carbon_cases=list(carbon_cases())),
                              allow_nan=False,indent=2)+"\n",encoding="utf-8")
