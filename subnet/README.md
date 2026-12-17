# PackTensor engine

## Verification & Portfolio-v1 Summary

Run from `subnet/` with Python 3.12 and single-threaded BLAS (`OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1`):

    python -m pytest -q
    python -m packtensor.benchmark_suite --check
    python -m packtensor.replay_portfolio --check exports/portfolio_v1/index.json
    python examples/portfolio_guest.py --self-test

- **Test suite (`344/344 PASS`, `0` skipped):** `307` prior (including `30` adversarial defense regressions in `tests/test_adversarial_gaming_defense.py` and `3` benchmark suite checks in `tests/test_competitive_benchmark.py`) + `37` `portfolio-v1` tests (`tests/test_bounds.py` `7`, `tests/test_portfolio.py` `17`, `tests/test_season.py` `13`). Standard local `pytest` creates ephemeral test wallets in pytest `tmp_path` (`tests/test_testnet_deploy.py`) and deterministic in-memory test keypairs (`tests/test_season.py`), never touching `.keys/` or broadcasting. For strict zero-write / zero-key-gen audit environments, run the read-only CLI verifiers (`benchmark_suite --check`, `replay_portfolio --check`, `portfolio_guest.py --self-test`) or apply a read-only/mocked keypair harness.
- **23-order benchmark (`benchmark_suite --check`, SHA-256 `a295af8820bff6a7acd8e12674fec5dc2c1eb0a395d601bd0ef98b7dd0e0f803`):** `Beam+LNS` vs `FFD` `7W/16T/0L` (`-7` bins), vs `BFD` `6W/17T/0L` (`-6`), vs `EP-Greedy` `4W/19T/0L` (`-4`; all 3 synthetic truck scenarios tie `EP-Greedy`). `SA+EP` vs `FFD` `5/18/0`, vs `BFD` `4/19/0`, vs `EP-Greedy` `2/21/0`. Single-bin `verify()` pooled median is `0.404300 ms` across `4,284` warm calls (`3/115` solver-instance medians `>= 1 ms`), reported separately from full-order solve time (`1.184–135.547 ms`).
- **`portfolio-v1` offline 30-seed pilot (`exports/portfolio_v1/`, `policy_hash = 04d1fab32c3d...`, `final_root = bbcc3c04ad0a...`, `FIXTURE`, `signed=false`, `broadcast=false`):** policy hashes `14` core subnet modules (including `manifest.py`, `incentive.py`, `protocol.py`, `validator_node.py`, `vehicle_dynamics.py`, `replay_portfolio.py`), `requirements.txt`, and `runtime_dependencies`. Results: `346/360` (`96.11%`) comparable orders (`FFD: 2`, `BFD: 6`, `EP-Greedy: 6` failures), `189/346` (`54.62%`) mathematically proven minimum (`U == LB`), `P0 512 -> Portfolio 511` trucks (`1` truck saved vs `P0`; `Best single solver = 511`, `Single-host union = 511`, `346/346` match vs centralized single-host union, reusing the same solver candidates; `replay_portfolio --check` independently verifies every stored `SA+EP` and `Beam+LNS` full-order layout witness via original `verify()` + exact box-ID partition, deterministic Miner B/C/A submission links, `best_single_bins = min(verified solvers)`, recomputed `single_host_union_bins` set-cover DP, and all `pilot_summary.json` totals), `1/30` positive round (`round_08`, `SET_WEIGHTS`), `29/30` abstained rounds (`ABSTAIN`), `0` non-example multi-pattern cooperative orders -> honestly **`FROZEN_OFFLINE`** (never broadcast to NetUID 730). Timing scopes separate `reference_build_ms` (`7,964.01 ms` total) from `combine_and_verify_ms` (`11,758.70 ms` total), and `estimated_serialized_bytes_total` (`4,881,821` bytes) is an offline canonical JSON byte-length estimate rather than measured multi-host wire traffic.
- **Mandatory synthetic 6-box witness (`fixture_6box.json`, `FIXTURE`, excluded from pilot/chain samples):** `[6,5,3,2,2,2]x1000 mm` in `10000x1000x1000 mm` gives `b = 3`, `B({B}) = B({C}) = 3`, `U = LB = 2` (`Minimum proven under this model`), `phi_B = phi_C = 1/2`, `phi_A = 0`, `Delta_B = Delta_C = 1`.
- **Evidence tiers (derived strictly from verified evidence; self-promotion rejected):** `FIXTURE` (unsigned), `REPLAY` (sr25519 request/reply transcripts verified offline with scored layouts derived directly from verified reveal envelopes), `ANCHORED` (requires `REPLAY` plus an explicit runtime commitment verifier, policy validator signer, and external chain verifier on every anchored round; `ABSTAIN` rounds are never promoted to `ANCHORED`, and offline `replay_portfolio --check` without a live runtime & chain verifier rejects any `ANCHORED` claim). Historical `v1` NetUID 730 `#8,673,840 -> #8,674,015` is not retroactively linked to `portfolio-v1`.

