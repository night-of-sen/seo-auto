import asyncio
from typing import List
import httpx

from .config import settings
from .models import CompetitorOutline, ScrapeResponse, DiscoverResponse, KeywordIdea
from .extractor import fetch_competitor_outline

DATAFORSEO_SERP_ENDPOINT = (
    "https://api.dataforseo.com/v3/serp/google/organic/live/advanced"
)
DATAFORSEO_DISCOVER_ENDPOINT = (
    "https://api.dataforseo.com/v3/dataforseo_labs/google/keyword_suggestions/live"
)


def build_mock_serp(keyword: str, location_code: int, language_code: str, max_competitors: int) -> ScrapeResponse:
    """Deterministic zero-cost SERP mock for local and staging pipeline verification."""
    slug = keyword.lower().replace(" ", "-")
    competitors: List[CompetitorOutline] = [
        CompetitorOutline(
            rank=1,
            url=f"https://example-leader.com/guides/{slug}",
            title=f"{keyword.title()}: Complete Technical & Buyer Guide (2026)",
            description=f"Learn specifications, cost breakdown, and real-world comparisons for {keyword}.",
            h1=f"Complete Guide to {keyword.title()}",
            h2=[
                f"What Is {keyword.title()} and Why It Matters",
                "Key Technical Specifications & Industry Standards",
                "Cost Breakdown & ROI Comparison",
                "How to Choose the Right Vendor or Solution",
                "Common Mistakes to Avoid",
            ],
            h3=[
                "Material & Performance Benchmarks",
                "Installation & Maintenance Timeline",
                "Compliance & Warranty Checklist",
            ],
            word_count=1850,
            excerpt=f"An authoritative overview covering core specifications, pricing drivers, and implementation best practices for {keyword}.",
            fetch_ok=True,
        ),
        CompetitorOutline(
            rank=2,
            url=f"https://industry-benchmark.io/blog/{slug}-pricing",
            title=f"{keyword.title()} Pricing, Specs & Top Alternatives",
            description=f"Side-by-side analysis of {keyword} options, costs, and deployment timelines.",
            h1=f"{keyword.title()} Pricing & Specs Breakdown",
            h2=[
                "Upfront Cost vs. Total Cost of Ownership",
                "Comparison Table: Standard vs. Custom Options",
                "Real-World Case Studies & Metrics",
                "Frequently Asked Questions",
            ],
            h3=["Hidden Fees to Watch For", "Lead Times by Region"],
            word_count=1420,
            excerpt=f"Comparing total cost of ownership, technical tolerances, and real-world ROI metrics for {keyword}.",
            fetch_ok=True,
        ),
        CompetitorOutline(
            rank=3,
            url=f"https://pro-handbook.org/{slug}-checklist",
            title=f"How to Evaluate {keyword.title()} Step-by-Step",
            description=f"Engineering and procurement checklist for evaluating {keyword}.",
            h1=f"Step-by-Step Evaluation Checklist for {keyword.title()}",
            h2=[
                "Pre-Purchase Assessment Criteria",
                "Performance & Durability Testing",
                "Implementation Roadmap",
            ],
            h3=["Quality Assurance Metrics"],
            word_count=1180,
            excerpt=f"Use this practical evaluation checklist to compare vendors, verify certifications, and streamline procurement for {keyword}.",
            fetch_ok=True,
        ),
    ][:max_competitors]

    return ScrapeResponse(
        keyword=keyword,
        mock_mode=True,
        location_code=location_code,
        language_code=language_code,
        people_also_ask=[
            f"How much does {keyword} typically cost?",
            f"What are the main advantages of {keyword}?",
            f"How long does it take to deploy or implement {keyword}?",
            f"What standards or certifications should I look for in {keyword}?",
        ],
        related_searches=[
            f"{keyword} cost",
            f"best {keyword} suppliers",
            f"{keyword} specifications",
            f"{keyword} vs traditional alternatives",
        ],
        competitors=competitors,
        cost_usd=0.0,
    )


