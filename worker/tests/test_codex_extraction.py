import json
from pathlib import Path
from types import SimpleNamespace

import pytest

import codex_extraction


def test_codex_adapter_isolates_worker_secrets_and_parses_output(monkeypatch):
    monkeypatch.setenv("WORKER_API_KEY", "never-forward")
    monkeypatch.setenv("OPENAI_API_KEY", "never-forward")
    output = dict(success=True, name="Fixture mug", price=12.50,
                  imageUrl="https://example.com/mug.png", currency="USD", error=None)

    def run(command, **kwargs):
        assert command[1:4] == ["-a", "never", "exec"]
        assert "--ignore-user-config" in command
        assert "Fixture mug" in kwargs["input"]
        assert "WORKER_API_KEY" not in kwargs["env"]
        assert "OPENAI_API_KEY" not in kwargs["env"]
        Path(command[command.index("--output-last-message") + 1]).write_text(json.dumps(output))
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(codex_extraction.subprocess, "run", run)
    assert codex_extraction.extract_from_evidence("Fixture mug, USD 12.50") == {
        key: value for key, value in output.items() if value is not None
    }


@pytest.mark.parametrize("image", ["file:///etc/passwd", "javascript:alert(1)", "https://user@example.com/a"])
def test_rejects_non_web_or_credentialed_images(image):
    with pytest.raises(ValueError):
        codex_extraction.ProductResult(
            success=True, name="Mug", price=12.5, imageUrl=image, currency="USD", error=None,
        )


@pytest.mark.parametrize("url", [
    "http://localhost:8080/", "http://127.0.0.1/", "http://100.64.0.1/",
    "http://169.254.169.254/", "http://[::1]/", "http://[::ffff:127.0.0.1]/",
    "https://name:password@example.com/", "file:///etc/passwd",
])
def test_page_url_rejects_private_or_invalid_target(url):
    from product_page import public_web_url

    with pytest.raises(ValueError):
        public_web_url(url)


def test_structured_product_evidence():
    from product_page import ProductHTML

    parser = ProductHTML()
    parser.feed(
        '<meta property="product:price:amount" content="12.50">'
        '<script type="application/ld+json">{"name":"Mug"}</script>'
        '<script>unrelatedCode()</script><h1>Fixture mug</h1>'
    )
    assert parser.metadata == {"product:price:amount": "12.50"}
    assert parser.structured == ['{"name":"Mug"}']
    assert parser.visible == ["Fixture mug"]


@pytest.mark.parametrize("fails", [False, True])
def test_worker_codex_mode_sends_terminal_callback_without_fallback(monkeypatch, fails):
    import main
    import product_page

    monkeypatch.setenv("WORKER_EXTRACTION_PROVIDER", "codex")
    monkeypatch.setattr(main.requests, "post", lambda *args, **kwargs: None)

    async def fetch(url):
        assert url == "https://example.com/mug"
        return "fixture evidence"

    def extract(evidence, **_):
        assert evidence == "fixture evidence"
        if fails:
            raise RuntimeError("private diagnostics")
        return {"success": True, "name": "Mug", "price": 12.5,
                "imageUrl": "https://example.com/mug.png", "currency": "USD"}

    monkeypatch.setattr(product_page, "fetch_product_evidence", fetch)
    monkeypatch.setattr(codex_extraction, "extract_from_evidence", extract)
    callbacks = []
    monkeypatch.setattr(main, "send_callback_with_retry", lambda *args: callbacks.append(args))
    main.run_extraction("fixture", "https://example.com/mug", "https://backend.test/callback")
    assert len(callbacks) == 1
    url, body = callbacks[0]
    assert url == "https://backend.test/callback"
    assert body["jobId"] == "fixture"
    assert body["status"] == ("error" if fails else "complete")
    assert body["result"]["success"] is not fails
    assert "private diagnostics" not in str(body)


def test_public_resolver_rejects_mixed_dns_answers(monkeypatch):
    import asyncio
    import aiohttp
    from product_page import PublicResolver

    async def resolve(*_):
        return [{"host": "1.1.1.1"}, {"host": "127.0.0.1"}]

    monkeypatch.setattr(aiohttp.ThreadedResolver, "resolve", resolve)

    async def check():
        with pytest.raises(OSError, match="Non-public"):
            await PublicResolver().resolve("example.com", 443)

    asyncio.run(check())
