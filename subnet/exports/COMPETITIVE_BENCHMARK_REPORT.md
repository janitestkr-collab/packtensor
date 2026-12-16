# PackTensor | Full-order benchmark

20 BED-BPP orders (658 cartons) and 3 synthetic truck scenarios. Lower bin counts win. Equal counts tie even when runtime or first-load fill differs.

| Reference | Baseline | Wins | Ties | Losses | Fewer bins |
|---|---|---:|---:|---:|---:|
| Beam+LNS | FFD | 7 | 16 | 0 | 7 |
| Beam+LNS | BFD | 6 | 17 | 0 | 6 |
| Beam+LNS | EP-Greedy | 4 | 19 | 0 | 4 |
| SA+EP | FFD | 5 | 18 | 0 | 5 |
| SA+EP | BFD | 4 | 19 | 0 | 4 |
| SA+EP | EP-Greedy | 2 | 21 | 0 | 2 |

## Verification and cost

| Solver | BED pallets | Scenario trucks | Verified bins | Rejected proposals | Median solve / order (ms) |
|---|---:|---:|---:|---:|---:|
| FFD | 38 | 6 | 44/44 | 3 | 1.339 |
| BFD | 38 | 5 | 43/43 | 1 | 1.184 |
| EP-Greedy | 38 | 3 | 41/41 | 0 | 1.373 |
| Beam+LNS | 34 | 3 | 37/37 | 0 | 135.547 |
| SA+EP | 36 | 3 | 39/39 | 0 | 119.436 |

**0.404300 ms** median across 4,284 warm verify calls (21 per bin). The pooled median met the <1 ms target. 3 of 115 solver–instance medians were at least 1 ms.

- physics/40ft_freight · BFD · 1.000900 ms
- physics/40ft_freight · Beam+LNS · 1.068300 ms
- physics/insulated_pharma · EP-Greedy · 1.070700 ms

## Every order

Each cell gives **bins / volume used (%)** across the complete shipment. The table includes every baseline tie and win. A pallet and a truck each count as one bin only within their respective tasks.

| Instance | Items | FFD | BFD | EP-Greedy | Beam+LNS | SA+EP |
|---|---:|---:|---:|---:|---:|---:|
| bed_bpp/00108246 | 31 | 2 / 34.94 | 2 / 34.94 | 2 / 34.94 | 1 / 69.88 | 1 / 69.88 |
| bed_bpp/00103725 | 26 | 2 / 30.16 | 2 / 30.16 | 2 / 30.16 | 1 / 60.32 | 1 / 60.32 |
| bed_bpp/00107749 | 25 | 1 / 62.88 | 1 / 62.88 | 1 / 62.88 | 1 / 62.88 | 1 / 62.88 |
| bed_bpp/00103134 | 31 | 2 / 34.12 | 2 / 34.12 | 2 / 34.12 | 2 / 34.12 | 2 / 34.12 |
| bed_bpp/00105949 | 28 | 2 / 30.30 | 2 / 30.30 | 2 / 30.30 | 1 / 60.60 | 2 / 30.30 |
| bed_bpp/00104328 | 39 | 2 / 36.60 | 2 / 36.60 | 2 / 36.60 | 2 / 36.60 | 2 / 36.60 |
| bed_bpp/00104232 | 25 | 1 / 63.18 | 1 / 63.18 | 1 / 63.18 | 1 / 63.18 | 1 / 63.18 |
| bed_bpp/00104754 | 32 | 2 / 36.54 | 2 / 36.54 | 2 / 36.54 | 2 / 36.54 | 2 / 36.54 |
| bed_bpp/00108389 | 35 | 2 / 34.24 | 2 / 34.24 | 2 / 34.24 | 2 / 34.24 | 2 / 34.24 |
| bed_bpp/00103485 | 37 | 2 / 35.93 | 2 / 35.93 | 2 / 35.93 | 2 / 35.93 | 2 / 35.93 |
| bed_bpp/00107300 | 30 | 2 / 32.98 | 2 / 32.98 | 2 / 32.98 | 2 / 32.98 | 2 / 32.98 |
| bed_bpp/00104193 | 37 | 2 / 30.59 | 2 / 30.59 | 2 / 30.59 | 2 / 30.59 | 2 / 30.59 |
| bed_bpp/00107541 | 35 | 2 / 33.61 | 2 / 33.61 | 2 / 33.61 | 2 / 33.61 | 2 / 33.61 |
| bed_bpp/00102704 | 30 | 2 / 36.30 | 2 / 36.30 | 2 / 36.30 | 2 / 36.30 | 2 / 36.30 |
| bed_bpp/00108134 | 31 | 2 / 30.16 | 2 / 30.16 | 2 / 30.16 | 1 / 60.31 | 2 / 30.16 |
| bed_bpp/00104311 | 39 | 2 / 32.56 | 2 / 32.56 | 2 / 32.56 | 2 / 32.56 | 2 / 32.56 |
| bed_bpp/00101752 | 38 | 2 / 36.03 | 2 / 36.03 | 2 / 36.03 | 2 / 36.03 | 2 / 36.03 |
| bed_bpp/00100618 | 40 | 2 / 31.43 | 2 / 31.43 | 2 / 31.43 | 2 / 31.43 | 2 / 31.43 |
| bed_bpp/00104210 | 32 | 2 / 37.38 | 2 / 37.38 | 2 / 37.38 | 2 / 37.38 | 2 / 37.38 |
| bed_bpp/00108042 | 37 | 2 / 35.57 | 2 / 35.57 | 2 / 35.57 | 2 / 35.57 | 2 / 35.57 |
| physics/40ft_freight | 36 | 2 / 30.71 | 1 / 61.42 | 1 / 61.42 | 1 / 61.42 | 1 / 61.42 |
| physics/mixed_ecommerce | 36 | 2 / 31.83 | 2 / 31.83 | 1 / 63.65 | 1 / 63.65 | 1 / 63.65 |
| physics/insulated_pharma | 36 | 2 / 38.27 | 2 / 38.27 | 1 / 76.55 | 1 / 76.55 | 1 / 76.55 |

