"""Stage 6 equipment contract and independent numerical checks."""
import hashlib
import json
from pathlib import Path

import pytest

from packtensor.erp import law_results
from packtensor.protocol import validate
from packtensor.vehicle_dynamics import bridge_limit_lb
from packtensor.verifier import verify
from scripts import testnet_deploy as deploy

EXPORTS = Path(__file__).parents[1]/"exports"
VECTORS = json.loads((EXPORTS/"verifier_vectors.json").read_bytes())
CASES = {v["name"]: v for v in VECTORS["cases"]}
PRESETS = [
    ("20ft_std", [5898,2352,2393], 28200, 2200, 4750),
    ("40ft_std", [12032,2352,2393], 26700, 3750, 10668),
    ("40ft_hc", [12032,2352,2698], 26480, 3900, 10668),
    ("40ft_reefer", [11583,2286,2544], 26480, 4500, 10200),
    ("53ft_van", [16002,2500,2743], 20412, 6800, 13250),
]


@pytest.mark.parametrize("key,dimensions,cap,tare,rear", PRESETS)
@pytest.mark.parametrize("cold", [True, False])
def test_equipment_fuel_states(key, dimensions, cap, tare, rear, cold):
    vector = CASES[f"equipment_{key}_{'cold' if cold else 'dry'}_1000"]
    m = vector["manifest"]
    validate(m)
    assert m["container"] == dimensions and m["max_payload_kg"] == cap
    assert m["container_tare_kg"] == tare and m["trailer_axle_x_mm"] == rear
    assert m["equipment_preset"] == key and m["is_reefer"] is cold
    r = verify(m, vector["layout"])
    assert r == vector["expected"] and r["valid"]
    inferred = {k:v for k,v in m.items() if k not in
                ("container_tare_kg","trailer_axle_x_mm","max_payload_kg")}
    validate(inferred)
    assert verify(inferred, vector["layout"]) == r
    if key == "40ft_reefer":
        inferred.pop("reefer_max_load_height_mm", None)
        result = verify(inferred, vector["layout"])
        assert law_results(inferred, result)["reefer_airflow"] == ("passed" if cold else "not_applicable")
    dynamics = r["vehicle_dynamics"]
    aux = 161 if cold else 0
    span = rear-762
    arm = dimensions[0]/2
    moment = 3040*arm + 1000*r["cog_mm"][0] + tare*arm*(.88 if cold else 1) + aux*500
    trailer = 3040+1000+tare+aux
    tandem = (moment-762*trailer)/span
    for phase,pct,fuel in (("departure",100,643), ("arrival",10,64)):
        state = dynamics["fuel_states"][phase]
        ax = state["axles"]
        assert state["passed"] and ax["fuel_pct"] == pct
        assert ax["container_kg"] == tare and ax["reefer_diesel_kg"] == aux
        assert ax["gvw_kg"] == trailer+7257+110+fuel
        assert ax["trailer_tandem_kg"] == pytest.approx(tandem)
        steer = 3960 + (fuel*2726+110*4226+(trailer-tandem)*305)/4826
        drive = ax["gvw_kg"]-steer-tandem
        assert ax["steer_kg"] == pytest.approx(steer)
        assert ax["drive_tandem_kg"] == pytest.approx(drive)
        positions = [0, 4826-647.7, 4826+647.7, 4521+span-647.7, 4521+span+647.7]
        loads = [steer,drive/2,drive/2,tandem/2,tandem/2]
        groups = state["bridge"]["groups"]
        assert len(groups) == 10
        for i in range(4):
            for j in range(i+1,5):
                g = groups[f"{i+1}-{j+1}"]
                assert g["N"] == j-i+1
                assert g["L_ft"] == pytest.approx((positions[j]-positions[i])/304.8)
                assert g["actual_kg"] == pytest.approx(sum(loads[i:j+1]))
                assert g["pass"] == (g["actual_kg"] <= g["bridge_limit_lb"]*.45359237)
    brake = dynamics["drive_cycle"]["emergency_brake_08g"]
    sprung = 1000*250 + tare*dimensions[2]/2
    assert brake["pitch_transfer_kg"] == pytest.approx(.8*(trailer*1220+sprung)/span)


