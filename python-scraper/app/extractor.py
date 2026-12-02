import re
from typing import Dict, Any, List
import httpx
from bs4 import BeautifulSoup

from .config import settings


def _clean_text(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


def extract_outline_from_html(html: str) -> Dict[str, Any]:
    """Parse raw HTML with BeautifulSoup to extract SEO structure without a headless browser."""
    soup = BeautifulSoup(html, "lxml")

    for tag in soup(["script", "style", "noscript", "svg", "nav", "footer", "aside", "iframe"]):
        tag.decompose()

    h1_el = soup.find("h1")
    h1 = _clean_text(h1_el.get_text(" ", strip=True)) if h1_el else ""

    h2_list: List[str] = []
    for el in soup.find_all("h2"):
        txt = _clean_text(el.get_text(" ", strip=True))
        if txt and 3 <= len(txt) <= 140 and txt not in h2_list:
            h2_list.append(txt)

    h3_list: List[str] = []
    for el in soup.find_all("h3"):
        txt = _clean_text(el.get_text(" ", strip=True))
        if txt and 3 <= len(txt) <= 140 and txt not in h3_list:
            h3_list.append(txt)

    main_container = soup.find("article") or soup.find("main") or soup.body or soup
    paragraphs = [
        _clean_text(p.get_text(" ", strip=True))
        for p in main_container.find_all("p")
    ]
    paragraphs = [p for p in paragraphs if len(p) >= 30]
    full_text = " ".join(paragraphs)
    word_count = len(full_text.split()) if full_text else 0
    excerpt = full_text[:600]

    return {
        "h1": h1,
        "h2": h2_list[:12],
        "h3": h3_list[:15],
        "word_count": word_count,
        "excerpt": excerpt,
    }


async def fetch_competitor_outline(client: httpx.AsyncClient, url: str) -> Dict[str, Any]:
    """Lightweight async HTTP fetch for a single competitor page."""
    try:
        resp = await client.get(
            url,
            headers={"User-Agent": settings.user_agent, "Accept-Language": "en-US,en;q=0.9"},
            follow_redirects=True,
            timeout=settings.scraper_timeout_seconds,
        )
        content_type = resp.headers.get("content-type", "").lower()
        if resp.status_code != 200 or "text/html" not in content_type:
            return {"h1": "", "h2": [], "h3": [], "word_count": 0, "excerpt": "", "fetch_ok": False}

        # Cap HTML size to 1.5MB to protect KVM2 RAM
        raw_html = resp.text[:1_500_000]
        parsed = extract_outline_from_html(raw_html)
        parsed["fetch_ok"] = True
        return parsed
    except Exception:
        return {"h1": "", "h2": [], "h3": [], "word_count": 0, "excerpt": "", "fetch_ok": False}
