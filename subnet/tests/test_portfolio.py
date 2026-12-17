"""Unit tests for Section 3A cooperative multi-miner portfolio & exact Shapley settlement."""
from __future__ import annotations

from copy import deepcopy
from fractions import Fraction
from itertools import combinations, combinations_with_replacement
from math import factorial

import pytest

from packtensor.bounds import (
    synthetic_six_box_manifest,
    synthetic_six_box_proposals,
)
from packtensor.portfolio import (
    box_type_key,
    build_reference,
    cover,
    instantiate_cover,
    manifest_types,
    pattern,
    quantize_round_weights,
    round_half_to_even,
    settle_portfolio,
    settle_portfolio_generic,
    witness_digest,
)
from packtensor.verifier import verify


def test_mandatory_six_box_cooperative_example():
    m = synthetic_six_box_manifest()
    props = synthetic_six_box_proposals()
    ref = build_reference(m)

    assert ref["comparable"] is True
    for name in ("FFD", "BFD", "EP-Greedy"):
        assert ref["baselines"][name]["ok"] is True
        assert ref["baselines"][name]["bins"] == 3

    res = settle_portfolio(m, props, roster_uids=[1, 2, 3], reference=ref)
    assert res["comparable"] is True and res["scored"] is True
    assert res["b"] == 3
    assert res["u"] == 2
    assert res["savings"] == 1
    assert res["bound"]["lb"] == 2
    assert res["optimality"]["proven_minimum"] is True
    assert res["optimality"]["label"] == "Minimum proven under this model"
    assert res["cooperative_multi_pattern"] is True

    # Singletons do not cut a truck alone; both B and C are required together.
    assert res["subset_costs"]["0"] == 3
    assert res["subset_costs"]["1"] == 3
    assert res["subset_costs"]["2"] == 3
    assert res["subset_costs"]["3"] == 2

    # Exact Shapley values: phi_C = phi_B = 1/2, phi_A = 0.
    assert res["phi_by_uid"] == {"1": [1, 2], "2": [1, 2], "3": [0, 1]}
    assert res["delta_by_uid"] == {"1": 1, "2": 1, "3": 0}
    assert res["trucks_without_uid"] == {"1": 3, "2": 3, "3": 2}

    # Quantized weights: UIDs 1 and 2 tied at 65535; UID 3 omitted.
    q = quantize_round_weights({
        uid: Fraction(*res["phi_by_uid"][str(uid)]) for uid in (1, 2, 3)
    })
    assert q["decision"] == "SET_WEIGHTS"
    assert q["uids"] == [1, 2]
    assert q["weights"] == [65535, 65535]
    assert q["weights_v4_matched"] is True


def test_all_tie_abstain_never_broadcasts():
    m = synthetic_six_box_manifest()
    props = synthetic_six_box_proposals()
    # All miners submit public P0 pattern [6,3] (with distinct coordinates/IDs or same) -> savings=0.
    p0_only = {1: props[3], 2: props[3], 3: props[3]}
    res = settle_portfolio(m, p0_only, roster_uids=[1, 2, 3])
    assert res["b"] == 3 and res["u"] == 3 and res["savings"] == 0
    assert res["phi_by_uid"] == {"1": [0, 1], "2": [0, 1], "3": [0, 1]}
    q = quantize_round_weights({u: Fraction(0) for u in (1, 2, 3)})
    assert q["decision"] == "ABSTAIN"
    assert q["abstained"] is True
    assert q["uids"] == [] and q["weights"] == []
    assert q["signed"] is False and q["broadcast"] is False


