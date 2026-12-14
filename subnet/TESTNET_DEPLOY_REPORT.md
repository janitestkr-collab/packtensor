# PackTensor testnet verification

## Read-only observations on 2026-12-14 UTC

From `subnet/`, run `python scripts/testnet_deploy.py --status` and
`python scripts/testnet_deploy.py --dry-run` with a public wallet manifest.
Both returned exit code 0, `signed=false` and `broadcast=false`.
The status head was #8656070 at 02:57:26 UTC
(`0x87edefac6d7a81c8520d83b12ee601861b55d67a14beed40ca5ee6f72035c11c`).
The metadata check used head #8656072. The local replay keeps its earlier seed
at #8655811 for direct comparison with the audited scenarios.

| Check | Observation |
| --- | --- |
| Endpoint | wss://test.finney.opentensor.ai:443 |
| Pinned block 0 hash | `0x8f9cf856bf558a14440e75569c9e58594757048d7b3a84b5d25f6bd978263105` |
| Runtime | node-subtensor, spec 502, transaction 3, testTAO with 9 decimals |
| Subnet count / limit | 715 / 1024 |
| Lock / coldkey balance | 1 / 0 testTAO |
| Default funding lower bound | 1.6 testTAO including 0.1 stake and 0.5 reserve, before two burns and transaction fees |
| CommitRevealWeightsVersion | 4 |
| Local replay | scenario index 2, epoch 0, B and C sample weights 18077 and 65535 |

The existing public manifest has one validator and one miner. The local balance
is insufficient. A second miner and signed submission attestations are absent.
There is no confirmed PackTensor NetUID, chain vote or live miner exchange.

## SCALE round trip

Every decoded argument, type-sensitive value, pallet and function matched the
input. Sample NetUID 715 and destination IDs 1 and 2 are encoding fixtures.
The missing second hotkey uses a public-only example in dry-run. The function
checks the full protected sequence, including the separately resumed reveal.

| Order | SubtensorModule call | Index | Bytes |
| --- | --- | --- | ---: |
| 1 | register_network | 0x073b | 34 |
| 2 | burned_register for B | 0x0707 | 36 |
| 3 | burned_register for C | 0x0707 | 36 |
| 4 | add_stake | 0x0702 | 44 |
| 5 | commit_weights | 0x0760 | 36 |
| 6 | reveal_weights | 0x0761 | 39 |

## Execution boundary

The separate deployment script accepts only the pinned genesis and token.
A confirmed execution checks ownership, destination keys in both directions,
positive replay scores, validator permit before voting, live burns, stake,
fee estimates and signer balances. It caps cumulative estimated spend at
2 testTAO by default, reducible with `--max-spend-tao`. Cost estimates may
change before inclusion. A later failure cannot reverse earlier finalizations.

The owner wallet maps B to miner2 and C to miner1. Each must sign the UTF-8
message `PackTensor/v1/{genesis}/{B or C}/{miner commitment hex}` with its
sr25519 hotkey. Supply the signatures as a JSON object with B and C keys and
0x-prefixed values via `--attestations`. Existing subnets require registered
destinations. New registrations must return the corresponding UID readbacks.
UID zero is reserved for the validator in this deployment policy.

The script checks for both hash calls on the v4 runtime. The
[Subtensor weight implementation](https://github.com/opentensor/subtensor/blob/main/pallets/subtensor/src/subnets/weights.rs)
defines a hash commitment distinct from the timelocked method. No global CR
version change is attempted. The protected path saves the secret opening
under `../.keys/cr_state_<netuid>.json` before sending. A finalized commit
returns pending. Preserve the same replay and wallet and resume with
`--reveal --netuid <id>` in the recorded commit epoch plus the current reveal
period. Both live modes require `--confirm-live-testnet`. Plain submission
additionally requires `--unsafe-disable-cr` and may leave protection disabled.

Every transaction requires a finalized successful receipt, the expected event
and storage at the receipt block. Confirmed execution failures go to
`exports/failed_attempt.json`. Only a verified final weight row permits a new
`exports/onchain_proof.json`. An interrupted or ambiguous commit must be
reconciled before retrying. The commands above never invoked these write paths.

## Verification scope

The offline suite passed 82 tests, including simulated finalized receipts,
reveal resumption, UID and failure guards, and Windows ACL checks using
temporary wallets. Live dispatch permissions, economic acceptance and final
weight storage remain untested. The Git diff guard returned exit 2 because
this directory has no Git working tree. No release verdict follows from these tests.

For a public review bundle, include only source, tests, requirements, these
documents and the two replay exports. Exclude wallets, signatures, state,
attempt logs, temporary directories, caches and local environments.
