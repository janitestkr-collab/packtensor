"""Edit pack() and run this file with --self-test or --serve --port 8104.

Only HTTP messages are signed. Each start creates a new in-memory identity.
Tell the validator operator the address and port printed at startup.
"""
import argparse
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from packtensor.erp import law_results
from packtensor.incentive import Epoch, commitment
from packtensor.manifest import generate
from packtensor.real_benchmarks import SOURCES, boxes, orders_for
from packtensor.solvers import MinerA_FFD, RotatingFFD
from packtensor.verifier import LAWS_10, verify


def pack(manifest):
    """Return a list of placements in integer mm. Never modify the manifest.

    Example placement: {"id": "P1", "pos": [0, 0, 0], "size": [800, 600, 500]}
    pos is the lower corner. Use the box's actual ID and a permitted orientation.
    Unplaced boxes may be omitted. The validator rewards gains over the baseline.
    """
    best, volume = [], 0
    # Try shelves with and without turning cartons. Add your heuristic here.
    for solver in (RotatingFFD(), MinerA_FFD()):
        layout = solver.solve(manifest)
        verdict = verify(manifest, layout)
        if verdict["valid"] and verdict["volume_mm3"] > volume:
            best, volume = layout, verdict["volume_mm3"]
    if best:
        return best

    # If both proposals fail balance, try one centered box on the floor.
    for box in manifest["boxes"]:
        x, y, _ = [(a - b) // 2 for a, b in zip(manifest["container"], box["size"])]
        layout = [dict(id=box["id"], pos=[x, y, 0], size=box["size"])]
        if verify(manifest, layout)["valid"]:
            return layout
    return []  # No feasible proposal found. The validator rejects empty layouts.


def self_test():
    # Activate road, airflow, multiple stops and segregation on the same load.
    manifest = generate("0x" + "ab" * 32, scenario=2)
    for box in manifest["boxes"]:
        box["hazmat_class"] = "FOOD_PHARMA"
    layout = pack(manifest)
    # Uniqueness is checked at settlement, after the geometry checks.
    epoch = Epoch(manifest, allow_empty_reference=True)
    for uid in (1, 2):
        epoch.commit(uid, commitment(manifest, uid, layout, str(uid)))
    epoch.close()
    for uid in (1, 2):
        epoch.reveal(uid, layout, str(uid))
    results = epoch.settle()
    if not results[1]["valid"] or results[2].get("violation_type") != "clone_replay":
        raise ValueError(results[1].get("violation_type", "duplicate was accepted"))
    laws = law_results(manifest, results[1], include_hazmat=True)
    if laws != dict.fromkeys(LAWS_10, "passed"):
        raise ValueError(f"Incomplete law coverage: {laws}")

    # The bundled, checksum-verified sample needs no download. Test one pallet
    # per order and report partial packing separately from physical validity.
    orders = orders_for("bed_bpp")
    placed = total = 0
    for order in orders:
        cargo = [dict(b, item_class="carton") for b in boxes(order)]
        m = dict(container=SOURCES["bed_bpp"]["container"], boxes=cargo,
                 seed="bed_bpp/" + order["id"])
        layout = pack(m)
        check = verify(m, layout)
        if not check["valid"]:
            raise ValueError(f"BED-BPP {order['id']}: {check['violation_type']}")
        placed += len(layout)
        total += len(cargo)
    if not orders:
        raise ValueError("BED-BPP sample is empty")
    print(f"PASS {len(laws)}/10 laws, BED-BPP {len(orders)} orders, "
          f"{placed}/{total} cartons on first pallets")


def start(port, validator):
    import secrets
    from substrateinterface import Keypair
    from packtensor.miner_server import Miner
    from packtensor.protocol import serve

    # Default to the public validator in the bundled demo receipt. For a
    # different operator, independently confirm their SS58 and pass --validator.
    if validator is None:
        proof = ROOT / "exports/live_runtime_proof.json"
        validator = json.loads(proof.read_bytes())["validator"]
    Keypair(ss58_address=validator, ss58_format=42)
    key = Keypair.create_from_seed(secrets.token_bytes(32))
    miner = Miner(key, validator, "custom", solver=pack)
    miner.health["validator"] = validator
    serve(miner, port)  # Loopback only. The validator assigns your peer UID.


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--self-test", action="store_true")
    mode.add_argument("--serve", action="store_true")
    parser.add_argument("--port", type=int, default=8104)
    parser.add_argument("--validator", help="trusted validator SS58 address")
    args = parser.parse_args()
    if args.self_test:
        self_test()
    elif 0 <= args.port <= 65535:
        start(args.port, args.validator)
    else:
        parser.error("port must be between 0 and 65535")
