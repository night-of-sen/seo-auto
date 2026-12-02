import { z } from 'zod';

export const FaqItemSchema = z.object({
  question: z.string().min(5),
  answer: z.string().min(10),
});

export const GeneratedArticleSchema = z.object({
  title: z.string().min(10).max(200),
  slug: z
    .string()
    .min(3)
    .max(150)
    .transform((s) =>
      s
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '')
    ),
  meta_title: z.string().min(10).transform((s) => s.trim().slice(0, 75)),
  meta_description: z.string().min(40).transform((s) => s.trim().slice(0, 165)),
  focus_keyword: z.string().min(2).max(150),
  summary_bullets: z.array(z.string().min(5)).min(2).max(8),
  content_html: z.string().min(200),
  faq: z.array(FaqItemSchema).min(2).max(10),
  tags: z.array(z.string().min(2)).max(12).default([]),
});

/**
 * Strip markdown fences (```json ... ```) and extract the outermost JSON object
 * before validating strictly with Zod.
 */
export function parseAndValidateArticle(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    throw new Error('Empty LLM response');
  }

  let cleaned = rawText.trim();
  // Strip ```json ... ``` fences if present
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

  // If LLM prepended prose before '{', extract from first '{' to last '}'
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`Invalid JSON from LLM: ${err.message}`);
  }

  const result = GeneratedArticleSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new Error(`LLM JSON failed schema validation: ${issues}`);
  }

  return result.data;
}
