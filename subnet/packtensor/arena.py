"""Build the self-contained arena replay from a single finalized head."""
import argparse
import gc
from itertools import combinations_with_replacement, islice
from math import ceil, fsum
from hashlib import sha256
import json
from pathlib import Path
from statistics import median
from time import perf_counter_ns

from .erp import RATES, STANDARDS, law_results, loading_steps
from .incentive import Epoch, commitment, weights_v4, yuma
from .manifest import SCENARIOS, generate, heavy_freight
from .solvers import MinerA_FFD, MinerB_ExtremePointsSA, MinerC_WallBeamLNS, MinerD_Cheater
from .testnet import finalized
from .verifier import HAZMAT_POLICY, LAWS, LAWS_10, MU, verify
from .carbon import savings
from .real_benchmarks import summary
from .vehicle_dynamics import G, GRADE_PROFILES


def benchmark(seed):
    samples = []
    for i in range(100):
        m = generate(seed, i%3, i+1)
        # Independent challenge per solve, including complete wall solutions.
        layout = (MinerA_FFD().solve(m) if i%2 else
                  MinerC_WallBeamLNS().solve(m,beam_width=2,rounds=1))
        start = perf_counter_ns()
        r = verify(m,layout)
        samples.append((perf_counter_ns()-start)/1e6)
        if not r["valid"]:
            raise ValueError((i,r))
    return dict(n=len(samples),median_ms=median(samples),p95_ms=sorted(samples)[94],
                max_ms=max(samples),samples_ms=samples)


def transport(m, verdict):
    if not verdict["stranded"]:
        return dict(trucks=1, second_truck=[])
    sub = {**m,"boxes":[b for b in m["boxes"] if b["id"] in verdict["stranded"]]}
    plan = MinerC_WallBeamLNS().solve(sub)
    check = verify(sub,plan)
    if not check["valid"] or check["stranded"]:
        raise ValueError("Residual shipment unverified")
    return dict(trucks=2, second_truck=plan)


def axle_attack():
    m = heavy_freight()
    uid = "axle_overload"
    baseline = MinerA_FFD().solve(m)
    layout = MinerD_Cheater().solve(m, baseline, uid)
    inbox = Epoch(m)
    nonce = m["seed"]
    inbox.commit(uid, commitment(m, uid, layout, nonce))
    inbox.close()
    inbox.reveal(uid, layout, nonce)
    r = inbox.settle()[uid]
    if r.get("violation_type") != uid or r["score"]:
        raise ValueError("drive overload escaped detection")
    return dict(**r, manifest=m, layout=layout, baseline=baseline, nonce=nonce,
                commit=inbox.seals[uid])


def hazmat_attack():
    uid = "hazmat_segregation"
    boxes = [dict(id=k, size=[500,500,250], kg=100, item_class="drum", rotations=2,
                  max_load_kg=0, hazmat_class=k) for k in ("3","5.1")]
    m = dict(name="Hazmat segregation", container=[1000,500,500], boxes=boxes,
             seed=sha256(uid.encode()).hexdigest())
    baseline = MinerA_FFD().solve(dict(m,boxes=boxes[:1]))
    layout = MinerD_Cheater().solve(m,baseline,uid)
    if not verify(m,baseline)["valid"]:
        raise ValueError("Invalid hazmat baseline")
    samples = []
    seal = commitment(m,uid,layout,m["seed"])
    for _ in range(100):
        inbox = Epoch(m,allow_empty_reference=True)
        inbox.commit(uid,seal)
        inbox.close()
        inbox.reveal(uid,layout,m["seed"])
        r = inbox.settle()[uid]
        if r.get("violation_type") != "hazmat_segregation_prohibited" or r["score"]:
            raise ValueError("Invalid hazmat challenge")
        samples.append(r["verify_ms"])
    return dict(r, manifest=m, layout=layout, baseline=baseline, nonce=m["seed"], commit=seal,
                hazmat_policy=HAZMAT_POLICY,
                verify_ms=median(samples), timing="median reveal and settlement, ms",
                n=len(samples),max_ms=max(samples),samples_ms=samples)


