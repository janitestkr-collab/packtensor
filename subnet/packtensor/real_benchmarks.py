"""Full-order replay. OR-Library rows live only in memory after cache validation."""
import argparse
from collections import Counter
from decimal import Decimal
from hashlib import sha256, sha1
import json
from math import ceil, prod
from pathlib import Path
from random import Random
from statistics import median
from time import perf_counter_ns
from urllib.request import urlopen

from .solvers import MinerA_FFD, MinerB_ExtremePointsSA, MinerC_WallBeamLNS
from .verifier import verify

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT.parent / ".cache"
SAMPLES = ROOT / "benchmarks"
REPORT = ROOT / "exports" / "real_benchmarks.json"
SOURCES = {
    "bed_bpp": dict(
        source_url="https://floriankagerer.github.io/assets/bed-bpp/bed-bpp_v1.json",
        raw_sha256="6ecc91d92b9ce88de113ac66c45a450ac3eec303018f14cd73e4bd0eaf8eb3cc",
        citation="Kagerer, Beinhofer, Stricker & Nüchter (2023), BED-BPP, IJRR 42(11), 1007-1014. doi:10.1177/02783649231193048",
        license="MIT (bed-bpp-env repository, identical Git blob). See BED_LICENSE.txt",
        license_url="https://github.com/floriankagerer/bed-bpp-env/blob/10cc64118707ead95c1116e168e0cf98352d1536/LICENSE",
        container=[1200,800,2000], kind="warehouse orders",
        selection="Euro-pallet orders of 5-40 articles. Mass quartiles, then SKU quintiles, median rank per cell. No solver filtering.",
        assumptions="EPAL 1200x800x2000 mm. Modeled 32-ECT grocery carton scenario with max_load_kg = max(15, 5 * ceil(mass_kg)). BED-BPP omits crush ratings. This heuristic is neither a measured limit nor a conversion from ECT."),
    "wtpack": dict(
        source_url="https://people.brunel.ac.uk/~mastjjb/jeb/orlib/files/wtpack1.txt",
        raw_sha256="5113c10c1d5a6a313dfad1a62ebfadfc3adbeb40670ac346698b9f40a779f7a2",
        citation="Ratcliff & Bischoff (1998), Allowing for weight considerations in container loading, OR Spektrum 20, 65-71. Dimensions from Bischoff & Ratcliff (1995), Omega 23(4).",
        license="OR-Library. Redistribution terms unconfirmed. Aggregate results only.",
        license_url="https://people.brunel.ac.uk/~mastjjb/jeb/orlib/conloadinfo.html",
        container=[5870,2330,2200], kind="generated academic instances",
        selection="wtpack1, median instance by item count in each quintile, all quantities.",
        assumptions="Permitted upright axis maximizing attainable identical stack height, then original height preferred. Mass rounded up and orientation-specific bearing times base area rounded down to kg. Multi-bin adaptation of the single-container objective.")
}


def digest(data):
    return sha256(data).hexdigest()


