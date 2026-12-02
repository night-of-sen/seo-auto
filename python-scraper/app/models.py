from typing import List, Optional
from pydantic import BaseModel, Field


class ScrapeRequest(BaseModel):
    keyword: str = Field(..., min_length=2, max_length=200)
    location_code: Optional[int] = None
    language_code: Optional[str] = None
    max_competitors: Optional[int] = Field(default=None, ge=1, le=10)
    mock: Optional[bool] = None


class CompetitorOutline(BaseModel):
    rank: int
    url: str
    title: str
    description: str = ""
    h1: str = ""
    h2: List[str] = Field(default_factory=list)
    h3: List[str] = Field(default_factory=list)
    word_count: int = 0
    excerpt: str = ""
    fetch_ok: bool = True


class ScrapeResponse(BaseModel):
    keyword: str
    mock_mode: bool
    location_code: int
    language_code: str
    people_also_ask: List[str] = Field(default_factory=list)
    related_searches: List[str] = Field(default_factory=list)
    competitors: List[CompetitorOutline] = Field(default_factory=list)
    cost_usd: float = 0.0


class DiscoverRequest(BaseModel):
    seed_keyword: str = Field(..., min_length=2, max_length=150)
    location_code: Optional[int] = None
    language_code: Optional[str] = None
    limit: int = Field(default=15, ge=1, le=50)
    max_difficulty: int = Field(default=45, ge=0, le=100)
    min_search_volume: int = Field(default=50, ge=0)
    mock: Optional[bool] = None


class KeywordIdea(BaseModel):
    keyword: str
    search_volume: int = 0
    keyword_difficulty: int = 0
    cpc: float = 0.0
    intent: str = "informational"


class DiscoverResponse(BaseModel):
    seed_keyword: str
    mock_mode: bool
    ideas: List[KeywordIdea] = Field(default_factory=list)
    cost_usd: float = 0.0


class SiteAnalyzeRequest(BaseModel):
    domain: str = Field(..., min_length=4, max_length=255)
    max_sitemap_urls: int = Field(default=30, ge=1, le=100)
    mock: Optional[bool] = None


class SiteAnalyzeResponse(BaseModel):
    domain: str
    mock_mode: bool
    title: str = ""
    description: str = ""
    language: str = "en"
    is_wordpress: bool = False
    h1: str = ""
    h2: List[str] = Field(default_factory=list)
    nav_items: List[str] = Field(default_factory=list)
    excerpt: str = ""
    existing_urls: List[str] = Field(default_factory=list)
