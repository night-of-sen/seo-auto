import math
import re
from collections import Counter
from typing import List, Optional

import httpx
from pydantic import BaseModel, Field

from .config import settings

STOP_WORDS = {
    "the", "and", "for", "with", "that", "this", "from", "your", "are", "was", "were",
    "have", "has", "had", "not", "but", "what", "when", "where", "which", "how", "why",
    "can", "will", "about", "into", "more", "than", "also", "best", "top", "guide", "2025", "2026",
}


def _tokenize(text: str) -> List[str]:
    tokens = re.findall(r"[a-z0-9]{2,}", (text or "").lower())
    return [t for t in tokens if t not in STOP_WORDS]


# --- 1. Pure-Python TF-IDF Auto-Silo Matcher (Zero ML RAM overhead) ---
class SiloCandidate(BaseModel):
    id: int
    title: str
    keyword: str = ""
    url: str = ""


class SiloMatchRequest(BaseModel):
    new_title: str
    new_keyword: str = ""
    new_excerpt: str = ""
    candidates: List[SiloCandidate] = Field(default_factory=list)
    top_k: int = Field(default=3, ge=1, le=10)


class SiloMatchItem(BaseModel):
    id: int
    title: str
    url: str
    score: float
    suggested_anchor: str


class SiloMatchResponse(BaseModel):
    matches: List[SiloMatchItem] = Field(default_factory=list)


def compute_silo_matches(req: SiloMatchRequest) -> SiloMatchResponse:
    if not req.candidates:
        return SiloMatchResponse(matches=[])

    docs = []
    query_tokens = _tokenize(f"{req.new_title} {req.new_keyword} {req.new_excerpt}")
    if not query_tokens:
        return SiloMatchResponse(matches=[])

    docs.append(Counter(query_tokens))
    for c in req.candidates:
        docs.append(Counter(_tokenize(f"{c.title} {c.keyword}")))

    total_docs = len(docs)
    df: Counter = Counter()
    for d in docs:
        for term in d.keys():
            df[term] += 1

    def _tfidf_vec(counts: Counter) -> dict:
        return {
            t: (cnt * (math.log((total_docs + 1) / (df[t] + 1)) + 1.0))
            for t, cnt in counts.items()
        }

    def _cosine(v1: dict, v2: dict) -> float:
        dot = sum(val * v2.get(k, 0.0) for k, val in v1.items())
        n1 = math.sqrt(sum(v * v for v in v1.values()))
        n2 = math.sqrt(sum(v * v for v in v2.values()))
        if n1 == 0.0 or n2 == 0.0:
            return 0.0
        return dot / (n1 * n2)

    q_vec = _tfidf_vec(docs[0])
    scored = []
    anchor = (req.new_keyword or req.new_title).strip()[:80]

    for idx, c in enumerate(req.candidates):
        sim = _cosine(q_vec, _tfidf_vec(docs[idx + 1]))
        scored.append(
            SiloMatchItem(
                id=c.id,
                title=c.title,
                url=c.url,
                score=round(sim, 4),
                suggested_anchor=anchor,
            )
        )

    scored.sort(key=lambda x: x.score, reverse=True)
    # Keep top_k even if literal TF-IDF overlap is 0 (e.g. synonyms like GEO vs AI visibility on same site)
    return SiloMatchResponse(matches=scored[: req.top_k])


# --- 2. Zero-Browser 3-Tier Community Radar (DataForSEO Reddit/Quora + HackerNews Algolia + Reddit JSON) ---
class CommunityRadarRequest(BaseModel):
    keywords: List[str] = Field(..., min_length=1)
    limit_per_keyword: int = Field(default=6, ge=1, le=15)
    mock: Optional[bool] = None


class CommunityPost(BaseModel):
    platform: str = "reddit"
    post_url: str
    title: str
    snippet: str = ""
    subreddit: str = ""
    score: int = 0
    num_comments: int = 0


class CommunityRadarResponse(BaseModel):
    posts: List[CommunityPost] = Field(default_factory=list)


