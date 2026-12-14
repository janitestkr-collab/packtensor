"""Seeded synthetic pallet loads on fixed equipment profiles, in mm and kg."""
from hashlib import sha256
from random import Random
import re

DRY = (12032, 2352, 2698)
REEFER = (11583, 2286, 2544)
SCENARIOS = (
    ("40ft_freight", "40ft High-Cube Freight", 2, 490),
    ("mixed_ecommerce", "E-Commerce Mixed Pallet", 3, 265),
    ("insulated_pharma", "Cold-Chain Fragile Pharma", 2, 325),
)


def equipment(cold=False):
    profile = dict(container=list(REEFER if cold else DRY), road_securement=True,
                   vehicle_profile="class8_40ft",
                   max_payload_kg=27700 if cold else 26480)
    if cold:
        profile["reefer_max_load_height_mm"] = 2420
    return profile


def heavy_freight():
    """Separate challenge so an adversary cannot change a light shipment's mass."""
    boxes = [dict(id=f"H{i}", kg=2500, size=[1000,2100,800], rotations=2,
                  item_class="crate", max_load_kg=0) for i in range(8)]
    return dict(name="20 tonne axle challenge", boxes=boxes, **equipment(),
                seed=sha256(b"axle-challenge-v1").hexdigest())


def held_out(index):
    """Separate distribution, independent continuous integer sides and no paired stacks."""
    rng = Random(f"irregular-holdout-v1/{index}")
    boxes = [dict(id=f"H{i}", size=[rng.randint(580,1490), rng.randint(540,1340),
                                     rng.randint(920,1800)],
                  kg=rng.randint(80,430), max_load_kg=rng.randint(20,500),
                  rotations=2, item_class="mixed") for i in range(15)]
    return dict(name="Irregular holdout", container=[5500,2320,2000], boxes=boxes,
                seed=f"holdout-{index}", block_hash=None, epoch=index)


def generate(block_hash, scenario=0, epoch=0):
    if not re.fullmatch(r"0x[0-9a-f]{64}", block_hash):
        raise ValueError("Expected a 32-byte lowercase hash")
    slug, title, stops, mass = SCENARIOS[scenario]
    seed = sha256(f"packtensor-v2/{block_hash}/{scenario}/{epoch}".encode()).hexdigest()
    rng = Random(seed)
    boxes = []
    cold = scenario == 2
    for row in range(9):
        stop = stops - row * stops // 9
        if cold:
            footprint = [1000, 1200]
            heights = (1260, 1140) if stop == 1 else ((1140, 1260) if row < 2 else (1180, 1180))
        elif stop == 1:
            footprint, heights = [800, 1200], (1140, 1080)
        else:
            footprint, heights = [1016, 1219], (1230, 1180)
        for lane in range(2):
            # Two inbound rows already face lengthwise. Others arrive crosswise.
            base = footprint[::-1] if row < 2 else footprint
            for level, height in enumerate(heights):
                fragile = bool(level)
                kind = "insulated" if cold else ("carton" if scenario == 1 and fragile else "pallet")
                boxes.append(dict(id=f"P{len(boxes)+1:03}", size=base+[height+rng.randint(-6,6)],
                                  kg=mass+rng.randint(-30,30)-80*level, rotations=2,
                                  # Synthetic reinforced bases, nominal static top-load rating.
                                  max_load_kg=25 if fragile else (1200, 600, 750)[scenario],
                                  item_class=kind, stop_seq=stop,
                                  material="carton_on_plywood" if kind=="carton" else "wood_on_wood"))
    rng.shuffle(boxes)
    return dict(name=title, scenario_id=slug, boxes=boxes, **equipment(cold),
                seed=seed, block_hash=block_hash, epoch=epoch)
