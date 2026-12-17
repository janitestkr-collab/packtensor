"""Local-only guest single-truck contribution evaluator (portfolio-v1).

Reads pure JSON only — never imports or executes arbitrary external code.
Replaces a single local miner slot to display counterfactual truck removal,
proven lower bound, and exact Shapley contribution. Guest runs are strictly
local and are NEVER counted as registered or independent miners.
"""
from __future__ import annotations

import argparse
from fractions import Fraction
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from packtensor.bounds import synthetic_six_box_manifest, synthetic_six_box_proposals
from packtensor.portfolio import settle_portfolio
from packtensor.protocol import decode


def evaluate_guest_layout(
    manifest: dict,
    incumbent_submissions: dict[int, list[dict]],
    guest_layout: list[dict],
    *,
    replace_uid: int = 2,
) -> dict:
    """Replace one local slot with a JSON single-truck layout and compute counterfactual impact."""
    if replace_uid not in incumbent_submissions:
        raise ValueError(f"Slot UID {replace_uid} not in local roster {sorted(incumbent_submissions)}")
    submissions = dict(incumbent_submissions)
    submissions[replace_uid] = guest_layout
    settlement = settle_portfolio(manifest, submissions, roster_uids=sorted(submissions.keys()))
    phi_pair = settlement["phi_by_uid"][str(replace_uid)]
    phi = Fraction(phi_pair[0], phi_pair[1])
    delta = settlement["delta_by_uid"][str(replace_uid)]
    trucks_with = settlement["u"]
    trucks_without = settlement["trucks_without_uid"][str(replace_uid)]
    return {
        "local_only": True,
        "counted_as_registered_miner": False,
        "counted_as_independent_miner": False,
        "replaced_slot_uid": replace_uid,
        "baseline_trucks_b": settlement["b"],
        "trucks_with_guest": trucks_with,
        "trucks_without_guest": trucks_without,
        "delta_trucks": delta,
        "phi_guest": phi_pair,
        "phi_guest_str": f"{phi.numerator}/{phi.denominator}",
        "lower_bound": settlement["bound"]["lb"],
        "optimality_label": settlement["optimality"]["label"],
        "valid_guest_proposal": settlement["v1"][str(replace_uid)]["valid"],
        "violation_type": settlement["v1"][str(replace_uid)]["violation_type"],
        "settlement": settlement,
    }


def _load_json_file(path: Path):
    raw = path.read_bytes()
    data = json.loads(raw.decode("utf-8"))
    return data


def self_test() -> dict:
    """Run deterministic local self-test on the mandatory 6-box fixture."""
    manifest = synthetic_six_box_manifest()
    proposals = synthetic_six_box_proposals()
    # Replace slot UID 2 (Miner B) with a local JSON single-truck proposal [6, 2, 2].
    guest_json = json.dumps(proposals[2])
    guest_layout = json.loads(guest_json)
    # Remove slot 2 first to confirm it is replaced only locally.
    incumbents = {1: proposals[1], 2: proposals[3], 3: proposals[3]}
    report = evaluate_guest_layout(manifest, incumbents, guest_layout, replace_uid=2)

    assert report["local_only"] is True
    assert report["counted_as_registered_miner"] is False
    assert report["valid_guest_proposal"] is True
    assert report["baseline_trucks_b"] == 3
    assert report["trucks_with_guest"] == 2
    assert report["trucks_without_guest"] == 3
    assert report["delta_trucks"] == 1
    assert report["phi_guest"] == [1, 2]
    assert report["lower_bound"] == 2
    assert report["optimality_label"] == "Minimum proven under this model"

    print(
        f"PASS portfolio_guest --self-test | local-only (not registered) | "
        f"slot UID {report['replaced_slot_uid']}: "
        f"without={report['trucks_without_guest']} trucks -> with={report['trucks_with_guest']} trucks "
        f"(Delta=+{report['delta_trucks']}, phi={report['phi_guest_str']}, LB={report['lower_bound']} "
        f"[{report['optimality_label']}])"
    )
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--self-test", action="store_true", help="Run built-in 6-box local fixture check")
    parser.add_argument("--manifest", type=Path, help="Path to local JSON manifest file")
    parser.add_argument("--layout", type=Path, help="Path to local JSON single-truck layout file")
    parser.add_argument("--slot", type=int, default=2, choices=(1, 2, 3), help="Local slot UID to replace")
    args = parser.parse_args(argv)

    if args.self_test:
        self_test()
        return 0

    if not args.layout:
        parser.error("Provide --self-test or --layout <file.json>")

    manifest = decode(args.manifest.read_bytes()) if args.manifest else synthetic_six_box_manifest()
    guest_layout = _load_json_file(args.layout)
    if type(guest_layout) is not list:
        raise ValueError("Guest layout JSON must be a list of placement objects")
    incumbents = synthetic_six_box_proposals() if not args.manifest else {
        1: guest_layout,
        2: guest_layout,
        3: guest_layout,
    }
    report = evaluate_guest_layout(manifest, incumbents, guest_layout, replace_uid=args.slot)
    summary = {k: v for k, v in report.items() if k != "settlement"}
    print(json.dumps(summary, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