async def scan_community_radar(req: CommunityRadarRequest) -> CommunityRadarResponse:
    """Fetch recent Reddit / Quora / HackerNews buyer questions reliably from any VPS IP."""
    use_mock = settings.mock_mode if req.mock is None else req.mock
    if use_mock:
        kw = req.keywords[0]
        return CommunityRadarResponse(
            posts=[
                CommunityPost(
                    platform="reddit",
                    post_url=f"https://www.reddit.com/r/smallbusiness/comments/mock1/{re.sub(r'[^a-z0-9]+', '_', kw.lower())}/",
                    title=f"Looking for reliable recommendations on {kw} — what is a realistic 2026 cost?",
                    snippet=f"We are comparing suppliers/tools for {kw} and need honest benchmarks before requesting quotes.",
                    subreddit="r/smallbusiness",
                    score=14,
                    num_comments=5,
                ),
                CommunityPost(
                    platform="reddit",
                    post_url=f"https://www.reddit.com/r/entrepreneur/comments/mock2/{re.sub(r'[^a-z0-9]+', '_', kw.lower())}/",
                    title=f"Anyone here actually used {kw} recently? Worth it?",
                    snippet="Trying to avoid getting burned by overpriced vendors. Any real-world feedback appreciated.",
                    subreddit="r/entrepreneur",
                    score=8,
                    num_comments=3,
                ),
            ]
        )

    posts: List[CommunityPost] = []
    seen_urls = set()

    async with httpx.AsyncClient(timeout=20.0) as client:
        # Tier 1: DataForSEO Google SERP targeting Reddit & Quora (NEVER blocked on VPS/cloud IPs!)
        if settings.dataforseo_login and settings.dataforseo_password:
            auth = (settings.dataforseo_login, settings.dataforseo_password)
            for kw in req.keywords[:2]:
                try:
                    serp_resp = await client.post(
                        f"{settings.dataforseo_base_url}/serp/google/organic/live/advanced",
                        auth=auth,
                        json=[
                            {
                                "keyword": f'(site:reddit.com/r/ OR site:quora.com) {kw}',
                                "location_code": settings.dataforseo_location_code,
                                "language_code": settings.dataforseo_language_code or "en",
                                "depth": 15,
                            }
                        ],
                    )
                    if serp_resp.status_code != 200:
                        continue
                    data = serp_resp.json()
                    task = (data.get("tasks") or [{}])[0]
                    items = ((task.get("result") or [{}])[0]).get("items") or []
                    for it in items:
                        if it.get("type") != "organic":
                            continue
                        url = (it.get("url") or "").strip()
                        title = (it.get("title") or "").strip()
                        if not url or not title or url in seen_urls:
                            continue
                        seen_urls.add(url)
                        is_quora = "quora.com" in url.lower()
                        sub_match = re.search(r"reddit\.com/(r/[^/]+)", url, re.I)
                        posts.append(
                            CommunityPost(
                                platform="quora" if is_quora else "reddit",
                                post_url=url,
                                title=title[:220],
                                snippet=(it.get("description") or "")[:400],
                                subreddit="Quora" if is_quora else (sub_match.group(1) if sub_match else "Reddit"),
                                score=10,
                                num_comments=5,
                            )
                        )
                        if len(posts) >= req.limit_per_keyword * 2:
                            break
                except Exception:
                    continue

        # Tier 2: Hacker News Algolia Public API (100% FREE, never blocks VPS IPs!)
        if len(posts) < req.limit_per_keyword:
            for kw in req.keywords[:2]:
                try:
                    hn_resp = await client.get(
                        "https://hn.algolia.com/api/v1/search_by_date",
                        params={"query": kw, "tags": "(story,ask_hn)", "hitsPerPage": 6},
                        timeout=10.0,
                    )
                    if hn_resp.status_code != 200:
                        continue
                    for hit in (hn_resp.json().get("hits") or []):
                        obj_id = hit.get("objectID")
                        title = (hit.get("title") or "").strip()
                        if not obj_id or not title:
                            continue
                        url = f"https://news.ycombinator.com/item?id={obj_id}"
                        if url in seen_urls:
                            continue
                        seen_urls.add(url)
                        posts.append(
                            CommunityPost(
                                platform="hackernews",
                                post_url=url,
                                title=title[:220],
                                snippet=re.sub(r"<[^>]+>", " ", hit.get("story_text") or "")[:350],
                                subreddit="Hacker News",
                                score=int(hit.get("points") or 0),
                                num_comments=int(hit.get("num_comments") or 0),
                            )
                        )
                except Exception:
                    continue

        # Tier 3: Direct Reddit JSON (bonus if IP not rate-limited)
        if len(posts) < 3:
            headers = {
                "User-Agent": "Mozilla/5.0 (compatible; SEOMatrixRadar/2.1; +https://github.com/night-of-sen/seo-auto)",
                "Accept": "application/json",
            }
            for kw in req.keywords[:2]:
                try:
                    resp = await client.get(
                        "https://old.reddit.com/search.json",
                        params={"q": kw, "sort": "new", "t": "month", "limit": req.limit_per_keyword},
                        headers=headers,
                        follow_redirects=True,
                        timeout=8.0,
                    )
                    if resp.status_code != 200:
                        continue
                    children = (resp.json().get("data") or {}).get("children") or []
                    for child in children:
                        d = child.get("data") or {}
                        permalink = d.get("permalink") or ""
                        if not permalink:
                            continue
                        url = f"https://www.reddit.com{permalink}"
                        if url in seen_urls:
                            continue
                        seen_urls.add(url)
                        title = (d.get("title") or "").strip()
                        if not title:
                            continue
                        posts.append(
                            CommunityPost(
                                platform="reddit",
                                post_url=url,
                                title=title[:220],
                                snippet=re.sub(r"\s+", " ", (d.get("selftext") or "")).strip()[:400],
                                subreddit=d.get("subreddit_name_prefixed") or "Reddit",
                                score=int(d.get("score") or 0),
                                num_comments=int(d.get("num_comments") or 0),
                            )
                        )
                except Exception:
                    continue

    return CommunityRadarResponse(posts=posts)
