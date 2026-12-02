import { publishToWordPress } from './wordpress.js';
import { publishToWebhook } from './webhook.js';

export async function publishArticle({
  site,
  article,
  renderedHtml,
  publishStatus,
  featuredImage,
}) {
  switch (site.type) {
    case 'wordpress':
      return publishToWordPress({ site, article, renderedHtml, publishStatus, featuredImage });
    case 'webhook':
      return publishToWebhook({ site, article, renderedHtml, publishStatus, featuredImage });
    default:
      throw new Error(`Unsupported publisher type "${site.type}" for site "${site.id}"`);
  }
}
