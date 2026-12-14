# PackTensor engine

Run from this directory with Python 3.12.
The committed replay is self-contained. Tests use loopback only.

    python -m pip install -r requirements.txt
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
The shared `exports/verifier_vectors.json` contains 24 raw manifest/layout pairs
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

## Reading a replay

- epochs[i].manifest has a container [length,width,height] and synthetic pallet
  inventory in millimetres and kg. Each placement has id, pos [x,y,z] at its
  minimum corner, and oriented size [dx,dy,dz]. Positive z points up.
- miners.A, B and C contain layout, fill_pct, cog_mm, offset_pct, stranded IDs,
  second_truck coordinates, trucks, solve_ms, verify_ms and score. Each
  verified second truck covers precisely the first truck's unserved inventory.
- attacks contains four independent variants of D. Only the overlap variant
  occupies slot D in the local vote vector. Every attack is evaluated.
  Zero is a local reward, with no change to anyone's stake.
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
mass moments are tested against the container center. This static model omits
dynamic forces, lashing and vehicle-specific axle limits.

The synthetic benchmark uses complementary wide and narrow pallets in mixed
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

The original A remains the reference for the three replay scenes. These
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
equally among distinct eligible UIDs in each family. The family comparison
matches attributes and compares horizontal displacement ranges against the
first submission, allowing up to 4 mm after reflection or translation.
This preserves the share of an unrelated solver tied on fill. Larger changes
and alternate families can still compete for the same pool.

`sybil_invariance[i]` rebuilds settlement against B with 1, 5 and 100 C
submissions, starting with the last wall shifted by 0 through 4 mm. The
100 variants distribute that clearance across five walls. In the three
snapshot scenarios C retains 76.94%, 80.37% and 78.38% respectively within
1e-9. A separate offline equal-fill case retains 50%.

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
