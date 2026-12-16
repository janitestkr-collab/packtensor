"""Offline checks on the published snapshot, independent of machine speed."""
import json
from math import prod

from packtensor import benchmark_suite as suite
from packtensor.verifier import LAWS_10


def test_archive_coverage_inventory_and_law_scope():
    snapshot = json.loads(suite.ARCHIVE.read_bytes())
    quality, timings = snapshot["results"], snapshot["timings"]
    assert quality["signed"] is quality["broadcast"] is False
    assert snapshot["results_sha256"] == suite.digest(suite.encode(quality))
    assert suite.REPORT.read_bytes() == suite.render(snapshot)
    inputs = dict(suite.instances())
    assert len(inputs) == 23
    assert [r["instance"] for r in quality["instances"]] == list(inputs)
    assert set(timings["instances"]) == set(inputs)
    bins = 0
    for row in quality["instances"]:
        key = row["instance"]
        m = inputs[key]
        assert row["items"] == len(m["boxes"])
        assert row["manifest_sha256"] == suite.digest(suite.encode(m))
        solvers = row["solvers"]
        assert set(solvers) == set(timings["instances"][key]) == set(suite.SOLVERS)
        for solver, data in solvers.items():
            n = data["bins"]
            bins += n
            assert n == len(data["laws_by_bin"]) == data["verified_bins"] > 0
            assert data["law_pass_pct"] == 100
            assert data["bins_saved_vs_ffd"] == solvers["FFD"]["bins"] - n
            volume = sum(prod(b["size"]) for b in m["boxes"])
            assert data["utilization_pct"] == 100 * volume / (n * prod(m["container"]))
            for laws in data["laws_by_bin"]:
                assert set(laws) == set(LAWS_10)
                assert laws["unique_hash"] == "passed"
                assert laws["hazmat_segregation"] == "not_applicable"
                assert (laws["reefer_airflow"] == "passed") == key.endswith("/insulated_pharma")
                assert (laws["road_securement"] == "passed") == key.startswith("physics/")
            timing = timings["instances"][key][solver]
            assert timing["solve_ms"] > 0 and timing["verify_median_ms"] > 0
    assert timings["samples"] == bins * suite.REPEATS


def test_all_bed_reference_layouts_match_existing_replay():
    archived = json.loads((suite.EXPORTS / "real_benchmarks.json").read_bytes())
    rows = json.loads(suite.ARCHIVE.read_bytes())["results"]["instances"]
    for uid, name in (("A", "FFD"), ("B", "SA+EP"), ("C", "Beam+LNS")):
        orders = archived["datasets"]["bed_bpp"]["miners"][uid]["orders"]
        expected = {"bed_bpp/" + order["order_id"]: order["layouts_sha256"] for order in orders}
        actual = {r["instance"]: r["solvers"][name]["layouts_sha256"]
                  for r in rows if r["instance"].startswith("bed_bpp/")}
        assert actual == expected


def test_worse_reference_results_are_counted_as_losses():
    rows = [{"solvers": {"reference": {"bins": a}, "baseline": {"bins": b}}}
            for a, b in [(1, 2), (2, 2), (3, 1)]]
    assert suite.standings(rows, "reference", "baseline") == {
        "wins": 1, "ties": 1, "losses": 1, "bins_saved": -1}
