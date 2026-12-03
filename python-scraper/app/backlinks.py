import asyncio
import ipaddress
import re
from typing import List, Optional
from urllib.parse import urlparse
import httpx
from bs4 import BeautifulSoup
from pydantic import BaseModel, Field

from .config import settings
from .dataforseo import DATAFORSEO_SERP_ENDPOINT

DORK_TEMPLATES = {
    "guest_post": [
        '{kw} "write for us"',
        '{kw} guest post submit article',
    ],
    "directory": [
        '{kw} submit tool OR directory',
        '{kw} "add your business" OR "submit a site"',
    ],
    "resource_page": [
        '{kw} resources links guide',
        '{kw} useful links recommended tools',
    ],
}

EXCLUDED_DOMAINS = {
    "google.com", "youtube.com", "facebook.com", "twitter.com", "x.com",
    "instagram.com", "linkedin.com", "pinterest.com", "tiktok.com",
    "wikipedia.org", "amazon.com", "reddit.com", "quora.com",
}

SPAM_TLDS = {
    "xyz", "top", "ru", "tk", "ml", "ga", "cf", "gq", "pw",
    "click", "loan", "work", "buzz", "surf", "icu", "vip", "club",
}

SPAM_ANCHOR_PATTERNS = [
    r"\bcasino\b", r"\bgambling\b", r"\bpoker\b", r"\bslots?\b", r"\bbet365\b",
    r"\bporn\b", r"\bxxx\b", r"\bescort\b", r"\bviagra\b", r"\bcialis\b",
    r"\bpayday\s*loan\b", r"\bessay\s*writing\b", r"\breplica\s*watch\b",
    r"\bhack\s*tool\b", r"\bfree\s*crypto\s*doubler\b",
]


class BacklinkDiscoverRequest(BaseModel):
    keyword: str = Field(..., min_length=2, max_length=150)
    mode: str = Field(default="guest_post")  # guest_post | directory | resource_page
    location_code: Optional[int] = None
    language_code: Optional[str] = None
    limit: int = Field(default=8, ge=1, le=20)
    mock: Optional[bool] = None


class BacklinkProspect(BaseModel):
    source_url: str
    source_domain: str
    discovery_type: str = "dork"
    cms_fingerprint: str = "unknown"
    contact_email: str = ""
    page_title: str = ""
    page_excerpt: str = ""
    relevance_score: int = 70


class BacklinkDiscoverResponse(BaseModel):
    keyword: str
    mode: str
    mock_mode: bool
    prospects: List[BacklinkProspect] = Field(default_factory=list)
    cost_usd: float = 0.0


class ToxicAuditItem(BaseModel):
    source_url: str
    target_url: str = ""
    anchor_text: str = ""


class ToxicAuditRequest(BaseModel):
    site_domain: str
    links: List[ToxicAuditItem] = Field(default_factory=list)


class ToxicAuditResult(BaseModel):
    source_url: str
    source_domain: str
    target_url: str = ""
    anchor_text: str = ""
    risk_score: int
    risk_level: str  # safe | suspicious | toxic
    risk_reasons: List[str] = Field(default_factory=list)


class ToxicAuditResponse(BaseModel):
    total: int
    toxic_count: int
    suspicious_count: int
    safe_count: int
    results: List[ToxicAuditResult] = Field(default_factory=list)


class VerifyLinkRequest(BaseModel):
    source_url: str
    target_domain: str


class VerifyLinkResponse(BaseModel):
    source_url: str
    http_status: int
    is_live: bool
    rel_type: str = "unknown"  # dofollow | nofollow | ugc | not_found | unknown
    found_href: str = ""


class BrokenLinkItem(BaseModel):
    broken_url: str
    anchor_text: str = ""
    http_status: int = 0
    reason: str = ""


class BrokenScanRequest(BaseModel):
    page_url: str
    max_links: int = Field(default=30, ge=5, le=60)
    mock: Optional[bool] = None


class BrokenScanResponse(BaseModel):
    page_url: str
    checked_count: int
    broken_count: int
    broken_links: List[BrokenLinkItem] = Field(default_factory=list)


