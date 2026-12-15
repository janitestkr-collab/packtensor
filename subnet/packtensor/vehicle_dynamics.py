"""Class-8 screening model. See README for assumptions and stress-test scope."""
from functools import lru_cache
from math import ceil, degrees, pi, radians, sin, sqrt
from typing import NamedTuple

import numpy as np

G = 9.80665
WB, FIFTH, KINGPIN, REAR = 4826, 305, 762, 10668
SPAN = REAR - KINGPIN


class Equipment(NamedTuple):
    dimensions: tuple[int, int, int]
    payload: int
    tare: int
    rear: int
    red_line: int | None = None


PRESETS = {
    "20ft_std": Equipment((5898,2352,2393), 28200, 2200, 4750),
    "40ft_std": Equipment((12032,2352,2393), 26700, 3750, 10668),
    "40ft_hc": Equipment((12032,2352,2698), 26480, 3900, 10668),
    "40ft_reefer": Equipment((11583,2286,2544), 26480, 4500, 10200, 2420),
    "53ft_van": Equipment((16002,2500,2743), 20412, 6800, 13250),
}


def vehicle_inputs(m):
    """Explicit fields override presets. With neither, preserve legacy inference."""
    preset = PRESETS.get(m.get("equipment_preset"))
    default_cold = (preset.red_line is not None if preset else
                    "reefer_max_load_height_mm" in m or m.get("scenario_id") == "insulated_pharma")
    cold = m.get("is_reefer", default_cold)
    tare = m.get("container_tare_kg", preset.tare if preset else (4500 if cold else 3900))
    rear = m.get("trailer_axle_x_mm", m.get("trailer_rear_mm", preset.rear if preset else None))
    return cold, tare, rear


def effective_span(rear):
    return SPAN if rear is None else max(2000, rear-KINGPIN)


def payload_limit(m):
    preset = PRESETS.get(m.get("equipment_preset"))
    return m.get("max_payload_kg", preset.payload if preset else 26480)


def load_line(m):
    preset = PRESETS.get(m.get("equipment_preset"))
    default = preset.red_line if preset and m.get("is_reefer", True) else None
    return m.get("reefer_max_load_height_mm", default)


TRACK, DECK = 1.830, 1.220  # m
LIMITS = dict(steer_kg=5443, drive_tandem_kg=15422, trailer_tandem_kg=15422, gvw_kg=36287)
CABS = {"day_cab": (3960, 3297, 110, 0), "sleeper_cab": (4450, 3941, 85, 95)}
PROFILES = {"air_ride": (1.5, .25, 1.85e6), "leaf_spring": (3.5, .15, 2.40e6)}
PSD = ((1,.00072),(3,.018),(4,.018),(6,.00072),(12,.00072),(16,.0036),
       (25,.0036),(30,.00072),(40,.0036),(80,.0036),(100,.00036),(200,.000018))
SPEED = 100 / 3.6
DRAG = .5 * 1.225 * .62 * 10.2 * SPEED**2
WIND = .5 * 1.225 * 1.25 * 35.31 * 22.4**2
WIND_MOMENT = WIND * 2.67

# Positive downhill slope is rise/run. 7.5% is an additional stress scenario.
GRADES = {"flat_interstate": 0., "i80_donner_pass": 6.,
          "i80_donner_pass_east": 7.5, "i70_eisenhower": 7.}


def _grade(percent):
    slope = percent / 100
    normal = 1 / sqrt(1+slope*slope)
    return dict(grade_pct=percent, cos_theta=normal, sin_theta=slope*normal,
                braking_g=.8+slope*normal)


GRADE_PROFILES = {k:_grade(v) for k,v in GRADES.items()}


def bridge_limit_lb(length_ft, n):
    """Formula B before caps. FHWA Bridge Formula Table p. 4 rounds ties down."""
    if not length_ft > 0 or type(n) is not int or n < 2:
        raise ValueError("Invalid axle group")
    return 500 * (ceil(length_ft*n/(n-1)-.5) + 12*n + 36)


