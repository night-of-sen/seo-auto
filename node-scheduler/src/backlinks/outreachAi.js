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
