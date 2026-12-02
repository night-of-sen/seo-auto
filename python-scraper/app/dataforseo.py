import asyncio
from typing import List
import httpx

from .config import settings
from .models import CompetitorOutline, ScrapeResponse
from .extractor import fetch_competitor_outline

DATAFORSEO_SERP_ENDPOINT = (
    "https://api.dataforseo.com/v3/serp/google/organic/live/advanced"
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

        top_organic = organic_items[:max_competitors]

        # Concurrently fetch top competitor HTML outlines (bounded by max_competitors)
        outline_tasks = [
            fetch_competitor_outline(client, item["url"]) for item in top_organic
        ]
        outlines = await asyncio.gather(*outline_tasks)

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
