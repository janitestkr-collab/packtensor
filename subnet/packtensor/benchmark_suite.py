"""Offline full-order comparison. Run from subnet with python -m packtensor.benchmark_suite."""
import argparse
from collections import Counter
import json
from math import prod
from pathlib import Path
from statistics import median
from time import perf_counter_ns

from .erp import law_results
from .incentive import Epoch, commitment
from .manifest import SCENARIOS
from .real_benchmarks import (SAMPLES, SOURCES, boxes, carton_candidates, digest,
                              full_walls, orders_for, unpack)
from .solvers import (MinerA_FFD, MinerB_ExtremePointsSA, MinerC_WallBeamLNS,
                      expand, extreme, stacks)
from .verifier import LAWS_10, verify

EXPORTS = Path(__file__).resolve().parents[1] / "exports"
ARCHIVE = EXPORTS / "competitive_benchmark.json"
REPORT = EXPORTS / "COMPETITIVE_BENCHMARK_REPORT.md"
PIN = "d3b670251dc1c86ab63710ecfd6adf4e7c6394c754b2acd153803b26349d1c32"
BASELINES = ("FFD", "BFD", "EP-Greedy")
MINERS = ("Beam+LNS", "SA+EP")
SOLVERS = BASELINES + MINERS
REPEATS = 21


def encode(value):
    return (json.dumps(value, sort_keys=True, indent=2, allow_nan=False) + "\n").encode()


def instances():
    # No network or parent cache. The OR-Library summary has no item rows.
    raw = (EXPORTS / "epochs.json").read_bytes()
    if digest(raw) != PIN:
        raise ValueError("epochs.json differs from the pinned scenario source")
    replay = json.loads(raw)
    scenarios = [e["manifest"] for e in replay["epochs"]]
    if [m["scenario_id"] for m in scenarios] != [s[0] for s in SCENARIOS]:
        raise ValueError("Incomplete scenario set")
    for order in orders_for("bed_bpp"):
        key = "bed_bpp/" + order["id"]
        inventory = [dict(b, item_class="carton") for b in boxes(order)]
        inventory.sort(key=lambda b: digest((key + "/" + b["id"]).encode()))
        yield key, dict(container=SOURCES["bed_bpp"]["container"], boxes=inventory, seed=key)
    for m in scenarios:
        yield "physics/" + m["scenario_id"], m


def best_fit(m):
    """Decreasing stack volume within each stop. Tightest feasible shelf first."""
    length, width, _ = m["container"]
    shelves, plan = [], []
    end = 0
    for column in stacks(m):
        a, b, _ = column[0]["size"]
        choices = [(u, v) for u, v in dict.fromkeys(((a, b), (b, a))) if v <= width]
        if m.get("road_securement"):
            # Prefer free-standing stacks when a blocking neighbour is uncertain.
            h = max(t["size"][2] for t in column)
            stable = [(u, v) for u, v in choices if 8*h <= 10*u and 5*h <= 10*v]
            choices = stable or choices
        fits = [(width-y-v, depth-u, i, u, v)
                for i, (_, depth, y) in enumerate(shelves) for u, v in choices
                if u <= depth and y+v <= width]
        if fits:
            _, _, i, u, v = min(fits)
        else:
            choices = [(u, v) for u, v in choices if end + u <= length]
            if not choices:
                continue
            u, v = choices[0]
            i = len(shelves)
            shelves.append([end, u, 0])
            end += u
        x, _, y = shelves[i]
        plan.append((x, y, u, v, column))
        shelves[i][2] += v
    return expand(m, plan)


def propose(name, m, bed):
    if name == "FFD":
        return MinerA_FFD().solve(m)
    if name == "BFD":
        return best_fit(m)
    if name == "EP-Greedy":
        # The deterministic initial state of SA, before shuffling or annealing.
        return extreme(m, [(c, c[0]["size"][0] < c[0]["size"][1]) for c in stacks(m)])
    if name == "SA+EP":
        return MinerB_ExtremePointsSA().solve(m, **(dict(starts=2, steps=16) if bed else {}))
    if name == "Beam+LNS":
        opts = dict(beam_width=8, rounds=4, wall_builder=full_walls) if bed else {}
        return MinerC_WallBeamLNS().solve(m, **opts)
    raise ValueError(name)


