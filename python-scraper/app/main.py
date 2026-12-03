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
from .backlinks import (
    BacklinkDiscoverRequest,
    BacklinkDiscoverResponse,
    ToxicAuditRequest,
    ToxicAuditResponse,
    VerifyLinkRequest,
    VerifyLinkResponse,
    BrokenScanRequest,
    BrokenScanResponse,
    CompetitorSpyRequest,
    CompetitorSpyResponse,
    AutoBrokenHuntRequest,
    AutoBrokenHuntResponse,
    build_mock_prospects,
    discover_live_prospects,
    audit_toxic_links,
    verify_backlink_live,
    scan_broken_outbound_links,
    spy_competitor_backlinks,
    auto_hunt_broken_links,
)
from .autonomous import (
    SiloMatchRequest,
    SiloMatchResponse,
    CommunityRadarRequest,
    CommunityRadarResponse,
    compute_silo_matches,
    scan_community_radar,
)

app = FastAPI(title="SEO Auto Python Scraper", version="2.1.0")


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


@app.post("/backlinks/discover", response_model=BacklinkDiscoverResponse)
async def backlinks_discover(req: BacklinkDiscoverRequest):
    use_mock = settings.mock_mode if req.mock is None else req.mock
    location_code = req.location_code or settings.dataforseo_location_code
    language_code = req.language_code or settings.dataforseo_language_code

    if use_mock:
        return build_mock_prospects(req.keyword, req.mode, req.limit)

    try:
        return await discover_live_prospects(
            keyword=req.keyword,
            mode=req.mode,
            location_code=location_code,
            language_code=language_code,
            limit=req.limit,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Backlink discovery failed: {type(exc).__name__}: {exc}")


@app.post("/backlinks/audit", response_model=ToxicAuditResponse)
async def backlinks_audit(req: ToxicAuditRequest):
    return audit_toxic_links(req)


@app.post("/backlinks/verify", response_model=VerifyLinkResponse)
async def backlinks_verify(req: VerifyLinkRequest):
    return await verify_backlink_live(req)


@app.post("/backlinks/broken-links", response_model=BrokenScanResponse)
async def backlinks_broken_links(req: BrokenScanRequest):
    try:
        return await scan_broken_outbound_links(req)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Broken link scan failed: {type(exc).__name__}: {exc}")


@app.post("/backlinks/competitor-spy", response_model=CompetitorSpyResponse)
async def backlinks_competitor_spy(req: CompetitorSpyRequest):
    try:
        return await spy_competitor_backlinks(req)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Competitor spy failed: {type(exc).__name__}: {exc}")


@app.post("/backlinks/auto-broken-hunt", response_model=AutoBrokenHuntResponse)
async def backlinks_auto_broken_hunt(req: AutoBrokenHuntRequest):
    try:
        return await auto_hunt_broken_links(req)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Auto broken-link hunt failed: {type(exc).__name__}: {exc}")


@app.post("/autonomous/silo-match", response_model=SiloMatchResponse)
async def autonomous_silo_match(req: SiloMatchRequest):
    return compute_silo_matches(req)


@app.post("/autonomous/community-radar", response_model=CommunityRadarResponse)
async def autonomous_community_radar(req: CommunityRadarRequest):
    try:
        return await scan_community_radar(req)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Community radar failed: {type(exc).__name__}: {exc}")