def test_partial_v1_zero_score_proposals_combine():
    # In the 6-box fixture, FFD packs [6,3] (90% fill).
    # Proposals [6,2,2] and [5,3,2] are BOTH partial loads (3 of 6 boxes).
    # Even if a partial proposal had <= FFD fill (v1 score == 0.0), it still participates!
    m = synthetic_six_box_manifest()
    by_id = {b["id"]: b for b in m["boxes"]}
    # Add a 6-box case where Miner B's truck [6,2,2] has fill 100%, Miner C's truck [5,3,2] has 100%,
    # and make a modified manifest where FFD first truck has 9000mm while a helper truck has 8000mm (<9000 -> v1 score=0!).
    m2 = {
        "name": "partial-zero-v1-test",
        "container": [10000, 1000, 1000],
        "boxes": [
            {"id": "B1", "size": [6000, 1000, 1000], "kg": 600, "rotations": 2, "max_load_kg": 0, "item_class": "c"},
            {"id": "B2", "size": [5000, 1000, 1000], "kg": 500, "rotations": 2, "max_load_kg": 0, "item_class": "c"},
            {"id": "B3", "size": [3000, 1000, 1000], "kg": 300, "rotations": 2, "max_load_kg": 0, "item_class": "c"},
            {"id": "B4", "size": [3000, 1000, 1000], "kg": 300, "rotations": 2, "max_load_kg": 0, "item_class": "c"},
            {"id": "B5", "size": [2000, 1000, 1000], "kg": 200, "rotations": 2, "max_load_kg": 0, "item_class": "c"},
        ],
        "seed": "partial-v1-zero",
        "road_securement": False,
    }
    # FFD: [6,3]=9000, [5,3]=8000, [2]=2000 -> 3 trucks.
    # Novel cooperative trucks: [6,3]=9000 (in P0!), [5,3,2]=10000 (novel!), OR
    # [6,2]=8000 (v1 fill 80% < FFD 90% => v1 score == 0.0!!) + [5,3,3] doesn't fit, wait:
    # Let's use [5,3,2] (10000) and [6,3] (in P0) -> 2 trucks!
    # To force BOTH novel trucks to have fill <= FFD (v1 score == 0), use lengths [6,5,3,2,2] with FFD=[6,3]=9000,
    # Wait: total length 18000 in 10000 container: [6,2]=8000 (<9000 -> v1 score=0!) and [5,3,2]=10000!
    # Even cleaner: container 10000, boxes [5,4,4,2,2] (total 17000).
    # FFD: [5,4]=9000, [4,2,2]=8000 -> already 2 trucks.
    # Container 10000, boxes [6,5,3,3,2] (total 19000): FFD [6,3]=9000, [5,3]=8000, [2]=2000 -> 3 trucks.
    # If B submits [6,2] (8000 < 9000 => v1 score == 0.0!) and C submits [5,3,2]? Wait total 19000 needs [6,3]=9000 (P0) + [5,3,2]=10000 (novel).
    # Use container 10000, boxes [7,4,4,2,2] (total 19000): FFD [7,2]=9000, [4,4,2]=10000 -> 2 trucks.
    # Use container 10000, boxes [6,5,3,2,2,1] (total 19000):
    # FFD: [6,3]=9000, [5,2,2,1]=10000 -> 2 trucks.
    # Use container 10000, boxes [6,5,3,2,2,2] with FFD=[6,3]=9000:
    # Actually test container 10000, boxes [5500, 4000, 3500, 3000, 2000] (total 18000):
    # FFD: [5500,4000]=9500, [3500,3000,2000]=8500 -> 2 trucks.
    # Use container 10000, boxes [5500, 4200, 3400, 3300, 3200] (total 19600):
    # FFD: [5500,4200]=9700, [3400,3300,3200]=9900 -> 2 trucks.
    # Let's make a clean 3->2 case where a v1-zero-score truck (fill 8500 < FFD 9500) is REQUIRED:
    # Boxes: [6000, 5000, 3500, 2500, 1500] (total 18500):
    # FFD: [6000,3500]=9500, [5000,2500,1500]=9000 -> 2 trucks.
    # Boxes: [6000, 5000, 3500, 2500, 2000] (total 19000):
    # FFD: [6000,3500]=9500, [5000,2500,2000]=9500 -> 2 trucks.
    # Boxes: [6000, 5000, 3500, 2600, 2500] (total 19600):
    # FFD: [6000,3500]=9500, [5000,2600]=7600, [2500]=2500 -> 3 trucks!
    # Cooperative 2 trucks:
    # Truck B = [6000, 2500] = 8500 (fill 85% < FFD 95% => v1 score == 0.0!!)
    # Truck C = [5000, 3500, 2600] = 11100 (too big). Try [6000, 2600] = 8600 and [5000, 3500, 2500] = 11000 (too big).
    # Wait: if FFD is 9500 and total is 18000, both trucks can be <= 9500! E.g. 9000 + 9000 = 18000!
    # Boxes: [6000, 5000, 3500, 2000, 2000] -> total 18500 -> FFD [6000,3500]=9500, [5000,2000,2000]=9000 -> 2 trucks.
    # To make FFD use 3 trucks with total <= 18500:
    # Boxes: [6000, 5500, 3500, 3000] -> total 18000!
    # FFD: [6000, 3500]=9500, [5500, 3000]=8500 -> 2 trucks.
    # Boxes: [6000, 5500, 3600, 2500, 2000]? No, to beat FFD with TWO trucks both < 9500:
    # Total = 18000 = 9000 + 9000.
    # FFD must pick a 9500 first truck leaving 8500 that takes 2 trucks!
    # How can 8500 take 2 trucks? Impossible if container is 10000! Because anything summing to 8500 fits in 10000!
    # AHA! Unless total is e.g. 19000 = 9600 + 9400 where FFD picks 9500 leaving 9500 that doesn't fit? No, 1D 9500 fits!
    # In 1D, leaving > 10000 is needed for 2 trucks: e.g. FFD picks 9000 leaving 10500 (so total 19500 = 9800 + 9700, OR 2D/3D!).
    # Wait: in 1D with container 10000 and FFD first truck = 9000, a second truck of 8500 + first truck of 9500 has total 18000...
    # What about FFD first truck = 9100 (e.g. [6000, 3100])? No, if total > 19100 then one truck > 9550, the OTHER truck can be 9000 (< 9100, v1 score == 0.0!)!
    # YES!! Total = 19000 = 10000 + 9000, while FFD picks [6000, 3100] = 9100, leaving [5000, 4000, 900]? No, 5000+4000+900=9900 fits in 1.
    # Make total = 19100? Wait: FFD picks [6000, 3200] = 9200, leaving [5000, 3000, 2100] = 10100 -> 2 more trucks ([5000,3000] and [2100]) = 3 trucks!
    # Wait: total = 6000 + 3200 + 5000 + 3000 + 2100 = 19300!
    # Now split 19300 into TWO trucks:
    # Truck B = [6000, 3000] = 9000 (< FFD's 9200 => v1 score == 0.0!!)
    # Wait: 19300 - 9000 = 10300 > 10000. Use 2100 -> 1900:
    # Boxes: [6000, 5000, 3200, 3000, 1900] -> total 19100!
    # FFD: [6000, 3200]=9200, remaining [5000, 3000, 1900] = 9900 -> fits in 1.
    # Make remaining 10100 with 2000: [6000, 5000, 3200, 2900, 2100] -> total 19200.
    # Actually 9000 + 10000 = 19000: if FFD picks 8900, remaining is 10100 -> 3 trucks!
    # Wait: to have FFD = 9100 and one cooperative truck = 9000 (< 9100 -> v1 score = 0) and other = 10000 -> total = 19000, then remaining after FFD 9100 is 9900 which fits in 1!
    # That's why in 1D any single bin < FFD leaves > 10000 only if FFD < 10000 and other bin > FFD.
    # Wait: what if FFD is 9500 with 3 trucks on a 25000 total (4 -> 3 trucks)?
    # Total = 28000 = 10000 + 9500 + 8500! FFD picks 9500 first, 9000 second, 9500 third? No, 3 trucks.
    # What if FFD is 9500, and 3 cooperative trucks are 10000 + 9400 + 9400 = 28800, while FFD takes 4 trucks (9500, 9500, 8800, 1000 -> wait 9500+9500+8800+1000=28800)!
    # YES!! Look at [6000, 5000, 5000, 3500, 3500, 2400, 2400, 1000] = 28800:
    # Let's test even simpler: [6000, 5100, 5100, 3500, 3500, 2400, 2400, 1900] = 29900:
    # Or simpler: in 6-box fixture `[6, 5, 3, 2, 2, 2]`, just pass explicit `v1_results` OR verify on a 4->3 case where `v1_score == 0.0`!
    # Let's build a real 4->3 1D manifest where a truck has strictly lower fill than FFD (v1 score == 0.0) and is strictly needed:
    # Container 10000. Boxes: [6000, 5000, 5000, 3500, 3500, 2500, 2000, 2000] (total 29500, LB=3).
    # FFD:
    #  T1: [6000, 3500] = 9500
    #  T2: [5000, 5000] = 10000
    #  T3: [3500, 2500, 2000, 2000] = 10000 -> 3 trucks.
    # Make T2 unable to pair two 5000s: use 5100!
    # Boxes: [6000, 5100, 5100, 3500, 3500, 2400, 2000, 2000] = 29600 (LB=3):
    # FFD:
    #  T1: [6000, 3500] = 9500
    #  T2: [5100, 3500] = 8600
    #  T3: [5100, 2400, 2000] = 9500
    #  T4: [2000] = 2000  --> 4 trucks!!
    # Now cooperative 3 trucks:
    #  Miner C: [6000, 2000, 2000] = 10000
    #  Miner B: [5100, 3500] = 8600 (in P0!) -> instead make Miner B: [5100, 2400, 2000]? Already in P0.
    #  Let's make Truck 1 = [6000, 2000, 2000] = 10000, Truck 2 = [5100, 3500] (P0), Truck 3 = [5100, 3500] -> wait only two 3500s, leftover 2400!
    #  Instead: [6000, 5100, 5100, 3600, 3400, 2400, 2000, 2000] -> total 29600:
    #  FFD: T1=[6000,3600]=9600, T2=[5100,3400]=8500, T3=[5100,2400,2000]=9500, T4=[2000]=2000 (4 trucks!)
    #  Cooperative 3 trucks:
    #   Truck 1: [6000, 2000, 2000] = 10000 (novel!)
    #   Truck 2: [5100, 3600] = 8700 (< FFD's 9600 => v1 score == 0.0!!) (novel!)
    #   Truck 3: [5100, 3400] = 8500 (P0!) -> wait leaves 2400. Instead:
    #  Use [6000, 5100, 5100, 3600, 2400, 2400, 2000, 2000] = 28600:
    #  FFD: T1=[6000,3600]=9600, T2=[5100,2400,2400]=9900, T3=[5100,2000,2000]=9100 -> 3 trucks.
    #  Use [6000, 5100, 5100, 3600, 3500, 2300, 2100, 1900] = 29600:
    #  FFD: T1=[6000,3600]=9600, T2=[5100,3500]=8600, T3=[5100,2300,2100]=9500, T4=[1900] -> 4 trucks!
    #  Cooperative 3 trucks:
    #   Truck 1 (UID 1): [6000, 2100, 1900] = 10000 (novel, v1>0)
    #   Truck 2 (UID 2): [5100, 3600] = 8700 (novel, 87% < FFD 96% => v1 score == 0.0!!)
    #   Truck 3 (UID 3): [5100, 3500] = 8600? Leaves 2300. Wait: 5100+2300+2100=9500, so:
    #   Truck 1: [6000, 3500] (9500), Truck 2: [5100, 3600] (8700), Truck 3: [5100, 2300, 2100] -> leaves 1900.
    #   Try: [6000, 5200, 5200, 3600, 3500, 2200, 2100, 1800] = 29600:
    #   Make Truck 1 = [6000, 2200, 1800] = 10000, Truck 2 = [5200, 3600] = 8800, Truck 3 = [5200, 3500] -> leaves 2100.
    #   Of course! 8 boxes into 3 trucks -> sizes 3, 3, 2!
    #   Let Truck 1 (2 boxes) = [6000, 3500] = 9500 (v1 score == 0.0 < FFD 9600!!),
    #   Truck 2 (3 boxes) = [5200, 2400, 2400] = 10000,
    #   Truck 3 (3 boxes) = [5200, 3600, 1200] = 10000!
    #   Check FFD on [6000, 5200, 5200, 3600, 3500, 2400, 2400, 1200] (total 29500):
    #     T1: [6000, 3600] = 9600!
    #     T2: [5200, 3500, 1200] = 9900!
    #     T3: [5200, 2400, 2400] = 10000! -> FFD got 3.
    #   Make 1200 -> 1400 so 5200+3500+1400=10100 > 10000!
    #   Boxes: [6000, 5200, 5200, 3600, 3500, 2400, 2400, 1200] -> change 3500 to 3600 and 3600 to 3700:
    #   Boxes: [6000, 5100, 5100, 3700, 3600, 2500, 2400, 1200] = 29600:
    #     FFD: T1=[6000,3700]=9700, T2=[5100,3600,1200]=9900 -> 3 trucks.
    #   Change 1200 -> 1400, 3600 -> 3500, 3700 -> 3600, 6000 -> 6100, 5100 -> 5200:
    #   Boxes: [6100, 5200, 5200, 3600, 3500, 2400, 2400, 1400] = 29800 (LB=3):
    #     FFD: T1=[6100,3600]=9700, T2=[5200,3500]=8700 (1400 doesn't fit: 8700+1400=10100!),
    #          T3=[5200,2400,2400]=10000, T4=[1400] -> 4 trucks!!
    #     Now cooperative 3 trucks:
    #       T1 (UID 1): [6100, 3500] = 9600 (< FFD 9700 => v1 score == 0.0!!)
    #       T2 (UID 2): [5200, 3600] -> 8800, leaves 1400! Wait: 5200+3600+1400=10200!
    #       Instead: T1 = [6100, 2400, 1400] = 9900, T2 = [5200, 3600] = 8800 (< FFD 9700 => v1 score == 0.0!!),
    #       T3 = [5200, 3500]? Leaves 2400!
    #       Use 5000 instead of 5200 and 3500->3600:
    #       Wait: T1 = [6100, 2400, 1400] = 9900 (v1>0), T2 = [5200, 2400] = 7600, T3 = [5200, 3600]... sums to 26300.
    #       To pack ALL 8 boxes into 3 trucks:
    #         Truck 1: [6100, 2500, 1400] = 10000
    #         Truck 2: [5100, 3500, 1400]? Only one 1400.
    #         Truck 1: [6100, 2400, 1400] = 9900
    #         Truck 2: [5200, 3600] = 8800 (v1 score == 0.0!!)
    #         Truck 3: [5200, 2400, 2400] = 10000 (in P0!)
    #       List of those 8 boxes: [6100, 5200, 5200, 3600, 2400, 2400, 2400, 1400] = 28700!
    #       Trace FFD on [6100, 5200, 5200, 3600, 2400, 2400, 2400, 1400]:
    #         T1: [6100, 3600] = 9700!
    #         T2: [5200, 2400, 2400] = 10000!
    #         T3: [5200, 2400, 1400] = 9000! -> FFD got 3.
    #       Make T3 fail by changing 1400 to 2500 (5200+2400+2500=10100!) and 6100->5100:
    #         Boxes: [6000, 5200, 5200, 3600, 2500, 2400, 2400, 1500] -> wait 6000+2500+1500=10000!
    #         Wait: if FFD picks T1=[6000,3600]=9600, T2=[5200,2500]=7700 (+1500=9200), T3=[5200,2400,2400]=10000 -> 3.
    #         To force FFD to 4 trucks, every pair with 5200+2500+2400=10100 > 10000!
    #         Boxes: [6000, 5200, 5200, 3600, 2500, 2500, 2500, 1500] = 29000!
    #         Trace FFD:
    #           T1: [6000, 3600] = 9600
    #           T2: [5200, 2500, 1500] = 9200 (2500 didn't fit after 5200+2500=7700!)
    #           T3: [5200, 2500] = 7700 (second 2500 doesn't fit!)
    #           T4: [2500] = 2500  --> 4 TRUCKS!!
    #         Now trace cooperative 3 trucks:
    #           Truck 1 (UID 1): [6000, 2500, 1500] = 10000 (novel!)
    #           Truck 2 (UID 2): [5200, 3600] = 8800 (< FFD 9600 => v1 score == 0.0!!) (novel!)
    #           Truck 3 (UID 3): [5200, 2500] = 7700 -> leaves 2500! Wait 3 trucks of [6000,2500,1500], [5200,3600], [5200,2500,2500] needs 5200+2500+2500=10200!
    #           Just change second 5200 to 5000!
    #           Boxes: [6000, 5200, 5000, 3600, 2500, 2500, 2500, 1500] = 28800!
    #           Trace FFD:
    #             T1: [6000, 3600] = 9600
    #             T2: [5200, 2500, 1500] = 9200
    #             T3: [5000, 2500, 2500] = 10000 -> 3 trucks.
    #           Wait: make 5000 -> 5100, and 2500s -> [2500, 2400, 2400]!
    #           Let's verify: [6000, 5200, 5100, 3600, 2500, 2400, 2400, 1500] = 28700:
    #             FFD T1=[6000,3600]=9600, T2=[5200,2500,1500]=9200, T3=[5100,2400,2400]=9900 -> 3.
    #           Make T3 overflow: 2400 -> 2460 (5100+2460+2460=10020!) and 5200 -> 5100 -> 5000!
    #           Wait: why not just test with 3 trucks on [6000, 5200, 5100, 3600, 2500, 2500, 2450, 1500]?
    #           Even simpler! In `m_v1zero`:
    #           Container 10000, boxes: [6000, 5100, 5100, 3600, 2500, 2500, 2400, 2400] = 29600 (8 boxes):
    #             FFD:
    #               T1: [6000, 3600] = 9600
    #               T2: [5100, 2500, 2400] = 10000
    #               T3: [5100, 2500, 2400] = 10000 -> 3.
    #           Change 2400 -> 2450 (5100+2500+2450=10050!) and 6000 -> 5200!
    #           Boxes: [6000, 5100, 5100, 3600, 2500, 2500, 2450, 2450] -> total 29700:
    #             Wait: 5100+2450+2450 = 10000! And 6000+2500 -> 8500.
    #             Boxes: [5000, 5100, 5100, 3600, 2500, 2500, 2450, 2450] -> FFD T1=[5100,3600]=8700.
    #           OK! Look at `[6000, 5100, 5100, 3600, 2500, 2500, 2450, 2450]`:
    #             Wait: FFD:
    #               T1: [6000, 3600] = 9600
    #               T2: [5100, 2500] = 7600 (2500 doesn't fit, 2450 doesn't fit: 7600+2450=10050!)
    #               T3: [5100, 2500] = 7600
    #               T4: [2450, 2450] = 4900 --> 4 TRUCKS!!
    #             Now cooperative 3 trucks:
    #               Truck 1 (UID 1): [6000, 2500] = 8500 (85% < FFD 96% => v1 score == 0.0!!)
    #               Truck 2 (UID 2): [5100, 2450, 2450] = 10000
    #               Truck 3 (UID 3): [5100, 3600] = 8700 (< 9600 => v1 score == 0.0!!) -> leaves one 2500!
    #             Make Truck 1 take [5000, 2500, 2500] = 10000! Wait if 6000 -> 5000, FFD T1=[5100,3600]=8700.
    #             Use 5500 instead of 6000? 5500+3600=9100, 5500+2500=8000.
    #             Use 5000 -> make it 5000 and add one 4900? No:
    #               Truck 1: [5000, 2500, 2500] = 10000
    #               Truck 2: [5100, 2450, 2450] = 10000
    #               Truck 3: [5100, 3600] = 8700 (v1 score == 0.0 < FFD 9100 if there's a 5500!)
    #             Wait: swap 5000 to 5000 and check FFD on [5100, 5100, 5000, 3600, 2500, 2500, 2450, 2450] = 28700:
    #               FFD:
    #                 T1: [5100, 3600] = 8700 (no! 5100+2500+2450=10050)
    #                 T2: [5100, 2500] = 7600
    #                 T3: [5000, 2500, 2450] = 9950
    #                 T4: [2450] -> 4 trucks!
    #               Here FFD T1 is 8700 and Truck 3 is ALSO 8700 (v1 gain == 0 -> v1 score == 0.0!)
    #               Even better: make Truck 3 = [5100, 3500] = 8600 and add 5200 so FFD T1 = [5200, 3500] = 8700!
    #               Boxes: [5200, 5100, 5000, 3500, 2500, 2500, 2400, 2400] -> 5100+2500+2400=10000.
    #               Boxes: [5200, 5100, 5000, 3500, 2550, 2450, 2450, 2450] -> total 28700:
    #                 Truck 1: [5200, 2400, 2400] = 10000
    #                 Truck 2: [5000, 2500, 2500] = 10000
    #                 Truck 3: [5100, 3500] = 8600 (< FFD T1 [5200, 3500]=8700 => v1 score == 0.0!!)
    #               Check FFD on [5200, 5100, 5000, 3500, 2500, 2500, 2400, 2400]:
    #                 T1: [5200, 3500] = 8700 (next 2500 doesn't fit: 11200)
    #                 T2: [5100, 2500, 2400] = 10000
    #                 T3: [5000, 2500, 2400] = 9900 -> 3 trucks.
    #               Change 2400 -> 2460 and 5200 -> 5080 (5080+2460+2460=10000, 5100+2500+2460=10060!):
    #               Boxes: [5100, 5080, 5000, 3500, 2500, 2500, 2460, 2460] = 28600:
    #                 FFD:
    #                   T1: [5100, 3500] = 8600
    #                   T2: [5080, 2500] = 7580 (2500 no, 2460: 7580+2460=10040 no!)
    #                   T3: [5000, 2500, 2460] = 9960
    #                   T4: [2460] = 2460 --> 4 TRUCKS!!
    #                 Cooperative 3 trucks:
    #                   Truck 1 (UID 1): [5080, 2460, 2460] = 10000
    #                   Truck 2 (UID 2): [5000, 2500, 2500] = 10000
    #                   Truck 3 (UID 3): [5100, 3500] = 8600 (in P0)
    #                 Swap 5100 and 5080 in Truck 1 & Truck 3!
    #                 Wait: 5100+2460+2460=10020. Use 2450!
    #                 Boxes: [5200, 5100, 5000, 3500, 2500, 2500, 2450, 2450]:
    #                   5100+2450+2450=10000! 5200+2500+2450=10150!
    #                 FFD:
    #                   T1: [5200, 3500] = 8700!
    #                   T2: [5100, 2500] = 7600 (2500 no, 2450: 10050 no!)
    #                   T3: [5000, 2500, 2450] = 9950
    #                   T4: [2450] = 2450 --> 4 TRUCKS!!
    #                 Cooperative 3 trucks:
    #                   UID 1: [5100, 2450, 2450] = 10000 (novel!)
    #                   UID 2: [5000, 2500, 2500] = 10000 (novel!)
    #                   Wait: [5200, 3500] is in P0.
    #                 What if UID 2 submits [5200, 3400]? Let's just make a box 3400 and 5300:
    #                 Actually, UID 2's [5000, 2450, 2450] = 9900? No, we want a NOVEL truck with fill < FFD T1!
    #                 Check: FFD T1 = [5200, 3500] = 8700. Make a novel truck with fill 8600:
    #                 Truck A = [5100, 3500] = 8600 (< 8700 => v1 score == 0.0!!),
    #                 Truck B = [5200, 2400, 2400] = 10000,
    #                 Truck C = [5000, 2500, 2500] = 10000 -> wait FFD T2=[5100,2500,2400]=10000.
    #                 We need 5100+2500+2400 > 10000 -> change 2500 to 2501, 5000 to 4998!
    #                 CHECK:
    #                 Boxes: [5200, 5100, 4998, 3500, 2501, 2501, 2400, 2400]!
    #                   FFD:
    #                     T1: [5200, 3500] = 8700!
    #                     T2: [5100, 2501] = 7601 (2501 no, 2400: 7601+2400=10001 > 10000 NO!!)
    #                     T3: [4998, 2501, 2400] = 9899!
    #                     T4: [2400] = 2400 --> 4 TRUCKS!!
    #                   Cooperative 3 trucks:
    #                     UID 1: [5200, 2400, 2400] = 10000 (novel!)
    #                     UID 2: [5100, 3500] = 8600 (< FFD 8700 => v1 score == 0.0!!) (novel!)
    #                     UID 3: [4998, 2501, 2501] = 10000 (novel!)
    lengths = [5200, 5100, 4998, 3500, 2501, 2501, 2400, 2400]
    boxes = [
        {"id": f"Z{i}", "size": [L, 1000, 1000], "kg": L // 10, "rotations": 2, "max_load_kg": 0, "item_class": "c"}
        for i, L in enumerate(lengths)
    ]
    m_zero = {
        "name": "v1-zero-score-contributor",
        "container": [10000, 1000, 1000],
        "boxes": boxes,
        "seed": "v1-zero-contrib",
        "road_securement": False,
    }
    by = {b["id"]: b for b in boxes}

    def pack1d(ids):
        total = sum(by[i]["size"][0] for i in ids)
        x = (10000 - total) // 2
        out = []
        for i in ids:
            dx = by[i]["size"][0]
            out.append({"id": i, "pos": [x, 0, 0], "size": [dx, 1000, 1000]})
            x += dx
        return out

    subs = {
        1: pack1d(["Z0", "Z6", "Z7"]),  # 5200+2400+2400 = 10000
        2: pack1d(["Z1", "Z3"]),        # 5100+3500 = 8600 (< FFD 8700 -> v1 score == 0.0!)
        3: pack1d(["Z2", "Z4", "Z5"]),  # 4998+2501+2501 = 10000
    }
    res = settle_portfolio(m_zero, subs, roster_uids=[1, 2, 3])
    assert res["v1"]["2"]["valid"] is True
    assert res["v1"]["2"]["v1_score_positive"] is False  # v1 gave 0!
    assert res["b"] == 4 and res["u"] == 3
    assert Fraction(*res["phi_by_uid"]["2"]) == Fraction(1, 3)  # Yet essential to cut 4 -> 3!
    assert res["delta_by_uid"]["2"] == 1


def test_duplicate_missing_and_cross_order_witness_rejected():
    m = synthetic_six_box_manifest()
    props = synthetic_six_box_proposals()
    # Duplicate ID in layout
    dup_layout = [props[2][0], props[2][0]]
    with pytest.raises(ValueError):
        pattern(m, dup_layout)

    # Missing ID / dropped residual in instantiate_cover
    t_info = manifest_types(m)
    p_b = pattern(m, props[2], type_info=t_info)
    w_map = {p_b: {"pattern": list(p_b), "witness_digest": witness_digest(props[2]), "layout": props[2], "source": "uid:2"}}
    with pytest.raises(ValueError, match="residual"):
        instantiate_cover(m, [p_b], w_map, type_info=t_info)

    # Cross-order witness rejected (different box IDs / dimensions)
    other_m = deepcopy(m)
    other_m["boxes"][0]["id"] = "FOREIGN"
    other_layout = deepcopy(props[2])
    other_layout[0]["id"] = "FOREIGN"
    with pytest.raises(ValueError):
        pattern(m, other_layout)


def test_incomplete_baseline_marks_incomparable():
    # 5 boxes of length 6000 in 10000 container -> requires 5 trucks > MAX_TRUCKS=4.
    boxes = [
        {"id": f"L{i}", "size": [6000, 1000, 1000], "kg": 100, "rotations": 2, "max_load_kg": 0, "item_class": "c"}
        for i in range(5)
    ]
    m = {"container": [10000, 1000, 1000], "boxes": boxes, "seed": "five-trucks", "road_securement": False}
    ref = build_reference(m)
    assert ref["comparable"] is False
    for name in ("FFD", "BFD", "EP-Greedy"):
        assert ref["baselines"][name]["ok"] is False
        assert "exceeds_max_trucks" in ref["baselines"][name]["reason"]

    res = settle_portfolio(m, {}, roster_uids=[1, 2, 3], reference=ref)
    assert res["comparable"] is False and res["scored"] is False
    assert res["phi_by_uid"] == {"1": [0, 1], "2": [0, 1], "3": [0, 1]}


def test_isomorphic_reassignment_and_missing_field_preservation():
    # Missing optional field (stop_seq omitted) MUST NOT match explicit stop_seq=1.
    b_absent = {"id": "A1", "size": [1000, 1000, 1000], "kg": 100, "rotations": 2, "max_load_kg": 0, "item_class": "c"}
    b_present = dict(b_absent, id="A2", stop_seq=1)
    assert box_type_key(b_absent) != box_type_key(b_present)

    # Same-type boxes: reusing a pattern twice draws lexicographical IDs without overlap.
    boxes = [
        {"id": f"I{i}", "size": [4000, 1000, 1000], "kg": 100, "rotations": 2, "max_load_kg": 0, "item_class": "c"}
        for i in range(4)
    ]
    m = {"container": [9000, 1000, 1000], "boxes": boxes, "seed": "iso-reuse", "road_securement": False}
    w_layout = [
        {"id": "I2", "pos": [500, 0, 0], "size": [4000, 1000, 1000]},
        {"id": "I3", "pos": [4500, 0, 0], "size": [4000, 1000, 1000]},
    ]
    t_info = manifest_types(m)
    p = pattern(m, w_layout, type_info=t_info)
    assert p == (2,)
    w_map = {p: {"pattern": [2], "witness_digest": witness_digest(w_layout), "layout": w_layout, "source": "uid:1"}}
    trucks = instantiate_cover(m, [p, p], w_map, type_info=t_info)
    assert len(trucks) == 2
    assert trucks[0]["box_ids"] == ["I0", "I1"]
    assert trucks[1]["box_ids"] == ["I2", "I3"]
    for t in trucks:
        assert verify(m, t["layout"])["valid"]


@pytest.mark.parametrize("family_size", [1, 5, 100])
@pytest.mark.parametrize("reverse_order", [False, True])
def test_family_sum_invariance_1_5_100_and_jitter_order_orientation(family_size, reverse_order):
    # Modify 6-box fixture slightly so width=1200 allows 100 distinct valid lateral jitters
    # (passing v1 clone_replay because each has a distinct canonical geometry via relative y offsets!).
    units = (6, 5, 3, 2, 2, 2)
    boxes = [
        {
            "id": f"S{i + 1}",
            "size": [u * 1000, 1000, 1000],
            "kg": u * 100,
            "rotations": 2,
            "max_load_kg": 0,
            "item_class": "crate",
        }
        for i, u in enumerate(units)
    ]
    m = {
        "name": "six-box-jitter-family",
        "container": [10000, 1200, 1000],
        "boxes": boxes,
        "seed": "fixture-six-box-jitter",
        "road_securement": False,
    }
    by_id = {b["id"]: b for b in boxes}

    # Miner C (UID 1) submits [5,3,2]
    layout_c = [
        {"id": "S2", "pos": [0, 100, 0], "size": [5000, 1000, 1000]},
        {"id": "S3", "pos": [5000, 100, 0], "size": [3000, 1000, 1000]},
        {"id": "S6", "pos": [8000, 100, 0], "size": [2000, 1000, 1000]},
    ]

    # Family of `family_size` UIDs submitting [6,2,2] with distinct relative y offsets (passes v1 clone_replay!)
    subs = {1: layout_c}
    family_uids = [100 + k for k in range(family_size)]
    for k, uid in enumerate(family_uids):
        y1 = 100 + (k // 10)  # 0..9 mm offset on first 2-box
        y2 = 100 - (k % 10) - 1  # distinct relative y on second 2-box
        subs[uid] = [
            {"id": "S1", "pos": [0, 100, 0], "size": [6000, 1000, 1000]},
            {"id": "S4", "pos": [6000, y1, 0], "size": [2000, 1000, 1000]},
            {"id": "S5", "pos": [8000, y2, 0], "size": [2000, 1000, 1000]},
        ]
        assert verify(m, subs[uid])["valid"]

    roster = [1, *family_uids]
    if reverse_order:
        roster = list(reversed(roster))

    res = settle_portfolio_generic(m, subs, roster_uids=roster)
    assert res["b"] == 3 and res["u"] == 2
    assert Fraction(*res["phi_by_uid"]["1"]) == Fraction(1, 2)

    # Every family member passed v1 (distinct relative geometry) and shares phi(p)=1/2 equally.
    family_sum = sum((Fraction(*res["phi_by_uid"][str(u)]) for u in family_uids), Fraction(0))
    assert family_sum == Fraction(1, 2)
    for u in family_uids:
        assert Fraction(*res["phi_by_uid"][str(u)]) == Fraction(1, 2 * family_size)
        # Substitute behavior: when family_size >= 2, removing ONE member keeps pattern in N -> Delta=0 while phi>0!
        assert res["delta_by_uid"][str(u)] == (1 if family_size == 1 else 0)


def test_real_uid_vs_local_index_and_positive_rounding_loss():
    m = synthetic_six_box_manifest()
    props = synthetic_six_box_proposals()
    # Non-contiguous real UIDs: C=17, B=42, A=99
    subs = {17: props[1], 42: props[2], 99: props[3]}
    res = settle_portfolio(m, subs, roster_uids=[42, 99, 17])
    assert res["phi_by_uid"] == {"17": [1, 2], "42": [1, 2], "99": [0, 1]}
    q = quantize_round_weights({u: Fraction(*res["phi_by_uid"][str(u)]) for u in (17, 42, 99)})
    assert q["uids"] == [17, 42]
    assert q["weights"] == [65535, 65535]

    # Exact half-to-even check
    assert round_half_to_even(1, 2) == 0
    assert round_half_to_even(3, 2) == 2
    assert round_half_to_even(5, 2) == 2
    assert round_half_to_even(7, 2) == 4

    # Positive score rounding to 0 MUST abort.
    with pytest.raises(ValueError, match="Positive score loss"):
        quantize_round_weights({1: Fraction(1), 2: Fraction(1, 200_000)})


def test_exhaustive_brute_force_cross_check_small_order():
    # Independent brute-force multiset enumeration on a small 4-type order.
    demand = (1, 1, 1, 3)  # mirrors [6, 5, 3, 2, 2, 2]
    p0 = [
        ((1, 0, 1, 0), "w_p0_0"),
        ((0, 1, 0, 2), "w_p0_1"),
        ((0, 0, 0, 1), "w_p0_2"),
    ]
    novel = [
        ((1, 0, 0, 2), "w_n_0"),
        ((0, 1, 1, 1), "w_n_1"),
        ((1, 0, 0, 1), "w_n_2"),
    ]

    def brute_cover(entries, max_k=4):
        best = None
        for k in range(1, max_k + 1):
            for combo in combinations_with_replacement(entries, k):
                tot = tuple(sum(item[0][i] for item in combo) for i in range(len(demand)))
                if tot == demand:
                    paired = tuple(sorted(combo))
                    cand = (k, tuple(x[0] for x in paired), tuple(x[1] for x in paired))
                    if best is None or cand < best:
                        best = cand
            if best is not None:
                return best
        return None

    m = len(novel)
    brute_b = {}
    for mask in range(1 << m):
        pool = list(p0) + [novel[i] for i in range(m) if mask & (1 << i)]
        dp_res = cover(demand, pool, max_trucks=4)
        bf_res = brute_cover(pool, max_k=4)
        assert dp_res == bf_res
        brute_b[mask] = bf_res[0]

    # Independent Shapley check across all 3! = 6 permutations
    from itertools import permutations
    perm_phi = [Fraction(0)] * m
    for perm in permutations(range(m)):
        mask = 0
        for idx in perm:
            before = brute_b[mask]
            mask |= 1 << idx
            after = brute_b[mask]
            perm_phi[idx] += Fraction(before - after, factorial(m))

    # Formula sum check
    for idx in range(m):
        bit = 1 << idx
        formula_val = Fraction(0)
        for mask in range(1 << m):
            if mask & bit:
                continue
            s = mask.bit_count()
            formula_val += Fraction(factorial(s) * factorial(m - s - 1), factorial(m)) * (
                brute_b[mask] - brute_b[mask | bit]
            )
        assert formula_val == perm_phi[idx]


def test_p1_3_policy_roster_boundary_rejects_validator_unregistered_duplicate_and_over_three():
    m = synthetic_six_box_manifest()
    props = synthetic_six_box_proposals()

    # 1. Validator UID 0 injected into submissions while roster is [1, 2, 3] MUST fail!
    subs_val0 = {1: props[1], 0: props[2], 3: props[3]}
    with pytest.raises(ValueError, match="outside policy miner roster"):
        settle_portfolio(m, subs_val0, roster_uids=[1, 2, 3])

    # 2. Validator UID 0 inside roster_uids MUST fail!
    with pytest.raises(ValueError, match="Invalid or forbidden miner UID"):
        settle_portfolio(m, {0: props[2], 1: props[1]}, roster_uids=[0, 1, 2])

    # 3. Unregistered UID 4 outside roster [1, 2, 3] MUST fail!
    with pytest.raises(ValueError, match="outside policy miner roster"):
        settle_portfolio(m, {1: props[1], 2: props[2], 4: props[3]}, roster_uids=[1, 2, 3])

    # 4. Duplicate UID in roster MUST fail!
    with pytest.raises(ValueError, match="Duplicate UID"):
        settle_portfolio(m, {1: props[1], 2: props[2]}, roster_uids=[1, 1, 2])

    # 5. >3 miner slots in policy settle_portfolio MUST fail (generic helper remains separate).
    with pytest.raises(ValueError, match="exceeds policy limit"):
        settle_portfolio(m, {1: props[1], 2: props[2], 3: props[3]}, roster_uids=[1, 2, 3, 4])

    # 6. >3 distinct novel patterns MUST fail when capped at policy limit 3.
    boxes_multi = [
        {"id": "A0", "size": [2000, 1000, 1000], "kg": 100, "rotations": 2, "max_load_kg": 0, "item_class": "c"},
        {"id": "B0", "size": [3000, 1000, 1000], "kg": 100, "rotations": 2, "max_load_kg": 0, "item_class": "c"},
        {"id": "C0", "size": [4000, 1000, 1000], "kg": 100, "rotations": 2, "max_load_kg": 0, "item_class": "c"},
        {"id": "D0", "size": [5000, 1000, 1000], "kg": 100, "rotations": 2, "max_load_kg": 0, "item_class": "c"},
    ]
    m_four = {"container": [10000, 1000, 1000], "boxes": boxes_multi, "seed": "four-novel-pats", "road_securement": False}
    subs_four = {
        1: [{"id": "A0", "pos": [4000, 0, 0], "size": [2000, 1000, 1000]}],
        2: [{"id": "B0", "pos": [3500, 0, 0], "size": [3000, 1000, 1000]}],
        3: [{"id": "C0", "pos": [3000, 0, 0], "size": [4000, 1000, 1000]}],
        4: [{"id": "D0", "pos": [2500, 0, 0], "size": [5000, 1000, 1000]}],
    }
    with pytest.raises(ValueError, match="exceeds limit 3"):
        settle_portfolio_generic(m_four, subs_four, roster_uids=[1, 2, 3, 4], max_novel_patterns=3)

    # 7. Validator UID 0 in quantize_round_weights MUST fail!
    with pytest.raises(ValueError, match="validator UID forbidden"):
        quantize_round_weights({0: Fraction(1, 2), 1: Fraction(1, 2)})
    with pytest.raises(ValueError, match="outside allowed policy roster"):
        quantize_round_weights({4: Fraction(1, 2)}, allowed_uids=[1, 2, 3])


def test_p1_6_portfolio_guest_manifest_does_not_clone_across_slots(tmp_path):
    import json
    from pathlib import Path
    import subprocess
    import sys

    subnet_dir = Path(__file__).resolve().parents[1]
    manifest_file = tmp_path / "m6.json"
    layout_file = tmp_path / "b_layout.json"
    manifest_file.write_text(json.dumps(synthetic_six_box_manifest()), encoding="utf-8")
    layout_file.write_text(json.dumps(synthetic_six_box_proposals()[2]), encoding="utf-8")

    out = subprocess.check_output(
        [
            sys.executable,
            str(subnet_dir / "examples" / "portfolio_guest.py"),
            "--manifest",
            str(manifest_file),
            "--layout",
            str(layout_file),
            "--slot",
            "2",
        ],
        cwd=str(subnet_dir),
        text=True,
    )
    summary = json.loads(out)
    assert summary["valid_guest_proposal"] is True
    assert summary["violation_type"] is None
    assert summary["replaced_slot_uid"] == 2
    assert summary["other_slots_absent"] == [1, 3]
    assert summary["local_only"] is True
    assert summary["counted_as_registered_miner"] is False


def test_r3_p1_1_and_p0_01_single_host_comparison_and_fixture_flags_verified():
    from packtensor.receipt import GENESIS_PREV_ROOT, case_digest, round_root
    from packtensor.replay_portfolio import verify_round_doc
    from packtensor.season import build_fixture_6box, build_policy

    _, p_hash = build_policy()
    fx = build_fixture_6box(p_hash)

    def _rehash(doc: dict) -> dict:
        c0 = doc["cases"][0]
        dig = case_digest(c0["data"])
        c0["case_digest"] = dig
        doc["ordered_case_digests"] = [dig]
        doc["root"] = round_root(
            doc["policy_hash"],
            doc["slot_e"],
            doc["prev_root"],
            doc["block"],
            doc["roster"],
            doc["ordered_case_digests"],
            doc["q"],
            doc["decision"],
        )
        return doc

    # Valid single_host_comparison passes and computes portfolio_beats_best_single=1 (u=2 < best=3)
    with_cmp = deepcopy(fx)
    with_cmp["cases"][0]["data"]["single_host_comparison"] = {
        "single_solver_bins": {"FFD": 3, "BFD": 3, "EP-Greedy": 3},
        "best_single_bins": 3,
        "single_host_union_bins": 2,
    }
    with_cmp = _rehash(with_cmp)
    ok_res = verify_round_doc(
        with_cmp,
        expected_policy_hash=p_hash,
        expected_prev_root=GENESIS_PREV_ROOT,
        is_drawn=False,
        require_single_host_comparison=True,
    )
    assert ok_res["total_trucks_best_single"] == 3
    assert ok_res["portfolio_beats_best_single"] == 1

    # Inflating best_single_bins from 3 -> 4 with recomputed hashes MUST fail!
    bad_best = deepcopy(with_cmp)
    bad_best["cases"][0]["data"]["single_host_comparison"]["best_single_bins"] = 4
    bad_best = _rehash(bad_best)
    with pytest.raises(ValueError, match="best_single_bins mismatch"):
        verify_round_doc(
            bad_best,
            expected_policy_hash=p_hash,
            expected_prev_root=GENESIS_PREV_ROOT,
            is_drawn=False,
            require_single_host_comparison=True,
        )

    # Mutating baseline solver bin count (FFD 3 -> 4) with matching best_single_bins MUST fail!
    bad_ffd = deepcopy(with_cmp)
    bad_ffd["cases"][0]["data"]["single_host_comparison"]["single_solver_bins"]["FFD"] = 4
    bad_ffd = _rehash(bad_ffd)
    with pytest.raises(ValueError, match="single_solver_bins\\['FFD'\\] mismatch"):
        verify_round_doc(
            bad_ffd,
            expected_policy_hash=p_hash,
            expected_prev_root=GENESIS_PREV_ROOT,
            is_drawn=False,
            require_single_host_comparison=True,
        )

    # single_host_union_bins > portfolio u MUST fail!
    bad_union = deepcopy(with_cmp)
    bad_union["cases"][0]["data"]["single_host_comparison"]["single_host_union_bins"] = 3
    bad_union = _rehash(bad_union)
    with pytest.raises(ValueError, match="exceeds portfolio u=2"):
        verify_round_doc(
            bad_union,
            expected_policy_hash=p_hash,
            expected_prev_root=GENESIS_PREV_ROOT,
            is_drawn=False,
            require_single_host_comparison=True,
        )

    # FIXTURE round with missing/non-false signed flag MUST fail!
    bad_flag = deepcopy(fx)
    bad_flag["signed"] = True
    with pytest.raises(ValueError, match="FIXTURE round must declare signed=False and broadcast=False"):
        verify_round_doc(
            bad_flag,
            expected_policy_hash=p_hash,
            expected_prev_root=GENESIS_PREV_ROOT,
            is_drawn=False,
        )