def candidates_for(name, m, bed, uid):
    for workload, contents in (carton_candidates(m, uid) if bed else [(m, None)]):
        layout = propose(name, workload, bed)
        yield list(unpack(layout, contents)) if contents is not None else layout


def solve(name, manifest, bed):
    """Same solver on every residual, with the existing BED carton search budgets."""
    remaining = manifest["boxes"]
    uid = {"Beam+LNS": "C", "SA+EP": "B"}.get(name, "A")
    rejected = Counter()
    loads = []
    while remaining:
        m = dict(manifest, boxes=remaining)
        best, selected = 0, None
        for layout in candidates_for(name, m, bed, uid):
            verdict = verify(m, layout)
            if not verdict["valid"]:
                rejected[verdict["violation_type"]] += 1
            elif verdict["volume_mm3"] > best:
                best, selected = verdict["volume_mm3"], layout
                if not verdict["stranded"]:
                    break
        if selected is None and not bed:
            # Retry a rejected truck with the same solver and the long side
            # longitudinal. Always judge against the original manifest.
            turned = [dict(b, size=sorted(b["size"][:2], reverse=True) + b["size"][2:])
                      for b in remaining]
            layout = propose(name, dict(m, boxes=turned), bed)
            verdict = verify(m, layout)
            if verdict["valid"]:
                selected = layout
            else:
                rejected[verdict["violation_type"]] += 1
        if selected is None:
            raise ValueError((name, m.get("name", m["seed"]), len(remaining), dict(rejected)))
        loads.append((m, selected))
        packed = {p["id"] for p in selected}
        remaining = [b for b in remaining if b["id"] not in packed]
    return loads, dict(rejected)


def audit_bin(m, layout):
    # Separate elections avoid disqualifying different algorithms for identical results.
    inbox = Epoch(m, allow_empty_reference=True)
    inbox.commit(1, commitment(m, 1, layout, "benchmark"))
    inbox.close()
    inbox.reveal(1, layout, "benchmark")
    receipt = inbox.settle()[1]
    if not receipt["valid"] or "layout_hash" not in receipt:
        raise ValueError(receipt.get("violation_type", "missing geometry hash"))
    laws = law_results(m, receipt, include_hazmat=True)
    if set(laws) != set(LAWS_10) or not set(laws.values()) <= {"passed", "not_applicable"}:
        raise ValueError(laws)
    expected = verify(m, layout)
    samples = []
    for _ in range(REPEATS):
        start = perf_counter_ns()
        actual = verify(m, layout)
        samples.append(perf_counter_ns() - start)
        if not actual["valid"] or actual != expected:
            raise ValueError("Invalid or nondeterministic verdict")
    return laws, samples


def evaluate(name, manifest, bed):
    start = perf_counter_ns()
    loads, rejected = solve(name, manifest, bed)
    solve_ns = perf_counter_ns() - start
    inventory = Counter(b["id"] for b in manifest["boxes"])
    shipped = Counter(p["id"] for _, layout in loads for p in layout)
    if not inventory or inventory != shipped or max(inventory.values()) != 1:
        raise ValueError("Inventory mismatch")
    samples, laws = [], []
    for m, layout in loads:
        status, times = audit_bin(m, layout)
        samples.extend(times)
        laws.append(status)
    layouts = [layout for _, layout in loads]
    volume = sum(prod(b["size"]) for b in manifest["boxes"])
    result = dict(bins=len(loads), utilization_pct=100*volume/(len(loads)*prod(manifest["container"])),
                  layouts_sha256=digest(json.dumps(layouts, sort_keys=True).encode()),
                  verified_bins=len(laws), law_pass_pct=100*len(laws)/len(loads),
                  laws_by_bin=laws, rejected_proposals=rejected)
    return result, dict(solve_ms=solve_ns/1e6, verify_median_ms=median(samples)/1e6), samples


def standings(rows, miner, baseline):
    deltas = [row["solvers"][baseline]["bins"] - row["solvers"][miner]["bins"] for row in rows]
    return dict(wins=sum(x > 0 for x in deltas), ties=deltas.count(0),
                losses=sum(x < 0 for x in deltas), bins_saved=sum(deltas))


