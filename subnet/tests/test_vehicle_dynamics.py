"""Independent beam, vibration, inertia and gateway-profile checks."""
import json
from math import pi, radians
from pathlib import Path

import pytest

from packtensor.manifest import equipment
from packtensor.protocol import validate
from packtensor.vehicle_dynamics import (PSD, axle_weights, evaluate_drive_cycle,
                                         transfer_squared)
from packtensor.verifier import verify
from packtensor.vectors import cases


VECTORS = {v["name"]:v for v in cases()}
REPLAY = json.loads((Path(__file__).parents[1]/"exports"/"epochs.json").read_text("utf8"))
G = 9.80665


@pytest.mark.parametrize("cab,dry,front,seat,berth", [
    ("day_cab",7257,3960,110,0), ("sleeper_cab",8391,4450,85,95)])
@pytest.mark.parametrize("pct,fuel", [(10,64),(100,643)])
@pytest.mark.parametrize("cold", [False,True])
@pytest.mark.parametrize("x", [5000,6100,7200])
def test_force_and_both_moment_balances(cab,dry,front,seat,berth,pct,fuel,cold,x):
    length,case,aux,bias = (11583,4500,161,.44) if cold else (12032,3900,0,.5)
    r = axle_weights(17000,x,length,cold,pct,cab)
    total = 17000 + dry + seat + berth + fuel + 3040 + case + aux
    assert r["gvw_kg"] == total
    assert r["steer_kg"] + r["drive_tandem_kg"] + r["trailer_tandem_kg"] == pytest.approx(total,abs=1e-9)
    moment = 17000*(x-762) + case*(bias*length-762) + 3040*(6000-762) + aux*(500-762)
    assert r["trailer_tandem_kg"]*9906 == pytest.approx(moment,abs=1e-7)
    steer_moment = fuel*2726 + seat*4226 + berth*3276 + 305*r["kingpin_kg"]
    assert (r["steer_kg"]-front)*4826 == pytest.approx(steer_moment,abs=1e-7)
    assert r["limits_kg"] == dict(steer_kg=5443,drive_tandem_kg=15422,
                                   trailer_tandem_kg=15422,gvw_kg=36287)


@pytest.mark.parametrize("name,reason", [
    ("axle_balanced",None), ("axle_overload","axle_overload"),
    ("floor_bearing","floor_bearing"), ("lashing_overload","lashing_overload"),
    ("tire_overload","tire_overload"), ("air_ride",None), ("leaf_spring","dynamic_crush")])
def test_isolated_profile_boundaries(name,reason):
    v = VECTORS[name]
    r = verify(v["manifest"],v["layout"])
    assert r.get("violation_type") == reason and r["valid"] == (reason is None)
    assert r["vehicle_dynamics"] == verify(v["manifest"],v["layout"][::-1])["vehicle_dynamics"]
    d = r["vehicle_dynamics"]
    if reason == "tire_overload":
        assert d["axles"]["passed"] and d["tires"]["steer"]["static_kg"] > 2800
        assert d["tires"]["steer"]["recommended_cold_psi"] is None
    if reason == "lashing_overload":
        assert max(d["lashing"]["bay_utilization_pct"]) > 100 > d["lashing"]["utilization_pct"]
    if reason == "dynamic_crush":
        assert d["suspensions"]["air_ride"]["passed"]
        assert d["drive_cycle"]["bridge_joint_shock"]["crush_safety_factor"] < 1


def test_axle_attack_preserves_inventory_and_gvw():
    a = REPLAY["attacks"]["axle_overload"]
    base = verify(a["manifest"],a["baseline"])
    assert base["valid"] and base["payload_kg"] == 20000
    r = verify(a["manifest"],a["layout"])
    assert not r["axle_weights_verified"] and r["score"] == a["score"] == 0
    ax = r["vehicle_dynamics"]["axles"]
    assert ax["violations"] == ["drive_tandem_kg"]
    assert ax["gvw_kg"] == base["vehicle_dynamics"]["axles"]["gvw_kg"] < 36287
    assert ax["drive_tandem_kg"] > 15422


