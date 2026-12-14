"""Generate shared raw JSON fixtures for independent verifier implementations."""
import json
from pathlib import Path

from .verifier import verify


def cases():
    def unit(key="a", size=(20,100,1), kg=1, limit=100):
        return dict(id=key, size=list(size), kg=kg, max_load_kg=limit,
                    rotations=2, item_class="test")

    def place(box, x=0, y=0, z=0, size=None):
        return dict(id=box["id"], pos=[x,y,z], size=list(size or box["size"]))

    def case(name, boxes, layout, container=(100,100,100)):
        m = dict(name=name, container=list(container), boxes=boxes,
                 seed="0"*64, block_hash=None, epoch=0)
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


if __name__ == "__main__":
    out = Path(__file__).resolve().parents[1]/"exports"/"verifier_vectors.json"
    out.write_text(json.dumps(dict(schema_version=1, cases=list(cases())),
                              allow_nan=False,indent=2)+"\n",encoding="utf-8")
