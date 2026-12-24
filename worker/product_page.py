"""Fetch bounded public product-page evidence without browser or agent tools."""

import asyncio
from html.parser import HTMLParser
from ipaddress import ip_address
import json

import aiohttp
from yarl import URL

MAX_PAGE = 2 * 1024 * 1024


def _is_public(value: str) -> bool:
    addr = ip_address(value)
    return addr.is_global and not addr.is_multicast and not addr.is_reserved


def public_web_url(value: str) -> URL:
    url = URL(value)
    if url.scheme not in {"http", "https"} or not url.raw_host or url.user is not None:
        raise ValueError("Expected a public HTTP product URL")
    if url.port != (443 if url.scheme == "https" else 80):
        raise ValueError("Nonstandard product URL port")
    try:
        ip_address(url.raw_host)
    except ValueError:
        return url.with_fragment(None)
    if not _is_public(url.raw_host):
        raise ValueError("Non-public product URL")
    return url.with_fragment(None)


class PublicResolver(aiohttp.ThreadedResolver):
    async def resolve(self, host, port=0, family=0):
        answers = await super().resolve(host, port, family)
        if not answers or not all(_is_public(answer["host"]) for answer in answers):
            raise OSError("Non-public product host")
        return answers


class ProductHTML(HTMLParser):
    def __init__(self):
        super().__init__()
        self.metadata = {}
        self.structured = []
        self.images = []
        self.visible = []
        self.hidden = None
        self.jsonld = False
        self.remaining = 10000

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag in {"style", "script"}:
            self.hidden = tag
            self.jsonld = tag == "script" and attrs.get("type") == "application/ld+json"
        if tag == "img" and len(self.images) < 16 and attrs.get("src"):
            self.images.append({"src": attrs["src"][:800], "alt": (attrs.get("alt") or "")[:160]})
        if tag == "meta":
            key = attrs.get("property") or attrs.get("name") or attrs.get("itemprop") or ""
            if key.startswith(("og:", "product:", "twitter:")) or key in {"price", "priceCurrency", "image", "name"}:
                if len(self.metadata) < 40:
                    self.metadata[key[:100]] = (attrs.get("content") or "")[:800]

    def handle_endtag(self, tag):
        if tag == self.hidden:
            self.hidden = None
            self.jsonld = False

    def handle_data(self, data):
        if self.jsonld and len(self.structured) < 4:
            self.structured.append(data.strip()[:3500])
        elif self.hidden is None and self.remaining:
            part = " ".join(data.split())[:self.remaining]
            if part:
                self.visible.append(part)
                self.remaining -= len(part) + 1
                self.remaining = max(self.remaining, 0)


async def fetch_product_evidence(value: str) -> str:
    url = public_web_url(value)
    connector = aiohttp.TCPConnector(resolver=PublicResolver(), use_dns_cache=False)
    async with asyncio.timeout(30), aiohttp.ClientSession(
        connector=connector, cookie_jar=aiohttp.DummyCookieJar(), trust_env=False,
    ) as session:
        for _ in range(5):
            async with session.get(url, allow_redirects=False) as response:
                if response.status in {301, 302, 303, 307, 308} and "Location" in response.headers:
                    url = public_web_url(str(url.join(URL(response.headers["Location"]))))
                    continue
                response.raise_for_status()
                if response.content_type not in {"text/html", "application/xhtml+xml"}:
                    raise ValueError("Product URL did not return HTML")
                page = bytearray()
                async for chunk in response.content.iter_chunked(65536):
                    page.extend(chunk)
                    if len(page) > MAX_PAGE:
                        raise ValueError("Product page exceeds size limit")
                parser = ProductHTML()
                parser.feed(page.decode(response.charset or "utf-8", errors="replace"))
                parser.close()
                return json.dumps({
                    "page": str(url.with_query(None)), "metadata": parser.metadata,
                    "structured": parser.structured, "images": parser.images,
                    "text": " ".join(parser.visible),
                }, ensure_ascii=False)
    raise ValueError("Too many product-page redirects")
