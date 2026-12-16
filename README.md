# PackTensor — Verifiable 3D Physical Logistics & Container Optimization Subnet

> **Live Interactive 3D CAD & Road-Physics Simulator:** [https://janitestkr-collab.github.io/packtensor/](https://janitestkr-collab.github.io/packtensor/)
> **Built for:** 2026 Bittensor Global Hackathon · Track 1 (Build a Subnet)

PackTensor is a deterministic, physics-verified Bittensor subnet where competing miners solve NP-hard 3D container loading problems and validators verify **10 physical & regulatory laws** in **~0.99 ms median** (exact integer/rational math, zero floating-point drift, coordinate-independent Sybil-invariant Yuma reward splitting).

---

### Interactive 3D Studio & Road-Physics Simulator

| Downhill Braking & Bulkhead Impact (`-7% · 0.87g`) | Sequential 3D Speed Bump (`Leaf 3.5Hz · 2.8×`) |
| :---: | :---: |
| ![Downhill Braking Impact](docs/screenshots/drivesim-brake.png) | ![Sequential 3D Road Bump](docs/screenshots/bump-leaf.png) |

| Dual-Lane 3D Compare (`2 Trucks vs 1 Truck`) | Calm Studio CAD Hero (`ISO 40ft High-Cube`) |
| :---: | :---: |
| ![2 Trucks vs 1 Truck Compare](docs/screenshots/compare-2vs1.png) | ![PackTensor Studio CAD](docs/screenshots/hero-cad.png) |

---

### Key Engineering & Verification Receipts

- **10 Deterministic Physical & Regulatory Laws (`0.99 ms` median, `n=100`):**
  1. ISO 668 / US 53ft container bounds & manifest ID integrity (unified 5-equipment contract)
  2. Exact `0 mm` AABB non-overlap
  3. `>= 75%` flush base support
  4. Exact `Fraction` mass-conserving crush DAG
  5. FHWA axle/payload + **`23 U.S.C. §127` 10-group Federal Bridge Formula B** (exact halfway-down rounding per FHWA Table p.4)
  6. Canonical SHA-256 + coordinate-independent directional cargo-attribute deduplication (`±4 / ±8 mm` `1/5/100`-UID Sybil invariance: `50.000%` constant, `0.000%` drift)
  7. **`FMCSA 49 CFR §393.102` / `EN 12195-1`** (`0.8g` braking / `0.5g` cornering, friction `μ`, blocking, tipping & lashing tension) + real mountain corridor grades (`I-80 Donner 6%`, `I-70 Eisenhower 7%`)
  8. **`ISO 1496-2`** `2,420 mm` Reefer Red Load Line airflow clearance
  9. Multi-stop **LIFO** unloading reachability
  10. **`49 CFR §177.848` / `§177.841(e)` + PackTensor Conservative 3PL Segregation Policy** (federal `X`/`O` rules clearly distinguished from PackTensor's stricter project prohibition on `3 + 5.1`, `600/1,000 mm` buffers, and `FOOD_PHARMA` rules)
- **Real-World Published Benchmarks (Anti-Overfitting Proof):**
  - **BED-BPP** (Kagerer et al., IJRR 2023, MIT — 20 stratified real German warehouse orders, 658 real SKUs): Miner A → B → C cuts pallets **`38 → 36 → 34`** (`First-Bin Fill 58.72% → 62.49% → 63.78%`, `All-Bins 35.39% → 37.36% → 39.56%`, `0` rejected).
  - **OR-Library `wtpack1`** (Ratcliff & Bischoff 1998 — 5 instances, 736 items, fetched dynamically to gitignored `.cache/` for clean MIT hygiene): **`11 → 10 → 10` containers** (`First-Bin Fill 69.54% → 75.32% → 78.25%`).
- **Full Class-8 Vehicle Dynamics & Carbon Accounting:**
  - Day Cab (`7,257 kg`) & Sleeper Cab (`8,391 kg`), ULSD diesel `100% / 10%`, `295/75R22.5` tires, Air-Ride (`1.5 Hz`) vs Leaf-Spring (`3.5 Hz`) ASTM D4169 PSD, rigid-body inertia, `SAE J1252` `83.02 kW` drag, GVW/grade-adjusted fuel economy, and EPA SmartWay (`10.180 kg CO₂/gal` TTW) / GLEC WTW (`1.20×` modeled reference) savings.
- **Interactive 3D CAD Tools (`web/`):**
  - Direct 3D mouse crate drag-and-drop (`Edit` mode: `40 mm` magnetic snap, `R` `90°` rotate, `Ctrl+Z/Y` undo/redo, `Auto-Fix`, CSV/JSON forklift plan export), 5 real ISO/US container sizes (`20ft Std` · `40ft Std` · `40ft HC` · `40ft Reefer` · `53ft Van`), live custom box / EDI 204 / Shopify / WMS CSV sandbox, and live 60fps 3D `Drive Sim` & `Compare` modes.
- **Automated Verification:**
  - `pytest` (`subnet/`): **`274/274 PASS`**
  - Python ↔ TypeScript parity (`web/`): **`69/69` verifier + `3/3` carbon + `3/3` bridge + `3/3` Stage 6 regression + `36/36` epoch/SHA-256 PASS**
  - `tsc --noEmit` & `vite build`: **0 errors** · `hallmark sloplint`: **0 FAIL / 0 REFLEX / 0 WARN** · 3-Tier Live Chrome E2E (`1440×900`, `390×844`, `360×800`): **3/3 PASS**

---

### Live Bittensor Testnet (`test.finney`) — NetUID 730 Finalized Proof

Live `wss://test.finney.opentensor.ai:443` deployment completed and bound into `epochs.json` (`onchain_live`, SHA-256 `d3b670251dc1c86ab63710ecfd6adf4e7c6394c754b2acd153803b26349d1c32`, Validator UID `0` + 3 distinct Miner UIDs `1`–`3`, 1 finalized commit-reveal epoch):

| Step | Extrinsic / Event | Block | Proof / Details |
| :--- | :--- | :---: | :--- |
| Subnet Registration | `SubtensorModule.register_network` (`NetworkAdded`) | `#8,672,920` | NetUID `730` · `0x24f2d6a806959f11941212f16bc761ddcde4af309f8ce1be7648403fb5f1a40f` |
| Subnet Activation | `SubtensorModule.start_call` (`FirstEmissionBlockNumberSet`) | `#8,672,940` | NetUID `730` · `0x4d83557c414866d123fb93540eea3f6ac432f44bff1d946a2158c9e58a97a19d` |
| Validator Stake | `SubtensorModule.add_stake` (`StakeAdded`) | `#8,672,944` | UID `0` · `0xea3e6cbe61823cee357c451ead241ff613f058ad782bd61ecaa13dc3ad66e035` |
| Miner Registrations | `SubtensorModule.burned_register` (UID `1`–`3`) | `#8,673,812` / `#8,673,816` / `#8,673,821` | 3 distinct miner hotkeys (Miner C=UID `1`, Miner B=UID `2`, Miner A=UID `3`) |
| Commit Weights | `SubtensorModule.commit_weights` (`WeightsCommitted`) | `#8,673,840` | `0x3189edbba6c7d87a4bd01f65f2dea9e6add45af7b7f78fd8b0b3e35b528f8fef` |
| Reveal Weights | `SubtensorModule.reveal_weights` (`WeightsRevealed`) | `#8,674,015` | `0xff42b69657d02aab0af86a5ac67b5c3fb3844be9fec4c4cdacd0b497639118f9` · readback `[(2, 65535), (1, 65535)]` |

---

### 30-Second External Miner Quickstart

```bash
cd subnet
python examples/custom_miner_template.py --self-test
python examples/custom_miner_template.py --serve --port 8104
```

Or use the one-command launchers:
- Windows PowerShell: `./subnet/scripts/run_miner.ps1`
- Linux / macOS: `bash ./subnet/scripts/run_miner.sh`

Full subnet architecture, distributed multi-process validator/miner protocol, commercial `POST /v1/pack` gateway, and `test.finney` deployment instructions live in [`subnet/README.md`](subnet/README.md).

---

### Local Development

```bash
# 1. Run Python subnet test suite (274 tests)
cd subnet
pip install -r requirements.txt
pytest -q

# 2. Run 3D Web Studio + Python-TS parity suite
cd ../web
npm ci
npm run test:parity
npm run dev
```

### Scope & Testnet Status (Honest Disclosure)
- **Live Testnet (`test.finney`)**: PackTensor is registered and finalized live on `wss://test.finney.opentensor.ai:443` as **NetUID `730`** (`#8,672,920` register, `#8,672,940` activate, `#8,672,944` stake, `#8,673,812`/`#8,673,816`/`#8,673,821` miner UIDs `1`–`3`, `#8,673,840` `WeightsCommitted`, `#8,674,015` `WeightsRevealed` `0xff42b696...`). The live finalized proof is bound into `subnet/exports/epochs.json` and mirrored verbatim into `web/src/data/epochs.json` (SHA-256 `d3b670251dc1c86ab63710ecfd6adf4e7c6394c754b2acd153803b26349d1c32`, 4 UIDs, 1 finalized epoch).
- **Engineering Scope**: All physical checks, vehicle dynamics, EPA/GLEC carbon estimates, and crosswind/grade advisories are deterministic engineering models for optimization benchmarking and do not constitute carrier-audited Scope 3 or DOT/FMCSA road-safety certifications.
