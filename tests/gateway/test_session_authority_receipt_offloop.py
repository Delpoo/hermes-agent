"""Regression (upstream NousResearch/hermes-agent#145022, backport of #157896):
SessionAuthority.receipt must not run the admission read on the gateway event loop.

Kanban workers poll this route while a card runs; the synchronous store read held the shared
owner loop long enough to miss the liveness probe. A regression that pulls the read back
on-loop must fail here."""
import asyncio
import threading
import types

from gateway.session_authority import SessionAuthority


def test_receipt_reads_the_admission_off_the_event_loop(monkeypatch):
    seen = {}

    def _get(db, *, admission_id):
        seen['thread'] = threading.get_ident()
        seen['admission_id'] = admission_id
        return {'target_session_id': 's1', 'principal_id': 'p1', 'status': 'terminal'}

    monkeypatch.setattr('gateway.session_authority.get_session_admission', _get)
    authority = types.SimpleNamespace(
        authorize=lambda *args: None,
        db=object(),
        sessions={'s1': types.SimpleNamespace(settling={},
                                              event_stream=types.SimpleNamespace(lock=threading.Lock()))},
        _receipt=lambda row: row)
    actor = types.SimpleNamespace(subject='p1', capabilities={'session:submit', 'session:control'})
    ref = types.SimpleNamespace(session_id='s1')

    receipt = asyncio.run(SessionAuthority.receipt(authority, actor, ref, 'adm-1'))

    assert receipt['status'] == 'terminal'
    assert seen['admission_id'] == 'adm-1'
    assert seen['thread'] != threading.get_ident()


def test_kanban_worker_polls_the_receipt_at_most_once_per_second():
    import inspect
    from hermes_cli import kanban_worker_client
    source = inspect.getsource(kanban_worker_client._await_receipt)
    assert 'asyncio.sleep(1)' in source and 'asyncio.sleep(.2)' not in source
