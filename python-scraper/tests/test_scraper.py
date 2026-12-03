from fastapi.testclient import TestClient

from app.main import app
from app.extractor import extract_outline_from_html

client = TestClient(app)


def test_health():
    res = client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "ok"
    assert body["service"] == "python-scraper"


def test_mock_scrape():
    res = client.post(
        "/scrape",
        json={"keyword": "prefab steel warehouse", "max_competitors": 3, "mock": True},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["mock_mode"] is True
    assert data["keyword"] == "prefab steel warehouse"
    assert len(data["competitors"]) == 3
    assert len(data["people_also_ask"]) >= 3
    assert len(data["competitors"][0]["h2"]) >= 3


def test_extract_outline_from_html():
    sample_html = """
    <html>
      <body>
        <nav><h2>Ignore Navigation</h2></nav>
        <article>
          <h1>Steel Warehouse Specifications</h1>
          <p>Prefabricated steel warehouses offer superior span-to-weight ratios and rapid erection timelines for industrial projects.</p>
          <h2>Structural Load Requirements</h2>
          <p>Wind and snow loads must comply with local building codes and international ISO standards.</p>
          <h3>Wind Load Zones</h3>
          <h2>Cost Per Square Meter</h2>
        </article>
        <footer><h2>Ignore Footer</h2></footer>
      </body>
    </html>
    """
    outline = extract_outline_from_html(sample_html)
    assert outline["h1"] == "Steel Warehouse Specifications"
    assert outline["h2"] == ["Structural Load Requirements", "Cost Per Square Meter"]
    assert outline["h3"] == ["Wind Load Zones"]
    assert outline["word_count"] > 15


def test_mock_discover():
    res = client.post(
        "/discover",
        json={
            "seed_keyword": "steel warehouse",
            "limit": 5,
            "max_difficulty": 30,
            "min_search_volume": 100,
            "mock": True,
        },
    )
    assert res.status_code == 200
    data = res.json()
    assert data["mock_mode"] is True
    assert len(data["ideas"]) == 5
    assert all(i["keyword_difficulty"] <= 30 for i in data["ideas"])


def test_mock_analyze_site():
    res = client.post(
        "/analyze-site",
        json={"domain": "https://defengstructures.com", "mock": True},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["mock_mode"] is True
    assert data["is_wordpress"] is True
    assert len(data["existing_urls"]) >= 2


def test_backlinks_discover_and_audit():
    disc = client.post(
        "/backlinks/discover",
        json={"keyword": "steel warehouse", "mode": "guest_post", "limit": 3, "mock": True},
    )
    assert disc.status_code == 200
    assert len(disc.json()["prospects"]) == 3

    audit = client.post(
        "/backlinks/audit",
        json={
            "site_domain": "synthplay.games",
            "links": [
                {"source_url": "http://192.0.2.55/spam", "anchor_text": "best online casino slots"},
                {"source_url": "https://spam-links.xyz/free", "anchor_text": "buy viagra cheap"},
                {"source_url": "https://dev.to/indie/browser-games", "anchor_text": "SynthPlay Games"},
            ],
        },
    )
    assert audit.status_code == 200
    body = audit.json()
    assert body["toxic_count"] == 2
    assert body["safe_count"] == 1


def test_backlinks_broken_links():
    resp = client.post(
        "/backlinks/broken-links",
        json={"page_url": "https://example.com/resources", "max_links": 10, "mock": True},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["broken_count"] >= 1
    assert body["broken_links"][0]["http_status"] in (404, 410)


def test_backlinks_competitor_spy_and_auto_hunt():
    spy = client.post(
        "/backlinks/competitor-spy",
        json={"competitor_domain": "poki.com", "limit": 5, "mock": True},
    )
    assert spy.status_code == 200
    assert len(spy.json()["prospects"]) >= 2

    hunt = client.post(
        "/backlinks/auto-broken-hunt",
        json={"keyword": "steel warehouse", "max_pages": 2, "mock": True},
    )
    assert hunt.status_code == 200
    assert len(hunt.json()["hits"]) >= 1
    assert hunt.json()["hits"][0]["contact_email"] != ""


def test_autonomous_silo_and_community_radar():
    silo = client.post(
        "/autonomous/silo-match",
        json={
            "new_title": "Prefab Steel Warehouse Cost Guide 2026",
            "new_keyword": "steel warehouse cost",
            "new_excerpt": "Complete steel frame pricing per square meter",
            "candidates": [
                {"id": 1, "title": "Industrial Steel Building Construction", "keyword": "steel building", "url": "https://example.com/1"},
                {"id": 2, "title": "Best Browser Racing Games", "keyword": "racing games", "url": "https://example.com/2"},
            ],
            "top_k": 3,
        },
    )
    assert silo.status_code == 200
    matches = silo.json()["matches"]
    assert len(matches) >= 1
    assert matches[0]["id"] == 1
    assert matches[0]["score"] > 0.05

    radar = client.post(
        "/autonomous/community-radar",
        json={"keywords": ["steel warehouse cost"], "limit_per_keyword": 3, "mock": True},
    )
    assert radar.status_code == 200
    assert len(radar.json()["posts"]) >= 2



