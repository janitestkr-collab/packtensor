"""Synthetic mixed freight benchmarks. Dimensions in mm, weights in kg."""
from hashlib import sha256
from random import Random
import re

SCENARIOS = (
    ("40ft High-Cube Freight", [12032,2352,2698], 10, 2, 1300, 2300, 490),
    ("E-Commerce Mixed Pallet", [7200,2350,2500], 6, 2, 1225, 2300, 265),
    ("Cold-Chain Fragile Pharma", [9600,2320,2450], 8, 2, 1190, 2270, 325),
)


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
    title, container, rows, tiers, h, pitch, mass = SCENARIOS[scenario]
    seed = sha256(f"packtensor-v1/{block_hash}/{scenario}/{epoch}".encode()).hexdigest()
    rng = Random(seed)
    boxes = []
    for row in range(rows):
        length = 1185 + (row % 3) * 5
        wide = 1280 + row * 12
        for j,width in enumerate((wide,pitch-wide)):
            a,b = (width,length) if row >= rows//2 else (length,width)
            for level in range(tiers):
                fragile = level == tiers-1
                boxes.append(dict(id=f"P{len(boxes)+1:03}", size=[a,b,h+rng.randint(-12,12)],
                                  kg=mass+rng.randint(-45,45)-80*level,
                                  rotations=2 if fragile or scenario==2 else 6,
                                  max_load_kg=25 if fragile else 2*mass,
                                  item_class="insulated" if scenario==2 else ("carton" if fragile else "crate")))
    rng.shuffle(boxes)
    return dict(name=title, container=container.copy(), boxes=boxes,
                seed=seed, block_hash=block_hash, epoch=epoch)
