import OpenAI from 'openai';
import { config } from '../config.js';

export async function generateOutreachDraft({
  site,
  prospect,
  targetUrl,
  draftType = 'outreach_email',
}) {
  const destUrl = targetUrl || site.domain;

  if (config.mockMode || !config.llm.apiKey) {
    return {
      subject: `Resource / Guest Contribution Idea for ${prospect.source_domain}`,
      body: `Hi ${prospect.source_domain} Editorial Team,\n\nI just read "${prospect.page_title || prospect.source_url}" and loved your practical focus on the topic.\n\nAt ${site.name} (${site.domain}), we recently published an in-depth technical guide at ${destUrl} that complements your page well. Would you be open to including it as a reference resource—or having us contribute an original, data-backed guest article tailored to your readers?\n\nBest regards,\n${site.name} Team`,
    };
  }

  const client = new OpenAI({
    apiKey: config.llm.apiKey,
    baseURL: config.llm.baseUrl,
  });

  const typePromptMap = {
    outreach_email:
      'Write a concise, genuine, human-sounding B2B outreach email (under 140 words) pitching either a guest post or a helpful resource link addition. No spammy buzzwords.',
    directory_bio:
      'Write a crisp, authoritative 80-120 word business/resource directory listing description naturally incorporating the target URL and core value proposition.',
    comment:
      'Write a thoughtful, context-specific 60-90 word editorial comment directly referencing the page topic, adding real technical insight, and naturally mentioning the target resource.',
  };

  const systemPrompt = `You are a white-hat digital PR & SEO outreach specialist for "${site.name}" (${site.domain}).
Brand voice: ${site.brand_voice || 'Professional, concise, genuinely helpful.'}
${typePromptMap[draftType] || typePromptMap.outreach_email}
Return ONLY valid raw JSON: { "subject": "...", "body": "..." }`;

  const userPrompt = JSON.stringify({
    target_site_page: {
      url: prospect.source_url,
      domain: prospect.source_domain,
      title: prospect.page_title,
      excerpt: prospect.page_excerpt,
    },
    our_brand: site.name,
    our_target_url: destUrl,
    draft_type: draftType,
  });

  const completion = await client.chat.completions.create({
    model: config.llm.model,
    temperature: 0.5,
    max_tokens: 700,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  });

  const raw = (completion.choices?.[0]?.message?.content || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '');

  const parsed = JSON.parse(raw);
  return {
    subject: String(parsed.subject || `Collaboration idea for ${prospect.source_domain}`),
    body: String(parsed.body || ''),
  };
}

export async function generateBrokenLinkEmail({ site, pageUrl, brokenUrl, anchorText, replacementUrl }) {
  const dest = replacementUrl || site.domain;
  if (config.mockMode || !config.llm.apiKey) {
    return {
      subject: `Quick heads-up: broken link on your resource page`,
      body: `Hi there,\n\nI was reading your page (${pageUrl}) and noticed that the link "${anchorText || brokenUrl}" (${brokenUrl}) is currently returning a 404 error.\n\nWe recently published an updated, comprehensive 2026 guide on this exact topic at ${dest}. If you're updating the page, feel free to swap it in so your readers don't hit a dead end!\n\nBest regards,\n${site.name} Team`,
    };
  }

  const client = new OpenAI({ apiKey: config.llm.apiKey, baseURL: config.llm.baseUrl });
  const completion = await client.chat.completions.create({
    model: config.llm.model,
    temperature: 0.4,
    max_tokens: 600,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content: `Write a friendly, ultra-concise (<=110 words) Broken Link Building outreach email. Be genuinely helpful, point out the exact broken link, and suggest our updated replacement guide naturally. Return ONLY raw JSON: { "subject": "...", "body": "..." }`,
      },
      {
        role: 'user',
        content: JSON.stringify({
          their_page: pageUrl,
          broken_url: brokenUrl,
          broken_anchor: anchorText,
          our_brand: site.name,
          our_replacement_url: dest,
        }),
      },
    ],
  });
  const raw = (completion.choices?.[0]?.message?.content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const parsed = JSON.parse(raw);
  return { subject: String(parsed.subject || 'Broken link heads-up'), body: String(parsed.body || '') };
}

export async function generatePrPitch({ site, journalistQuery, expertName = 'Founder & Lead Engineer' }) {
  if (config.mockMode || !config.llm.apiKey) {
    return {
      subject: `Expert Commentary from ${site.name}`,
      body: `Hi,\n\nRegarding your query: "${journalistQuery.slice(0, 100)}..."\n\nHere is a quotable perspective from ${site.name} (${site.domain}):\n\n"In 2026, teams that pair structured technical benchmarks with transparent cost breakdowns consistently outperform generic marketing content by 2x-3x in organic search and AI citations."\n\nBio: ${expertName} at ${site.name} (${site.domain}). Happy to provide additional data points if helpful!`,
    };
  }

  const client = new OpenAI({ apiKey: config.llm.apiKey, baseURL: config.llm.baseUrl });
  const completion = await client.chat.completions.create({
    model: config.llm.model,
    temperature: 0.45,
    max_tokens: 900,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content: `You are an expert Digital PR strategist responding to journalist queries (HARO / Connectively / Qwoted / Featured) on behalf of "${site.name}" (${site.domain}).
Brand voice: ${site.brand_voice || 'Authoritative, concrete, data-driven.'}
Write a punchy, ready-to-quote expert response (150-220 words) that journalists love: lead with 2-3 crisp quotable insights/numbers, zero fluff, followed by a 1-sentence expert bio with natural attribution to ${site.domain}.
Return ONLY raw JSON: { "subject": "...", "body": "..." }`,
      },
      {
        role: 'user',
        content: JSON.stringify({
          journalist_query: journalistQuery,
          expert_title: expertName,
          brand: site.name,
          domain: site.domain,
        }),
      },
    ],
  });
  const raw = (completion.choices?.[0]?.message?.content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const parsed = JSON.parse(raw);
  return { subject: String(parsed.subject || `Expert Quote: ${site.name}`), body: String(parsed.body || '') };
}
