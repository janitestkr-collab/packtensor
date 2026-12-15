"""Strict partner profiles. Do not infer missing dimensions from descriptions or SKUs."""
import csv
from hashlib import sha256
import io
import json
import re

from .manifest import equipment
from .protocol import decode, validate
from .vehicle_dynamics import load_line
from .verifier import LAWS, verify


STANDARDS = {
    "49 CFR 177.848": "https://www.law.cornell.edu/cfr/text/49/177.848",
    "49 CFR 177.841": "https://www.law.cornell.edu/cfr/text/49/177.841",
    "23 USC 127": "https://www.law.cornell.edu/uscode/text/23/127",
    "FHWA Bridge Formula Table": "https://ops.fhwa.dot.gov/freight/publications/brdg_frm_wghts/bridge_formula_all.pdf#page=4",
    "EPA diesel": "https://www.epa.gov/energy/greenhouse-gas-equivalencies-calculator-calculations-and-references",
    "GLEC methodology": "https://www.smartfreightcentre.org/documents/328/GLEC_FRAMEWORK_v3_UPDATED_02_04_24.pdf",
    "Caltrans Donner 3-6%": "https://dot.ca.gov/-/media/dot-media/documents/operation-snowflake-flyer-20191224-a11y.pdf",
    "CDOT Eisenhower west descent": "https://www.codot.gov/safety/traffic-safety/assets/manuals/truck_parking_guide.pdf#page=11",
    "49 CFR 393.102": "https://www.law.cornell.edu/cfr/text/49/393.102",
    "23 CFR 658.17": "https://www.law.cornell.edu/cfr/text/23/658.17",
    "295/75R22.5 G cold pressure": "https://www.doublecointires.com/wp-content/uploads/DC-TBR-LOAD-INFLATION-CHARTS-2025-English.pdf#page=3",
    "ASTM D4169-16 medium truck PSD": "https://www.iopp.org/files/IOPP_TPC_Standards_Update_9-10-14.pdf#page=7",
    "EN 12195-1:2010": "https://accord-checkout.bsigroup.com/products/load-restraining-on-road-vehicles-safety-calculation-of-securing-forces",
    "ISO 668:2020": "https://www.iso.org/standard/76912.html",
    "ISO 1496-2:2018": "https://www.iso.org/standard/67458.html",
    "scope": ("Model inputs from REAL_LOGISTICS_SPEC.md include equipment dimensions, load line, "
              "friction and blocking thresholds. Class-8 estimates use REAL_VEHICLE_DYNAMICS_SPEC.md. "
              "Static tire ratings gate acceptance. Check stress_warning for modeled cornering overload "
              "or wheel lift. Bridge calculation assumes equal tandem split. 3 + 5.1 is federal O "
              "under 49 CFR 177.848(d), (e)(3). Project X, FOOD_PHARMA and 600/1000 mm buffers "
              "are PackTensor 3PL policy. Grade profiles are modeled "
              "scenarios including an unverified 7.5% stress case. No compliance certification."),
}
RATES = {
    "reference_only": True, "unit": "USD/40ft FEU", "live": False,
    "basis": "Illustrative ranges supplied in REAL_LOGISTICS_SPEC.md, not live quotes",
    "sources": {
        "Freightos FBX": "https://www.freightos.com/enterprise/terminal/freightos-baltic-index-global-container-pricing-index/",
        "Drewry WCI": "https://www.drewry.co.uk/logistics-executive-briefing/logistics-executive-briefing-articles/world-container-index-methodology",
    },
    "ranges": {"FBX01": [2127,6500], "FBX03": [3069,7900], "FBX11": [2707,3500],
               "WCI": [1927,4100]},
}


def integer(value):
    if type(value) is int:
        return value
    if isinstance(value, str) and re.fullmatch(r"[0-9]{1,12}", value.strip()):
        return int(value)
    raise ValueError("expected whole number")


def add(boxes, sku, qty, dims, kg, *, limit=0, rotations=2, stop=1,
        material="carton_on_plywood", kind="carton", hazmat_class="NONE"):
    qty = integer(qty)
    if not 1 <= qty <= 40-len(boxes) or not isinstance(sku, str) or not sku.strip():
        raise ValueError("invalid SKU or quantity")
    if isinstance(dims, dict):
        dims = [dims[k] for k in ("length", "width", "height")]
    if not isinstance(dims, (list, tuple)) or len(dims) != 3:
        raise ValueError("expected three dimensions")
    for i in range(qty):
        key = sku.strip() if qty == 1 else f"{sku.strip()}-{i+1:03}"
        boxes.append(dict(id=key, size=list(map(integer, dims)), kg=integer(kg),
                          max_load_kg=integer(limit), rotations=integer(rotations),
                          stop_seq=integer(stop), material=material, item_class=kind))
        if hazmat_class != "NONE":
            boxes[-1]["hazmat_class"] = hazmat_class