async def fetch_live_serp(
    keyword: str,
    location_code: int,
    language_code: str,
    max_competitors: int,
) -> ScrapeResponse:
    """Query DataForSEO live organic SERP API and enrich top competitors with lightweight HTML parsing."""
    if not settings.dataforseo_login or not settings.dataforseo_password:
        raise ValueError(
            "DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD must be set when MOCK_MODE=false"
        )

    payload = [
        {
            "keyword": keyword,
            "location_code": location_code,
            "language_code": language_code,
            "device": "desktop",
            "os": "windows",
            "depth": 10,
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

        organic_items = []
        paa_questions: List[str] = []
        related_searches: List[str] = []

        for item in items:
            item_type = item.get("type")
            if item_type == "organic" and item.get("url"):
                organic_items.append(item)
            elif item_type == "people_also_ask":
                for sub in item.get("items") or []:
                    q = sub.get("title")
                    if q and q not in paa_questions:
                        paa_questions.append(q)
            elif item_type == "related_searches":
                for rel in item.get("items") or []:
                    if isinstance(rel, str) and rel not in related_searches:
                        related_searches.append(rel)

        top_organic = organic_items[:max_competitors] if max_competitors > 0 else []

        # Concurrently fetch top competitor HTML outlines (bounded by max_competitors)
        outlines = (
            await asyncio.gather(*[fetch_competitor_outline(client, item["url"]) for item in top_organic])
            if top_organic
            else []
        )

        competitors: List[CompetitorOutline] = []
        for idx, (item, outline) in enumerate(zip(top_organic, outlines), start=1):
            competitors.append(
                CompetitorOutline(
                    rank=item.get("rank_group") or idx,
                    url=item["url"],
                    title=item.get("title") or "",
                    description=item.get("description") or "",
                    h1=outline["h1"],
                    h2=outline["h2"],
                    h3=outline["h3"],
                    word_count=outline["word_count"],
                    excerpt=outline["excerpt"],
                    fetch_ok=outline["fetch_ok"],
                )
            )

        return ScrapeResponse(
            keyword=keyword,
            mock_mode=False,
            location_code=location_code,
            language_code=language_code,
            people_also_ask=paa_questions[:8],
            related_searches=related_searches[:8],
            competitors=competitors,
            cost_usd=cost_usd,
        )


def build_mock_discover(
    seed_keyword: str,
    limit: int,
    max_difficulty: int,
    min_search_volume: int,
) -> DiscoverResponse:
    """Deterministic zero-cost long-tail keyword discovery mock."""
    templates = [
        (f"{seed_keyword} cost per square meter", 480, 22, 3.4, "commercial"),
        (f"best {seed_keyword} manufacturers", 390, 28, 4.1, "commercial"),
        (f"{seed_keyword} design specifications", 320, 18, 2.2, "informational"),
        (f"{seed_keyword} installation timeline", 260, 15, 1.9, "informational"),
        (f"custom {seed_keyword} vs traditional", 210, 24, 2.8, "commercial"),
        (f"{seed_keyword} maintenance checklist", 170, 14, 1.5, "informational"),
        (f"how to choose {seed_keyword} supplier", 140, 19, 3.1, "commercial"),
        (f"{seed_keyword} compliance standards", 110, 16, 1.8, "informational"),
    ]
    ideas = [
        KeywordIdea(
            keyword=kw,
            search_volume=vol,
            keyword_difficulty=kd,
            cpc=cpc,
            intent=intent,
        )
        for kw, vol, kd, cpc, intent in templates
        if kd <= max_difficulty and vol >= min_search_volume
    ][:limit]

    return DiscoverResponse(
        seed_keyword=seed_keyword,
        mock_mode=True,
        ideas=ideas,
        cost_usd=0.0,
    )


async def _fetch_google_suggest(seed_keyword: str, language_code: str, limit: int) -> List[str]:
    """Ultra-fast (~200ms) free Google Autocomplete fallback for real long-tail queries."""
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.get(
                "https://suggestqueries.google.com/complete/search",
                params={"client": "firefox", "hl": language_code or "en", "q": seed_keyword},
                headers={"User-Agent": settings.user_agent},
            )
            resp.raise_for_status()
            data = resp.json()
            suggestions = data[1] if isinstance(data, list) and len(data) > 1 and isinstance(data[1], list) else []
            return [s.strip() for s in suggestions if isinstance(s, str) and s.strip().lower() != seed_keyword.strip().lower()][:limit]
    except Exception:
        return []


async def fetch_live_discover(
    seed_keyword: str,
    location_code: int,
    language_code: str,
    limit: int,
    max_difficulty: int,
    min_search_volume: int,
) -> DiscoverResponse:
    """3-tier resilient keyword discovery: DataForSEO Labs -> DataForSEO SERP -> Google Suggest."""
    if not settings.dataforseo_login or not settings.dataforseo_password:
        raise ValueError(
            "DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD must be set when MOCK_MODE=false"
        )

    payload = [
        {
            "keyword": seed_keyword,
            "location_code": location_code,
            "language_code": language_code,
            "include_serp_info": False,
            "limit": min(100, max(30, limit * 4)),
        }
    ]

    ideas: List[KeywordIdea] = []
    seen: set[str] = set()
    total_cost = 0.0

    def _add_idea(idea: KeywordIdea):
        norm = idea.keyword.strip().lower()
        if norm and norm not in seen and len(ideas) < limit:
            seen.add(norm)
            ideas.append(idea)

    # Tier 1: DataForSEO Labs keyword_suggestions (fast 15s timeout)
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.post(
                DATAFORSEO_DISCOVER_ENDPOINT,
                json=payload,
                auth=(settings.dataforseo_login, settings.dataforseo_password),
            )
            resp.raise_for_status()
            data = resp.json()

            tasks = data.get("tasks") or []
            if tasks and tasks[0].get("status_code") == 20000:
                task = tasks[0]
                total_cost += float(task.get("cost") or 0.0)
                result_list = task.get("result") or []
                items = result_list[0].get("items", []) if result_list else []

                for item in items:
                    kw = item.get("keyword")
                    if not kw:
                        continue
                    kw_info = item.get("keyword_info") or {}
                    kw_props = item.get("keyword_properties") or {}
                    intent_info = item.get("search_intent_info") or {}

                    vol = int(kw_info.get("search_volume") or 0)
                    kd_raw = kw_props.get("keyword_difficulty")
                    kd = int(kd_raw) if kd_raw is not None else 0

                    if vol < min_search_volume or kd > max_difficulty:
                        continue

                    _add_idea(
                        KeywordIdea(
                            keyword=kw,
                            search_volume=vol,
                            keyword_difficulty=kd,
                            cpc=float(kw_info.get("cpc") or 0.0),
                            intent=str(intent_info.get("main_intent") or "informational"),
                        )
                    )
                    if len(ideas) >= limit:
                        break
    except Exception:
        pass

    # Tier 2: Top up from DataForSEO SERP related_searches + PAA if fewer than limit
    if len(ideas) < limit:
        try:
            serp = await fetch_live_serp(
                keyword=seed_keyword,
                location_code=location_code,
                language_code=language_code,
                max_competitors=0,
            )
            total_cost += serp.cost_usd
            for kw in serp.related_searches + serp.people_also_ask:
                _add_idea(KeywordIdea(keyword=kw, intent="informational"))
                if len(ideas) >= limit:
                    break
        except Exception:
            pass

    # Tier 3: Top up from free Google Suggest (base seed + modifier queries) until reaching limit
    if len(ideas) < limit:
        suggest_queries = [
            seed_keyword,
            f"best {seed_keyword}",
            f"how to {seed_keyword}",
            f"{seed_keyword} tools",
        ]
        for q in suggest_queries:
            if len(ideas) >= limit:
                break
            suggest_kws = await _fetch_google_suggest(q, language_code, limit)
            for kw in suggest_kws:
                _add_idea(KeywordIdea(keyword=kw, intent="informational"))
                if len(ideas) >= limit:
                    break

    return DiscoverResponse(
        seed_keyword=seed_keyword,
        mock_mode=False,
        ideas=ideas[:limit],
        cost_usd=total_cost,
    )
