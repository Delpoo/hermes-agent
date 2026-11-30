"""Contract (upstream NousResearch/hermes-agent#145022, backport of #157896): the worker's RPC
deadline must outlast the owner's own transcript-write patience.

The owner answers worker.persist only after committing a transcript write that gets
SessionDB._TRANSCRIPT_WRITE_PATIENCE_S of lock patience. A worker that gives up first raises
``worker_receipt_timeout`` while the owner still lands the write, and the admission books
'execution unknown', burning the card's retry budget (seen locally 23-nov-2026: a 20 s worker
deadline against the owner's 60 s). The deadline is derived from the store constant plus a
bounded margin, so the two budgets cannot drift apart, and it stays finite."""
import types

from agent import runtime_session_store
from agent.runtime_session_store import WorkerRPC
from hermes_state import SessionDB


class _Link:
    def __init__(self):
        self.reader = types.SimpleNamespace(is_alive=lambda: True)
        self.ws = types.SimpleNamespace(close=lambda: None)
        self.timeouts = []

    def send(self, request_id, message):
        pass

    def receive(self, timeout):
        self.timeouts.append(timeout)
        return {'result': 'ok'}


def test_worker_rpc_deadline_outlasts_owner_transcript_patience(tmp_path):
    rpc = WorkerRPC(tmp_path)
    link = _Link()
    rpc.link = link

    assert rpc('worker.persist', session_id='s1', messages=[]) == 'ok'

    assert len(link.timeouts) == 1
    deadline = link.timeouts[0]
    assert deadline > SessionDB._TRANSCRIPT_WRITE_PATIENCE_S
    assert deadline == SessionDB._TRANSCRIPT_WRITE_PATIENCE_S + runtime_session_store._RPC_REPLY_MARGIN_S
    assert deadline < 300
