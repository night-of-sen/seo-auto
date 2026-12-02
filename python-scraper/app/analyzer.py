import ipaddress
import re
import socket
from typing import List
from urllib.parse import urlparse
import httpx
from bs4 import BeautifulSoup

from .config import settings
from .models import SiteAnalyzeResponse


def _normalize_domain(raw: str) -> str:
    url = raw.strip()
    if not url.startswith(("http://", "https://")):
        url = f"https://{url}"
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"Invalid domain URL: {raw}")

    # Basic SSRF guard: block private/loopback/link-local hosts
    hostname = parsed.hostname or ""
    if hostname in ("localhost", "127.0.0.1", "0.0.0.0", "::1"):
        raise ValueError("Refusing to analyze local/private host")
    try:
        ip = ipaddress.ip_address(socket.gethostbyname(hostname))
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved:
            raise ValueError("Refusing to analyze private network address")
    except socket.gaierror:
        # Allow DNS resolution errors to surface cleanly during HTTP fetch
        pass

    return f"{parsed.scheme}://{parsed.netloc}"


def _clean(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip()


def build_mock_site_analysis(raw_domain: str) -> SiteAnalyzeResponse:
    url = raw_domain.strip()
    if not url.startswith(("http://", "https://")):
        url = f"https://{url}"
    parsed = urlparse(url)
    base = f"{parsed.scheme}://{parsed.netloc}"
    host = (parsed.hostname or "example.com").lower()

    is_b2b = any(k in host for k in ("steel", "struct", "factory", "industrial", "metal", "mfg", "defeng"))
    if is_b2b:
        return SiteAnalyzeResponse(
            domain=base,
            mock_mode=True,
            title="Industrial Steel Structures & Prefab Warehouse Manufacturer",
            description="Custom prefabricated steel warehouses, workshops, and turnkey metal buildings engineered to ISO/CE standards.",
            language="en",
            is_wordpress=True,
            h1="Turnkey Prefabricated Steel Buildings & Industrial Warehouses",
            h2=["Steel Warehouse Solutions", "Factory & Workshop Buildings", "Engineering Standards & ISO Certification", "Request a Structural Quote"],
            nav_items=["Products", "Steel Warehouses", "Projects", "Engineering", "Blog", "Contact"],
            excerpt="We design, fabricate, and export heavy-duty prefabricated steel structures for global logistics, agriculture, and manufacturing facilities.",
            existing_urls=[
                f"{base}/steel-warehouse-solutions/",
                f"{base}/prefab-metal-workshop/",
                f"{base}/steel-building-cost-guide/",
            ],
        )

    return SiteAnalyzeResponse(
        domain=base,
        mock_mode=True,
        title="AI Search Optimization & Brand Citation Tracking Platform",
        description="Monitor and improve how ChatGPT, Perplexity, and Google AI Overviews cite your brand.",
        language="en",
        is_wordpress=False,
        h1="Track Your Brand Visibility Across AI Search Engines",
        h2=["Real-Time Citation Analytics", "Competitor Share of Voice", "Automated GEO & SEO Insights", "API & Webhooks"],
        nav_items=["Features", "Pricing", "Docs", "Blog", "Sign Up"],
        excerpt="GlobalFactHub helps SaaS and developer teams measure AI search visibility, benchmark competitors, and optimize technical content for LLM citations.",
        existing_urls=[
            f"{base}/blog/what-is-ai-search-optimization",
            f"{base}/blog/chatgpt-citation-tracking-guide",
            f"{base}/docs/api-overview",
        ],
    )


async def _fetch_sitemap_urls(client: httpx.AsyncClient, base_url: str, max_urls: int) -> List[str]:
    urls: List[str] = []
    candidates = [f"{base_url}/sitemap.xml", f"{base_url}/sitemap_index.xml"]
    headers = {"User-Agent": settings.user_agent}

    for sm_url in candidates:
        try:
            resp = await client.get(sm_url, headers=headers, follow_redirects=True, timeout=8.0)
            if resp.status_code != 200 or "<loc>" not in resp.text:
                continue
            locs = re.findall(r"<loc>\s*(https?://[^<\s]+)\s*</loc>", resp.text[:500_000])
            # If this is a sitemap index pointing to child sitemaps, fetch the first post/page sitemap
            child_sitemaps = [u for u in locs if u.endswith(".xml")]
            if child_sitemaps and len(child_sitemaps) == len(locs):
                preferred = next(
                    (u for u in child_sitemaps if any(k in u.lower() for k in ("post", "blog", "article", "page"))),
                    child_sitemaps[0],
                )
                sub_resp = await client.get(preferred, headers=headers, follow_redirects=True, timeout=8.0)
                if sub_resp.status_code == 200:
                    locs = re.findall(r"<loc>\s*(https?://[^<\s]+)\s*</loc>", sub_resp.text[:500_000])

            for loc in locs:
                if not loc.endswith(".xml") and loc not in urls:
                    urls.append(loc)
                if len(urls) >= max_urls:
                    return urls
            if urls:
                return urls
        except Exception:
            continue
    return urls


async def analyze_live_site(raw_domain: str, max_sitemap_urls: int = 30) -> SiteAnalyzeResponse:
    base_url = _normalize_domain(raw_domain)
    headers = {"User-Agent": settings.user_agent, "Accept-Language": "en-US,en;q=0.9"}

    async with httpx.AsyncClient(timeout=settings.scraper_timeout_seconds) as client:
        resp = await client.get(base_url, headers=headers, follow_redirects=True)
        resp.raise_for_status()
        raw_html = resp.text[:1_500_000]

        soup = BeautifulSoup(raw_html, "lxml")

        html_tag = soup.find("html")
        raw_lang = (html_tag.get("lang") if html_tag else "") or "en"
        language = raw_lang.split("-")[0].strip().lower() or "en"

        title = _clean(soup.title.get_text(" ", strip=True)) if soup.title else ""
        meta_desc_el = soup.find("meta", attrs={"name": re.compile(r"^description$", re.I)})
        description = _clean(meta_desc_el.get("content", "")) if meta_desc_el else ""

        is_wordpress = (
            "wp-content/" in raw_html
            or "wp-includes/" in raw_html
            or bool(soup.find("link", attrs={"rel": "https://api.w.org/"}))
        )

        nav_items: List[str] = []
        for nav in soup.find_all(["nav", "header"]):
            for a in nav.find_all("a"):
                txt = _clean(a.get_text(" ", strip=True))
                if txt and 2 <= len(txt) <= 40 and txt not in nav_items:
                    nav_items.append(txt)
                if len(nav_items) >= 15:
                    break

        for tag in soup(["script", "style", "noscript", "svg", "iframe"]):
            tag.decompose()

        h1_el = soup.find("h1")
        h1 = _clean(h1_el.get_text(" ", strip=True)) if h1_el else ""

        h2_list: List[str] = []
        for el in soup.find_all("h2"):
            txt = _clean(el.get_text(" ", strip=True))
            if txt and 3 <= len(txt) <= 120 and txt not in h2_list:
                h2_list.append(txt)

        paragraphs = [
            _clean(p.get_text(" ", strip=True))
            for p in soup.find_all("p")
            if len(_clean(p.get_text(" ", strip=True))) >= 25
        ]
        excerpt = " ".join(paragraphs)[:1800]

        existing_urls = await _fetch_sitemap_urls(client, base_url, max_sitemap_urls)

        return SiteAnalyzeResponse(
            domain=base_url,
            mock_mode=False,
            title=title,
            description=description,
            language=language,
            is_wordpress=is_wordpress,
            h1=h1,
            h2=h2_list[:12],
            nav_items=nav_items[:15],
            excerpt=excerpt,
            existing_urls=existing_urls,
        )
