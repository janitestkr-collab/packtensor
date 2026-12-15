"""PackTensor wire v1. Sign canonical, domain-separated bytes, never extrinsics."""
import json
import os
import re
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

from substrateinterface import Keypair
from .verifier import HAZMAT, MU, vector
from .vehicle_dynamics import GRADES, KINGPIN, PRESETS

ROOT = Path(__file__).resolve().parents[1]
WALLET = ROOT.parent / ".keys" / "packtensor_owner"
LIMIT = 256 * 1024
TTL = 60
HEX = re.compile("[0-9a-f]{64}")


def encode(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def decode(raw):
    def unique(pairs):
        d = dict(pairs)
        if len(d) != len(pairs):
            raise ValueError("duplicate field")
        return d
    data = json.loads(raw.decode("utf8"), object_pairs_hook=unique)
    if type(data) is not dict or len(encode(data)) > LIMIT:
        raise ValueError("invalid object")
    return data


def sign(key, kind, data):
    message = encode(["PackTensor/test.finney/v1", kind, data])
    return dict(data=data, signature=key.sign(message).hex())


def authenticate(address, kind, packet):
    if type(packet) is not dict or packet.keys() != {"data", "signature"}:
        raise ValueError("invalid envelope")
    body, sig = packet["data"], packet["signature"]
    if type(body) is not dict or type(sig) is not str or not re.fullmatch("[0-9a-f]{128}", sig):
        raise ValueError("invalid envelope")
    message = encode(["PackTensor/test.finney/v1", kind, body])
    try:
        valid = Keypair(ss58_address=address, ss58_format=42).verify(message, bytes.fromhex(sig))
    except (ValueError, TypeError, RuntimeError):
        valid = False
    if not valid:
        raise PermissionError("signature")
    return body


def public():
    doc = json.loads((WALLET / "public_addresses.json").read_text("utf8"))
    if doc.get("network") != "test.finney" or doc.get("testnet_only") is not True:
        raise ValueError("wrong wallet")
    return {k: v["ss58_address"] for k, v in doc["hotkeys"].items()}


def hotkey(name):
    if name not in ("validator", "miner1", "miner2", "miner3"):
        raise ValueError("unknown hotkey")
    path = WALLET / "hotkeys" / (name + ".json")
    if any(p.is_symlink() or p.is_junction() for p in (WALLET.parent, WALLET, path.parent, path)):
        raise PermissionError("redirected wallet")
    try:
        raw = json.loads(path.read_text("utf8"))
        key = Keypair.create_from_seed(raw["secretSeed"])
        if (raw["network"] == "test.finney" and raw["role"] == "hotkey:" + name
                and raw["cryptoType"] == "sr25519" and key.ss58_address == public()[name]):
            return key
    except Exception:
        pass
    raise PermissionError("invalid testnet hotkey")


def validate(m):
    if (type(m) is not dict or not {"container", "boxes", "seed"} <= m.keys()
            or m.keys() - {"name", "container", "boxes", "seed", "block_hash", "epoch", "road_securement",
                            "reefer_max_load_height_mm", "max_payload_kg", "lashing_capacity_daN", "scenario_id",
                            "vehicle_profile", "suspension", "cab_type", "grade_profile",
                            "equipment_preset", "container_tare_kg", "trailer_axle_x_mm",
                            "trailer_rear_mm", "is_reefer"}
            or not vector(m["container"], 1) or type(m["boxes"]) is not list
            or not 1 <= len(m["boxes"]) <= 40 or type(m["seed"]) is not str
            or not 1 <= len(m["seed"]) <= 128 or type(m.get("name","")) is not str
            or type(m.get("epoch",0)) is not int
            or (m.get("block_hash") is not None and not re.fullmatch("0x[0-9a-f]{64}", m["block_hash"]))):
        raise ValueError("invalid manifest")
    if type(m.get("road_securement", False)) is not bool or type(m.get("scenario_id", "")) is not str:
        raise ValueError("invalid profile")
    if (type(m.get("vehicle_profile", False)) is not bool and m["vehicle_profile"] != "class8_40ft"
            or m.get("grade_profile","flat_interstate") not in tuple(GRADES)
            or m.get("suspension", "air_ride") not in ("air_ride", "leaf_spring")
            or m.get("cab_type", "day_cab") not in ("day_cab", "sleeper_cab")):
        raise ValueError("unsupported vehicle or suspension")
    if "equipment_preset" in m and (type(m["equipment_preset"]) is not str
                                    or m["equipment_preset"] not in PRESETS):
        raise ValueError("invalid equipment_preset")
    if type(m.get("is_reefer", False)) is not bool:
        raise ValueError("invalid is_reefer")
    if ("trailer_rear_mm" in m and "trailer_axle_x_mm" in m
            and m["trailer_rear_mm"] != m["trailer_axle_x_mm"]):
        raise ValueError("conflicting trailer axle coordinates")
    for key, low, high in (("max_payload_kg", 1, 1000000),
                           ("container_tare_kg", 1, 1000000),
                           ("trailer_axle_x_mm", KINGPIN+1, 1000000),
                           ("trailer_rear_mm", KINGPIN+1, 1000000),
                           ("reefer_max_load_height_mm", 1, m["container"][2]),
                           ("lashing_capacity_daN", 0, 1000000)):
        if key in m and (type(m[key]) is not int or not low <= m[key] <= high):
            raise ValueError("invalid " + key)
    ids = set()
    for b in m["boxes"]:
        if (type(b) is not dict or b.keys() - {"material","stop_seq","lashing_capacity_daN","hazmat_class"} != {"id","size","rotations","kg","max_load_kg","item_class"}
                or b.get("hazmat_class","NONE") not in HAZMAT
                or type(b.get("stop_seq", 1)) is not int or not 1 <= b.get("stop_seq", 1) <= 1000000
                or type(b.get("lashing_capacity_daN", 0)) is not int
                or not 0 <= b.get("lashing_capacity_daN", 0) <= 1000000
                or ("material" in b and (type(b["material"]) is not str or b["material"] not in MU))
                or not vector(b["size"], 1)
                or any(type(b[k]) is not str or not 1 <= len(b[k]) <= 64 for k in ("id","item_class"))
                or b["id"] in ids or type(b["rotations"]) is not int or b["rotations"] not in (2,6)
                or type(b["kg"]) is not int or not 1 <= b["kg"] <= 1_000_000
                or type(b["max_load_kg"]) is not int or not 0 <= b["max_load_kg"] <= 1_000_000):
            raise ValueError("invalid box")
        ids.add(b["id"])


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(5)
        super().setup()

    def log_message(self, *args):
        pass  # No customer inventory or request strings in logs.

    def respond(self, code, data):
        body = encode(data)
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self.respond(200, self.server.app.health)
        else:
            self.respond(404, {"error":"unknown path"})

    def do_POST(self):
        try:
            sizes = self.headers.get_all("Content-Length", [])
            if (len(sizes) != 1 or not sizes[0].isdigit() or "Transfer-Encoding" in self.headers
                    or self.headers.get_content_type() != "application/json"
                    or not 0 < int(sizes[0]) <= LIMIT):
                raise ValueError()
            raw = self.rfile.read(int(sizes[0]))
            if len(raw) != int(sizes[0]):
                raise ValueError()
            code, result = self.server.app.post(self.path, decode(raw))
        except PermissionError:
            code, result = 401, {"error":"authentication failed"}
        except (ValueError, KeyError, TypeError, RecursionError, OverflowError):
            code, result = 400, {"error":"invalid request"}
        self.respond(code, result)


def serve(app, port, host="127.0.0.1", ready=None):
    with HTTPServer((host, port), Handler) as http:
        http.app = app
        app.health.update(port=http.server_port, pid=os.getpid())
        if ready is not None:
            ready.send(app.health)
            ready.close()
        else:
            print(json.dumps(app.health), flush=True)
        http.serve_forever()
