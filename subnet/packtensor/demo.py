"""Bounded four-process demonstration, also usable with throwaway test keys."""
from contextlib import contextmanager
from multiprocessing import get_context
import secrets

from substrateinterface import Keypair
from .miner_server import Miner
from .protocol import hotkey, public, serve
from .validator_node import Peer, main as validate_epochs


def _child(role, name, validator, ready):
    key = hotkey(name) if name else Keypair.create_from_seed(secrets.token_bytes(32))
    serve(Miner(key, validator, role), 0, ready=ready)


@contextmanager
def fleet(validator, *, wallet=False):
    ctx = get_context("spawn")
    children, nodes = [], []
    try:
        for role, name in (("beam_lns","miner1"), ("sa_ep","miner2"),
                           ("baseline","miner3"), ("cheater",None)):
            reader, sender = ctx.Pipe(duplex=False)
            child = ctx.Process(target=_child, args=(role, name if wallet else None,
                                                    validator, sender), daemon=True)
            child.start()
            sender.close()
            children.append((child,reader,name))
        for uid,(child,reader,name) in enumerate(children,1):
            if not reader.poll(60):
                raise TimeoutError("miner startup")
            info = reader.recv()
            if info["pid"] != child.pid or (wallet and name and public()[name] != info["address"]):
                raise RuntimeError("unexpected identity")
            nodes.append(Peer(uid,info["address"],"127.0.0.1",info["port"]))
        yield nodes
    finally:
        for child,reader,_ in children:
            reader.close()
            child.terminate()
            child.join()


if __name__ == "__main__":
    with fleet(public()["validator"], wallet=True) as nodes:
        validate_epochs([arg for p in nodes for arg in
                         ("--peer", f"{p.uid}:{p.address}:{p.host}:{p.port}")])