## Quickstart

    python -m pip install -r requirements.txt
    python examples/custom_miner_template.py --self-test
    python examples/custom_miner_template.py --serve --port 8104

Edit `pack(manifest)` in the template. With dependencies installed, run
`.\scripts\run_miner.ps1` or `sh scripts/run_miner.sh` for both steps.
The loopback server pins the demo validator by default. For another validator,
append `--validator <trusted-SS58>`. Give the validator operator the printed
address for `--peer 4:<address>:127.0.0.1:8104` on the same host (use an
available UID). Each start creates a fresh HTTP identity. This does not
register a UID on chain.

## Engine

Run from this directory with Python 3.12.
The committed replay is self-contained. Tests use loopback only.

    python -m pytest -v
    python -m packtensor.vectors
    python -m packtensor.arena --offline --output exports/offline.json
    python -m packtensor.arena
    python -m packtensor.testnet head
    python -m packtensor.testnet register-subnet
    python -m packtensor.testnet register --netuid 7
    python -m packtensor.testnet set-weights --netuid 7 --weights '{"1":1,"2":3}'

To remeasure the same challenges without fetching a new block, run
`python -m packtensor.arena --replay-snapshot exports/epochs.json`.
The shared `exports/verifier_vectors.json` contains 46 raw manifest/layout pairs
and Python verdicts under `cases[].expected`. Compare validity and the first
violation before comparing any optional numeric fields. A valid partial
shipment records missing IDs under stranded. A zero-height cycle is invalid.