def shipment(name, boxes, cold=False):
    m = dict(name=name, boxes=boxes, **equipment(cold))
    m["seed"] = sha256(json.dumps(m, sort_keys=True).encode()).hexdigest()
    validate(m)
    return m


CSV_FIELDS = "id,qty,length_mm,width_mm,height_mm,kg,max_load_kg,rotations,stop_seq,material,item_class".split(",")


def parse_csv(raw):
    if not isinstance(raw, str):
        raise ValueError("expected CSV text")
    reader = csv.DictReader(io.StringIO(raw.lstrip("\ufeff"), newline=""), strict=True)
    try:
        if sorted(reader.fieldnames or []) not in (sorted(CSV_FIELDS),sorted(CSV_FIELDS+["hazmat_class"])):
            raise ValueError("invalid WMS header")
        boxes = []
        for row in reader:
            if None in row or None in row.values():
                raise ValueError("invalid WMS row")
            add(boxes, row["id"], row["qty"], [row[k] for k in CSV_FIELDS[2:5]], row["kg"],
                limit=row["max_load_kg"], rotations=row["rotations"], stop=row["stop_seq"],
                material=row["material"], kind=row["item_class"], hazmat_class=row.get("hazmat_class","NONE"))
    except csv.Error as exc:
        raise ValueError("invalid WMS CSV") from exc
    return shipment("WMS shipment", boxes)


def parse_shopify(raw):
    if isinstance(raw, str):
        raw = decode(raw.encode())
    if not isinstance(raw, dict):
        raise ValueError("expected fulfillment order")
    order = raw.get("fulfillment_order", raw)
    if not isinstance(order, dict) or not isinstance(order.get("line_items"), list):
        raise ValueError("invalid fulfillment order")
    if type(order.get("order_id")) not in (str, int) or not str(order["order_id"]).strip():
        raise ValueError("missing order ID")
    boxes = []
    for line in order["line_items"]:
        if not isinstance(line, dict) or type(line.get("fragile", False)) is not bool:
            raise ValueError("invalid line item")
        grams = integer(line["grams"])
        if grams <= 0:
            raise ValueError("missing weight")
        add(boxes, line["sku"], line["quantity"], line["dimensions_mm"], (grams+999)//1000,
            limit=0 if line.get("fragile") else line.get("max_load_kg", 0),
            stop=line.get("stop_seq", 1), material=line.get("material", "carton_on_plywood"),
            kind="fragile" if line.get("fragile") else "carton", hazmat_class=line.get("hazmat_class","NONE"))
    return shipment(str(order["order_id"]), boxes)


def parse_edi204(raw):
    """One X12 4010 ST/SE set. Delivery-level LAD and L5 lists correspond in order."""
    if not isinstance(raw, str):
        raise ValueError("expected X12 text")
    segments = [s.strip().split("*") for s in raw.split("~") if s.strip()]
    start, end = ([i for i,s in enumerate(segments) if s[0] == tag] for tag in ("ST","SE"))
    if len(start) != 1 or len(end) != 1:
        raise ValueError("expected one transaction")
    tx = segments[start[0]:end[0]+1]
    if (not tx or len(tx[0]) < 3 or tx[0][1] != "204" or len(tx[-1]) < 3
            or tx[-1][2] != tx[0][2] or integer(tx[-1][1]) != len(tx)):
        raise ValueError("invalid X12 envelope")
    name = equip = None
    stops = {}
    reason = None
    for segment in tx:
        f = segment + [""]*16
        if f[0] == "B2":
            if name is not None:
                raise ValueError("duplicate tender")
            name = f[4]
        elif f[0] == "N7":
            if equip is not None or f[11] not in ("DV","RE") or f[15] not in ("04000","4000"):
                raise ValueError("expected one 40ft DV/RE")
            equip = f[11]
        elif f[0] == "S5":
            stop, reason = integer(f[1]), f[2]
            if stop < 1 or reason not in ("LD","CL","PL","UL","CU","PU") or stop in stops:
                raise ValueError("invalid stop")
            stops[stop] = (reason, [], [])
        elif f[0] in ("LAD","L5"):
            if not reason:
                raise ValueError("missing stop")
            stops[stop][1 if f[0] == "LAD" else 2].append(f)
    if not name or not equip:
        raise ValueError("missing shipment or equipment")
    boxes = []
    for stop, (reason, loads, descriptions) in stops.items():
        if reason in ("LD","CL","PL"):
            continue  # Delivery records are authoritative, never count pickups twice.
        if not loads or len(loads) != len(descriptions):
            raise ValueError("each delivery needs matching LAD and L5")
        for lad, desc in zip(loads, descriptions):
            dims = re.search(r"\b(\d+)\s*X\s*(\d+)\s*X\s*(\d+)\s*MM\b", desc[2], re.I)
            if not dims or lad[3] not in ("K","L") or not lad[7] or not lad[8]:
                raise ValueError("missing partner dimensions, SKU or unit weight")
            unit = integer(lad[4])
            kg = unit if lad[3] == "K" else (unit*45359237 + 99999999)//100000000
            add(boxes, lad[8], lad[2], dims.groups(), kg, stop=stop,
                material="wood_on_wood" if lad[1]=="PLT" else "carton_on_plywood",
                kind=lad[1])
    return shipment(name, boxes, equip == "RE")


