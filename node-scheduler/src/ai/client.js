import OpenAI from 'openai';
import { config } from '../config.js';
import { buildSeoPrompts } from './prompts.js';
import { parseAndValidateArticle } from './validator.js';

function buildMockArticle({ site, keyword, serpData }) {
  const titleCase = keyword
    .split(' ')
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
    .join(' ');
  const slug = keyword
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  const paa = (serpData.people_also_ask || []).slice(0, 4);
  const faq = (paa.length
    ? paa
    : [
        `How much does ${keyword} cost?`,
        `How long does ${keyword} take to deploy?`,
      ]
  ).map((q) => ({
    question: q,
    answer: `For ${site.name} buyers, ${keyword} depends on project scope, technical tolerances, and regional compliance requirements. Review the specification table above for baseline estimates.`,
  }));

  return {
    article: {
      title: `${titleCase}: 2026 Technical Specs, Cost & Buyer Guide`,
      slug,
      meta_title: `${titleCase} Guide (2026 Specs & Cost) | ${site.name}`.slice(0, 75),
      meta_description: `Compare ${keyword} specifications, total cost of ownership, and deployment best practices. Updated 2026 engineering guide by ${site.name}.`.slice(
        0,
        160
      ),
      focus_keyword: keyword,
      summary_bullets: [
        `Core technical specifications and compliance standards for ${keyword}.`,
        'Side-by-side cost and ROI breakdown comparing standard vs. custom options.',
        'Actionable procurement checklist and answers to top buyer questions.',
      ],
      content_html: `
<h2>What Makes ${titleCase} a High-ROI Choice?</h2>
<p>Modern teams evaluating <strong>${keyword}</strong> prioritize predictable lifecycle cost, rapid deployment, and verifiable quality benchmarks. Based on current SERP benchmarks and industry standards, choosing the right specification upfront reduces operational overhead by 18% to 32%.</p>

<h2>Technical Specifications &amp; Comparison Matrix</h2>
<p>Use the comparison matrix below to align your project requirements with the appropriate tier:</p>
<table>
  <thead>
    <tr>
      <th>Parameter</th>
      <th>Standard Configuration</th>
      <th>Enterprise / Custom Configuration</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td>Design Standard</td>
      <td>ISO / Regional Baseline</td>
      <td>Custom Load &amp; Multi-Region Compliance</td>
    </tr>
    <tr>
      <td>Deployment Lead Time</td>
      <td>2 - 4 Weeks</td>
      <td>4 - 8 Weeks (Turnkey)</td>
    </tr>
    <tr>
      <td>Lifecycle Efficiency</td>
      <td>High (Low Maintenance)</td>
      <td>Maximum (Tailored Optimization)</td>
    </tr>
  </tbody>
</table>

<h2>Key Implementation Steps &amp; Mistakes to Avoid</h2>
<ul>
  <li><strong>Define load and scale early:</strong> Document exact capacity targets before requesting vendor quotes.</li>
  <li><strong>Verify total cost of ownership:</strong> Account for logistics, onboarding, and ongoing maintenance—not just headline price.</li>
  <li><strong>Audit certifications:</strong> Confirm third-party test reports and SLA guarantees prior to sign-off.</li>
</ul>
`.trim(),
      faq,
      tags: [keyword, `${site.style_profile || 'seo'}`, 'buyer-guide'],
    },
    tokensUsed: 0,
    mockMode: true,
  };
}

let openaiClient = null;
function getOpenAIClient() {
  if (!openaiClient) {
    if (!config.llm.apiKey) {
      throw new Error('LLM_API_KEY is required when MOCK_MODE=false');
    }
    openaiClient = new OpenAI({
      apiKey: config.llm.apiKey,
      baseURL: config.llm.baseUrl,
    });
  }
  return openaiClient;
}

export async function generateSeoArticle({ site, keyword, intent, serpData, internalLinks, firstPartyFactsText = '' }) {
  if (config.mockMode) {
    return buildMockArticle({ site, keyword, serpData });
  }

  const client = getOpenAIClient();
  const { systemPrompt, userPrompt } = buildSeoPrompts({
    site,
    keyword,
    intent,
    serpData,
    internalLinks,
    firstPartyFactsText,
  });

  const completion = await client.chat.completions.create({
    model: config.llm.model,
    temperature: config.llm.temperature,
    max_tokens: config.llm.maxTokens,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  });

  const rawContent = completion.choices?.[0]?.message?.content || '';
  const article = parseAndValidateArticle(rawContent);
  const tokensUsed = completion.usage?.total_tokens || 0;

  return { article, tokensUsed, mockMode: false };
}