def _bridge_geometry(span):
    # Axle positions in tenths of mm. WB and REAR locate tandem centers.
    drive = WB*10
    trailer = (WB-FIFTH+span)*10
    half = 6477  # 4.25 ft / 2
    positions = (0, drive-half, drive+half, trailer-half, trailer+half)
    for i in range(4):
        for j in range(i+1,5):
            length = (positions[j]-positions[i])/3048
            n = j-i+1
            formula = bridge_limit_lb(length,n)
            limit = min(formula,80000)
            if (i,j) in ((1,2),(3,4)):
                limit = 34000
            if (i,j)==(1,4) and length >= 36:
                limit = max(limit,68000)
            yield (i,j+1,f"{i+1}-{j+1}",dict(L_ft=length,N=n,formula_lb=formula,
                   bridge_limit_lb=limit,bridge_limit_kg=limit*45359237/100000000))


@lru_cache(maxsize=32)
def _bridge_limits(span):
    return tuple(_bridge_geometry(span))


def bridge_groups(axles, trailer_axle_x_mm=None):
    """Static equal split within each tandem, evaluated at both fuel levels."""
    d,t = axles["drive_tandem_kg"]/2, axles["trailer_tandem_kg"]/2
    loads = (axles["steer_kg"],d,d,t,t)
    groups = {}
    for i,end,key,limits in _bridge_limits(effective_span(trailer_axle_x_mm)):
        kg = sum(loads[i:end])
        groups[key] = {**limits, "actual_kg":kg, "pass":kg <= limits["bridge_limit_kg"]}
    return dict(groups=groups, passed=all(g["pass"] for g in groups.values()))


def enabled(m):
    return bool(m.get("vehicle_profile") or "equipment_preset" in m or m.get("scenario_id") in
                ("40ft_freight", "mixed_ecommerce", "insulated_pharma"))


def transfer_squared(f, suspension):
    fn, damping, _ = PROFILES[suspension]
    r = f / fn
    d = (2*damping*r)**2
    return (1+d) / ((1-r*r)**2 + d)


def _integrate(name):
    # Log-log interpolation on each segment, trapezoids in linear Hz.
    fn, damping, stiffness = PROFILES[name]
    raw = sprung = band = 0.
    for (lo,a),(hi,b) in zip(PSD, PSD[1:]):
        hz = np.geomspace(lo, hi, 4097)
        density = np.geomspace(a, b, 4097)
        out = density * transfer_squared(hz, name)
        width = np.diff(hz) / 2
        raw += float(np.sum(width * (density[1:]+density[:-1])))
        power = float(np.sum(width * (out[1:]+out[:-1])))
        sprung += power
        if lo == 3:
            band = power
    return dict(f_n_hz=fn, damping_ratio=damping, roll_stiffness_Nm_rad=stiffness,
                grms_input=sqrt(raw), grms_sprung=sqrt(sprung), grms_3_4_hz=sqrt(band),
                peak_vertical_g=3*sqrt(sprung), k_dyn_vertical=1+3*sqrt(sprung),
                static_deflection_mm=1000*G/(2*pi*fn)**2)


# No per-layout quadrature or mutable result cache.
_SPECTRA = {name: _integrate(name) for name in PROFILES}


def stack_factor(m):
    return _SPECTRA[m.get("suspension", "air_ride")]["k_dyn_vertical"] if enabled(m) else 1