PARSERS = {"edi204": parse_edi204, "csv": parse_csv, "shopify": parse_shopify}


def ingest(data):
    if "format" not in data:
        return data
    fmt = data["format"]
    if fmt not in PARSERS or ("data" in data) == ("payload" in data):
        raise ValueError("expected format and one payload")
    m = PARSERS[fmt](data.get("data", data.get("payload")))
    if data.keys() - {"format", "data", "payload", "max_payload_kg", "reefer_max_load_height_mm",
                      "cab_type", "suspension", "grade_profile"}:
        raise ValueError("unexpected overrides")
    for key in ("cab_type", "suspension", "grade_profile"):
        if key in data:
            m[key] = data[key]
    for key in ("max_payload_kg", "reefer_max_load_height_mm"):
        if key in data:
            m[key] = min(integer(data[key]), m.get(key, m["container"][2]))
    return m


def build_loading_sequence(manifest, layout):
    verdict = verify(manifest, layout)
    if not verdict["valid"]:
        raise ValueError(verdict["violation_type"])
    return loading_steps(manifest, layout, verdict)


def loading_steps(manifest, layout, verdict):
    """Topological sort of actual support and rear-entry obstruction edges."""
    boxes = {b["id"]: b for b in manifest["boxes"]}
    by_id = {p["id"]:p for p in layout}
    deps = {key:set() for key in by_id}
    for a in layout:
        x,y,z = a["pos"]
        u,v,w = a["size"]
        for b in layout:
            i,j,k = b["pos"]
            l,h,d = b["size"]
            if y+v <= j or j+h <= y:
                continue
            if ((x+u <= i and z+w > k and k+d > z)
                    or (z+w <= k and x+u > i and i+l > x)):
                deps[b["id"]].add(a["id"])

    def priority(key):
        x,y,z = by_id[key]["pos"]
        return -boxes[key].get("stop_seq", 1), x, z, y, key

    steps, mass = [], 0
    while deps:
        ready = [k for k, parents in deps.items() if not parents]
        if not ready:
            raise ValueError("cyclic loading dependencies")
        key = min(ready, key=priority)
        del deps[key]
        for parents in deps.values():
            parents.discard(key)
        p, b = by_id[key], boxes[key]
        mass += b["kg"]
        unit = verdict["road_securement"]["units"][key]
        steps.append(dict(step=len(steps)+1, box_id=key, stop_seq=b.get("stop_seq", 1),
                          pos_mm=p["pos"], size_mm=p["size"], cumulative_kg=mass,
                          blocking_flags=unit["blocking"], **unit))
    return steps


def law_results(manifest, verdict, *, include_hazmat=False):
    """Call only after successful geometry verification and duplicate settlement."""
    laws = dict.fromkeys(LAWS, "passed")
    if include_hazmat:
        active = any(b.get("hazmat_class","NONE") != "NONE" and b["id"] not in verdict["stranded"]
                     for b in manifest["boxes"])
        laws["hazmat_segregation"] = "passed" if active else "not_applicable"
    if not verdict["road_securement"]["enabled"]:
        laws["road_securement"] = "not_applicable"
    if load_line(manifest) is None:
        laws["reefer_airflow"] = "not_applicable"
    if len({b.get("stop_seq", 1) for b in manifest["boxes"]}) == 1:
        laws["lifo_sequence"] = "not_applicable"
    return laws