def grade_comparison(m,layout):
    # Keep demand visible even when a tip violation ends verification early.
    units = verify(m,layout)["road_securement"]["units"]
    unblocked = [b for b in m["boxes"] if b["id"] in units and not units[b["id"]]["blocking"]["-x"]]
    comparison = {}
    for profile,grade in GRADE_PROFILES.items():
        r = verify(dict(m,grade_profile=profile),layout)
        margins = [MU[b.get("material","carton_on_plywood")]*grade["cos_theta"]/100
                   -grade["braking_g"] for b in unblocked]
        comparison[profile] = dict(**grade,valid=r["valid"],violation_type=r.get("violation_type"),
            offending_box_ids=r.get("offending_box_ids",[]),
            forward_lashing_daN=sum(ceil(max(0,-margin)*b["kg"]*G/10)
                                    for b,margin in zip(unblocked,margins)),
            min_friction_margin_g=min(margins,default=None))
    return comparison


def run_epoch(m):
    layouts, solve_ms = {}, {}
    for uid,miner in zip("ABC", (MinerA_FFD(),MinerB_ExtremePointsSA(),MinerC_WallBeamLNS())):
        start = perf_counter_ns()
        layouts[uid] = miner.solve(m)
        solve_ms[uid] = (perf_counter_ns()-start)/1e6
    for mode in MinerD_Cheater.attacks(m):
        layouts[mode] = MinerD_Cheater().solve(m,layouts["C"],mode)
    epoch = Epoch(m)
    # Public replay salts only. Production miners must use private fresh nonces.
    nonces = {uid:sha256((uid+m["seed"]).encode()).hexdigest() for uid in layouts}
    for uid,layout in layouts.items():
        epoch.commit(uid,commitment(m,uid,layout,nonces[uid]))
    epoch.close()
    # Reclaim solver temporaries before timing reveals in the offline replay.
    gc.collect()
    for uid in reversed(layouts):
        epoch.reveal(uid,layouts[uid],nonces[uid])
    results = epoch.settle()
    miners, attacks = {}, {}
    for uid,r in results.items():
        record = dict(**r,layout=layouts[uid],commit=epoch.seals[uid],nonce=nonces[uid])
        if uid in solve_ms:
            if not r["valid"]:
                raise ValueError((uid,r))
            record.update(transport(m,r),fill_pct=100*r["utilization"],solve_ms=solve_ms[uid])
            record.update(loading_sequence=loading_steps(m,layouts[uid],r),
                          laws_9=law_results(m,r),laws_10=law_results(m,r,include_hazmat=True))
            if record["second_truck"]:
                second = record["second_truck"]
                second_result = verify(m,second)
                record["second_loading_sequence"] = loading_steps(m, second, second_result)
                record["second_vehicle_dynamics"] = second_result.get("vehicle_dynamics")
            miners[uid] = record
        else:
            if r.get("violation_type") != MinerD_Cheater.extra_modes.get(uid, uid) or r["score"]:
                raise ValueError((uid,r))
            attacks[uid] = record
    votes = [results[uid]["score"] for uid in ("A","B","C","overlap")]
    ranks = yuma([votes],[1])
    saved = miners["A"]["trucks"] - miners["C"]["trucks"]
    aero = miners["C"]["vehicle_dynamics"]["aerodynamics"]
    return dict(manifest=m,miners=miners,attacks=attacks,
                carbon=savings(miners["A"]["trucks"],miners["C"]["trucks"],
                               sum(b["kg"] for b in m["boxes"])),
                grade_profiles=grade_comparison(m,miners["C"]["layout"]),
                laws_10=miners["C"]["laws_10"],
                cruise_comparison=dict(trucks_saved=saved, speed_kmh=aero["speed_kmh"],
                                       avoided_drag_power_kW=saved*aero["P_drag_kW"]),
                vehicle_dynamics=miners["C"]["vehicle_dynamics"],
                laws_9=miners["C"]["laws_9"], loading_sequence=miners["C"]["loading_sequence"],
                local_uids=["A","B","C","D"],yuma=ranks,
                weights_plan=weights_v4([0,1,2,3],ranks,version_key=0))


