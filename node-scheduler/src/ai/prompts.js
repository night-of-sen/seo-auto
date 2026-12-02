export function buildSeoPrompts({ site, keyword, intent, serpData, internalLinks = [] }) {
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

  const systemPrompt = `You are a senior technical SEO strategist and subject-matter writer for "${site.name}" (${site.domain}).
Brand voice: ${site.brand_voice || 'Clear, authoritative, practical, and data-driven.'}
Language: ${site.language || 'en'}
Style profile: ${site.style_profile || 'saas-dense'}

CRITICAL OUTPUT RULES:
1. Return ONLY a valid raw JSON object (no markdown fences, no commentary).
2. The JSON MUST match this exact schema:
{
  "title": "Compelling H1 SEO title (<= 70 chars)",
  "slug": "url-friendly-slug",
  "meta_title": "SEO title tag (50-65 chars)",
  "meta_description": "Actionable meta description (120-160 chars)",
  "focus_keyword": "${keyword}",
  "summary_bullets": ["3-5 crisp key takeaways"],
  "content_html": "Clean semantic HTML using <h2>, <h3>, <p>, <ul>, <li>, <table>, <strong>. Do NOT include <h1>, <html>, <head>, <body>, or <script> tags.",
  "faq": [{"question": "...", "answer": "..."}],
  "tags": ["tag1", "tag2", "tag3"]
}
3. Outperform the competitors by covering all core subtopics plus a scannable HTML comparison <table>.
4. Naturally weave 1-3 relevant internal links from the provided list when contextually appropriate.`;

  const userPrompt = `Target Keyword: ${keyword}
Search Intent: ${intent || 'informational'}

Top Competitor SERP Outlines:
${competitorSummary || 'No competitor data available.'}

People Also Ask (address these in sections or FAQ):
${paaList || 'None'}

Related Searches:
${relatedList || 'None'}

Existing Site Articles (for natural internal linking):
${internalLinkHints}

Generate the complete, high-value SEO article JSON now.`;

  return { systemPrompt, userPrompt };
}