def measure():
    rows, times, samples = [], {}, []
    for key, m in instances():
        if key in times:
            raise ValueError("Duplicate case " + key)
        results, times[key] = {}, {}
        before = digest(encode(m))
        for name in SOLVERS:
            row, timing, elapsed = evaluate(name, m, key.startswith("bed_bpp/"))
            if digest(encode(m)) != before:
                raise ValueError("Solver mutated its input")
            results[name] = row
            row["bins_saved_vs_ffd"] = results["FFD"]["bins"] - row["bins"]
            times[key][name] = timing
            samples.extend(elapsed)
        rows.append(dict(instance=key, items=len(m["boxes"]), manifest_sha256=before, solvers=results))
        print(key, *(results[name]["bins"] for name in SOLVERS), flush=True)
    matchups = {a: {b: standings(rows, a, b) for b in BASELINES} for a in MINERS}
    quality = dict(epochs_sha256=PIN, bed_sha256=digest((SAMPLES / "bed_bpp_sample.json").read_bytes()),
                   instances=rows, matchups=matchups, signed=False, broadcast=False)
    timings = dict(instances=times, samples_per_bin=REPEATS, samples=len(samples),
                   verifier_median_ms=median(samples)/1e6)
    return dict(results=quality, results_sha256=digest(encode(quality)), timings=timings)


