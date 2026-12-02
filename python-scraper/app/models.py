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
