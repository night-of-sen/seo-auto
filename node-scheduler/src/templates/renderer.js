function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isGlobalFactHubSite(site = {}) {
  return String(site.domain || '').toLowerCase().includes('globalfacthub.com');
}

function buildStructuredJsonLd({ article = {}, site = {} }) {
  const faq = Array.isArray(article.faq) ? article.faq : [];
  const faqEntity = faq.length
    ? {
        '@type': 'FAQPage',
        mainEntity: faq.map((item) => ({
          '@type': 'Question',
          name: item.question,
          acceptedAnswer: {
            '@type': 'Answer',
            text: item.answer,
          },
        })),
      }
    : null;

  // globalfacthub.com /guides/ pages already inject Article + Organization + BreadcrumbList @graph natively;
  // emit only complementary FAQPage to avoid duplicate Schema declarations.
  if (isGlobalFactHubSite(site)) {
    if (!faqEntity) return '';
    return `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', ...faqEntity })}</script>`;
  }

  const domain = String(site.domain || '').replace(/\/+$/, '');
  const nowIso = new Date().toISOString();
  const orgId = domain ? `${domain}/#organization` : '#organization';
  const graph = [
    {
      '@type': 'Organization',
      '@id': orgId,
      name: site.name || site.id || 'Publisher',
      ...(domain ? { url: domain } : {}),
    },
    {
      '@type': 'Article',
      headline: article.title || article.meta_title || '',
      description: article.meta_description || '',
      datePublished: nowIso,
      dateModified: nowIso,
      author: { '@id': orgId },
      publisher: { '@id': orgId },
    },
  ];
  if (faqEntity) graph.push(faqEntity);

  return `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@graph': graph })}</script>`;
}

function renderSaasDense({ article, site }) {
  const bullets = (article.summary_bullets || [])
    .map((b) => `<li class="text-slate-700 leading-relaxed">${escapeHtml(b)}</li>`)
    .join('');

  const faqHtml = (article.faq || [])
    .map(
      (item) => `
      <details class="group border-b border-slate-200 py-3">
        <summary class="font-semibold text-slate-900 cursor-pointer">${escapeHtml(item.question)}</summary>
        <p class="mt-2 text-sm text-slate-600 leading-relaxed">${escapeHtml(item.answer)}</p>
      </details>`
    )
    .join('');

  const noSnippetAttr = site.protect_cta_nosnippet ? ' data-nosnippet' : '';
  const cta = site.cta
    ? `
  <aside${noSnippetAttr} class="my-8 rounded-xl border border-indigo-200 bg-indigo-50/70 p-6">
    <h3 class="text-lg font-bold text-slate-900">${escapeHtml(site.cta.heading)}</h3>
    <p class="mt-2 text-sm text-slate-700">${escapeHtml(site.cta.description)}</p>
    <a href="${escapeHtml(site.cta.button_url)}" class="mt-4 inline-block rounded-lg bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700">${escapeHtml(site.cta.button_text)}</a>
  </aside>`
    : '';

  return `
<div class="seo-article seo-style-saas-dense max-w-none text-slate-800">
  <section class="mb-6 rounded-lg border border-slate-200 bg-slate-50 p-5">
    <p class="text-xs font-bold uppercase tracking-wider text-indigo-600">Key Takeaways</p>
    <ul class="mt-2 list-disc pl-5 space-y-1.5 text-sm">${bullets}</ul>
  </section>
  <div class="prose prose-slate max-w-none">${article.content_html}</div>
  ${cta}
  <section class="mt-10">
    <h2 class="text-xl font-bold text-slate-900 mb-3">Frequently Asked Questions</h2>
    <div class="divide-y divide-slate-200">${faqHtml}</div>
  </section>
  ${buildStructuredJsonLd({ article, site })}
</div>`.trim();
}

function renderB2bIndustrial({ article, site }) {
  const bullets = (article.summary_bullets || [])
    .map((b) => `<li style="margin-bottom:6px;">${escapeHtml(b)}</li>`)
    .join('');

  const faqHtml = (article.faq || [])
    .map(
      (item) => `
      <details style="border:1px solid #e2e8f0;border-radius:8px;margin-bottom:10px;padding:12px 16px;background:#f8fafc;">
        <summary style="cursor:pointer;font-weight:700;font-size:1.02rem;color:#0f172a;list-style:disclosure-closed;">${escapeHtml(item.question)}</summary>
        <p style="margin:10px 0 0;color:#334155;line-height:1.65;">${escapeHtml(item.answer)}</p>
      </details>`
    )
    .join('');

  const noSnippetAttr = site.protect_cta_nosnippet ? ' data-nosnippet' : '';
  const cta = site.cta
    ? `
  <div${noSnippetAttr} class="b2b-inquiry-box" style="margin:32px 0;padding:24px;background:#0f172a;color:#f8fafc;border-left:5px solid #f59e0b;border-radius:6px;">
    <h3 style="margin:0 0 8px;color:#ffffff;font-size:1.25rem;">${escapeHtml(site.cta.heading)}</h3>
    <p style="margin:0 0 16px;color:#cbd5e1;line-height:1.6;">${escapeHtml(site.cta.description)}</p>
    <a href="${escapeHtml(site.cta.button_url)}" style="display:inline-block;padding:10px 20px;background:#f59e0b;color:#111827;font-weight:700;text-decoration:none;border-radius:4px;">${escapeHtml(site.cta.button_text)}</a>
  </div>`
    : '';

  return `
<div class="seo-article seo-style-b2b-industrial" style="max-width:960px;width:100%;margin:0 auto;padding:24px 20px;box-sizing:border-box;overflow-wrap:break-word;">
  <div style="margin-bottom:24px;padding:18px 20px;background:#f8fafc;border:1px solid #cbd5e1;border-left:4px solid #1e3a8a;">
    <strong style="display:block;margin-bottom:8px;color:#1e3a8a;text-transform:uppercase;font-size:0.85rem;">Engineering Summary</strong>
    <ul style="margin:0;padding-left:20px;color:#1f2937;">${bullets}</ul>
  </div>
  ${wrapTablesOverflowSafe(article.content_html)}
  ${cta}
  <section style="margin-top:32px;">
    <h2>Frequently Asked Questions</h2>
    ${faqHtml}
  </section>
  ${buildStructuredJsonLd({ article, site })}
</div>`.trim();
}

