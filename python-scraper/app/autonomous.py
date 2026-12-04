import asyncio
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
    source_breakdown: dict = Field(default_factory=dict)


async def scan_community_radar(req: CommunityRadarRequest) -> CommunityRadarResponse:
    """Fetch recent Reddit & Quora buyer questions reliably via DataForSEO SERP + Reddit RSS + HN fallback."""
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
                    platform="quora",
                    post_url=f"https://www.quora.com/What-is-the-best-{re.sub(r'[^a-z0-9]+', '-', kw.lower())}",
                    title=f"What is the best {kw} in 2026? Real user experiences?",
                    snippet="Trying to avoid getting burned by overpriced vendors. Any real-world feedback appreciated.",
                    subreddit="Quora",
                    score=8,
                    num_comments=3,
                ),
            ],
            source_breakdown={"reddit": 1, "quora": 1, "hackernews": 0},
        )

    posts: List[CommunityPost] = []
    seen_urls = set()
    counts = {"reddit": 0, "quora": 0, "hackernews": 0}

    async with httpx.AsyncClient(timeout=16.0) as client:
        # Tier 1: DataForSEO Google SERP — run Reddit & Quora queries IN PARALLEL (~6-10s instead of 40s+)
        if settings.dataforseo_login and settings.dataforseo_password:
            auth = (settings.dataforseo_login, settings.dataforseo_password)
            serp_url = f"{settings.dataforseo_base_url.rstrip('/')}/serp/google/organic/live/advanced"

            async def _query_dataforseo(plat: str, query: str) -> List[CommunityPost]:
                out: List[CommunityPost] = []
                try:
                    serp_resp = await client.post(
                        serp_url,
                        auth=auth,
                        json=[
                            {
                                "keyword": query,
                                "location_code": settings.dataforseo_location_code,
                                "language_code": settings.dataforseo_language_code or "en",
                                "device": "desktop",
                                "os": "windows",
                                "depth": 12,
                            }
                        ],
                        timeout=15.0,
                    )
                    if serp_resp.status_code != 200:
                        return out
                    data = serp_resp.json()
                    task = (data.get("tasks") or [{}])[0]
                    if task.get("status_code") != 20000:
                        return out
                    items = ((task.get("result") or [{}])[0]).get("items") or []
                    for it in items:
                        if it.get("type") != "organic":
                            continue
                        url = (it.get("url") or "").strip()
                        title = (it.get("title") or "").strip()
                        if not url or not title:
                            continue
                        if plat == "reddit" and "reddit.com" not in url.lower():
                            continue
                        if plat == "quora" and "quora.com" not in url.lower():
                            continue
                        sub_match = re.search(r"reddit\.com/(r/[^/]+)", url, re.I)
                        out.append(
                            CommunityPost(
                                platform=plat,
                                post_url=url,
                                title=title[:220],
                                snippet=(it.get("description") or "")[:400],
                                subreddit="Quora" if plat == "quora" else (sub_match.group(1) if sub_match else "Reddit"),
                                score=12,
                                num_comments=5,
                            )
                        )
                        if len(out) >= req.limit_per_keyword:
                            break
                except Exception:
                    return out
                return out

            tasks = []
            for kw in req.keywords[:2]:
                short_kw = " ".join(kw.split()[:5])
                tasks.append(_query_dataforseo("reddit", f"site:reddit.com/r {short_kw}"))
                tasks.append(_query_dataforseo("quora", f"site:quora.com {short_kw}"))

            batches = await asyncio.gather(*tasks, return_exceptions=True)
            for batch in batches:
                if not isinstance(batch, list):
                    continue
                for post in batch:
                    if post.post_url in seen_urls:
                        continue
                    seen_urls.add(post.post_url)
                    posts.append(post)
                    counts[post.platform] = counts.get(post.platform, 0) + 1

        # Tier 2: Reddit public Atom/RSS feed fallback in parallel if DataForSEO returned < 2 Reddit threads
        if counts["reddit"] < 2:
            headers = {"User-Agent": settings.user_agent}

            async def _query_reddit_rss(kw: str) -> List[CommunityPost]:
                out: List[CommunityPost] = []
                try:
                    rss_resp = await client.get(
                        "https://www.reddit.com/search.rss",
                        params={"q": kw, "sort": "new", "t": "month"},
                        headers=headers,
                        follow_redirects=True,
                        timeout=6.0,
                    )
                    if rss_resp.status_code != 200:
                        return out
                    entries = re.findall(r"<entry>(.*?)</entry>", rss_resp.text, re.S)
                    for entry in entries[: req.limit_per_keyword]:
                        link_m = re.search(r'<link[^>]+href="([^"]+)"', entry)
                        title_m = re.search(r"<title[^>]*>(.*?)</title>", entry, re.S)
                        if not link_m or not title_m:
                            continue
                        url = link_m.group(1).strip()
                        title = re.sub(r"<[^>]+>", "", title_m.group(1)).strip()
                        if not url or not title:
                            continue
                        sub_match = re.search(r"reddit\.com/(r/[^/]+)", url, re.I)
                        out.append(
                            CommunityPost(
                                platform="reddit",
                                post_url=url,
                                title=title[:220],
                                snippet="",
                                subreddit=sub_match.group(1) if sub_match else "Reddit",
                                score=5,
                                num_comments=2,
                            )
                        )
                except Exception:
                    return out
                return out

            rss_batches = await asyncio.gather(*[_query_reddit_rss(kw) for kw in req.keywords[:2]], return_exceptions=True)
            for batch in rss_batches:
                if not isinstance(batch, list):
                    continue
                for post in batch:
                    if post.post_url in seen_urls:
                        continue
                    seen_urls.add(post.post_url)
                    posts.append(post)
                    counts["reddit"] += 1

        # Tier 3: Hacker News Algolia ONLY if Reddit + Quora returned < 4 results total
        if (counts["reddit"] + counts["quora"]) < 4:
            for kw in req.keywords[:1]:
                try:
                    hn_resp = await client.get(
                        "https://hn.algolia.com/api/v1/search_by_date",
                        params={"query": kw, "tags": "ask_hn", "hitsPerPage": 4},
                        timeout=6.0,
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
                                subreddit="Ask HN",
                                score=int(hit.get("points") or 0),
                                num_comments=int(hit.get("num_comments") or 0),
                            )
                        )
                        counts["hackernews"] += 1
                except Exception:
                    continue

    return CommunityRadarResponse(posts=posts, source_breakdown=counts)
