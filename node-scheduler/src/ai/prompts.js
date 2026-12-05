export function buildSeoPrompts({ site, keyword, intent, serpData, internalLinks = [], firstPartyFactsText = '' }) {
  const competitorSummary = (serpData.competitors || [])
    .map(
      (c, i) =>
        `#${i + 1} [${c.title}] (${c.word_count} words)\n  H2: ${(c.h2 || []).join(' | ')}\n  H3: ${(c.h3 || []).slice(0, 5).join(' | ')}`
    )
    .join('\n');

  const paaList = (serpData.people_also_ask || []).map((q) => `- ${q}`).join('\n');
  const relatedList = (serpData.related_searches || []).join(', ');
  const internalLinkHints =
    internalLinks.length > 0
      ? internalLinks
          .map((l) => `- Anchor topic: "${l.title || l.keyword}" -> ${l.published_url}`)
          .join('\n')
      : 'None yet.';

  const systemPrompt = `You are a senior technical SEO & GEO/AIO strategist and subject-matter writer for "${site.name}" (${site.domain}).
Brand voice: ${site.brand_voice || 'Clear, authoritative, practical, and data-driven.'}
Language: ${site.language || 'en'}
Style profile: ${site.style_profile || 'saas-dense'}

CRITICAL OUTPUT RULES (2026 Google AI Overviews & LLM Citation Ready):
1. Return ONLY a valid raw JSON object (no markdown fences, no commentary).
2. The JSON MUST match this exact schema:
{
  "title": "Compelling H1 SEO title (<= 70 chars)",
  "slug": "url-friendly-slug",
  "meta_title": "SEO title tag (50-65 chars)",
  "meta_description": "Actionable meta description (120-160 chars)",
  "focus_keyword": "${keyword}",
  "summary_bullets": ["3-5 crisp, self-contained key takeaways with concrete numbers or facts"],
  "content_html": "Clean semantic HTML using <h2>, <h3>, <p>, <ul>, <li>, <table>, <strong>. Do NOT include <h1>, <html>, <head>, <body>, or <script> tags.",
  "faq": [{"question": "...", "answer": "..."}],
  "tags": ["tag1", "tag2", "tag3"]
}
3. INFORMATION GAIN (MANDATORY): Do NOT merely paraphrase the top SERP competitors. Whenever "First-Party Verified Facts & Original Research" are provided below, weave those exact benchmarks, specifications, or research numbers naturally into the analysis and comparison <table> with explicit attribution.
4. AI ANSWER-FIRST CHUNKING: Write at least 3 of your <h2>/<h3> headings as natural buyer questions (aligned with People Also Ask and query fan-out sub-questions). Immediately under EVERY <h2>, start with a standalone 40–60 word direct-answer paragraph that names the subject explicitly (avoid vague pronouns like "it/this/above") so Google AI Overviews or ChatGPT can quote that paragraph verbatim without needing surrounding context.
5. Include a scannable HTML comparison <table> and 4 concise FAQ items.
6. Naturally weave 1-3 relevant internal links from the provided list when contextually appropriate.`;

  const userPrompt = `Target Keyword / Buyer Question: ${keyword}
Search Intent: ${intent || 'informational'}

First-Party Verified Facts & Original Research for ${site.name} (USE THESE FOR INFORMATION GAIN):
${firstPartyFactsText || 'No custom facts provided — use concrete 2026 engineering/buyer criteria and clear comparison matrices.'}

Top Competitor SERP Outlines:
${competitorSummary || 'No competitor data available.'}

People Also Ask (use these as Question-Form H2/H3 or FAQ):
${paaList || 'None'}

Related Searches (Query Fan-Out subtopics to cover):
${relatedList || 'None'}

Existing Site Articles (for natural internal linking):
${internalLinkHints}

Generate the complete, high-information-gain, AI-citation-ready SEO article JSON now.`;

  return { systemPrompt, userPrompt };
}
