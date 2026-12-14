import json
from pathlib import Path
from copy import deepcopy

import pytest

from packtensor import testnet
from packtensor.arena import benchmark, run_epoch, sybil_invariance
from statistics import median
from packtensor.incentive import commitment, Epoch, reward, weights_v4, yuma
from packtensor.manifest import generate
from packtensor.solvers import MinerA_FFD, MinerC_WallBeamLNS, MinerD_Cheater
from packtensor.verifier import verify


@pytest.fixture
def cargo():
    m = generate(testnet.OFFLINE)
    return m, MinerC_WallBeamLNS().solve(m)


def test_sybil_mirror_reverse_reveal(cargo):
    m,winner = cargo
    clone = deepcopy(winner[::-1])
    for p in clone:
        # A longitudinal reflection reverses the delivery route. Mirror across y.
        p["pos"][1] = m["container"][1]-p["pos"][1]-p["size"][1]
    submissions = {"first":winner,"mirror":clone,"reorder":winner[::-1],"same":winner}
    e = Epoch(m)
    for uid,l in submissions.items():
        e.commit(uid,commitment(m,uid,l,"salt"))
    e.close()
    for uid in reversed(submissions):
        e.reveal(uid,submissions[uid],"salt")
    results = e.settle()
    assert results["first"]["score"] > 0
    for uid in ("same","mirror","reorder"):
        assert results[uid]["score"] == 0 and results[uid]["first_uid"] == "first"


def test_bad_opening_cannot_reserve_layout(cargo):
    m,l = cargo
    e = Epoch(m)
    for uid in ("bad","copy","early","late","mute"):
        e.commit(uid,commitment(m,"early" if uid == "copy" else uid,l,"s"))
    with pytest.raises(ValueError):
        e.commit("bad","overwrite")
    with pytest.raises(ValueError):
        e.reveal("bad",l,"s")
    e.close()
    with pytest.raises(ValueError):
        e.commit("new","late")
    for uid in ("late","early","bad","copy"):
        e.reveal(uid,l,"s" if uid!="bad" else "wrong")
    r = e.settle()
    assert r["bad"]["violation_type"] == r["copy"]["violation_type"] == "commit_mismatch"
    assert r["late"]["first_uid"] == "early" and r["mute"]["score"] == 0


def test_change_challenge(cargo):
    m,l = cargo
    assert m == generate(testnet.OFFLINE)
    assert m != generate("0x"+"1"*64)
    assert commitment(m,1,l,"s") != commitment(generate(testnet.OFFLINE,epoch=2),1,l,"s")


def test_baseline_convex(cargo):
    m,_ = cargo
    e = Epoch(m)
    l = MinerA_FFD().solve(m)
    e.commit(1,commitment(m,1,l,"a"))
    e.close()
    e.reveal(1,l,"a")
    assert e.settle()[1]["score"] == 0
    assert reward(.4,.5,False) == 0
    assert reward(.9,.7,True) == pytest.approx(8*reward(.8,.7,False))


def test_yuma_clips_minority():
    assert yuma([[1,1,0],[1,1,0],[0,0,1]],[3,3,4]) == [.5,.5,0]
    with pytest.raises(ValueError):
        yuma([[float("nan")]],[1])
    with pytest.raises(ValueError):
        weights_v4([1],[0],0)


def test_weight_adapter():
    plan = weights_v4([0,1,2],[0,1,2],17)
    assert plan["weights"] == [32768,65535] and not plan["encrypted"]
    schedule = dict(last_epoch_block=1,pending_epoch_at=None,subnet_epoch_index=5,
                    tempo=100,blocks_since_last_step=2,current_block=3,
                    subnet_reveal_period_epochs=2,block_time=12)
    def stub(**kwargs):
        assert kwargs["uids"] == [1,2] and kwargs["tempo"] == 100
        return bytes([1,2]), 42
    sealed = weights_v4([0,1,2],[0,1,2],17,schedule,bytes(32),stub)
    assert sealed["commit"] == "0x0102" and sealed["reveal_round"] == 42
    assert not sealed["broadcast"] and "weights" not in sealed