The default arena command replaces exports/epochs.json. Its sole RPC call reads
[chain_getFinalizedHead](https://polkadot.js.org/docs/kusama/rpc/#getfinalizedhead)
from the pinned testnet host. A network failure leaves chain.block_hash null
and labels the deterministic local seed offline. The manifest block_hash is
the challenge seed input. Always check chain.source for provenance.

## Live processes and freight API

From this directory with the virtual environment active, initialize the
testnet-only wallet once if needed. The demo starts four OS processes on
ephemeral loopback ports, runs five epochs and shuts down the miners.

    python scripts/testnet_deploy.py --init-keys
    python -m packtensor.demo
    python scripts/testnet_deploy.py --dry-run --runtime-proof exports/live_runtime_proof.json

The demo uses three pinned miner hotkeys plus a disposable cheating peer.
Each epoch mixes a fresh salt with the finalized test.finney head. Standard
and irregular loads alternate. The signed receipts include commit order,
openings, phase timings, errors and single-validator Yuma weights. An epoch
without positive gains abstains. Demo UIDs are local. The dry run checks
the last receipt against the wallet, recomputes the votes and reads chain
metadata. The registration plan uses example IDs until registration.

For a persistent demo, run each miner in a separate terminal.

    python -m packtensor.miner_server --role beam_lns --port 8101 --hotkey miner1
    python -m packtensor.miner_server --role sa_ep --port 8102 --hotkey miner2
    python -m packtensor.miner_server --role baseline --port 8103 --hotkey miner3

In PowerShell, run the validator followed by the gateway. Use `--epochs 0`
for continuous validation, or `--offline` for an explicit test seed.

    $nodes = @('--peer','1:miner1:127.0.0.1:8101','--peer','2:miner2:127.0.0.1:8102','--peer','3:miner3:127.0.0.1:8103')
    python -m packtensor.validator_node @nodes --epochs 5
    python -m packtensor.gateway @nodes --port 8090

Send a synthetic load from another PowerShell terminal.

    $body = '{"container":[1200,800,900],"boxes":[{"id":"P1","size":[1000,700,750],"rotations":2,"kg":120,"max_load_kg":0,"item_class":"carton"}]}'
    Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8090/v1/pack' -ContentType 'application/json' -Body $body

Use 1–40 unique boxes, integer mm and kg, and 2 or 6 rotations. For each
truck the API selects the highest verified volume and dispatches stranded
cargo again. Multiple trucks return parallel layout and winning UID arrays,
aggregate fill and a fleet hash. The count describes this feasible plan
without an optimality guarantee. Invalid input returns 400. If any cargo
cannot be assigned to a verified truck the request returns 422.

Keep this HTTP demo on trusted loopback. The gateway has no customer auth,
TLS or billing. It shares inventory with the configured peers. Signed miner
requests expire after 60 seconds and replay state is process-local.

### Partner order profiles

POST an object with `format` and one `data` or `payload` field to the same endpoint.
The original native manifest is still supported. For example, in PowerShell:

    $body = @{format='edi204'; data=(Get-Content -Raw samples/tender.edi)} | ConvertTo-Json
    Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8090/v1/pack' -ContentType 'application/json' -Body $body

- `edi204` accepts one [4010 tender](https://www.stedi.com/edi/x12-004010/204)
  with * and ~ separators. See `samples/tender.edi`. B204 identifies the
  tender. N711 DV/RE and N715 04000 select the equipment profile. S501
  supplies the delivery sequence. Only delivery LAD lines are counted.
  LAD02 is quantity, LAD03/04 is unit weight (K or L), LAD08 is SKU.
  The corresponding L502 descriptions carry LxWxH MM in the same order.
  That dimensions convention is a partner extension.
- `shopify` accepts an enriched fulfillment order object or its JSON text.
  See `samples/fulfillment.json`. Supply SKU, grams, quantity and dimensions_mm
  per line. Dimensions, stop_seq, fragile, material and stacking limits may
  require warehouse data beyond the standard order. Fragile means zero
  supported mass. Grams and pounds round up to integer kg per unit.
- `csv` accepts WMS export text with the exact header fields illustrated
  in `samples/wms.csv`. All profiles expand repeated units before validation.
  IDs must remain unique and at most 40 physical units may be requested.
  Missing product measurements require enrichment before submitting an order.

The response has one `verification`, `laws_9`, `laws_10` and `loading_sequence` per truck.
The sequence starts at step 1 with the last delivery, orders supports before
upper units and keeps rear-entry paths open. Positions are minimum corners.
Blocking flags describe the final loaded truck. The plan does not simulate
forklift turning, handling clearances or stability during intermediate moves.
`reference_freight_rates` contains illustrative FBX and WCI ranges in USD per
FEU from the supplied project specification. Index links identify the series.
No live rate lookup or cost saving is implied.

### Stage 5.10 profiles and lane estimates

Raw boxes, Shopify lines and the optional WMS column support `hazmat_class`
with `NONE` (default), `FOOD_PHARMA`, `2.1`, `3`, `5.1`, `6.1_PG1_ZA` or
`8` (liquid). Classification is supplied by the shipper. The tenth rule
screens pairs within each verified load. Any Zone A poison pair with
another listed regulated class or food/pharma fails. Further prohibited
pairs are 2.1 with 3 or 5.1, and 5.1 with 3 or 8. Class 8 needs 600 mm
clearance from 2.1 and 3. Food/pharma needs 1,000 mm from 3, 5.1 and 8.
Clearance uses shortest horizontal footprint distance regardless of height.
These conservative business rules extend [49 CFR 177.848](https://www.law.cornell.edu/cfr/text/49/177.848)
and [177.841](https://www.law.cornell.edu/cfr/text/49/177.841).
For 3 with 5.1 the federal table gives O. Paragraph (e)(3) requires
separation to prevent mixing if packages leak during normal transportation.
PackTensor instead prohibits the pair in one load (project X). Both gap
thresholds and the FOOD_PHARMA category are 3PL policy. This screen cannot establish spill containment,
subsidiary hazard compatibility or eligibility for packaging exceptions.
The top-level replay has a dedicated `attacks.hazmat_segregation` case.
Its `verify_ms` reports median reveal and settlement time over 100 independent
inboxes. All timings, including scheduler outliers, appear in `samples_ms`.

Optional top-level `grade_profile` selects `flat_interstate` (default),
[`i80_donner_pass` at 6%](https://dot.ca.gov/-/media/dot-media/documents/operation-snowflake-flyer-20191224-a11y.pdf),
[`i70_eisenhower` at 7% west of the tunnel](https://www.codot.gov/safety/traffic-safety/assets/manuals/truck_parking_guide.pdf#page=11)
or `i80_donner_pass_east` at 7.5% (unverified stress scenario).
The slope is tan θ. Forward demand is 0.8 + sin θ in g and available
friction is μ cos θ. Explicit lashing limits apply even at floor level.
Epoch `grade_profiles` reports potential demand even on tipping failures.

Optional top-level `lane_km` and US `mpg` default to 1,000 and 7. Fleet
`carbon` compares the selected plan with a verified FFD shipment for the
same mass. Negative savings are retained. If FFD fails, savings are unavailable.
Epochs compare A with C. The [EPA diesel factor](https://www.epa.gov/energy/greenhouse-gas-equivalencies-calculator-calculations-and-references)
is 10.180 kg CO₂ per US gallon. The 12.216 kg CO₂e WTW value assumes
a project-specific 20% uplift for illustration. [GLEC](https://www.smartfreightcentre.org/documents/328/GLEC_FRAMEWORK_v3_UPDATED_02_04_24.pdf)
provides methodological context. The project claims no universal GLEC factor,
SmartWay carrier measurement, ISO 14083 certification or Scope 3 audit.

### Offline real-data replay

From `subnet`, run `python -m packtensor.real_benchmarks --fetch-wtpack`
once to fetch and SHA-256 check `wtpack1.txt` in ignored `../.cache/`.
Subsequent runs omit the flag and verify that cached file offline.
Only aggregate OR-Library metrics and provenance are exported. Selected
instances and individual layouts stay in memory. To rebuild the checked-in
BED-BPP sample, put [the original file](https://floriankagerer.github.io/assets/bed-bpp/bed-bpp_v1.json)
and the [pinned MIT notice](https://raw.githubusercontent.com/floriankagerer/bed-bpp-env/10cc64118707ead95c1116e168e0cf98352d1536/LICENSE)
in the same cache as `bed-bpp_v1.json` and `LICENSE`. Add `--extract` to
verify the digests and regenerate only the BED-BPP sample.
Then run `python -m packtensor.vectors` and
`python -m packtensor.arena --replay-snapshot exports/epochs.json`.

The [BED-BPP](https://floriankagerer.github.io/dataset/) subset uses 20
warehouse orders from the 5–40 item Euro-pallet cohort. The modeled 32-ECT
grocery carton scenario assumes a top load of `max(15, 5 × ceil(mass_kg))`
kg. BED-BPP supplies no crush ratings and ECT alone cannot determine a
carton's capacity. Each column respects height, cumulative load and 75%
support. A orders cartons by footprint. B and C also try three coarser
sorts and seeded weight/area restarts, retaining 3 of 48 and 8 of 512
respectively by footprint. C can extend a wall beyond two columns.
Budgets differ, so this measures end-to-end strategies at those budgets.

[OR-Library wtpack1](https://people.brunel.ac.uk/~mastjjb/jeb/orlib/conloadinfo.html)
provides five generated instances. For each type, choose the permitted
upright axis with greatest attainable stack height, breaking ties in favor
of height then width. Multiply the corresponding rating in kg/cm² by the
base in cm² and round down. Individual masses round up to kg.

Every solve sees the entire remaining shipment, with no window or chunking.
The verifier checks each original box after expanding the columns.
`first_bin_fill_rate` averages first loads over orders. `fill_rate` divides
total item volume by the capacity of all verified bins including residuals.
This multi-bin adaptation keeps a 26,480 kg payload cap and differs from
the original single-container objective. Verification timings cover final
bins. Only BED-BPP publishes per-order layout digests.

## Reading a replay

- epochs[i].manifest has a container [length,width,height] and synthetic pallet
  inventory in millimetres and kg. Each placement has id, pos [x,y,z] at its
  minimum corner, and oriented size [dx,dy,dz]. Positive z points up.
- miners.A, B and C contain layout, fill_pct, cog_mm, offset_pct, stranded IDs,
  second_truck coordinates, trucks, solve_ms, verify_ms and score. Each
  verified second truck covers precisely the first truck's unserved inventory.
- attacks contains overlap, gravity, crush, clone, road tipping and stop-order
  attacks, plus airflow obstruction on reefer loads. Only the overlap variant
  occupies slot D in the local vote vector. Every attack is evaluated.
  Zero is a local reward, with no change to anyone's stake. The top-level
  `attacks.axle_overload` has its own 20,000 kg inventory and baseline.
  Shifting that same freight forward 1 m overloads the drive tandem at
  unchanged GVW. The three lighter scenario inventories remain unchanged.
- benchmark.samples_ms contains 100 wall-clock CPU measurements on separate
  challenges, alternating shelf and wall solutions. The timer covers verify
  alone. Per-reveal verify_ms also includes opening, canonicalization and
  settlement where applicable. Scheduling delays can exceed the median target.

## Model and limits

The verifier trusts the validator's inventory. It rejects unknown or repeated
IDs, extra placement fields, and noninteger coordinates. Dense pairwise NumPy
checks cost quadratic space and time for these 24–40 unit loads. Faces may
touch. Disjoint support rectangles at the exact bottom elevation must cover
at least three quarters of each footprint. Higher boxes transmit their own
mass plus payload in exact proportion to contact area. Positive heights give
a strict topological order. A zero limit has no finite overload ratio, so
crush_ratio is null and load_kg reports the actual load. Both horizontal
mass moments are tested against the container center. The cargo cap defaults
to 26,480 kg. A 40–60% longitudinal and 35–65% lateral CoG is a proxy.

### Class-8 screening and drive cycle

All three generated scenarios and partner formats enable the vehicle
model. For a raw 40 ft manifest set `vehicle_profile` to `"class8_40ft"`
or true. Select `cab_type` (`day_cab` by default or `sleeper_cab`) and
`suspension` (`air_ride` by default or `leaf_spring`). Legacy fixtures
without a profile or freight scenario keep the proxy checks.
`POST /v1/pack` returns `vehicle_dynamics` per truck in layout order.
In the replay, each miner has this block for the first truck and
`second_vehicle_dynamics` for any residual load. The epoch summary uses C.

Raw manifests can select `equipment_preset` from `20ft_std`, `40ft_std`,
`40ft_hc`, `40ft_reefer` and `53ft_van`. Supply the container dimensions.
Explicit `container_tare_kg`, `trailer_axle_x_mm` (legacy alias
`trailer_rear_mm`) and boolean `is_reefer` override preset defaults. Conflicting
axle coordinates are rejected. A dry override disables auxiliary fuel even
in the pharma scenario. An explicit loading height remains a separate limit.
With a preset or rear coordinate, the chassis center is at half the container
length and the kingpin-to-tandem span has a 2,000 mm minimum. Without either,
the original 6,000 mm arm and 9,906 mm span apply.

The verifier applies two beam balances at 100% and 10% tractor fuel.
It uses the dry cab, driver and equipment, 643 or 64 kg diesel, 3,040 kg
chassis and 3,900 kg dry or 4,500 kg refrigerated container. The reefer
carries an additional 161 kg of fuel at both endpoints. The day cab places
driver and gear at the LHD seat. The sleeper places 95 kg in the berth.
`axle_weights_verified` covers modeled group reactions and GVW. The project
uses a 5,443 kg steering cap, 15,422 kg per tandem and 36,287 kg gross.
For [23 USC 127](https://www.law.cornell.edu/uscode/text/23/127) the model
splits each tandem equally at 4.25 ft spacing and checks all ten consecutive
groups at each fuel level. Formula B uses actual spacing and rounds to the
nearest 500 lb with exact ties rounded down per the
[FHWA table](https://ops.fhwa.dot.gov/freight/publications/brdg_frm_wghts/bridge_formula_all.pdf#page=4).
Tandem and gross caps apply separately. The two-tandem exception uses the
equipment-specific 2–5 span. Scale readings, actual vehicle ratings and routing remain
outside the simulation.

Acceptance includes static single/dual tire demand, a 4,500 kg/m² project
floor limit under each loaded base, ten center-assigned bays with two
1,500 daN rings each and dynamic crush under the selected suspension.
Corner posts get no credit. These are screening assumptions from
`REAL_VEHICLE_DYNAMICS_SPEC.md`. The ISO floor wheel test and individual
anchor load paths require equipment-specific verification. The synthetic
base units assume reinforced top-load ratings of 1,200, 600 and 750 kg
respectively, with 25 kg fragile tops. Partner ratings come from input.
Cold PSI estimates interpolate the [295/75R22.5 chart](https://www.doublecointires.com/wp-content/uploads/DC-TBR-LOAD-INFLATION-CHARTS-2025-English.pdf#page=3)
at 90–110 psi, rounding upward. Null means no modeled pressure suffices.

The [medium truck vibration input](https://www.iopp.org/files/IOPP_TPC_Standards_Update_9-10-14.pdf#page=7)
uses the supplied 12 ASTM D4169 breakpoints, log-log interpolation and
4,096 trapezoids per segment in Hz. Both SDOF responses are precomputed.
The shock case scales the complete support DAG loads by 1 + 3 × sprung RMS.
The inertia tensor uses the cargo mass centroid and uniform solid cuboids.
Brake transfer assumes independent body braking with zero longitudinal
kingpin force. Unknown tare heights use deck elevation. The deck is also
the assumed roll pivot for the container and cargo. Cargo lateral moment
is shared by static group weight. Driver eccentricity follows tractor
support reactions. The comparison gives modeled instantaneous aerodynamic
power avoided at 100 km/h per truck removed, excluding other road loads.

**Read `stress_warning` separately from static acceptance.** The 0.5 g
curve with a 22.4 m/s crosswind exceeds the modeled rollover threshold in
all three sample winners. Tire figures at wheel lift are extrapolated force
demands. They cannot predict tire contact forces after lift. SRT includes
the adverse lateral offset and selected suspension's 0.5 g body shift.
These calculations do not certify safe operation or standards compliance.

A manifest with `road_securement: true` or material data enables integer
tipping and sliding checks. The model uses separate 0.8 g forward and
0.5 g lateral/rearward load cases from
[49 CFR 393.102](https://www.law.cornell.edu/cfr/text/49/393.102).
The project profile treats gaps up to 50 mm and at least 25% coverage in
each face dimension as blocked. The maximum unblocked directional force
after friction rounds up in daN per box. The summary adds these maxima.
Upper tiers reject excess demand over `lashing_capacity_daN` (box or manifest).
Without a supplied capacity, steel on steel assumes zero upper-tier capacity.
Other materials report demand only. Missing material defaults to carton on
plywood. This does not evaluate strap ratings, angles or certify securement.

Reefer loads use an equipment-specific 2,420 mm load line with a 124 mm
air channel. Confirm actual equipment dimensions and load markings before
use. Multi-stop checks model straight extraction through the rear (+x).
The geometry hash is checked during settlement after physical verification.

The synthetic benchmark uses GMA, EUR and insulated units in mixed
inbound orientations. A builds decreasing first-fit shelves without rotation.
B anneals order and rotations at extreme points. C uses one- or two-column
walls and repairs three walls at a time. All three group compatible vertical
stacks before floor search. Results characterize these instances only.

### Rotation-enabled comparison

`python -m pytest -s tests/test_generalization.py` compares RotatingFFD with C
on 12 held-out manifests, each with 15 independent, irregular footprints
and two permitted horizontal orientations. Neither solver gets paired widths.
Mean first-truck utilization includes failures as zero.

| Solver | Mean fill | Invalid layouts | Wins | Ties | Losses |
| --- | ---: | ---: | ---: | ---: | ---: |
| RotatingFFD | 57.6102% | 0/12 | 2 | 0 | 10 |
| Wall beam + repair | 60.2835% | 0/12 | 10 | 0 | 2 |

The inbound-orientation A remains the reference for the three replay scenes. These
additional tests compare fill only. They establish no fleet-wide trip savings.

packtensor.sheet.nest accepts a sheet_manifest(length, width, cuts) with
rectangular dimension pairs. It uses a single unit-thickness layer, zero kerf
and the shared center constraint. No guillotine sequence is generated.

## Incentives and testnet scope

Epoch.commit records receipt order. Epoch.close freezes the inbox before
reveals. The opening binds inventory, identity, submitted layout and nonce.
The first valid commitment to equivalent geometry wins even if opened last.
Reflections, translations, placement order and interchangeable labels are
normalized. Distinct layouts from related identities remain possible.
Replay nonces are public and deterministic. The live protocol uses sr25519,
private random openings and an eight-second default deadline per phase.

Utility is occupied volume divided by container volume. The reference is
recomputed locally. Round positive gains up to the next 5 basis points using
integer volumes. Square this fraction for each tier and double it for full
loads. An incomplete first truck is in the residual tier. The replay checks
that a second truck takes the residual. Exact canonical copies earn zero.
Within each tier, divide the fixed pool equally among layout families, then
equally among distinct eligible UIDs in each family. A family is the multiset
of oriented box sizes and cargo attributes used by the geometry hash, with
all coordinates removed. Moving boxes any distance while preserving validity
and this multiset cannot create another family. Distinct placements with the
same multiset share the allocation even when independently discovered.
Changing orientation or cargo can create a different family. This guarantee
applies to pooled scores and single-validator normalization, before integer
quantization. It does not identify owners or prevent dilution within a family.

`sybil_invariance[i]` rebuilds settlement against B with 1, 5 and 100 C
submissions. The first five shift the first q walls by −4 mm and all other
walls by +4 mm for q from 1 through 5. The next 95 are lexicographically
ordered nondecreasing shifts spanning at most 8 mm. In each of the three
snapshot scenarios, two tied families each retain 50% within 1e-9. The
regression suite also reverses receipt order and tests ±8 mm shifts.

[Yuma](https://www.bittensor.com/docs/internals/consensus) here computes
stake-supported clipping and normalized miner ranks. The replay uses one
local validator and synthetic UIDs. It does not simulate bonds or dividends.

`python -m packtensor.testnet` prints unsigned plans with example IDs. The v4
weight planner quantizes nonzero votes and leaves encrypted=false unless
given a compatible [drand binding](https://pypi.org/project/bittensor-drand/2.0.0/),
a public validator identifier and the epoch schedule. The adapter accepts
the schedule fields listed in weights_v4. Only the adapter contract is tested
using a stub. Confirm runtime version and schedule compatibility before any
integration.

### Separate deployment tool

With a local public wallet manifest, these commands are read-only.

    python scripts/testnet_deploy.py --status
    python scripts/testnet_deploy.py --dry-run

`--init-keys` creates local private keys under a restricted .keys directory.
Only the separate script's `--execute` and `--reveal` modes can sign and
broadcast, both requiring `--confirm-live-testnet`. The default hash path
requires a later reveal. With `--runtime-proof`, execution binds the last
verified epoch to registered UIDs via pinned SS58 addresses. The validator
and three miners must be distinct. Zero-score miners receive no vote.
The [earlier testnet report](TESTNET_DEPLOY_REPORT.md) predates this roster.

Run `python scripts/testnet_deploy.py --dry-run-bind` offline to inspect the
proof schema without accessing a wallet, signing or writing. A fresh arena
replay has `onchain_live: null`. Only a completed deployment with finalized
weights (after reveal in protected mode) binds the matching
`exports/onchain_proof.json` to `exports/epochs.json`. A copied proof alone
cannot publish a live result. Counts describe one finalized vote and its
participating UIDs, including the validator. Regenerating the replay resets
the binding. If binding fails after finalization, preserve the receipt and
investigate the export error before taking any further action. Never repeat
a transaction to repair an export.