@pytest.mark.parametrize("f", [3,3.25,3.5,3.75,4])
def test_transfer(f):
    assert transfer_squared(f,"air_ride") < 1 < transfer_squared(f,"leaf_spring")


@pytest.mark.parametrize("kind,fn,grms", [("air_ride",1.5,.12701086),("leaf_spring",3.5,.50663948)])
def test_log_log_integral(kind,fn,grms):
    d = VECTORS["air_ride"]["expected"]["vehicle_dynamics"]["suspensions"]
    assert len(PSD) == 12
    assert d["air_ride"]["grms_3_4_hz"] < d["leaf_spring"]["grms_3_4_hz"]
    s = d[kind]
    assert s["grms_input"] == pytest.approx(.54180297,abs=1e-7)
    assert s["grms_sprung"] == pytest.approx(grms,abs=1e-7)
    assert s["k_dyn_vertical"] == pytest.approx(1+3*grms)
    assert s["static_deflection_mm"] == pytest.approx(1000*G/(2*pi*fn)**2)


@pytest.mark.parametrize("i", range(3))
@pytest.mark.parametrize("suspension", ["air_ride","leaf_spring"])
def test_complete_trip(i,suspension):
    e = REPLAY["epochs"][i]
    c,m = e["miners"]["C"],e["manifest"]
    assert e["miners"]["A"]["trucks"] == 2 and c["trucks"] == 1
    assert e["cruise_comparison"]["avoided_drag_power_kW"] == c["vehicle_dynamics"]["aerodynamics"]["P_drag_kW"]
    assert c["vehicle_dynamics"] == e["vehicle_dynamics"]
    assert c["payload_kg"] <= 20500
    r = verify(dict(m,suspension=suspension),c["layout"])
    assert r["valid"] and not r["stranded"] and r["axle_weights_verified"]
    d = evaluate_drive_cycle(m,c["layout"],r,suspension)
    assert d == r["vehicle_dynamics"]
    if suspension == "air_ride":
        assert d == c["vehicle_dynamics"]
    assert all(v["passed"] for v in d["fuel_states"].values())
    assert d["fuel_states"]["arrival"]["axles"]["gvw_kg"] == d["axles"]["gvw_kg"]-579
    cycle = d["drive_cycle"]
    assert set(cycle) == {"highway_cruise","emergency_brake_08g","highway_curve_05g","bridge_joint_shock"}
    ax = d["axles"]
    stop = cycle["emergency_brake_08g"]
    assert stop["steer_kg"] > ax["steer_kg"]
    assert stop["drive_tandem_kg"] > ax["drive_tandem_kg"]
    assert stop["trailer_tandem_kg"] < ax["trailer_tandem_kg"]
    assert sum(stop[k] for k in ("steer_kg","drive_tandem_kg","trailer_tandem_kg")) == pytest.approx(ax["gvw_kg"])
    s = d["suspensions"][suspension]
    curve = cycle["highway_curve_05g"]
    moment = (ax["container_kg"]*m["container"][2]/2+c["payload_kg"]*c["cog_mm"][2])/1000
    assert radians(curve["roll_angle_deg"])*s["roll_stiffness_Nm_rad"] == pytest.approx(.5*G*moment)
    assert curve["SRT_g"] < curve["SRT_rigid_g"] < curve["SRT_still_g"]
    assert curve["wheel_lift_risk"] and d["stress_warning"]
    for group in ("steer","drive_tandem","trailer_tandem"):
        t = d["tires"][group]
        assert 90 <= t["recommended_cold_psi"] <= 110
        assert t["outer_crosswind_kg"] > t["outer_peak_kg"] > t["static_kg"]
        assert (t["left_kg"]+t["right_kg"])*t["tires"]/2 == pytest.approx(ax[group+"_kg"])
    for key,load in c["load_kg"].items():
        assert cycle["bridge_joint_shock"]["dynamic_load_kg"][key] == pytest.approx(load*s["k_dyn_vertical"])
    assert d["aerodynamics"]["F_drag_N"] == pytest.approx(.5*1.225*.62*10.2*(100/3.6)**2)
    assert d["aerodynamics"]["P_drag_kW"] == pytest.approx(d["aerodynamics"]["F_drag_N"]/36)
    assert curve["M_wind_Nm"] == pytest.approx(.5*1.225*1.25*35.31*22.4**2*2.67)