def _extract_domain(url: str) -> str:
    raw = (url or "").strip()
    if not raw.startswith(("http://", "https://")):
        raw = f"https://{raw}"
    parsed = urlparse(raw)
    host = (parsed.hostname or "").lower()
    return host[4:] if host.startswith("www.") else host


def _is_ip_host(host: str) -> bool:
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


def _detect_cms(html: str) -> str:
    low = html.lower()
    if "wp-content/" in low or "wp-includes/" in low:
        return "wordpress"
    if "discourse" in low and "data-discourse" in low:
        return "discourse"
    if "phpbb" in low:
        return "phpbb"
    if "wpcf7" in low or "type=\"email\"" in low or "contact-form" in low:
        return "contact_form"
    if "submit" in low and "directory" in low:
        return "directory"
    return "static"


def _extract_email(raw_html: str) -> str:
    emails = re.findall(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", raw_html or "")
    return next(
        (e for e in emails if not any(bad in e.lower() for bad in ("example.com", "wixpress", "sentry.io", ".png", ".jpg", ".svg", ".webp"))),
        "",
    )


async def _fingerprint_url(client: httpx.AsyncClient, url: str, fallback_title: str = "") -> dict:
    try:
        resp = await client.get(
            url,
            headers={"User-Agent": settings.user_agent, "Accept-Language": "en-US,en;q=0.9"},
            follow_redirects=True,
            timeout=10.0,
        )
        if resp.status_code != 200 or "text/html" not in resp.headers.get("content-type", "").lower():
            return {"cms": "unknown", "email": "", "title": fallback_title, "excerpt": ""}

        raw_html = resp.text[:400_000]
        cms = _detect_cms(raw_html)
        clean_email = _extract_email(raw_html)

        soup = BeautifulSoup(raw_html, "lxml")
        title = soup.title.get_text(" ", strip=True)[:160] if soup.title else fallback_title
        for tag in soup(["script", "style", "noscript", "nav", "footer"]):
            tag.decompose()
        paras = [re.sub(r"\s+", " ", p.get_text(" ", strip=True)) for p in soup.find_all("p")]
        excerpt = " ".join([p for p in paras if len(p) >= 25])[:500]
        return {"cms": cms, "email": clean_email, "title": title or fallback_title, "excerpt": excerpt}
    except Exception:
        return {"cms": "unknown", "email": "", "title": fallback_title, "excerpt": ""}


def build_mock_prospects(keyword: str, mode: str, limit: int) -> BacklinkDiscoverResponse:
    slug = re.sub(r"[^a-z0-9]+", "-", keyword.lower()).strip("-")
    samples = [
        BacklinkProspect(
            source_url=f"https://industry-insights.org/write-for-us-{slug}",
            source_domain="industry-insights.org",
            discovery_type=mode,
            cms_fingerprint="wordpress",
            contact_email="editor@industry-insights.org",
            page_title=f"Write for Us - {keyword.title()} & Engineering Guides",
            page_excerpt=f"We welcome original technical articles and case studies covering {keyword}, benchmarks, and industry trends.",
            relevance_score=92,
        ),
        BacklinkProspect(
            source_url=f"https://global-b2b-directory.io/submit/{slug}",
            source_domain="global-b2b-directory.io",
            discovery_type=mode,
            cms_fingerprint="directory",
            contact_email="submissions@global-b2b-directory.io",
            page_title=f"Submit Your Resource - Top {keyword.title()} Directory",
            page_excerpt=f"Curated directory of verified tools, platforms, and suppliers in {keyword}. Free listing review within 48h.",
            relevance_score=85,
        ),
        BacklinkProspect(
            source_url=f"https://techbuilders-hub.com/resources/{slug}",
            source_domain="techbuilders-hub.com",
            discovery_type=mode,
            cms_fingerprint="contact_form",
            contact_email="hello@techbuilders-hub.com",
            page_title=f"Curated {keyword.title()} Resources & Guides",
            page_excerpt=f"Community-maintained resource page listing high-value guides and platforms for {keyword}.",
            relevance_score=81,
        ),
    ][:limit]
    return BacklinkDiscoverResponse(
        keyword=keyword,
        mode=mode,
        mock_mode=True,
        prospects=samples,
        cost_usd=0.0,
    )


async def discover_live_prospects(
    keyword: str,
    mode: str,
    location_code: int,
    language_code: str,
    limit: int,
) -> BacklinkDiscoverResponse:
    if not settings.dataforseo_login or not settings.dataforseo_password:
        raise ValueError("DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD must be set when MOCK_MODE=false")

    templates = DORK_TEMPLATES.get(mode, DORK_TEMPLATES["guest_post"])
    dork_query = templates[0].format(kw=keyword)

    payload = [
        {
            "keyword": dork_query,
            "location_code": location_code,
            "language_code": language_code,
            "device": "desktop",
            "os": "windows",
            "depth": min(20, max(10, limit * 2)),
        }
    ]

    async with httpx.AsyncClient(timeout=30.0) as client:
        resp = await client.post(
            DATAFORSEO_SERP_ENDPOINT,
            json=payload,
            auth=(settings.dataforseo_login, settings.dataforseo_password),
        )
        resp.raise_for_status()
        data = resp.json()

        tasks = data.get("tasks") or []
        if not tasks or tasks[0].get("status_code") != 20000:
            msg = tasks[0].get("status_message") if tasks else "Empty DataForSEO response"
            raise RuntimeError(f"DataForSEO error: {msg}")

        task = tasks[0]
        cost_usd = float(task.get("cost") or 0.0)
        result_list = task.get("result") or []
        items = result_list[0].get("items", []) if result_list else []

        candidates = []
        seen_domains = set()
        for item in items:
            if item.get("type") != "organic" or not item.get("url"):
                continue
            url_str = str(item["url"])
            dom = _extract_domain(url_str)
            if not dom or dom in seen_domains:
                continue
            if any(dom == ex or dom.endswith("." + ex) for ex in EXCLUDED_DOMAINS):
                continue
            seen_domains.add(dom)
            candidates.append(item)
            if len(candidates) >= limit:
                break

        fingerprints = await asyncio.gather(
            *[_fingerprint_url(client, c["url"], c.get("title") or "") for c in candidates]
        )

        prospects: List[BacklinkProspect] = []
        for item, fp in zip(candidates, fingerprints):
            dom = _extract_domain(item["url"])
            score = 65
            if fp["email"]:
                score += 15
            if fp["cms"] in ("wordpress", "directory", "contact_form"):
                score += 10
            if keyword.lower() in (fp["title"] + " " + fp["excerpt"]).lower():
                score += 10

            prospects.append(
                BacklinkProspect(
                    source_url=item["url"],
                    source_domain=dom,
                    discovery_type=mode,
                    cms_fingerprint=fp["cms"],
                    contact_email=fp["email"],
                    page_title=fp["title"] or item.get("title") or dom,
                    page_excerpt=fp["excerpt"] or item.get("description") or "",
                    relevance_score=min(100, score),
                )
            )

        return BacklinkDiscoverResponse(
            keyword=keyword,
            mode=mode,
            mock_mode=False,
            prospects=prospects,
            cost_usd=cost_usd,
        )


def audit_toxic_links(req: ToxicAuditRequest) -> ToxicAuditResponse:
    """Deterministic multi-signal toxicity scoring engine (0-100)."""
    domain_counts = {}
    for item in req.links:
        dom = _extract_domain(item.source_url)
        if dom:
            domain_counts[dom] = domain_counts.get(dom, 0) + 1

    results: List[ToxicAuditResult] = []
    toxic_count = 0
    suspicious_count = 0
    safe_count = 0

    for item in req.links:
        dom = _extract_domain(item.source_url)
        score = 0
        reasons: List[str] = []

        if not dom:
            score += 50
            reasons.append("Invalid or malformed source URL")
        else:
            if _is_ip_host(dom):
                score += 45
                reasons.append("Pure IP-address host (no domain)")

            tld = dom.rsplit(".", 1)[-1] if "." in dom else ""
            if tld in SPAM_TLDS:
                score += 30
                reasons.append(f"High-risk spam TLD (.{tld})")

            # Excessively deep/gibberish subdomains (e.g. a1b2.c3d4.spam.com)
            if dom.count(".") >= 3 or len(dom) > 55:
                score += 20
                reasons.append("Suspicious subdomain depth or length")

            if domain_counts.get(dom, 0) >= 15:
                score += 25
                reasons.append(f"Sitewide/burst link cluster ({domain_counts[dom]} links from same domain)")

        anchor = (item.anchor_text or "").strip()
        if anchor:
            for pat in SPAM_ANCHOR_PATTERNS:
                if re.search(pat, anchor, re.I):
                    score += 45
                    reasons.append(f"Blackhat/spam anchor pattern matched")
                    break

        score = min(100, score)
        if score >= 70:
            level = "toxic"
            toxic_count += 1
        elif score >= 40:
            level = "suspicious"
            suspicious_count += 1
        else:
            level = "safe"
            safe_count += 1

        results.append(
            ToxicAuditResult(
                source_url=item.source_url,
                source_domain=dom or item.source_url,
                target_url=item.target_url,
                anchor_text=anchor,
                risk_score=score,
                risk_level=level,
                risk_reasons=reasons,
            )
        )

    results.sort(key=lambda r: r.risk_score, reverse=True)
    return ToxicAuditResponse(
        total=len(results),
        toxic_count=toxic_count,
        suspicious_count=suspicious_count,
        safe_count=safe_count,
        results=results,
    )


async def verify_backlink_live(req: VerifyLinkRequest) -> VerifyLinkResponse:
    """Verify whether source_url is HTTP 200 and still contains a link to target_domain."""
    target_dom = _extract_domain(req.target_domain)
    try:
        async with httpx.AsyncClient(timeout=12.0) as client:
            resp = await client.get(
                req.source_url,
                headers={"User-Agent": settings.user_agent},
                follow_redirects=True,
            )
            if resp.status_code != 200:
                return VerifyLinkResponse(
                    source_url=req.source_url,
                    http_status=resp.status_code,
                    is_live=False,
                    rel_type="not_found",
                )

            soup = BeautifulSoup(resp.text[:500_000], "lxml")
            for a in soup.find_all("a", href=True):
                href = a["href"]
                if target_dom and target_dom in href.lower():
                    rel_raw = a.get("rel") or []
                    rel_str = " ".join(rel_raw).lower() if isinstance(rel_raw, list) else str(rel_raw).lower()
                    if "ugc" in rel_str:
                        rel_type = "ugc"
                    elif "nofollow" in rel_str or "sponsored" in rel_str:
                        rel_type = "nofollow"
                    else:
                        rel_type = "dofollow"
                    return VerifyLinkResponse(
                        source_url=req.source_url,
                        http_status=200,
                        is_live=True,
                        rel_type=rel_type,
                        found_href=href,
                    )

            return VerifyLinkResponse(
                source_url=req.source_url,
                http_status=200,
                is_live=False,
                rel_type="not_found",
            )
    except Exception:
        return VerifyLinkResponse(
            source_url=req.source_url,
            http_status=0,
            is_live=False,
            rel_type="unknown",
        )


async def _check_outbound_link(client: httpx.AsyncClient, url: str, anchor: str) -> Optional[BrokenLinkItem]:
    try:
        resp = await client.head(
            url,
            headers={"User-Agent": settings.user_agent},
            follow_redirects=True,
            timeout=7.0,
        )
        if resp.status_code in (405, 403):
            resp = await client.get(
                url,
                headers={"User-Agent": settings.user_agent},
                follow_redirects=True,
                timeout=7.0,
            )
        if resp.status_code in (404, 410) or resp.status_code >= 500:
            return BrokenLinkItem(
                broken_url=url,
                anchor_text=anchor,
                http_status=resp.status_code,
                reason=f"HTTP {resp.status_code}",
            )
        return None
    except httpx.ConnectError:
        return BrokenLinkItem(broken_url=url, anchor_text=anchor, http_status=0, reason="DNS/Connection dead")
    except Exception:
        return None


async def scan_broken_outbound_links(req: BrokenScanRequest) -> BrokenScanResponse:
    """Scan a resource/blog page for dead outbound links (Broken Link Hijacking)."""
    use_mock = settings.mock_mode if req.mock is None else req.mock
    if use_mock:
        return BrokenScanResponse(
            page_url=req.page_url,
            checked_count=12,
            broken_count=2,
            broken_links=[
                BrokenLinkItem(
                    broken_url="https://old-dead-guide.example/steel-cost-2021",
                    anchor_text="steel building cost breakdown",
                    http_status=404,
                    reason="HTTP 404",
                ),
                BrokenLinkItem(
                    broken_url="https://expired-tool.example/ai-tracker",
                    anchor_text="ai search citation tracker",
                    http_status=0,
                    reason="DNS/Connection dead",
                ),
            ],
        )

    page_dom = _extract_domain(req.page_url)
    async with httpx.AsyncClient(timeout=12.0) as client:
        resp = await client.get(
            req.page_url,
            headers={"User-Agent": settings.user_agent},
            follow_redirects=True,
        )
        resp.raise_for_status()
        soup = BeautifulSoup(resp.text[:500_000], "lxml")

        outbound = []
        seen = set()
        for a in soup.find_all("a", href=True):
            href = a["href"].strip()
            if not href.startswith(("http://", "https://")):
                continue
            dom = _extract_domain(href)
            if not dom or dom == page_dom or href in seen:
                continue
            if any(dom == ex or dom.endswith("." + ex) for ex in EXCLUDED_DOMAINS):
                continue
            seen.add(href)
            anchor = re.sub(r"\s+", " ", a.get_text(" ", strip=True))[:120]
            outbound.append((href, anchor))
            if len(outbound) >= req.max_links:
                break

        sem = asyncio.Semaphore(8)

        async def _guarded(u, anc):
            async with sem:
                return await _check_outbound_link(client, u, anc)

        checked = await asyncio.gather(*[_guarded(u, anc) for u, anc in outbound])
        broken = [item for item in checked if item is not None]

        return BrokenScanResponse(
            page_url=req.page_url,
            checked_count=len(outbound),
            broken_count=len(broken),
            broken_links=broken,
        )


# --- Competitor Backlink Spy ---
class CompetitorSpyRequest(BaseModel):
    competitor_domain: str = Field(..., min_length=3, max_length=200)
    language_code: str = Field(default="en")
    limit: int = Field(default=12, ge=1, le=30)
    mock: Optional[bool] = None


class CompetitorSpyResponse(BaseModel):
    competitor_domain: str
    source: str  # dataforseo_backlinks | dataforseo_serp_mentions | mock
    cost_usd: float = 0.0
    prospects: List[BacklinkProspect] = Field(default_factory=list)


def _classify_competitor_ref(url: str, title: str, snippet: str) -> str:
    blob = f"{url} {title} {snippet}".lower()
    if any(k in blob for k in ("directory", "submit", "listing", "alternatives", "alternativeto", "capterra", "g2.com", "thomasnet", "toolify", "saashub")):
        return "competitor_directory"
    if any(k in blob for k in ("resources", "useful-links", "bookmarks", "awesome-", "curated", "top-10", "best-")):
        return "competitor_resource"
    if any(k in blob for k in ("forum", "reddit", "quora", "community", "discuss", "board", "thread")):
        return "competitor_community"
    if any(k in blob for k in ("write-for-us", "guest", "contributor", "blog", "article", "news", "review")):
        return "competitor_editorial"
    return "competitor_mention"


async def spy_competitor_backlinks(req: CompetitorSpyRequest) -> CompetitorSpyResponse:
    """Spy on a competitor's referring pages via DataForSEO Backlinks API with automatic SERP mention fallback."""
    comp_dom = _extract_domain(req.competitor_domain)
    if not comp_dom:
        raise ValueError("Invalid competitor_domain")

    use_mock = settings.mock_mode if req.mock is None else req.mock
    if use_mock:
        return CompetitorSpyResponse(
            competitor_domain=comp_dom,
            source="mock",
            cost_usd=0.0,
            prospects=[
                BacklinkProspect(
                    source_url=f"https://industry-directory.example/list/{comp_dom.split('.')[0]}",
                    source_domain="industry-directory.example",
                    page_title=f"Top Alternatives & Suppliers like {comp_dom}",
                    page_excerpt=f"Curated directory listing featuring {comp_dom} and similar providers.",
                    discovery_type="competitor_directory",
                    cms_fingerprint="WordPress",
                    contact_email="editor@industry-directory.example",
                    relevance_score=88,
                ),
                BacklinkProspect(
                    source_url="https://trade-resources.example/useful-links",
                    source_domain="trade-resources.example",
                    page_title="2026 Industry Resource Guide",
                    page_excerpt=f"Recommended tools and partners including {comp_dom}.",
                    discovery_type="competitor_resource",
                    cms_fingerprint="Custom/HTML",
                    contact_email="info@trade-resources.example",
                    relevance_score=82,
                ),
            ],
        )

    if not settings.dataforseo_login or not settings.dataforseo_password:
        raise ValueError("DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD are required for competitor spy")

    auth = (settings.dataforseo_login, settings.dataforseo_password)
    raw_items = []
    source_used = "dataforseo_backlinks"
    total_cost = 0.0

    async with httpx.AsyncClient(timeout=28.0) as client:
        # Tier 1: Try DataForSEO Backlinks Live API (if enabled on user's DataForSEO account)
        try:
            bl_resp = await client.post(
                f"{settings.dataforseo_base_url}/backlinks/backlinks/live",
                auth=auth,
                json=[
                    {
                        "target": comp_dom,
                        "mode": "as_is",
                        "limit": req.limit * 2,
                        "include_subdomains": True,
                        "backlinks_status_type": "live",
                        "order_by": ["domain_from_rank,desc"],
                    }
                ],
            )
            if bl_resp.status_code == 200:
                bl_data = bl_resp.json()
                total_cost += float(bl_data.get("cost") or 0.0)
                task = (bl_data.get("tasks") or [{}])[0]
                if task.get("status_code") == 20000:
                    items = ((task.get("result") or [{}])[0]).get("items") or []
                    for it in items:
                        u = it.get("url_from") or ""
                        dom = _extract_domain(u)
                        if not dom or dom == comp_dom or any(dom == ex or dom.endswith("." + ex) for ex in EXCLUDED_DOMAINS):
                            continue
                        raw_items.append(
                            {
                                "url": u,
                                "domain": dom,
                                "title": it.get("page_from_title") or dom,
                                "snippet": f"DR/Rank: {it.get('domain_from_rank', 0)} | Anchor: {it.get('anchor') or '(none)'} | {'Dofollow' if it.get('dofollow') else 'Nofollow'}",
                                "rank_hint": int(it.get("domain_from_rank") or 60),
                            }
                        )
        except Exception:
            pass

        # Tier 2: Automatic fallback to DataForSEO SERP citation/mention search (works on every DataForSEO account)
        if not raw_items:
            source_used = "dataforseo_serp_mentions"
            brand_stem = comp_dom.split(".")[0]
            queries = [
                f'"{comp_dom}" -site:{comp_dom}',
                f'"{brand_stem}" (alternatives OR directory OR review OR resources) -site:{comp_dom}',
            ]
            seen_doms = set()
            for q in queries:
                if len(raw_items) >= req.limit:
                    break
                serp_resp = await client.post(
                    f"{settings.dataforseo_base_url}/serp/google/organic/live/advanced",
                    auth=auth,
                    json=[
                        {
                            "keyword": q,
                            "location_code": settings.dataforseo_location_code,
                            "language_code": req.language_code or "en",
                            "depth": 20,
                        }
                    ],
                )
                if serp_resp.status_code != 200:
                    continue
                serp_data = serp_resp.json()
                total_cost += float(serp_data.get("cost") or 0.0)
                task = (serp_data.get("tasks") or [{}])[0]
                items = ((task.get("result") or [{}])[0]).get("items") or []
                for it in items:
                    if it.get("type") != "organic":
                        continue
                    u = it.get("url") or ""
                    dom = _extract_domain(u)
                    if not dom or dom == comp_dom or dom in seen_doms:
                        continue
                    if any(dom == ex or dom.endswith("." + ex) for ex in EXCLUDED_DOMAINS):
                        continue
                    seen_doms.add(dom)
                    raw_items.append(
                        {
                            "url": u,
                            "domain": dom,
                            "title": it.get("title") or dom,
                            "snippet": it.get("description") or "",
                            "rank_hint": 72,
                        }
                    )
                    if len(raw_items) >= req.limit:
                        break

        # Deduplicate by domain and enrich top pages concurrently
        deduped = []
        seen = set()
        for r in raw_items:
            if r["domain"] in seen:
                continue
            seen.add(r["domain"])
            deduped.append(r)
            if len(deduped) >= req.limit:
                break

        sem = asyncio.Semaphore(5)

        async def _enrich_one(r):
            async with sem:
                cms, email = "Unknown", ""
                try:
                    page_resp = await client.get(
                        r["url"],
                        headers={"User-Agent": settings.user_agent},
                        follow_redirects=True,
                        timeout=7.0,
                    )
                    if page_resp.status_code == 200:
                        html = page_resp.text[:250_000]
                        cms = _detect_cms(html)
                        email = _extract_email(html)
                except Exception:
                    pass

                cat = _classify_competitor_ref(r["url"], r["title"], r["snippet"])
                score = min(99, max(50, int(r["rank_hint"]) + (10 if email else 0)))
                return BacklinkProspect(
                    source_url=r["url"],
                    source_domain=r["domain"],
                    page_title=r["title"][:200],
                    page_excerpt=r["snippet"][:300],
                    discovery_type=cat,
                    cms_fingerprint=cms,
                    contact_email=email,
                    relevance_score=score,
                )

        prospects = await asyncio.gather(*[_enrich_one(r) for r in deduped])

    return CompetitorSpyResponse(
        competitor_domain=comp_dom,
        source=source_used,
        cost_usd=round(total_cost, 5),
        prospects=list(prospects),
    )


# --- Auto Broken-Link Hunt (Keyword -> Resource Pages -> Dead Outbound Links + Contact Emails) ---
class AutoBrokenHuntRequest(BaseModel):
    keyword: str = Field(..., min_length=2, max_length=200)
    language_code: str = Field(default="en")
    max_pages: int = Field(default=3, ge=1, le=6)
    max_links_per_page: int = Field(default=25, ge=5, le=45)
    mock: Optional[bool] = None


class AutoBrokenHit(BaseModel):
    source_page: str
    source_domain: str
    contact_email: str = ""
    broken_url: str
    anchor_text: str = ""
    http_status: int = 0
    reason: str = ""


class AutoBrokenHuntResponse(BaseModel):
    keyword: str
    pages_scanned: int = 0
    total_links_checked: int = 0
    hits: List[AutoBrokenHit] = Field(default_factory=list)


async def auto_hunt_broken_links(req: AutoBrokenHuntRequest) -> AutoBrokenHuntResponse:
    """One-click Broken Link Hijacking: discover resource pages for keyword, scan outbound dead links, and grab owner email."""
    use_mock = settings.mock_mode if req.mock is None else req.mock
    if use_mock:
        return AutoBrokenHuntResponse(
            keyword=req.keyword,
            pages_scanned=2,
            total_links_checked=34,
            hits=[
                AutoBrokenHit(
                    source_page="https://industry-hub.example/resources",
                    source_domain="industry-hub.example",
                    contact_email="editor@industry-hub.example",
                    broken_url="https://defunct-site.example/old-guide",
                    anchor_text=f"{req.keyword} complete guide",
                    http_status=404,
                    reason="HTTP 404",
                ),
            ],
        )

    disc = await discover_live_prospects(
        keyword=req.keyword,
        mode="resource_page",
        location_code=settings.dataforseo_location_code,
        language_code=req.language_code or "en",
        limit=req.max_pages,
    )

    hits: List[AutoBrokenHit] = []
    total_checked = 0
    pages_scanned = 0

    for p in disc.prospects[: req.max_pages]:
        try:
            scan = await scan_broken_outbound_links(
                BrokenScanRequest(
                    page_url=p.source_url,
                    max_links=req.max_links_per_page,
                    mock=False,
                )
            )
            pages_scanned += 1
            total_checked += scan.checked_count
            for b in scan.broken_links:
                hits.append(
                    AutoBrokenHit(
                        source_page=p.source_url,
                        source_domain=p.source_domain,
                        contact_email=p.contact_email or "",
                        broken_url=b.broken_url,
                        anchor_text=b.anchor_text,
                        http_status=b.http_status,
                        reason=b.reason,
                    )
                )
        except Exception:
            continue

    return AutoBrokenHuntResponse(
        keyword=req.keyword,
        pages_scanned=pages_scanned,
        total_links_checked=total_checked,
        hits=hits,
    )

