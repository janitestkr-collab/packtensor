"""Illustrative lane comparison for the same delivered cargo mass."""
from math import isfinite

TTW, WTW = 10.180, 12.216
LABEL = ("Modeled from EPA 10.180 kg CO2/US gal and illustrative GLEC-style WTW "
         "reference (1.20x). Assumed MPG and distance, not a carrier-audited Scope 3 certificate.")


def validate_lane(lane_km, mpg):
    if any(type(v) not in (int,float) or not isfinite(v) or v <= 0 for v in (lane_km,mpg)):
        raise ValueError("Expected positive finite km and MPG")
    if not 0 < lane_km / 1.609344 / mpg < 1e290 or mpg < 1e-290:
        raise ValueError("Unsupported lane scale")


def savings(baseline_trucks, trucks, payload_kg, lane_km=1000, mpg=7):
    validate_lane(lane_km,mpg)
    if (type(trucks) is not int or trucks < 1 or
            baseline_trucks is not None and (type(baseline_trucks) is not int or baseline_trucks < 1)
            or type(payload_kg) not in (int,float) or not isfinite(payload_kg) or payload_kg <= 0):
        raise ValueError("Invalid fleet")
    gallons = lane_km / 1.609344 / mpg
    # Same payload on the whole fleet. Distance cancels in g/short-ton-mile.
    intensity = 10180 / mpg / (payload_kg / 907.18474)
    result = dict(label=LABEL, modeled=True, lane_km=lane_km, mpg=mpg,
                  ttw_kg_per_gal=TTW, wtw_kg_per_gal=WTW, payload_kg=payload_kg,
                  baseline_trucks=baseline_trucks, trucks=trucks, gallons_used=trucks*gallons,
                  intensity_g_co2_per_ton_mile=trucks*intensity)
    if baseline_trucks is None:
        return dict(**result, comparison_available=False, reason="FFD baseline failed verification")
    delta = baseline_trucks-trucks
    saved = delta*gallons
    return dict(**result, comparison_available=True, trucks_saved=delta,
                baseline_intensity_g_co2_per_ton_mile=baseline_trucks*intensity,
                gallons_saved=saved, liters_saved=saved*3.785411784,
                co2_ttw_kg_saved=saved*TTW, co2e_wtw_kg_saved=saved*WTW)


def ffd_trucks(manifest):
    from .solvers import MinerA_FFD
    from .verifier import verify
    count = 0
    while manifest["boxes"]:
        result = verify(manifest,MinerA_FFD().solve(manifest))
        if not result["valid"]:
            return None
        left = set(result["stranded"])
        manifest = dict(manifest, boxes=[b for b in manifest["boxes"] if b["id"] in left])
        count += 1
    return count
