from fastapi import FastAPI, HTTPException

from .config import settings
from .models import (
    ScrapeRequest,
    ScrapeResponse,
    DiscoverRequest,
    DiscoverResponse,
    SiteAnalyzeRequest,
    SiteAnalyzeResponse,
)
from .dataforseo import (
    build_mock_serp,
    fetch_live_serp,
    build_mock_discover,
    fetch_live_discover,
)
from .analyzer import build_mock_site_analysis, analyze_live_site

app = FastAPI(title="SEO Auto Python Scraper", version="1.1.0")


@app.get("/health")
async def health():
    return {
        "status": "ok",
        "service": "python-scraper",
        "mock_mode": settings.mock_mode,
    }


@app.post("/scrape", response_model=ScrapeResponse)
async def scrape_keyword(req: ScrapeRequest):
    use_mock = settings.mock_mode if req.mock is None else req.mock
    location_code = req.location_code or settings.dataforseo_location_code
    language_code = req.language_code or settings.dataforseo_language_code
    max_competitors = req.max_competitors or settings.scraper_max_competitors

    if use_mock:
        return build_mock_serp(
            keyword=req.keyword,
            location_code=location_code,
            language_code=language_code,
            max_competitors=max_competitors,
        )

    try:
        return await fetch_live_serp(
            keyword=req.keyword,
            location_code=location_code,
            language_code=language_code,
            max_competitors=max_competitors,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"SERP scrape failed: {exc}")


@app.post("/discover", response_model=DiscoverResponse)
async def discover_keywords(req: DiscoverRequest):
    use_mock = settings.mock_mode if req.mock is None else req.mock
    location_code = req.location_code or settings.dataforseo_location_code
    language_code = req.language_code or settings.dataforseo_language_code

    if use_mock:
        return build_mock_discover(
            seed_keyword=req.seed_keyword,
            limit=req.limit,
            max_difficulty=req.max_difficulty,
            min_search_volume=req.min_search_volume,
        )

    try:
        return await fetch_live_discover(
            seed_keyword=req.seed_keyword,
            location_code=location_code,
            language_code=language_code,
            limit=req.limit,
            max_difficulty=req.max_difficulty,
            min_search_volume=req.min_search_volume,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Keyword discovery failed: {type(exc).__name__}: {exc}")


@app.post("/analyze-site", response_model=SiteAnalyzeResponse)
async def analyze_site(req: SiteAnalyzeRequest):
    use_mock = settings.mock_mode if req.mock is None else req.mock
    if use_mock:
        return build_mock_site_analysis(req.domain)

    try:
        return await analyze_live_site(req.domain, max_sitemap_urls=req.max_sitemap_urls)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Site analysis failed: {type(exc).__name__}: {exc}")
