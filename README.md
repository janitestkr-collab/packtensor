# PackTensor — Cooperative Portfolio Verification, Lower-Bound Proofs & Deterministic 3D Logistics Subnet

> **Live Interactive 3D CAD & Counterfactual Proof Studio:** [https://janitestkr-collab.github.io/packtensor/](https://janitestkr-collab.github.io/packtensor/)
> **Built for:** 2026 Bittensor Global Hackathon · Track 1 (Build a Subnet)

PackTensor is a deterministic, physics-verified Bittensor subnet with two explicit settlement layers:
1. **`v1` Single-Truck Commit-Reveal** (deployed on `test.finney` NetUID `730`, finalized block `#8,674,015`, preserved untouched).
2. **`portfolio-v1` Cooperative Fleet Combination & Exact Lower-Bound Proofs** (offline verified): each miner submits one verified truck; the validator runs exact set-cover DP `D(r, k)` against the combined public baseline pool `P0 = FFD ∪ BFD ∪ EP-Greedy`, proves mathematical lower bounds via exact integer volume / payload / dual-grid cuts `LB = max(vol, weight, max_{k ∈ {1..8}³} G(k))`, attributes marginal truck reductions via exact `Fraction` Shapley values `φ(p)`, and **abstains (`ABSTAIN`)** whenever no miner improves on `P0`.

---

### Quick Verification Commands (Offline, Zero Live RPC / Zero `.keys/` Reads)

```bash
# 1. Full Python subnet test suite (344 tests: 307 prior + 37 portfolio-v1; 0 skipped)
#    Note: standard pytest creates ephemeral test wallets in pytest tmp_path (test_testnet_deploy.py)
#    and deterministic in-memory test keypairs (test_season.py), never reading .keys/ or broadcasting.
#    For strict zero-write / zero-key-gen audit environments, run read-only commands #2-#5 below or
#    run pytest with a read-only/mocked keypair harness.
cd subnet
OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 python -m pytest -q

# 2. Strictly read-only: reproduce 23-order, 5-solver full-order benchmark (Result SHA-256 a295af88...)
OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 python -m packtensor.benchmark_suite --check

# 3. Strictly read-only: independently verify 30-seed (360-order) portfolio-v1 bundle + 6-box fixture
python -m packtensor.replay_portfolio --check exports/portfolio_v1/index.json

# 4. Strictly read-only: local-only guest counterfactual check (pure JSON, single slot only)
python examples/portfolio_guest.py --self-test

# 5. Strictly read-only: Web Python-TS parity + portfolio-v1 BigInt DP / dual-grid / Shapley / SHA-256 suite
cd ../web
npm run test:parity
```

---

### Portfolio-v1 Witnesses & 30-Seed Offline Pilot Aggregate (Honest Disclosure)

- **Mandatory Synthetic 6-Box Cooperative Witness (`FIXTURE`, excluded from pilot/chain samples):**
  - Container `10,000 × 1,000 × 1,000 mm`, box lengths `[6, 5, 3, 2, 2, 2] × 1,000 mm`, `kg = unit × 100`, `rotations = 2`, `max_load_kg = 0`, road/vehicle models off.
  - All three public baselines (`FFD`, `BFD`, `EP-Greedy`) pack `[6, 3]`, `[5, 2, 2]`, `[2]` → **`b = 3` trucks**.
  - Miner B (`UID 2`) submits `[6, 2, 2]`, Miner C (`UID 1`) submits `[5, 3, 2]`, Miner A (`UID 3`) submits public `[6, 3]`.
  - Alone: `B({B}) = 3`, `B({C}) = 3`. Together: **`U = LB = 2` (`Minimum proven under this model`)**, **`φ_B = φ_C = 1/2`**, **`φ_A = 0`**, **`Δ_B = Δ_C = 1`** (removing either miner brings 1 truck back; restoring proves no one can use fewer).
- **Dual-Grid Witness Stronger Than Volume (`bounds.py`):**
  - Two `510³ mm` cubes in a `1,000³ mm` container have volume lower bound `ceil(2×510³/1000³) = 1`, while dual-grid `G(1, 1, 1) = 2` proves `LB = 2`. Two `500³ mm` cubes touching on the center plane give `LB = 1` (face contact never inflates the bound).
- **30-Seed Offline Pilot (`H("pt/pilot/1", i)`, `i = 0..29`, `360` drawn orders, `policy_hash = 04d1fab32c3d...`, `final_root = bbcc3c04ad0a...`, `signed=false`, `broadcast=false`, `FIXTURE`):**
  - **Policy lock (`policy.json`):** hashes `14` core subnet Python modules (including generator `manifest.py`, v1 settlement `incentive.py` / `validator_node.py` / `protocol.py`, verifier/physics `verifier.py` / `vehicle_dynamics.py`, and `replay_portfolio.py`), `requirements.txt`, and exact `runtime_dependencies` versions (`Python 3.12.10`, `numpy`, `pytest`, `scalecodec`, `substrate-interface`).
  - **Comparable orders** (all 3 baselines valid in `1..4` trucks): **`346 / 360` (`96.11%`)** (baseline failures: `FFD: 2`, `BFD: 6`, `EP-Greedy: 6`).
  - **Mathematically proven minimum (`U == LB`)**: **`189 / 346` orders (`54.62%`)**.
  - **Fleet totals across 346 comparable orders**: `P0 = 512` trucks → `Portfolio = 511` trucks (`1` truck saved vs combined `P0`); `Best single solver = 511` trucks (`best_single_bins` independently recomputed as `min(verified FFD, BFD, EP-Greedy, SA+EP, Beam+LNS)`); `Single-host union = 511` trucks (**`346 / 346`** exact match; reuses the same miner solver candidates rather than an independent equal-budget rerun; offline `--check` independently verifies every stored `SA+EP` and `Beam+LNS` full-order layout witness via original `verify()` + exact box-ID partition, checks deterministic Miner B/C/A submission links, recomputes `best_single_bins` and the exact `single_host_union_bins` set-cover DP, and verifies all `pilot_summary.json` totals).
  - **Round outcomes**: **`1 / 30` `SET_WEIGHTS`** (`round_08`, `1` truck saved by `UID 2`), **`29 / 30` `ABSTAIN`** (honestly abstained on every round tied with `P0`), **`0`** non-example orders requiring `>= 2` novel patterns simultaneously.
  - **Measurement scopes (`pilot_summary.json`):** `reference_build_ms_total` (`7,964.01 ms`) excludes solver and portfolio combination time; `combine_and_verify_ms_total` (`11,758.70 ms`) covers DP, Shapley, and witness re-verification; `estimated_serialized_bytes_total` (`4,881,821` bytes) is an offline canonical JSON byte-length estimate, not measured multi-host network wire bytes.
  - **Pilot Gate Verdict**: **`FROZEN_OFFLINE`** (Section 3D.1 requires `>= 3` positive rounds and `>= 1` non-example multi-pattern cooperative order before live NetUID 730 review; `portfolio-v1` is therefore kept offline with full public receipts and zero live chain broadcasts).

---

### Full-Order Competitive Benchmark (23 Orders · 5 Solvers)

Reproducible via `python -m packtensor.benchmark_suite --check` (Result SHA-256 `a295af8820bff6a7acd8e12674fec5dc2c1eb0a395d601bd0ef98b7dd0e0f803`): **20 BED-BPP orders** (`658` cartons, `1,200 × 800 × 2,000 mm` Euro-pallets, modeled `max(15, 5×ceil(kg))` crush limit) + **3 synthetic truck scenarios** (`40ft_freight`, `mixed_ecommerce`, `insulated_pharma`). Equal bin counts tie; algorithms have different search budgets.

| Reference | Baseline | Wins | Ties | Losses | Fewer Bins | Notes |
| :--- | :--- | ---: | ---: | ---: | ---: | :--- |
| `Beam+LNS` | `FFD` | 7 | 16 | 0 | 7 | BED pallets `38 → 34` (`-4`), trucks `6 → 3` (`-3`) |
| `Beam+LNS` | `BFD` | 6 | 17 | 0 | 6 | BED pallets `38 → 34` (`-4`), trucks `5 → 3` (`-2`) |
| `Beam+LNS` | `EP-Greedy` | 4 | 19 | 0 | 4 | BED pallets `38 → 34` (`-4`), trucks `3 → 3` (`0` — all 3 synthetic trucks tie) |
| `SA+EP` | `FFD` | 5 | 18 | 0 | 5 | BED pallets `38 → 36` (`-2`), trucks `6 → 3` (`-3`) |
| `SA+EP` | `BFD` | 4 | 19 | 0 | 4 | BED pallets `38 → 36` (`-2`), trucks `5 → 3` (`-2`) |
| `SA+EP` | `EP-Greedy` | 2 | 21 | 0 | 2 | BED pallets `38 → 36` (`-2`), trucks `3 → 3` (`0`) |

- **Median solve time per full order** (search budgets differ): `BFD 1.184 ms`, `FFD 1.339 ms`, `EP-Greedy 1.373 ms`, `SA+EP 119.436 ms`, `Beam+LNS 135.547 ms`.
- **Single-bin `verify()` latency** (separated from full-order solve/verify time): **`0.404300 ms`** pooled median across **`4,284`** warm single-bin `verify()` calls (`21` repeats per bin). **`3 / 115`** solver–instance medians were `>= 1 ms`: `physics/40ft_freight · BFD (1.000900 ms)`, `physics/40ft_freight · Beam+LNS (1.068300 ms)`, `physics/insulated_pharma · EP-Greedy (1.070700 ms)`.
- **OR-Library `wtpack1`** (Ratcliff & Bischoff 1998, 5 instances, 736 items, aggregate results only in `exports/real_benchmarks.json`): `11 → 10 → 10` containers (`First-Bin Fill 69.54% → 75.32% → 78.25%`).

---

### Adversarial Defense & Verification Coverage (6 Groups)

| Defense Group | Verified Property | Exact Automated Test Names (`subnet/tests/`) |
| :--- | :--- | :--- |
| 1. Integer mm & Overlap | Exact integer-mm AABB contact vs 1 mm overlap / float rejection | `test_adversarial_gaming_defense.py::test_integer_mm_contact_boundary` |
| 2. Clones, IDs & Jitter | Exact `clone_replay` reject + `1/5/100`-UID family sum invariance under `±4/±8 mm` jitter & order reversal | `test_adversarial_gaming_defense.py::test_interchangeable_ids_jitter_and_receipt_order`, `test_portfolio.py::test_family_sum_invariance_1_5_100_and_jitter_order_orientation` |
| 3. Axle Moment & Bridge B | 20t drive-tandem moment overload under legal GVW + 10-group `23 U.S.C. §127` Formula B | `test_adversarial_gaming_defense.py::test_legal_gross_weight_does_not_override_axle_moment`, `test_adversarial_gaming_defense.py::test_five_axle_bridge_group_independent_of_gross_and_tandem_checks` |
| 4. Cumulative Crush DAG | Exact `Fraction` multi-tier force propagation invariant to JSON permutation | `test_adversarial_gaming_defense.py::test_three_level_force_survives_input_permutations` |
| 5. Reefer, LIFO & 3PL Hazmat | `2,420 mm` airflow ceiling (`+1 mm` reject), rear/above LIFO block, `3+5.1` conservative 3PL prohibition | `test_adversarial_gaming_defense.py::test_reefer_plenum_one_mm_over_local_load_line`, `test_adversarial_gaming_defense.py::test_multistop_unloading_order`, `test_adversarial_gaming_defense.py::test_federal_annotation_does_not_relax_3pl_screening` |
| 6. Commit Tamper, Replay & Anchor | Altered seal non-reservation, sr25519 signature/order/root/salt tamper, head substitution, late reveal & cost caps | `test_adversarial_gaming_defense.py::test_changed_commitment_does_not_reserve_the_original_layout`, `test_season.py::test_in_memory_signed_replay_and_tamper_rejection`, `test_season.py::test_anchor_salt_and_tamper_rejection`, `test_season.py::test_season_guard_blocks_wrong_genesis_head_sub_replay_late_reveal_and_cost_caps` |

---

### Interactive 3D Studio & Road-Physics Simulator (`web/`)

| Downhill Braking & Bulkhead Impact (`-7% · 0.87g`) | Sequential 3D Speed Bump (`Leaf 3.5Hz · 2.8×`) |
| :---: | :---: |
| ![Downhill Braking Impact](docs/screenshots/drivesim-brake.png) | ![Sequential 3D Road Bump](docs/screenshots/bump-leaf.png) |

| Dual-Lane 3D Compare (`2 Trucks vs 1 Truck`) | Calm Studio CAD Hero (`ISO 40ft High-Cube`) |
| :---: | :---: |
| ![2 Trucks vs 1 Truck Compare](docs/screenshots/compare-2vs1.png) | ![PackTensor Studio CAD](docs/screenshots/hero-cad.png) |

- **Portfolio Counterfactual Replay (`Portfolio` button & Verification Proof drawer):** Interactive **Remove / Restore** per miner (`UID 1 / 2 / 3`) with live dynamic residual-coalition `φ` & `Δ` recomputation (clearly distinguished from original full-coalition values), live BigInt browser recomputation (top header badge anchored strictly to `Local match — Browser Recompute`, declared bundle tag shown separately as unverified in browser, hiding unverified metrics, layouts, and dropdown truck counts while pending or on verification failure), explicit missing-witness reporting (never substituting baseline layouts), scaled plan views matching each truck witness, and locked historical `q` badges during counterfactual experiments.
- **Interactive 3D CAD Editing (`Edit` mode):** Direct 3D crate drag-and-drop with **`240 mm`** smart collision-free magnetic docking (`SNAP_THRESHOLD_MM = 240`, hold `Alt` for free override), `R` `90°` rotation, `Ctrl+Z/Y` undo/redo, `Auto-Fix`, 5 container presets (`20ft Std` · `40ft Std` · `40ft HC` · `40ft Reefer` · `53ft Van`), EDI 204 / Shopify / WMS CSV import, and 60fps 3D `Drive Sim` & `Compare` modes.
- **Automated Verification Totals (2026-12-17):**
  - `pytest` (`subnet/`, `OMP_NUM_THREADS=1`): **`344 / 344 PASS`** (`0` skipped; `307` prior including `30` adversarial defense regressions + `3` benchmark suite checks, plus `37` `portfolio-v1` tests across `test_bounds.py` (`7`), `test_portfolio.py` (`17`), and `test_season.py` (`13`) covering evidence-tier & summary flag tamper, witness-verified `SA+EP`/`Beam+LNS` full-order plans, `best_single_bins` & `single_host_union_bins` independent recomputation, empty/truncated rounds, null commit/seal/submissions, validator UID `0` injection, pre-target commit & out-of-order slot rejection, 4th low-cost commit cap, and `--manifest` guest isolation).
  - Python ↔ TypeScript parity (`web/`, `npm run test:parity`): **`134 / 134 PASS`** (`69/69` verifier + `3/3` carbon + `3/3` bridge + `5/5` release regression + `36/36` epoch/SHA-256 + `13/13` portfolio-v1 BigInt/mirror/forged-empty-anchor/selector-guard/residual-`φ` checks + `5/5` order limit, dispatch, freight and pilot replay checks).
  - `tsc --noEmit` & `vite build` (`base: './'`): **0 errors** · Automated UI quality lint (default & app modes): **0 FAIL / 0 REFLEX / 0 WARN** · Live Chrome 3-Tier E2E (`node scripts/e2e-3tier.mjs` on `1440×900`, `390×844`, `360×800`, 0 console/page/4xx-5xx errors, visually inspected): **ALL_3_TIERS_PASS**.

---

### Live Bittensor Testnet (`test.finney`) — Historical `v1` NetUID 730 Proof

Live `wss://test.finney.opentensor.ai:443` `v1` deployment completed and bound into `subnet/exports/epochs.json` / `web/src/data/epochs.json` (SHA-256 `d3b670251dc1c86ab63710ecfd6adf4e7c6394c754b2acd153803b26349d1c32`, Validator UID `0` + Miner UIDs `1`–`3`, 1 finalized `v1` commit-reveal pair). This historical `v1` record is **not** retroactively linked to `portfolio-v1`.

| Step | Extrinsic / Event | Block | Proof / Details |
| :--- | :--- | :---: | :--- |
| Subnet Registration | `SubtensorModule.register_network` (`NetworkAdded`) | `#8,672,920` | NetUID `730` · `0x24f2d6a806959f11941212f16bc761ddcde4af309f8ce1be7648403fb5f1a40f` |
| Subnet Activation | `SubtensorModule.start_call` (`FirstEmissionBlockNumberSet`) | `#8,672,940` | NetUID `730` · `0x4d83557c414866d123fb93540eea3f6ac432f44bff1d946a2158c9e58a97a19d` |
| Validator Stake | `SubtensorModule.add_stake` (`StakeAdded`) | `#8,672,944` | UID `0` · `0xea3e6cbe61823cee357c451ead241ff613f058ad782bd61ecaa13dc3ad66e035` |
| Miner Registrations | `SubtensorModule.burned_register` (UID `1`–`3`) | `#8,673,812` / `#8,673,816` / `#8,673,821` | 3 distinct miner hotkeys (Miner C=UID `1`, Miner B=UID `2`, Miner A=UID `3`) |
| Commit Weights (`v1`) | `SubtensorModule.commit_weights` (`WeightsCommitted`) | `#8,673,840` | `0x3189edbba6c7d87a4bd01f65f2dea9e6add45af7b7f78fd8b0b3e35b528f8fef` |
| Reveal Weights (`v1`) | `SubtensorModule.reveal_weights` (`WeightsRevealed`) | `#8,674,015` | `0xff42b69657d02aab0af86a5ac67b5c3fb3844be9fec4c4cdacd0b497639118f9` · readback `[(2, 65535), (1, 65535)]` |

---

### 30-Second External Miner & Local Guest Quickstart

```bash
cd subnet
# v1 single-truck miner template
python examples/custom_miner_template.py --self-test
python examples/custom_miner_template.py --serve --port 8104

# portfolio-v1 local-only JSON counterfactual guest (never executes external code or counts as registered UID)
python examples/portfolio_guest.py --self-test
```

One-command launchers: `./subnet/scripts/run_miner.ps1` (Windows) · `bash ./subnet/scripts/run_miner.sh` (Linux/macOS). Full engine specification lives in [`subnet/README.md`](subnet/README.md).

### 60-Second Demo Outline
- **0–15 s:** Pilot round 08 opens on case 5. Select **Remove UID 2** (1 → 2 trucks) and **Restore UID 2** (2 → 1). The best single solver also used one truck. This unsigned offline replay is separate from the historical v1 NetUID 730 record at block #8,674,015.
- **15–30 s:** Expand **Other orders & synthetic 6-box example** and select **6-Box Cooperative (Example)**. Expand the contribution details to try removing Miner B (2 → 3 trucks) and inspect the synthetic example’s equal split.
- **30–45 s:** Switch to `Pilot Round 28 (Proven Min)` (`1 → 1 Truck`, `U = LB = 1`, `Minimum proven under this model`, `ABSTAIN`) and `Pilot Round 00 (Abstain)` (`ABSTAIN`, `q = []`).
- **45–60 s:** Run `python -m packtensor.replay_portfolio --check exports/portfolio_v1/index.json` and `python examples/portfolio_guest.py --self-test`.

### Dispatch an order locally
Open **ERP / Plan → ERP Import & Freight**. Paste a shipment and check the carton counts. For WMS CSV, enter the order ID separately. The 3D preview covers the first truck. For a fleet, use **Save request** and send the downloaded file to your running local gateway from its download directory.

```sh
curl -H 'Content-Type: application/json' --data-binary @order.json http://127.0.0.1:8090/v1/pack -o dispatch.json
```

Choose **Import Local Gateway Dispatch JSON** and select `dispatch.json`. Older responses without an order ID need to be regenerated. Review each truck’s loading sequence and any unassigned cartons. Once every carton is assigned exactly once and the same-order FFD comparison is available, enter your agreed USD rate per truck to export the load sheet and freight difference. The comparison uses your rate and does not book freight. The replay uses stored chain evidence by default. A separate read-only head lookup is opt-in with `?liveHead=1`.

### Scope & Evidence Boundaries
- **Evidence tiers (derived strictly from verified evidence; never self-promoted):**
  - `FIXTURE`: unsigned local/pilot receipts (`signed=false, broadcast=false`), verified offline via `replay_portfolio --check`.
  - `REPLAY`: sr25519 request/reply transcripts verified offline via Python `replay_portfolio --check` with scored layouts derived directly from authenticated reveal envelopes (`signed=true, broadcast=false`).
  - `ANCHORED`: requires `REPLAY` plus an explicit live runtime commitment verifier, policy validator signer, and external chain verifier confirming `commit_weights` / `reveal_weights` events and storage readback on every anchored round (`ABSTAIN` rounds are never promoted to `ANCHORED`). Offline `replay_portfolio --check` without a live runtime & chain verifier rejects any `ANCHORED` claim.
  - Browser recomputation proves **`Local match`** (internal bundle BigInt DP, dual-grid LB, Shapley, uint16 `q`, and SHA-256 consistency) only, and never replaces Python signature or chain verification.
- **Engineering scope:** All physical checks, vehicle dynamics (axle/bridge/dynamic crush), GVW/grade fuel economy, EPA SmartWay / GLEC carbon estimates, and algebraic lower bounds (`Minimum proven under this model`) are deterministic engineering models and do not constitute carrier-audited Scope 3, DOT/FMCSA road-safety certification, or independent multi-operator network consensus.