@pytest.mark.parametrize("kg", [12000,14000])
def test_exact_audit_manifest_and_legacy_axle_alias(kg):
    v = CASES[f"equipment_20ft_std_dry_{kg}"]
    m = v["manifest"].copy()
    assert m["seed"] == "x" and m["scenario_id"] == "40ft_freight"
    assert m["boxes"] == [dict(id="a", kg=kg, size=[5800,2200,500], rotations=2,
                               item_class="crate", max_load_kg=50, material="anti_slip_mat")]
    assert v["layout"] == [dict(id="a", pos=[49,76,0], size=[5800,2200,500])]
    validate(m)
    r = verify(m, v["layout"])
    assert r == v["expected"] and r["valid"]
    assert r["vehicle_dynamics"]["axles"]["gvw_kg"] == kg+13250
    del m["equipment_preset"], m["is_reefer"]
    m["trailer_rear_mm"] = m.pop("trailer_axle_x_mm")
    validate(m)
    assert verify(m, v["layout"]) == r
    del m["trailer_rear_mm"], m["container_tare_kg"]
    assert verify(m, v["layout"])["violation_type"] == "axle_overload"


@pytest.mark.parametrize("bad", [
    {"is_reefer": 0}, {"is_reefer": "false"}, {"is_reefer": None},
    {"container_tare_kg": True}, {"container_tare_kg": -1}, {"container_tare_kg": 1.5},
    {"trailer_axle_x_mm": 762}, {"trailer_axle_x_mm": False}, {"trailer_rear_mm": 10668},
    {"equipment_preset": "truck"}, {"equipment_preset": []},
])
def test_bad_equipment_fields(bad):
    with pytest.raises(ValueError):
        validate({**CASES["equipment_20ft_std_dry_1000"]["manifest"], **bad})


def test_fhwa_table_halfway_and_neighbors():
    assert bridge_limit_lb(21,3) == 51500
    assert [(v["inputs"]["length_ft"], v["inputs"]["n"], v["expected"])
            for v in VECTORS["bridge_cases"]] == [(20.999,3,51500),(21,3,51500),(21.001,3,52000)]
    for v in VECTORS["bridge_cases"]:
        assert bridge_limit_lb(**v["inputs"]) == v["expected"]


def test_live_netuid_730_receipt():
    # Offline verification against the independently checked test.finney receipt.
    # bind_onchain in dry-run mode validates both hashes per step and the UTC binding.
    live = deploy.bind_onchain(EXPORTS, dry_run=True)["onchain_live"]
    proof = json.loads((EXPORTS/"onchain_proof.json").read_bytes())
    deploy.assert_no_secrets(live)
    deploy.assert_no_secrets(proof)
    assert live.keys() == deploy._proof_summary(proof).keys() | {"verified_at_utc"}
    assert live["netuid"] == proof["netuid"] == 730
    assert proof["mode"] == "hash-reveal" and proof["source"] == "live-runtime"
    commit, reveal = proof["steps"]
    assert commit["block_number"] < reveal["block_number"] == live["finalized_block"] == 8674015
    assert live["extrinsic_hashes"] == [commit["extrinsic_hash"], reveal["extrinsic_hash"]]
    assert live["uid_count"] == 4 and proof["validator_uid"] == 0
    assert sorted(proof["weights_readback"]) == [[1, 65535], [2, 65535]]
    # Pin the complete public receipt, including both block and extrinsic hashes.
    canonical = json.dumps(proof, sort_keys=True, separators=(",", ":")).encode()
    assert hashlib.sha256(canonical).hexdigest() == (
        "6eaa66a116d6a4a70f4992043385cf1f876ab9da2568ec42d804644a6c22acf3"
    )


def test_policy_and_local_replay_boundary():
    data = json.loads((EXPORTS/"epochs.json").read_bytes())
    assert data["signed"] is data["broadcast"] is False
    assert all(e["weights_plan"]["broadcast"] is False for e in data["epochs"])
    attack = data["attacks"]["hazmat_segregation"]
    policy = data["hazmat_policy"]
    assert policy == VECTORS["hazmat_policy"] == attack["hazmat_policy"]
    assert policy["pair"] == ["3","5.1"] and policy["project_category"] == "FOOD_PHARMA"
    assert policy["project_gaps_mm"] == [600,1000]
    assert attack["federal_symbol"] == policy["federal_symbol"] == "O"
    assert attack["project_symbol"] == policy["project_symbol"] == "X"
    assert attack["violation_type"] == "hazmat_segregation_prohibited"