def axle_weights(payload_kg, x_mm, length_mm, reefer=False, fuel_pct=100, cab_type="day_cab",
                 *, container_tare_kg=None, trailer_axle_x_mm=None):
    """Two successive simply supported beams. No rounding before comparison."""
    fuel = {100:643, 10:64}[fuel_pct]
    front, rear, seat, berth = CABS[cab_type]
    tare = (4500 if reefer else 3900) if container_tare_kg is None else container_tare_kg
    aux = 161 if reefer else 0
    trailer = 3040 + tare + aux + payload_kg
    tractor = front + rear + seat + berth + fuel
    chassis_arm = 6000 if trailer_axle_x_mm is None else length_mm*.5
    moment = 3040*chassis_arm + tare*length_mm*(.44 if reefer else .5) + aux*500 + payload_kg*x_mm
    tandem = (moment - KINGPIN*trailer) / effective_span(trailer_axle_x_mm)
    pin = trailer - tandem
    drive_add = (fuel*2100 + seat*600 + berth*1550) / WB
    steer = front + fuel + seat + berth - drive_add + pin*FIFTH/WB
    weights = dict(steer_kg=steer, drive_tandem_kg=rear+drive_add+pin*(WB-FIFTH)/WB,
                   trailer_tandem_kg=tandem, gvw_kg=tractor+trailer)
    failures = [k for k,v in weights.items() if not 0 <= v <= LIMITS[k]]
    if pin < 0:
        failures.append("kingpin_kg")
    return dict(**weights, kingpin_kg=pin, trailer_kg=trailer, tractor_kg=tractor,
                combined_x_mm=moment/trailer, cab_type=cab_type, dry_curb_kg=front+rear,
                cabin_kg=seat+berth, seat_kg=seat, berth_kg=berth, fuel_pct=fuel_pct,
                diesel_kg=fuel, reefer_diesel_kg=aux, container_kg=tare,
                limits_kg=LIMITS.copy(), violations=failures, passed=not failures)


# Double Coin 295/75R22.5 load table, 90..110 psi. Use project metric G endpoints.
_TABLES = {1:(2440,2500,2620,2710,2800), 4:(2220,2300,2390,2470,2575)}


def _pressure(load, table):
    if load <= table[0]:
        return 90
    for i, (lo, hi) in enumerate(zip(table, table[1:])):
        if load <= hi:
            return 90 + 5*i + ceil(5*(load-lo)/(hi-lo))
    return None  # No pressure in range supports this static load.


def _tires(axles, cargo_lateral, height, roll_shift):
    # Rigid chassis approximation: distribute cargo roll moment by group weight.
    # Seat eccentricity follows the two tractor support reactions separately.
    total = axles["gvw_kg"]
    transfer = .5*height / TRACK
    gust = (WIND_MOMENT/(total*G) + roll_shift) / TRACK
    groups = {}
    for name, n, seat_share in (("steer",1,1-600/WB), ("drive_tandem",4,600/WB),
                                ("trailer_tandem",4,0)):
        w = axles[name+"_kg"]
        delta = (w*cargo_lateral/total - .6*axles["seat_kg"]*seat_share) / TRACK
        left, right = (w/2-delta)/n, (w/2+delta)/n
        load = max(left, right)
        table = _TABLES[n]
        rating = table[-1]
        peak = load + w*transfer/n
        windy = peak + w*gust/n
        psi = _pressure(load, table)
        groups[name] = dict(tires=2*n, left_kg=left, right_kg=right, static_kg=load,
                            rating_kg=rating, static_margin_kg=rating-load,
                            static_margin_pct=100*(1-load/rating), recommended_cold_psi=psi,
                            pressure_margin_psi=None if psi is None else 110-psi,
                            outer_peak_kg=peak, outer_margin_pct=100*(1-peak/rating),
                            outer_crosswind_kg=windy, crosswind_margin_pct=100*(1-windy/rating),
                            inner_unloaded_05g=peak >= w/n, inner_unloaded_crosswind=windy >= w/n,
                            passed=psi is not None and min(left,right) >= 0)
    return dict(size="295/75R22.5", load_range="G", cold_psi=110, **groups,
                passed=all(t["passed"] for t in groups.values()))