def strata(rows, n):
    for i in range(n):
        yield rows[i*len(rows)//n:(i+1)*len(rows)//n]


def select(name, raw):
    rows = []
    if name == "bed_bpp":
        for key, order in json.loads(raw).items():
            items = list(order["item_sequence"].values())
            if order["properties"]["target"] != "euro-pallet" or not 5 <= len(items) <= 40:
                continue
            rows.append((sum(Decimal(str(i["weight/kg"])) for i in items),
                         len({i["id"] for i in items}), key, items))
        for group in strata(sorted(rows), 4):
            for cell in strata(sorted(group, key=lambda r:(r[1],r[2])), 5):
                mass, sku, key, items = cell[len(cell)//2]
                yield dict(id=key, kg=float(mass), sku=sku, items=items)
    else:
        lines = iter(raw.decode("ascii").splitlines())
        for i, dims in enumerate(lines,1):
            n, volume = next(lines).split()
            types = [next(lines).split() for _ in range(int(n))]
            if list(map(int,dims.split())) != [587,233,220] or any(len(t)!=11 for t in types):
                raise ValueError("Unexpected wtpack format")
            rows.append((sum(int(t[6]) for t in types),i,volume,types))
        for group in strata(sorted(rows), 5):
            _, i, volume, types = group[len(group)//2]
            yield dict(id=str(i), volume_m3=volume, types=types)


def raw_source(name, fetch=False):
    meta = SOURCES[name]
    url = meta["source_url"]
    path = CACHE / url.split("/")[-1]
    if fetch:
        with urlopen(url, timeout=90) as response:
            print(name, response.status, url)
            raw = response.read()
    else:
        raw = path.read_bytes()
    if digest(raw) != meta["raw_sha256"]:
        raise ValueError(f"{name} raw SHA mismatch")
    if fetch:
        CACHE.mkdir(exist_ok=True)
        path.write_bytes(raw)
    return raw


def extract():
    raw = raw_source("bed_bpp")
    if sha1(f"blob {len(raw)}\0".encode()+raw).hexdigest() != "219ef287964f4fb09b84f4cac64979f2004725c7":
        raise ValueError("Repository file differs")
    license_text = (CACHE/"LICENSE").read_bytes()
    if sha1(f"blob {len(license_text)}\0".encode()+license_text).hexdigest() != "133d0533b9e32d1798493c1c988b3bb2379c1702":
        raise ValueError("MIT license differs from pinned repository")
    data = json.dumps(dict(**SOURCES["bed_bpp"], orders=list(select("bed_bpp",raw))),
                      ensure_ascii=False, separators=(",",":")).encode()
    if len(data) >= 150000:
        raise ValueError("Oversized sample")
    SAMPLES.mkdir(exist_ok=True)
    (SAMPLES/"BED_LICENSE.txt").write_bytes(license_text)
    (SAMPLES/"bed_bpp_sample.json").write_bytes(data)
    (SAMPLES/"sha256.json").write_bytes(json.dumps({"bed_bpp":digest(data)},indent=2).encode())


def upright(t):
    """For each allowed orientation, use only its own published kg/cm² rating."""
    kg = ceil(Decimal(t[7]))
    candidates = []
    for axis in range(3):
        if t[2*axis+1] != "1":
            continue
        dims = [int(t[j*2]) for j in range(3)]
        height = dims.pop(axis)
        limit = int(Decimal(t[8+axis])*prod(dims))
        layers = min(220//height,1+limit//kg,int(t[6]))
        candidates.append((height*layers,axis,limit,[10*d for d in [*dims,height]]))
    _,_,limit,dims = max(candidates)
    return kg,limit,dims


def boxes(order):
    if "items" in order:
        for t in order["items"]:
            kg = ceil(t["weight/kg"])
            yield dict(id=str(t["sequence"]), kg=kg, max_load_kg=max(15,5*kg),
                       rotations=2, size=[t[k+"/mm"] for k in ("length","width","height")])
    else:
        for i,t in enumerate(order["types"]):
            kg,limit,dims = upright(t)
            for k in range(int(t[6])):
                yield dict(id=f"{i}-{k}", kg=kg, max_load_kg=limit, rotations=2, size=dims)


def carton_columns(boxes,priority):
    """Greedily match similar footprints. Each carton has one direct support."""
    columns = []
    for b in sorted(boxes,key=priority,reverse=True):
        x,y,z = b["size"]
        options = []
        for i,(stack,height,budget) in enumerate(columns):
            if height+z>2000 or b["kg"]>budget:
                continue
            a,c,_ = stack[-1]["size"]
            # Center the faces. Integer rounding cannot reduce min-side overlap.
            if 4*min(a,x)*min(c,y) >= 3*x*y:
                options.append((abs(a-x)+abs(c-y),-height,i))
        if options:
            i = min(options)[2]
            stack,height,budget = columns[i]
            stack.append(b)
            columns[i] = stack,height+z,min(budget-b["kg"],b["max_load_kg"])
        else:
            columns.append(([b],z,b["max_load_kg"]))
    return [stack for stack,_,_ in columns]


def bundles(m,priority):
    """Palletize mixed grocery cartons as indivisible bounding envelopes."""
    units, contents = [], {}
    for group in carton_columns(m["boxes"],priority):
        key = group[0]["id"]
        contents[key] = group
        x,y,h = zip(*(b["size"] for b in group))
        units.append(dict(id=key,size=[max(x),max(y),sum(h)],kg=sum(b["kg"] for b in group),
                          max_load_kg=0,rotations=2))
    return dict(m,boxes=units),contents


def carton_candidates(m,uid):
    """Vary column construction as part of B's restarts and C's repair search."""
    def area(b):
        return prod(b["size"][:2])
    yield bundles(m,lambda b:(area(b),b["kg"]))
    if uid=="A":
        return
    # Quantizing only the sort key lets slightly smaller, stronger bases lead.
    for step in (20000,60000,120000):
        yield bundles(m,lambda b:(area(b)//step,b["kg"],area(b)))
    rng = Random(m["seed"])
    alternatives = {}
    trials,keep = (48,3) if uid=="B" else (512,8)
    for _ in range(trials):
        weight = rng.randint(1000,20000)
        workload,contents = bundles(m,lambda b:area(b)+weight*b["kg"]+rng.randrange(50000))
        key = tuple(tuple(t["id"] for t in group) for group in contents.values())
        alternatives[key] = workload,contents
    yield from sorted(alternatives.values(),key=lambda pair:
                      sum(area(b) for b in pair[0]["boxes"]))[:keep]


def unpack(layout,contents):
    for p in layout:
        group = contents[p["id"]]
        x,y,z = p["pos"]
        a,b,_ = p["size"]
        turn = a != max(t["size"][0] for t in group)
        for t in group:
            u,v,h = t["size"]
            if turn:
                u,v = v,u
            yield dict(id=t["id"],pos=[x+(a-u)//2,y+(b-v)//2,z],size=[u,v,h])
            z += h


def full_walls(m,columns,beam_width):
    """Extend C's beam to arbitrary wall breadth. Equivalent columns share a branch."""
    length,width,_ = m["container"]
    signatures = [(c[0]["size"][0],c[0]["size"][1],sum(b["size"][2] for b in c),
                   sum(b["kg"] for b in c)) for c in columns]
    beam = [(0,0,tuple(range(len(columns))),[],0)]
    best,high = [],0
    while beam:
        states = {}
        for x,y,rest,plan,value in beam:
            end = max((p[0]+p[2] for p in plan),default=0)
            seen = set()
            for i in rest:
                signature = signatures[i]
                if signature in seen:
                    continue
                seen.add(signature)
                a,b,h,_ = signature
                remaining = tuple(j for j in rest if j!=i)
                for u,v in dict.fromkeys(((a,b),(b,a))):
                    for sx,sy in (((x,y),(end,0)) if y else ((0,0),)):
                        if sx+u>length or sy+v>width:
                            continue
                        trial = plan+[(sx,sy,u,v,columns[i])]
                        total = value+u*v*h
                        if total>high:
                            best,high = trial,total
                        if not remaining:
                            continue
                        depth = max(end,sx+u)
                        # Charge unused width only in completed walls.
                        used = sx*width+(depth-sx)*(sy+v)
                        key = (sx,sy+v,depth,remaining)
                        states[key] = (total/used,total,sx,sy+v,remaining,trial)
        ranked = sorted(states.values(),key=lambda s:s[:2],reverse=True)
        beam = [(x,y,r,p,value) for _,value,x,y,r,p in ranked[:beam_width]]
    return best


def run(name, order, uid):
    solver, options = {
        "A": (MinerA_FFD(), {}),
        "B": (MinerB_ExtremePointsSA(), dict(starts=2, steps=16)),
        "C": (MinerC_WallBeamLNS(), dict(beam_width=8, rounds=4,wall_builder=full_walls))
    }[uid]
    inventory = list(boxes(order))
    seed = name+"/"+order["id"]
    remaining = sorted(inventory, key=lambda b:digest((seed+"/"+b["id"]).encode()))
    container = SOURCES[name]["container"]
    retries = Counter()
    bins, times = [], []
    while remaining:
        m = dict(container=container, boxes=remaining, seed=seed)
        candidates = carton_candidates(m,uid) if name=="bed_bpp" else [(m,None)]
        best = 0
        for workload,contents in candidates:
            proposal = solver.solve(workload, **options)
            if contents:
                proposal = list(unpack(proposal,contents))
            start = perf_counter_ns()
            r = verify(m,proposal)
            elapsed = (perf_counter_ns()-start)/1e6
            if not r["valid"]:
                retries[r["violation_type"]] += 1
            elif r["volume_mm3"]>best:
                best,layout,ms = r["volume_mm3"],proposal,elapsed
                if not r["stranded"]:
                    break
        if not best:
            raise ValueError((seed,uid,len(remaining),retries))
        packed = {p["id"] for p in layout}
        remaining = [b for b in remaining if b["id"] not in packed]
        bins.append(layout)
        times.append(ms)
    if Counter(p["id"] for layout in bins for p in layout) != Counter(b["id"] for b in inventory):
        raise ValueError("Inventory mismatch")
    return dict(order_id=order["id"], items_packed=len(inventory), bins_used=len(bins),
                first_bin_fill_rate=sum(prod(p["size"]) for p in bins[0])/prod(container),
                fill_rate=sum(prod(b["size"]) for b in inventory)/(prod(container)*len(bins)),
                verify_ms_median=median(times), rejected_proposals=dict(retries),
                layouts_sha256=digest(json.dumps(bins,sort_keys=True).encode())), times


def orders_for(name):
    if name=="wtpack":
        return list(select(name,raw_source(name)))
    hashes = json.loads((SAMPLES/"sha256.json").read_bytes())
    data = (SAMPLES/"bed_bpp_sample.json").read_bytes()
    if digest(data) != hashes[name]:
        raise ValueError("Sample SHA mismatch")
    sample = json.loads(data)
    orders = sample.pop("orders")
    if sample != SOURCES[name]:
        raise ValueError("Source metadata mismatch")
    return orders


def replay():
    results = {}
    for name, meta in SOURCES.items():
        orders = orders_for(name)
        miners = {}
        for uid in "ABC":
            rows, timings = zip(*(run(name, o, uid) for o in orders))
            count = sum(r["bins_used"] for r in rows)
            miners[uid] = dict(items_packed=sum(r["items_packed"] for r in rows),
                bins_used=count, verified_bins=sum(map(len,timings)),
                first_bin_fill_rate=sum(r["first_bin_fill_rate"] for r in rows)/len(rows),
                max_bins_per_order=max(r["bins_used"] for r in rows),
                fill_rate=sum(r["fill_rate"]*r["bins_used"] for r in rows)/count,
                verify_ms_median=median(t for ts in timings for t in ts),
                rejected_proposals=sum(sum(r["rejected_proposals"].values()) for r in rows),
                **({"orders":rows} if name=="bed_bpp" else {}))
            print(name,uid,{k:v for k,v in miners[uid].items() if k!="orders"},flush=True)
        results[name] = dict(**meta, dataset_sha256=meta["raw_sha256"],order_count=len(orders), miners=miners)
        if name=="bed_bpp":
            results[name]["sample_sha256"] = digest((SAMPLES/"bed_bpp_sample.json").read_bytes())
    report = dict(datasets=results, method=(
        "A FFD, B SA+EP (2x16), C full-width Beam+LNS (8 wide, 4 rounds). Full remaining order each solve. "
        "BED uses mixed carton columns with >=75% support. A uses decreasing footprint. B and C also "
        "try three coarse sorts and the smallest footprints from seeded restarts (3/48 and 8/512). "
        "Every bin verified at individual item level. "
        "first_bin_fill_rate averages first loads. fill_rate includes all residual bins. "
        "Timings cover accepted verifications only. Fleet volume fill, 26480 kg payload proxy, "
        "horizontal rotations only. No vehicle profile or claim of global optimality."))
    REPORT.write_text(json.dumps(report,indent=2,allow_nan=False),encoding="utf8")


def summary():
    report = json.loads(REPORT.read_bytes())
    for dataset in report["datasets"].values():
        for result in dataset["miners"].values():
            result.pop("orders",None)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--extract", action="store_true")
    parser.add_argument("--fetch-wtpack",action="store_true")
    args = parser.parse_args()
    if args.fetch_wtpack:
        raw_source("wtpack",fetch=True)
    if args.extract:
        extract()
    replay()