def render(data):
    quality, timings = data["results"], data["timings"]
    rows, times = quality["instances"], timings["instances"]
    bed = [row for row in rows if row["instance"].startswith("bed_bpp/")]
    physics = [row for row in rows if row not in bed]
    latency = timings["verifier_median_ms"]
    misses = [(key, name, v["verify_median_ms"]) for key, group in times.items()
              for name, v in group.items() if v["verify_median_ms"] >= 1]
    lines = [
        "# PackTensor | Full-order benchmark", "",
        f"{len(bed)} BED-BPP orders ({sum(r['items'] for r in bed)} cartons) and "
        f"{len(physics)} synthetic truck scenarios. Lower bin counts win. "
        "Equal counts tie even when runtime or first-load fill differs.", "",
        "| Reference | Baseline | Wins | Ties | Losses | Fewer bins |",
        "|---|---|---:|---:|---:|---:|",
    ]
    for name in MINERS:
        for other in BASELINES:
            m = quality["matchups"][name][other]
            lines.append(f"| {name} | {other} | {m['wins']} | {m['ties']} | "
                         f"{m['losses']} | {m['bins_saved']} |")
    lines += [
        "", "## Verification and cost", "",
        "| Solver | BED pallets | Scenario trucks | Verified bins | Rejected proposals | Median solve / order (ms) |",
        "|---|---:|---:|---:|---:|---:|",
    ]
    for name in SOLVERS:
        pallets, trucks = [sum(r["solvers"][name]["bins"] for r in subset) for subset in (bed, physics)]
        count = sum(r["solvers"][name]["verified_bins"] for r in rows)
        rejected = sum(sum(r["solvers"][name]["rejected_proposals"].values()) for r in rows)
        elapsed = median(v[name]["solve_ms"] for v in times.values())
        lines.append(f"| {name} | {pallets} | {trucks} | {count}/{pallets+trucks} | "
                     f"{rejected} | {elapsed:.3f} |")
    lines += [
        "", f"**{latency:.6f} ms** median across {timings['samples']:,} warm verify calls "
        f"({timings['samples_per_bin']} per bin). The pooled median "
        f"{'met' if latency < 1 else 'missed'} the <1 ms target. "
        f"{len(misses)} of {len(rows)*len(SOLVERS)} solver–instance medians were at least 1 ms.", "",
    ]
    for key, name, ms in sorted(misses):
        lines.append(f"- {key} · {name} · {ms:.6f} ms")
    lines += [
        "", "## Every order", "",
        "Each cell gives **bins / volume used (%)** across the complete shipment. "
        "The table includes every baseline tie and win. "
        "A pallet and a truck each count as one bin only within their respective tasks.", "",
        "| Instance | Items | " + " | ".join(SOLVERS) + " |",
        "|---|---:|" + "---:|" * len(SOLVERS),
    ]
    for row in rows:
        cells = [f"{r['bins']} / {r['utilization_pct']:.2f}" for r in
                 (row["solvers"][name] for name in SOLVERS)]
        lines.append(f"| {row['instance']} | {row['items']} | " + " | ".join(cells) + " |")
    lines += ["", "## Rejected proposals", "",
              "Failed proposals remain in the audit trail. Only verified final bins count toward fill.", ""]
    for row in rows:
        for name in SOLVERS:
            for reason, count in sorted(row["solvers"][name]["rejected_proposals"].items()):
                lines.append(f"- {row['instance']} · {name} · {reason} × {count}")
    lines += [
        "", "## Scope and reproducibility", "",
        "- All checked-in BED-BPP sample rows and all three manifests from the pinned epochs file. "
        "OR-Library wtpack has aggregate results only under subnet. No raw instances were available here. "
        "No remote miners, network requests, wallet operations or signatures.",
        "- BED uses 1,200 × 800 × 2,000 mm pallets, upward-rounded kg and modeled load limits "
        "max(15, 5 × rounded kg). Each solver starts with decreasing-footprint carton columns. "
        "The reference miners can search additional columns per the existing BED benchmark. "
        "The algorithms have different search budgets.",
        "- FFD is Miner A with inbound orientations. BFD minimizes unused shelf width then depth, "
        "allows horizontal turns, prefers stable road orientations and opens shelves inbound first. "
        "EP-Greedy uses the first deterministic SA ordering, long side longitudinal. "
        "Any rejected truck with no feasible proposal gets one long-side-first retry by the same solver.",
        "- BED uses full-width Beam+LNS (8 wide, 4 rounds) and SA+EP (2 starts, 16 steps). "
        "Truck scenarios use the original defaults (8/10 and 6/80). Each solver handles its own residuals. "
        "Utilization equals item volume divided by total bin volume.",
        "- Each bin goes through exact verification and its own single-entry commit/reveal settlement. "
        "The ten-rule breakdown marks inactive rules as not applicable. BED uses a payload and balance proxy. "
        "Vehicle dynamics apply to the truck scenarios, airflow only to the reefer. No hazmat classes are "
        "present. This comparison measures packing efficiency under local rules, with no claim of global optimality.",
        "- Solve time covers the full order including candidate checks and retries. Verification time measures "
        "verify() alone. The JSON pairs results and timings by instance and solver. "
        "Only the measurement block varies with host load.",
        "", "From subnet, run `python -m packtensor.benchmark_suite --check` to solve again and compare "
        "all non-timing results and both published files. Run `python -m packtensor.benchmark_suite --measure` "
        "to replace the measurement snapshot. Set OMP_NUM_THREADS, MKL_NUM_THREADS and OPENBLAS_NUM_THREADS to 1.",
        "", f"Result SHA-256 `{data['results_sha256']}`", "",
    ]
    return "\n".join(lines).encode("utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--measure", action="store_true", help="replace archived results and timings")
    modes.add_argument("--check", action="store_true", help="compare to a frozen run without writing")
    args = parser.parse_args()
    fresh = measure()
    print("Fresh verify median (ms)", fresh["timings"]["verifier_median_ms"])
    if args.check or (ARCHIVE.exists() and not args.measure):
        saved = json.loads(ARCHIVE.read_bytes())
        if (saved["results"] != fresh["results"] or saved["results_sha256"] != fresh["results_sha256"]
                or saved["timings"]["samples_per_bin"] != REPEATS
                or saved["timings"]["samples"] != fresh["timings"]["samples"]):
            raise ValueError("Benchmark drift. Inspect differences before refreshing.")
        if ARCHIVE.read_bytes() != encode(saved) or REPORT.read_bytes() != render(saved):
            raise ValueError("Archive formatting or report differs from the snapshot")
        print("Reproduced", fresh["results_sha256"], "with archived timings unchanged")
    else:
        markdown = render(fresh)
        ARCHIVE.write_bytes(encode(fresh))
        REPORT.write_bytes(markdown)
        print("Wrote", ARCHIVE.name, REPORT.name)


if __name__ == "__main__":
    main()