function wrapTablesOverflowSafe(html) {
  return String(html || '').replace(
    /<table\b[\s\S]*?<\/table>/gi,
    (tbl) => `<div style="overflow-x:auto;max-width:100%;margin:20px 0;">${tbl}</div>`
  );
}

function renderWpTheme({ article, site }) {
  const bullets = (article.summary_bullets || [])
    .map((b) => `<li>${escapeHtml(b)}</li>`)
    .join('');

  const faqHtml = (article.faq || [])
    .map(
      (item) => `
<details style="border:1px solid #e2e8f0;border-radius:8px;margin-bottom:10px;padding:12px 16px;background:#f8fafc;">
  <summary style="cursor:pointer;font-weight:600;color:#0f172a;">${escapeHtml(item.question)}</summary>
  <p style="margin:10px 0 0;line-height:1.65;">${escapeHtml(item.answer)}</p>
</details>`
    )
    .join('\n');

  const noSnippetAttr = site.protect_cta_nosnippet ? ' data-nosnippet' : '';
  const cta = site.cta
    ? `
<blockquote${noSnippetAttr} style="margin:28px 0;">
  <h3>${escapeHtml(site.cta.heading)}</h3>
  <p>${escapeHtml(site.cta.description)}</p>
  <p><a class="elementor-button button wp-element-button" href="${escapeHtml(site.cta.button_url)}">${escapeHtml(site.cta.button_text)}</a></p>
</blockquote>`
    : '';

  return `
<div class="seo-wp-article" style="max-width:960px;width:100%;margin:0 auto;padding:0 16px;box-sizing:border-box;overflow-wrap:break-word;">
  <blockquote>
    <p><strong>Key Takeaways</strong></p>
    <ul>${bullets}</ul>
  </blockquote>
  ${wrapTablesOverflowSafe(article.content_html)}
  ${cta}
  <h2>Frequently Asked Questions</h2>
  ${faqHtml}
  ${buildStructuredJsonLd({ article, site })}
</div>`.trim();
}

export function renderArticleHtml({ article, site }) {
  const profile = site.style_profile || 'saas-dense';
  if (profile === 'wp-theme') {
    return renderWpTheme({ article, site });
  }
  if (profile === 'b2b-industrial') {
    return renderB2bIndustrial({ article, site });
  }
  return renderSaasDense({ article, site });
}

/**
 * Inject a responsive editorial <figure> inside rendered HTML (before the 2nd <h2>,
 * or at the start of the article body if fewer than two <h2> tags exist).
 */
export function injectInlineImage(renderedHtml, image, styleProfile = '') {
  if (!renderedHtml || !image?.url || /<img\s/i.test(renderedHtml)) {
    return renderedHtml;
  }

  const figure =
    styleProfile === 'wp-theme'
      ? `
<figure style="margin:24px 0;max-width:100%;">
  <img src="${escapeHtml(image.url)}" alt="${escapeHtml(image.alt || '')}" loading="lazy" style="max-width:100%;height:auto;display:block;border-radius:6px;" />
  ${image.credit ? `<figcaption style="margin-top:6px;font-size:0.85em;opacity:0.75;">${escapeHtml(image.credit)}</figcaption>` : ''}
</figure>`.trim()
      : `
<figure style="margin:24px 0;text-align:center;">
  <img src="${escapeHtml(image.url)}" alt="${escapeHtml(image.alt || '')}" loading="lazy" style="width:100%;max-height:460px;object-fit:cover;border-radius:10px;display:block;" />
  ${image.credit ? `<figcaption style="margin-top:8px;font-size:0.8rem;color:#64748b;">${escapeHtml(image.credit)}</figcaption>` : ''}
</figure>`.trim();

  // Insert before the 2nd <h2> so it serves as an in-body illustration without duplicating the top hero thumbnail
  let h2Count = 0;
  const replaced = renderedHtml.replace(/<h2\b/gi, (match) => {
    h2Count += 1;
    return h2Count === 2 ? `${figure}\n${match}` : match;
  });

  if (h2Count >= 2) {
    return replaced;
  }

  // Fallback: insert right before the first <h2>, or prepend
  if (/<h2\b/i.test(renderedHtml)) {
    return renderedHtml.replace(/<h2\b/i, `${figure}\n<h2`);
  }
  return `${figure}\n${renderedHtml}`;
}