def test_inertia_and_crosswind():
    # Three equal shapes: move heavy load from center tier to roof. Simply
    # flipping two equal shapes would preserve their centroidal inertia.
    def trip(masses):
        boxes = [dict(id=str(i),size=[1200,1000,700],kg=kg,max_load_kg=5000,rotations=2)
                 for i,kg in enumerate(masses)]
        layout = [dict(id=str(i),pos=[5416,676,700*i],size=b["size"]) for i,b in enumerate(boxes)]
        return verify(dict(**equipment(),boxes=boxes),layout)["vehicle_dynamics"]
    low,high = trip([1200,1100,100]),trip([100,1100,1200])
    # An exact reflection changes CG height but keeps all centroidal diagonals.
    assert low["inertia"]["I_xx"] == pytest.approx(high["inertia"]["I_xx"])
    high = trip([1100,100,1200])
    assert low["inertia"]["I_xx"] < high["inertia"]["I_xx"]
    assert low["crosswind"]["SRT_g"] > high["crosswind"]["SRT_g"]
    tensor = low["inertia"]
    assert tensor["I_zz"] == pytest.approx(2400*(1.2**2+1)/12)
    assert tensor["I_yy"]-tensor["I_xx"] == pytest.approx(2400*(1.2**2-1)/12)
    assert tensor["I_xy"] == tensor["I_xz"] == tensor["I_yz"] == 0
    assert tensor["boxes"]["0"]["F_brake_N"] == pytest.approx(.8*G*1200)
    assert tensor["boxes"]["0"]["F_lat_N"] == pytest.approx(.5*G*1200)


@pytest.mark.parametrize("cab,seat", [("day_cab",110),("sleeper_cab",85)])
def test_driver_left_steer(cab,seat):
    v = VECTORS["air_ride"]
    m = dict(v["manifest"],cab_type=cab)
    validate(m)
    d = verify(m,v["layout"])["vehicle_dynamics"]
    t = d["tires"]["steer"]
    assert t["left_kg"]-t["right_kg"] == pytest.approx(2*seat*.6*(1-600/4826)/1.83)


@pytest.mark.parametrize("key", ["cab_type","vehicle_profile","suspension"])
def test_unsupported_profile(key):
    with pytest.raises(ValueError):
        validate(dict(VECTORS["air_ride"]["manifest"],**{key:"unknown"}))


def test_scenario_cannot_disable_axle_checks():
    v = VECTORS["axle_overload"]
    m = dict(v["manifest"],scenario_id="40ft_freight",vehicle_profile=False)
    assert verify(m,v["layout"])["violation_type"] == "axle_overload"


def test_legacy_manifest():
    v = VECTORS["touch"]
    r = verify(v["manifest"],v["layout"])
    assert r["valid"] and not r["axle_weights_verified"] and "vehicle_dynamics" not in r


@pytest.mark.parametrize("cargo,x,violation", [(21338,6016,"gvw_kg"),(20000,7200,"trailer_tandem_kg")])
def test_legal_boundaries(cargo,x,violation):
    assert violation in axle_weights(cargo,x,12032)["violations"]
    assert "gvw_kg" not in axle_weights(21337,6016,12032)["violations"]
