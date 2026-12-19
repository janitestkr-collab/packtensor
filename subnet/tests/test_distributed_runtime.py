import asyncio
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import replace
from http.client import HTTPConnection
from http.server import HTTPServer
import json
import os
import secrets
import threading
import time

import pytest
from substrateinterface import Keypair

from packtensor.demo import fleet
from packtensor.gateway import Gateway
from packtensor.incentive import digest
from packtensor.protocol import Handler, encode, sign
from packtensor.validator_node import Validator, manifest, settle
from packtensor.verifier import verify
from scripts.testnet_deploy import runtime_scores

HEAD = "0x" + "ad" * 32


def key():
    return Keypair.create_from_seed(secrets.token_bytes(32))


@pytest.fixture(scope="module")
def network():
    validator = key()
    with fleet(validator.ss58_address) as nodes:
        yield Validator(validator, nodes, timeout=15)


@contextmanager
def endpoint(app):
    with HTTPServer(("127.0.0.1",0),Handler) as server:
        server.app = app
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server.server_port
        finally:
            server.shutdown()
            thread.join()


def request(port, path, data=None):
    conn = HTTPConnection("127.0.0.1",port,timeout=30)
    try:
        if data is None:
            conn.request("GET",path)
        else:
            conn.request("POST",path,encode(data),{"Content-Type":"application/json"})
        response = conn.getresponse()
        return response.status, json.loads(response.read())
    finally:
        conn.close()


def test_five_epochs_and_authenticated_weight_hook(network):
    health = [request(p.port,"/health")[1] for p in network.nodes]
    pids = {h["pid"] for h in health}
    assert len(pids) == 4 and os.getpid() not in pids
    assert {h["role"] for h in health} == {"baseline","sa_ep","beam_lns","cheater"}
    cids = set()
    for i in range(5):
        salt = secrets.token_hex(32)
        m = manifest(HEAD,salt,i)
        row = asyncio.run(network.run(m))
        row.update(head=HEAD, salt=salt, epoch=i, source="test.finney")
        cids.add(row["challenge"])
        miners = row["miners"]
        assert {r["commit"]["data"]["pid"] for r in miners.values()} == pids
        assert len(row["commit_order"]) == 4
        assert miners["4"]["error"] == "bounds" and row["weights"]["4"] == 0
        assert all(r["commit_ms"] > 0 and r["reveal_ms"] > 0 for r in miners.values())
        assert sum(row["weights"].values()) == pytest.approx(0 if row["abstained"] else 1)
        assert row["weights"]["3"] == 0
        if i % 2 == 0:
            assert not row["abstained"] and miners["1"]["valid"]
        else:
            assert m["name"] == "Irregular holdout"
    assert len(cids) == 5
    pub = {"hotkeys":{f"miner{p.uid}":{"ss58_address":p.address} for p in network.nodes[:3]}}
    pub["hotkeys"]["validator"] = {"ss58_address":network.key.ss58_address}
    packet = sign(network.key, "receipt", row)
    assert runtime_scores(pub,packet)["scores"]["C"] == miners["1"]["score"]
    forged = deepcopy(row)
    forged["miners"]["1"]["reveal"]["data"]["nonce"] = "f"*64
    with pytest.raises(PermissionError):
        settle(forged)
    forged["weights"]["1"] = 0
    with pytest.raises(PermissionError):
        runtime_scores(pub,dict(packet,data=forged))


def test_request_auth_phase_binding_and_replay(network):
    node = network.nodes[2]
    m = manifest(HEAD, "a"*64, 0)
    token = secrets.token_hex(32)
    req = dict(uid=node.uid, address=node.address, timestamp=int(time.time()),
               nonce=token, challenge=digest("challenge",m,token), manifest=m)
    commit = "/v1/commit"
    assert request(node.port,commit,{})[0] == 400
    assert request(node.port,commit,sign(key(),"commit",req))[0] == 401
    stale = dict(req,timestamp=req["timestamp"]-90)
    assert request(node.port,commit,sign(network.key,"commit",stale))[0] == 401
    pkt = sign(network.key,"commit",req)
    status, reply = request(node.port,commit,pkt)
    assert status == 200 and "layout" not in reply["data"] and "nonce" not in reply["data"]
    assert request(node.port,commit,pkt)[0] == 401
    def reveal(challenge):
        data = dict(req,challenge=challenge,nonce=secrets.token_hex(32))
        del data["manifest"]
        return request(node.port,"/v1/reveal",sign(network.key,"reveal",data))[0]
    assert reveal("0"*64) == 401
    assert reveal(req["challenge"]) == 200
    assert reveal(req["challenge"]) == 401


def test_deadline_and_forged_peer(network):
    class Impostor:
        def post(self,path,data):
            return 200, sign(key(),"commit-reply",data["data"])

    class Stalled:
        def post(self,path,data):
            time.sleep(1.5)
            return 200, {}

    with endpoint(Impostor()) as bad, endpoint(Stalled()) as slow:
        peers = [replace(network.nodes[0],port=bad), replace(network.nodes[1],port=slow),
                 network.nodes[2]]
        v = Validator(network.key,peers,timeout=.4)
        start = time.monotonic()
        row = asyncio.run(v.run(manifest(HEAD,"b"*64,2)))
        assert time.monotonic()-start < 1.3
        assert row["miners"]["1"]["error"] == "commit_signature"
        assert row["miners"]["2"]["error"] == "commit_timeout"
        assert row["miners"]["3"]["valid"] and row["abstained"]


def test_live_gateway_and_residual_trucks(network):
    box = dict(id="a",size=[100,100,100],kg=30,max_load_kg=0,rotations=2,item_class="carton")
    m = dict(container=[100,100,100],boxes=[box])
    with endpoint(Gateway(network)) as port:
        def pack(**kwargs):
            return request(port,"/v1/pack",dict(m,**kwargs))
        status, response = pack()
        assert status == 200 and response["fill_pct"] == 100
        assert response["trucks_required"] == 1 and response["verify_ms"] > 0
        assert verify(m,response["layout"])["valid"]
        assert len(response["canonical_sha256"]) == 64 and response["winning_uid"] in (1,2,3)
        status, fleet_result = pack(name="PO-0042", boxes=[box,dict(box,id="b")])
        assert fleet_result["order_id"] == "PO-0042"
        assert status == 200 and fleet_result["trucks_required"] == 2
        assert {p["id"] for truck in fleet_result["layout"] for p in truck} == {"a","b"}
        assert pack(container=[50,50,50])[0] == 422
        assert pack(boxes=[dict(box,kg=True)])[0] == 400
        assert pack(boxes=[box,box])[0] == 400
