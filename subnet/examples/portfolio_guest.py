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
from packtensor.portfolio import DEFAULT_ROSTER_UIDS, settle_portfolio
from packtensor.protocol import decode


def evaluate_guest_layout(
    manifest: dict,
    incumbent_submissions: dict[int, list[dict]],
    guest_layout: list[dict],
    *,
    replace_uid: int = 2,
    roster_uids: tuple[int, ...] | list[int] = DEFAULT_ROSTER_UIDS,
) -> dict:
    """Replace ONLY the chosen local slot with a JSON single-truck layout.

    Other slots remain their distinct incumbent submissions or are explicitly absent
    (never cloned from guest_layout, preventing self-triggered clone_replay).
    """
    roster = list(roster_uids)
    if replace_uid not in roster:
        raise ValueError(f"Slot UID {replace_uid} not in local roster {roster}")
    submissions: dict[int, list[dict]] = {}
    for uid, layout in incumbent_submissions.items():
        if uid != replace_uid:
            submissions[uid] = layout
    submissions[replace_uid] = guest_layout

    other_slots_absent = [uid for uid in roster if uid != replace_uid and uid not in submissions]
    settlement = settle_portfolio(manifest, submissions, roster_uids=roster)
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
        "other_slots_absent": other_slots_absent,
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
    return json.loads(raw.decode("utf-8"))


def _load_incumbents_file(path: Path) -> dict[int, list[dict]]:
    raw = _load_json_file(path)
    if type(raw) is not dict:
        raise ValueError("Incumbents JSON must be an object mapping UID strings to layout arrays")
    out: dict[int, list[dict]] = {}
    for k, v in raw.items():
        uid = int(k)
        if type(v) is not list:
            raise ValueError(f"Incumbent layout for UID {uid} must be a list of placement objects")
        out[uid] = v
    return out


def self_test() -> dict:
    """Run deterministic local self-test on the mandatory 6-box fixture and single-slot manifest mode."""
    manifest = synthetic_six_box_manifest()
    proposals = synthetic_six_box_proposals()
    # 1. Replace slot UID 2 (Miner B) in 6-box cooperative fixture with distinct incumbents on UIDs 1 and 3.
    guest_layout = json.loads(json.dumps(proposals[2]))
    incumbents = {1: proposals[1], 3: proposals[3]}
    report = evaluate_guest_layout(manifest, incumbents, guest_layout, replace_uid=2)

    assert report["local_only"] is True
    assert report["counted_as_registered_miner"] is False
    assert report["valid_guest_proposal"] is True
    assert report["violation_type"] is None
    assert report["baseline_trucks_b"] == 3
    assert report["trucks_with_guest"] == 2
    assert report["trucks_without_guest"] == 3
    assert report["delta_trucks"] == 1
    assert report["phi_guest"] == [1, 2]
    assert report["lower_bound"] == 2
    assert report["optimality_label"] == "Minimum proven under this model"

    # 2. Custom manifest mode with other slots explicitly absent MUST NOT trigger clone_replay.
    solo_report = evaluate_guest_layout(manifest, {}, guest_layout, replace_uid=2)
    assert solo_report["valid_guest_proposal"] is True
    assert solo_report["violation_type"] is None
    assert solo_report["other_slots_absent"] == [1, 3]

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
    parser.add_argument("--incumbents", type=Path, help="Optional JSON mapping other UIDs to distinct layouts")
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

    if args.incumbents:
        incumbents = _load_incumbents_file(args.incumbents)
    elif args.manifest:
        # Replace ONLY the chosen slot; keep non-selected slots explicitly absent
        # so a valid guest layout can never collide with itself as clone_replay.
        incumbents = {}
    else:
        incumbents = {uid: layout for uid, layout in synthetic_six_box_proposals().items() if uid != args.slot}

    report = evaluate_guest_layout(manifest, incumbents, guest_layout, replace_uid=args.slot)
    summary = {k: v for k, v in report.items() if k != "settlement"}
    print(json.dumps(summary, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