def sybil_invariance(epoch):
    """Re-settle B against 1, 5 and 100 distinct C geometries in receipt order."""
    m = epoch["manifest"]
    c = epoch["miners"]["C"]["layout"]
    walls = sorted({p["pos"][0] for p in c})
    # Audit replay: five two-sided splits followed by 95 lexicographic vectors.
    splits = [(-4,)*q + (4,)*(len(walls)-q) for q in range(1, 6)]
    more = (v for v in combinations_with_replacement(range(-4,5), len(walls))
            if v[0] == -4 and v[-1] > -4 and v not in splits)
    layouts = {"B": epoch["miners"]["B"]["layout"]}
    for i, shifts in enumerate(splits + list(islice(more, 95))):
        dx = dict(zip(walls, shifts))
        layouts[i] = [dict(p, pos=[x+dx[x], y, z])
                      for p in c for x,y,z in [p["pos"]]]
    totals = []
    for count in (1, 5, 100):
        inbox = Epoch(m)
        members = ["B", *range(count)]
        for uid in members:
            inbox.commit(uid, commitment(m, uid, layouts[uid], str(uid)))
        inbox.close()
        for uid in reversed(members):
            inbox.reveal(uid, layouts[uid], str(uid))
        results = inbox.settle()
        if not all(r["valid"] and r["score"] > 0 for r in results.values()):
            raise ValueError("Perturbation did not produce distinct eligible submissions")
        if len({results[k]["score"] for k in range(count)}) != 1:
            raise ValueError("Unequal perturbation shares")
        ranks = yuma([[results[k]["score"] for k in members]], [1])
        totals.append(fsum(ranks[1:]))
    passed = all(abs(value - .5) <= 1e-9 for value in totals)
    return dict(cluster_sizes=[1,5,100], normalized_cluster_rewards=totals,
                max_shift_mm=4, relative_shift_mm=8, wall_count=len(walls),
                guarantee_scope=(
                    "Within a fixed positive 5 bp gain band and truck tier, each distinct "
                    "multiset of oriented dimensions and cargo attributes earns pool/F "
                    "for F families. Each of its K distinct eligible layouts earns pool/(F*K). "
                    "Any valid coordinate-only changes preserve the family regardless of order. "
                    "Exact copies pay only the first valid commitment. With one validator and "
                    "B and C in two separate tied families, the C family keeps 50%. "
                    "This does not protect individual UIDs within a family, changes of orientation "
                    "or cargo, multi-validator clipping or integer weight quantization."),
                tolerance=1e-9, passed=passed)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--offline",action="store_true")
    parser.add_argument("--replay-snapshot",type=Path,help="Reuse an existing chain seed")
    parser.add_argument("--output",type=Path,default=Path("exports/epochs.json"))
    args = parser.parse_args()
    chain = (json.loads(args.replay_snapshot.read_text(encoding="utf-8"))["chain"]
             if args.replay_snapshot else finalized(args.offline))
    seed = chain["seed_hash"]
    print(chain,flush=True)
    epochs = [run_epoch(generate(seed,i)) for i in range(len(SCENARIOS))]
    bench = benchmark(seed)
    print({k:v for k,v in bench.items() if k!="samples_ms"})
    for e in epochs:
        print(e["manifest"]["name"],[(k,round(r["fill_pct"],3),r["trucks"],
              len(r["stranded"]),r["verify_ms"]) for k,r in e["miners"].items()],
              [(k,r["verify_ms"]) for k,r in e["attacks"].items()])
    payload = dict(schema_version=1,units="mm, kg, ms",chain=chain,benchmark=bench,
                   laws_9=LAWS, standards_citations=STANDARDS, reference_freight_rates=RATES,
                   synthetic_cargo=True, mode="local-replay", epochs=epochs, onchain_live=None,
                   signed=False, broadcast=False, hazmat_policy=HAZMAT_POLICY,
                   laws_10=LAWS_10,real_benchmarks=summary(),
                   attacks={"axle_overload":axle_attack(),"hazmat_segregation":hazmat_attack()},
                   sybil_invariance=[sybil_invariance(e) for e in epochs])
    args.output.parent.mkdir(exist_ok=True,parents=True)
    args.output.write_text(json.dumps(payload,allow_nan=False,indent=2)+"\n",encoding="utf-8")


if __name__ == "__main__":
    main()