def _cargo(m, layout, r):
    boxes = {b["id"]:b for b in m["boxes"]}
    cx,cy,cz = r["cog_mm"]
    units = r["road_securement"]["units"]
    braking = r["road_securement"]["grade"]["braking_g"]
    length = m["container"][0]
    loads = r["load_kg"]
    bays = [0]*10
    bearing = 0
    foot = None
    forces = {}
    worst, critical = 0., None
    ixx = iyy = izz = ixy = ixz = iyz = 0.
    for p in sorted(layout, key=lambda p:p["id"]):
        key = p["id"]
        b = boxes[key]
        kg = b["kg"]
        x,y,z = p["pos"]
        a,d,h = p["size"]
        stack = loads[key]
        if not z:
            pressure = (kg+stack)*1e6/(a*d)
            if pressure > bearing:
                bearing, foot = pressure, key
        if stack and stack/b["max_load_kg"] > worst:
            worst, critical = stack/b["max_load_kg"], key
        bays[(2*x+a)*5//length] += units[key]["lashing_daN"]
        rx,ry,rz = (x+a/2-cx)/1000, (y+d/2-cy)/1000, (z+h/2-cz)/1000
        xx = kg*(a*a/12e6+rx*rx)
        yy = kg*(d*d/12e6+ry*ry)
        zz = kg*(h*h/12e6+rz*rz)
        ixx += yy+zz
        iyy += xx+zz
        izz += xx+yy
        ixy -= kg*rx*ry
        ixz -= kg*rx*rz
        iyz -= kg*ry*rz
        forces[key] = dict(I_xx=yy+zz, I_yy=xx+zz, I_zz=xx+yy,
                           F_brake_N=braking*G*kg, F_lat_N=.5*G*kg,
                           M_tip_brake_Nm=braking*G*kg*h/2000, M_tip_lat_Nm=.5*G*kg*h/2000)
    inertia = dict(units="kg*m^2", I_xx=ixx, I_yy=iyy, I_zz=izz, I_xy=ixy, I_xz=ixz,
                   I_yz=iyz, boxes=forces)
    floor = dict(peak_kg_m2=bearing, limit_kg_m2=4500, critical_box=foot, passed=bearing<=4500)
    lash = dict(rings=20, ring_wll_daN=1500, total_capacity_daN=30000,
                corner_posts_daN=4000, demand_daN=sum(bays), bay_demand_daN=bays,
                bay_utilization_pct=[v/30 for v in bays], utilization_pct=sum(bays)/300,
                passed=max(bays)<=3000 and sum(bays)<=30000)
    return inertia, floor, lash, worst, critical


def evaluate_drive_cycle(manifest, layout, verified_result, suspension="air_ride"):
    """Evaluate a geometry/road-verified layout, including both fuel endpoints."""
    r = verified_result
    length,width,box_height = manifest["container"]
    x,y,z = r["cog_mm"]
    mass = r["payload_kg"]
    cab = manifest.get("cab_type", "day_cab")
    cold, tare, rear = vehicle_inputs(manifest)
    inertia, floor, lash, ratio, critical = _cargo(manifest, layout, r)
    lateral = mass*(y-width/2)/1000
    states = {}
    sprung_moment = (mass*z + tare*box_height/2)/1000
    profiles = {}
    for name, spectrum in _SPECTRA.items():
        roll = .5*G*sprung_moment/spectrum["roll_stiffness_Nm_rad"]
        factor = spectrum["k_dyn_vertical"]
        profiles[name] = dict(**spectrum, roll_angle_deg_05g=degrees(roll),
                              critical_box=critical, dynamic_crush_ratio=ratio*factor,
                              crush_safety_factor=1/(ratio*factor) if ratio else None,
                              crush_margin_pct=100*(1-ratio*factor), passed=ratio*factor<=1)
    selected = profiles[suspension]
    for pct, phase in ((100,"departure"),(10,"arrival")):
        ax = axle_weights(mass, x, length, cold, pct, cab,
                          container_tare_kg=tare, trailer_axle_x_mm=rear)
        total = ax["gvw_kg"]
        # Unspecified non-container tare CG heights assumed at deck elevation.
        height = DECK + sprung_moment/total
        offset = (lateral - .6*ax["seat_kg"])/total
        shift = sprung_moment*sin(radians(selected["roll_angle_deg_05g"]))/total
        tires = _tires(ax, lateral, height, shift)
        rigid = (TRACK/2 - WIND_MOMENT/(total*G))/height
        effective = rigid - (abs(offset)+shift)/height
        crosswind = dict(speed_m_s=22.4, F_wind_N=WIND, M_wind_Nm=WIND_MOMENT,
                         h_cg_total_m=height, lateral_cg_m=offset, cg_shift_m=shift,
                         SRT_still_g=TRACK/(2*height),
                         SRT_rigid_g=rigid, SRT_g=effective, wheel_lift_risk=effective<=.5)
        bridge = bridge_groups(ax, rear)
        states[phase] = dict(axles=ax, tires=tires, bridge=bridge, crosswind=crosswind,
                             passed=ax["passed"] and tires["passed"] and bridge["passed"])

    departure = states["departure"]
    ax, tires = departure["axles"], departure["tires"]
    crosswind = departure["crosswind"]
    # Independent braking at each body's wheels, zero longitudinal pin force.
    demand = r["road_securement"]["grade"]["braking_g"]
    transfer = demand*(ax["trailer_kg"]*DECK+sprung_moment)*1000/effective_span(rear)
    steer_gain = demand*ax["tractor_kg"]*DECK*1000/WB + transfer*FIFTH/WB
    braking = dict(pitch_transfer_kg=transfer, steer_transfer_kg=steer_gain,
                   steer_kg=ax["steer_kg"]+steer_gain,
                   drive_tandem_kg=ax["drive_tandem_kg"]+transfer-steer_gain,
                   trailer_tandem_kg=ax["trailer_tandem_kg"]-transfer,
                   lashing_utilization_pct=lash["utilization_pct"])
    aero = dict(speed_kmh=100, F_drag_N=DRAG, P_drag_kW=DRAG*SPEED/1000)
    cycle = dict(highway_cruise=dict(**_SPECTRA[suspension], **aero),
                 emergency_brake_08g=braking,
                 highway_curve_05g=dict(**crosswind, roll_angle_deg=selected["roll_angle_deg_05g"],
                                        lateral_transfer_kg=.5*ax["gvw_kg"]*crosswind["h_cg_total_m"]/TRACK,
                                        tires=tires),
                 bridge_joint_shock=dict(k_dyn_vertical=selected["k_dyn_vertical"],
                                         dynamic_load_kg={k:v*selected["k_dyn_vertical"]
                                                          for k,v in r["load_kg"].items()},
                                         **{k:selected[k] for k in ("critical_box","dynamic_crush_ratio",
                                            "crush_safety_factor","crush_margin_pct","passed")}))
    axle_ok = all(v["axles"]["passed"] for v in states.values())
    tire_ok = all(v["tires"]["passed"] for v in states.values())
    bridge_ok = all(v["bridge"]["passed"] for v in states.values())
    checks = (("axle_overload",axle_ok), ("bridge_overload",bridge_ok),
              ("tire_overload",tire_ok), ("floor_bearing",floor["passed"]),
              ("lashing_overload",lash["passed"]), ("dynamic_crush",selected["passed"]))
    return dict(axle_weights_verified=axle_ok and bridge_ok, bridge=departure["bridge"],
                axles=ax, tires=tires, fuel_states=states, grade=verified_result["road_securement"]["grade"],
                suspension=suspension, suspensions=profiles, drive_cycle=cycle,
                floor=floor, lashing=lash, inertia=inertia, aerodynamics=aero, crosswind=crosswind,
                violation_type=next((key for key,ok in checks if not ok),None),
                stress_warning=any(s["crosswind"]["wheel_lift_risk"] or any(
                    s["tires"][k]["crosswind_margin_pct"]<0
                    for k in ("steer","drive_tandem","trailer_tandem")) for s in states.values()))
