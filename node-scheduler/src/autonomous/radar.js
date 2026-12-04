import axios from 'axios';
import OpenAI from 'openai';
import { config } from '../config.js';
import { sendNotification } from '../notify/notifier.js';

async function evaluateAndDraftReply({ site, post }) {
  if (config.mockMode || !config.llm.apiKey) {
    return {
      intent_score: 86,
      suggested_reply: `Great question! When evaluating this in 2026, focus on transparent specs, total landed cost, and verified case studies rather than just headline pricing.\n\nWe actually put together an open technical breakdown on this exact topic at ${site.name} (${site.domain}) — happy to share specific numbers if you share your project scope!`,
    };
  }

  const client = new OpenAI({ apiKey: config.llm.apiKey, baseURL: config.llm.baseUrl, timeout: 25_000 });
  const completion = await client.chat.completions.create({
    model: config.llm.model,
    temperature: 0.45,
    max_tokens: 600,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content: `You are an expert community advisor representing "${site.name}" (${site.domain}).
Evaluate a Reddit/Quora/HN post for genuine buyer/user intent (0-100):
- 80-100: Actively asking for recommendations, quotes, tools, or solutions matching our niche.
- 40-79: General discussion where helpful advice fits.
- 0-39: Off-topic, meme, rant, or spam.
If score >= 60, write a genuinely helpful, human-sounding, non-spammy 70-120 word reply answering their question first, with a subtle, transparent mention of ${site.name} (${site.domain}) at the end.
Return ONLY raw JSON: { "intent_score": 85, "suggested_reply": "..." }`,
      },
      {
        role: 'user',
        content: JSON.stringify({
          subreddit: post.subreddit,
          title: post.title,
          snippet: post.snippet,
          our_brand: site.name,
          our_domain: site.domain,
        }),
      },
    ],
  });

  const raw = (completion.choices?.[0]?.message?.content || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '');
  const parsed = JSON.parse(raw);
  return {
    intent_score: Math.min(100, Math.max(0, Number(parsed.intent_score) || 0)),
    suggested_reply: String(parsed.suggested_reply || ''),
  };
}

/**
 * Phase 3: Zero-Ban High-Intent Community Radar
 * Scans Reddit/Quora/HN for buyer questions in parallel, skips already-captured URLs,
 * scores intent with DeepSeek in bounded batches, and pushes instant alerts.
 */
export async function runCommunityRadarForSite({ store, site, keywords = [], minIntentScore = 50 }) {
  const kws = keywords.length
    ? keywords
    : (site.auto_discovery?.seed_keywords || [site.name || site.id]).slice(0, 2);

  const resp = await axios.post(
    `${config.scraperUrl}/autonomous/community-radar`,
    {
      keywords: kws,
      limit_per_keyword: 6,
      mock: config.mockMode,
    },
    { timeout: 75_000 }
  );

  const posts = resp.data?.posts || [];
  const existingLeads = store.listCommunityLeads({ siteId: site.id, limit: 200 });
  const existingUrls = new Set(existingLeads.map((l) => String(l.post_url || '').trim()));

  // Only score fresh URLs not already stored for this site (saves tokens & latency on repeat scans)
  const freshPosts = posts.filter((p) => p.post_url && !existingUrls.has(String(p.post_url).trim())).slice(0, 8);
  const savedLeads = [];

  for (let i = 0; i < freshPosts.length; i += 3) {
    const batch = freshPosts.slice(i, i + 3);
    const evaluated = await Promise.allSettled(
      batch.map(async (post) => {
        const evalRes = await evaluateAndDraftReply({ site, post });
        return { post, evalRes };
      })
    );

    for (const item of evaluated) {
      if (item.status !== 'fulfilled') continue;
      const { post, evalRes } = item.value;
      if (evalRes.intent_score < minIntentScore) continue;

      const { created, lead } = store.upsertCommunityLead({
        siteId: site.id,
        platform: post.platform || 'reddit',
        postUrl: post.post_url,
        title: post.title,
        snippet: post.snippet,
        subreddit: post.subreddit,
        intentScore: evalRes.intent_score,
        suggestedReply: evalRes.suggested_reply,
        status: 'new',
      });

      if (created) {
        savedLeads.push(lead);
        await sendNotification({
          title: `📡 [高意图商机 ${evalRes.intent_score}分] ${site.id} · ${post.subreddit || 'Reddit'}`,
          body: `原帖：${post.title}\n直达：${post.post_url}\n\n💬 已写好拟人回复（直接复制发帖）：\n${evalRes.suggested_reply}`,
        }).catch(() => {});
      }
    }
  }

  return {
    site_id: site.id,
    scanned: posts.length,
    source_breakdown: resp.data?.source_breakdown || {},
    new_high_intent_leads: savedLeads.length,
    leads: savedLeads,
  };
}
