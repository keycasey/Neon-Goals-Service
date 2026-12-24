from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import dspy

from dspy_pipeline import live_chat


def test_parallel_live_chat_uses_request_scoped_models(monkeypatch):
    barrier = Barrier(2)
    original = dspy.settings.lm

    def predict(user_message, **kwargs):
        model = dspy.settings.lm
        barrier.wait(timeout=5)
        assert model is dspy.settings.lm
        return {"content": str(model)}

    monkeypatch.setattr(live_chat, "build_dspy_lm", lambda config: (dspy, object()))
    monkeypatch.setattr(live_chat, "build_signatures", lambda api: {})
    monkeypatch.setattr(live_chat, "build_programs", lambda api, signatures: {"overview": predict})

    def request():
        result = live_chat.run_live_chat({"userMessage": "Fixture"})
        assert dspy.settings.lm is original
        return result

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = [future.result(timeout=10) for future in [pool.submit(request), pool.submit(request)]]
    assert first.used_dspy and second.used_dspy
    assert first.content != second.content
    assert dspy.settings.lm is original
