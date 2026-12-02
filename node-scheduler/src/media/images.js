import axios from 'axios';
import { config } from '../config.js';
import { logger } from '../logger.js';

/**
 * Resolve a landscape featured image for an article using Pexels, Unsplash, or Mock mode.
 * Never throws — returns null gracefully if disabled or unavailable.
 */
export async function fetchFeaturedImage({ keyword, site }) {
  const provider = (config.media.provider || 'none').toLowerCase();

  if (config.mockMode) {
    const encoded = encodeURIComponent(keyword);
    return {
      url: `https://images.pexels.com/photos/mock-${encoded}.jpeg?auto=compress&cs=tinysrgb&w=1200`,
      alt: `${keyword} - ${site.name}`,
      credit: 'Mock Stock Photo',
      provider: 'mock',
      mockMode: true,
    };
  }

  if (provider === 'none') return null;

  const stopWords = new Set([
    'what', 'which', 'where', 'when', 'why', 'how', 'is', 'are', 'was', 'were',
    'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will', 'the', 'a',
    'an', 'to', 'of', 'in', 'on', 'for', 'with', 'best', 'top', 'free', 'my', 'your',
  ]);
  const coreTerms = String(keyword || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !stopWords.has(w));
  const shortened = coreTerms.slice(0, 3).join(' ');
  const singleTerm = coreTerms[0] || '';

  const queries = Array.from(
    new Set([keyword, shortened, site.image_fallback_query, singleTerm, 'technology'].filter(Boolean))
  );

  for (const query of queries) {
    try {
      if (provider === 'pexels' && config.media.pexelsApiKey) {
        const resp = await axios.get('https://api.pexels.com/v1/search', {
          params: { query, orientation: 'landscape', per_page: 3 },
          headers: { Authorization: config.media.pexelsApiKey },
          timeout: 10_000,
        });
        const photo = resp.data?.photos?.[0];
        if (photo?.src?.large) {
          return {
            url: photo.src.large,
            alt: photo.alt || `${keyword} - ${site.name}`,
            credit: `Photo by ${photo.photographer} on Pexels`,
            provider: 'pexels',
            mockMode: false,
          };
        }
      } else if (provider === 'unsplash' && config.media.unsplashAccessKey) {
        const resp = await axios.get('https://api.unsplash.com/search/photos', {
          params: { query, orientation: 'landscape', per_page: 3 },
          headers: { Authorization: `Client-ID ${config.media.unsplashAccessKey}` },
          timeout: 10_000,
        });
        const photo = resp.data?.results?.[0];
        if (photo?.urls?.regular) {
          return {
            url: photo.urls.regular,
            alt: photo.alt_description || `${keyword} - ${site.name}`,
            credit: `Photo by ${photo.user?.name || 'Unsplash'} on Unsplash`,
            provider: 'unsplash',
            mockMode: false,
          };
        }
      }
    } catch (err) {
      logger.warn('Featured image lookup failed', { provider, query, err: err.message });
    }
  }

  return null;
}

/**
 * Download image bytes (capped at 5MB to protect KVM2 RAM) and upload to WordPress Media Library.
 */
export async function uploadImageToWordPress({ wpApiBase, authHeader, image, slug }) {
  if (!image?.url || image.mockMode || config.mockMode) {
    return null;
  }

  try {
    const imgResp = await axios.get(image.url, {
      responseType: 'arraybuffer',
      timeout: 15_000,
      maxContentLength: 5 * 1024 * 1024,
    });

    const contentType = imgResp.headers['content-type'] || 'image/jpeg';
    const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
    const filename = `${slug || 'featured'}.${ext}`;

    const mediaUrl = `${wpApiBase.replace(/\/$/, '')}/media`;
    const uploadResp = await axios.post(mediaUrl, Buffer.from(imgResp.data), {
      headers: {
        Authorization: authHeader,
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
      timeout: 25_000,
    });

    const mediaId = uploadResp.data?.id;
    if (mediaId && image.alt) {
      // Best-effort alt text update
      await axios
        .post(
          `${mediaUrl}/${mediaId}`,
          { alt_text: image.alt, caption: image.credit || '' },
          { headers: { Authorization: authHeader, 'Content-Type': 'application/json' }, timeout: 10_000 }
        )
        .catch(() => {});
    }

    return mediaId || null;
  } catch (err) {
    logger.warn('WordPress media upload failed (continuing without featured image)', {
      slug,
      err: err.message,
    });
    return null;
  }
}