## Rejected proposals

Failed proposals remain in the audit trail. Only verified final bins count toward fill.

- physics/40ft_freight · FFD · road_tipping × 1
- physics/40ft_freight · BFD · tire_overload × 1
- physics/mixed_ecommerce · FFD · road_tipping × 1
- physics/insulated_pharma · FFD · road_tipping × 1

## Scope and reproducibility

- All checked-in BED-BPP sample rows and all three manifests from the pinned epochs file. OR-Library wtpack has aggregate results only under subnet. No raw instances were available here. No remote miners, network requests, wallet operations or signatures.
- BED uses 1,200 × 800 × 2,000 mm pallets, upward-rounded kg and modeled load limits max(15, 5 × rounded kg). Each solver starts with decreasing-footprint carton columns. The reference miners can search additional columns per the existing BED benchmark. The algorithms have different search budgets.
- FFD is Miner A with inbound orientations. BFD minimizes unused shelf width then depth, allows horizontal turns, prefers stable road orientations and opens shelves inbound first. EP-Greedy uses the first deterministic SA ordering, long side longitudinal. Any rejected truck with no feasible proposal gets one long-side-first retry by the same solver.
- BED uses full-width Beam+LNS (8 wide, 4 rounds) and SA+EP (2 starts, 16 steps). Truck scenarios use the original defaults (8/10 and 6/80). Each solver handles its own residuals. Utilization equals item volume divided by total bin volume.
- Each bin goes through exact verification and its own single-entry commit/reveal settlement. The ten-rule breakdown marks inactive rules as not applicable. BED uses a payload and balance proxy. Vehicle dynamics apply to the truck scenarios, airflow only to the reefer. No hazmat classes are present. This comparison measures packing efficiency under local rules, with no claim of global optimality.
- Solve time covers the full order including candidate checks and retries. Verification time measures verify() alone. The JSON pairs results and timings by instance and solver. Only the measurement block varies with host load.

From subnet, run `python -m packtensor.benchmark_suite --check` to solve again and compare all non-timing results and both published files. Run `python -m packtensor.benchmark_suite --measure` to replace the measurement snapshot. Set OMP_NUM_THREADS, MKL_NUM_THREADS and OPENBLAS_NUM_THREADS to 1.

Result SHA-256 `a295af8820bff6a7acd8e12674fec5dc2c1eb0a395d601bd0ef98b7dd0e0f803`
