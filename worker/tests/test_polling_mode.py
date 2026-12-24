import asyncio
from unittest.mock import AsyncMock

import main


def test_standby_does_not_start_poller(monkeypatch):
    monkeypatch.setenv("WORKER_POLL_ENABLED", "false")
    poll = AsyncMock()
    monkeypatch.setattr(main, "poll_for_jobs", poll)

    async def run():
        async with main.lifespan(main.app):
            await asyncio.sleep(0)
            assert main.polling_task is None

    asyncio.run(run())
    poll.assert_not_called()


def test_polling_is_enabled_by_default(monkeypatch):
    monkeypatch.delenv("WORKER_POLL_ENABLED", raising=False)
    poll = AsyncMock()
    monkeypatch.setattr(main, "poll_for_jobs", poll)

    async def run():
        async with main.lifespan(main.app):
            await asyncio.sleep(0)
            poll.assert_awaited_once()

    asyncio.run(run())