@pytest.mark.parametrize("data", [b'{}',b'{"jsonrpc":"2.0","id":1,"result":"0xf00"}',None])
def test_rpc_fail_closed(monkeypatch,data):
    import io
    class Stub:
        def open(self,req,timeout):
            assert req.full_url == testnet.RPC
            assert json.loads(req.data)["method"] == "chain_getFinalizedHead"
            if data is None:
                raise TimeoutError
            return io.BytesIO(data)
    monkeypatch.setattr(testnet,"build_opener",lambda *a:Stub())
    r = testnet.finalized()
    assert r["block_hash"] is None and r["seed_hash"] == testnet.OFFLINE


@pytest.mark.parametrize("i",range(3))
def test_export_replay(i):
    data = json.loads((Path(__file__).parents[1]/"exports"/"epochs.json").read_text())
    m = generate(data["chain"]["seed_hash"],i)
    epoch = data["epochs"][i]
    assert epoch["manifest"] == m
    fresh = run_epoch(m)
    proof = sybil_invariance(fresh)
    assert proof == data["sybil_invariance"][i]
    assert proof["cluster_sizes"] == [1, 5, 100]
    original, five, hundred = proof["normalized_cluster_rewards"]
    assert 0 < original < 1 and five <= original + 1e-9
    assert hundred <= min(five, original) + 1e-9
    for uid,r in epoch["miners"].items():
        assert r["layout"] == fresh["miners"][uid]["layout"]
        assert r["score"] == fresh["miners"][uid]["score"]
        assert r["layout_hash"] == fresh["miners"][uid]["layout_hash"]
        assert verify(m,r["layout"])["utilization"]*100 == r["fill_pct"]
        if r["trucks"] == 2:
            assert verify(m,r["second_truck"])["valid"]
            assert sorted(p["id"] for p in r["second_truck"]) == r["stranded"]
    assert epoch["miners"]["A"]["trucks"] == 2
    assert epoch["miners"]["C"]["trucks"] == 1
    expected = {mode:MinerD_Cheater.extra_modes.get(mode,mode) for mode in MinerD_Cheater.attacks(m)}
    assert set(expected) == set(epoch["attacks"])
    for attack in expected:
        r = epoch["attacks"][attack]
        assert r["layout"] == fresh["attacks"][attack]["layout"]
        assert r["score"] == 0 and r["violation_type"] == expected[attack]
        assert r["verify_ms"] < 5
    timings = {mode:[] for mode in expected}
    for _ in range(9):
        inbox = Epoch(m)
        records = dict(C=epoch["miners"]["C"],**epoch["attacks"])
        for uid,record in records.items():
            inbox.commit(uid,record["commit"])
        inbox.close()
        for uid,record in records.items():
            inbox.reveal(uid,record["layout"],record["nonce"])
        for uid,r in inbox.settle().items():
            if uid != "C":
                assert r["violation_type"] == expected[uid]
                timings[uid].append(r["verify_ms"])
    for mode, samples in timings.items():
        print(i,mode,"median/max",median(samples),max(samples))
        assert median(samples) < 5


def test_latency_100_solves():
    report = benchmark(testnet.OFFLINE)
    print("100 CPU solves",report["median_ms"],report["p95_ms"])
    assert report["n"] == 100 and report["median_ms"] < 2.0


def test_sybil_when_b_and_c_tie():
    e = run_epoch(generate(testnet.OFFLINE,1))
    assert e["miners"]["B"]["utilization"] == e["miners"]["C"]["utilization"]
    proof = sybil_invariance(e)
    assert proof["passed"]
    assert proof["normalized_cluster_rewards"] == pytest.approx([.5,.5,.5],abs=1e-9)
