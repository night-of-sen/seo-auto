import axios from 'axios';
import { config } from '../config.js';

export function getAvailableMediaProviders() {
  return {
    image: [
      {
        id: 'openai',
        label: 'OpenAI 兼容生图 (GPT-Image / Flux / 硅基流动)',
        configured: Boolean(config.media.openaiImageApiKey),
        envHint: 'IMAGE_GEN_OPENAI_API_KEY',
      },
      {
        id: 'gemini',
        label: 'Google Imagen / Gemini API',
        configured: Boolean(config.media.geminiApiKey),
        envHint: 'GEMINI_API_KEY',
      },
      {
        id: 'replicate',
        label: 'Replicate (Flux Schnell / SDXL)',
        configured: Boolean(config.media.replicateApiToken),
        envHint: 'REPLICATE_API_TOKEN',
      },
      {
        id: 'unsplash',
        label: 'Unsplash 免费高清实拍图库',
        configured: Boolean(config.media.unsplashAccessKey),
        envHint: 'UNSPLASH_ACCESS_KEY',
      },
      {
        id: 'mock',
        label: 'Mock 预览模式（零费用测试）',
        configured: true,
        envHint: '',
      },
    ],
    video: [
      {
        id: 'replicate',
        label: 'Replicate 视频生成 (Minimax / Kling / Wan)',
        configured: Boolean(config.media.replicateApiToken),
        envHint: 'REPLICATE_API_TOKEN',
      },
      {
        id: 'runway',
        label: 'Runway Gen-3 / Gen-4 API',
        configured: Boolean(config.media.runwayApiKey),
        envHint: 'RUNWAY_API_KEY',
      },
      {
        id: 'custom_webhook',
        label: '自定义视频 API (Kling / Seedance / Fal.ai / Sora 代理)',
        configured: Boolean(config.media.customVideoUrl),
        envHint: 'VIDEO_GEN_CUSTOM_URL',
      },
      {
        id: 'mock',
        label: 'Mock 示例视频（零费用测试）',
        configured: true,
        envHint: '',
      },
    ],
  };
}

export async function generateAiImage({ provider = 'unsplash', prompt, size = '1024x1024' }) {
  if (!prompt || prompt.trim().length < 2) {
    throw new Error('prompt is required');
  }

  if (provider === 'mock') {
    return {
      provider: 'mock',
      status: 'completed',
      assetUrl: `https://picsum.photos/seed/${encodeURIComponent(prompt.slice(0, 24))}/1200/675`,
      externalJobId: `mock-img-${Date.now()}`,
    };
  }

  if (provider === 'unsplash') {
    if (!config.media.unsplashAccessKey) {
      throw new Error('UNSPLASH_ACCESS_KEY is not configured in .env');
    }
    const resp = await axios.get('https://api.unsplash.com/search/photos', {
      params: { query: prompt, orientation: 'landscape', per_page: 3 },
      headers: { Authorization: `Client-ID ${config.media.unsplashAccessKey}` },
      timeout: 12_000,
    });
    const photo = resp.data?.results?.[0];
    if (!photo?.urls?.regular) {
      throw new Error('No Unsplash photo found for this prompt');
    }
    return {
      provider: 'unsplash',
      status: 'completed',
      assetUrl: photo.urls.regular,
      externalJobId: photo.id || '',
    };
  }

  if (provider === 'openai') {
    if (!config.media.openaiImageApiKey) {
      throw new Error('IMAGE_GEN_OPENAI_API_KEY is not configured in .env');
    }
    const base = config.media.openaiImageBaseUrl.replace(/\/$/, '');
    const resp = await axios.post(
      `${base}/images/generations`,
      {
        model: config.media.openaiImageModel,
        prompt,
        n: 1,
        size,
      },
      {
        headers: {
          Authorization: `Bearer ${config.media.openaiImageApiKey}`,
          'Content-Type': 'application/json',
        },
        timeout: 60_000,
      }
    );
    const item = resp.data?.data?.[0];
    const url = item?.url || (item?.b64_json ? `data:image/png;base64,${item.b64_json}` : '');
    if (!url) throw new Error('OpenAI-compatible image API returned no image URL');
    return { provider: 'openai', status: 'completed', assetUrl: url, externalJobId: '' };
  }

  if (provider === 'gemini') {
    if (!config.media.geminiApiKey) {
      throw new Error('GEMINI_API_KEY is not configured in .env');
    }
    const model = config.media.geminiImageModel;
    const resp = await axios.post(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:predict?key=${config.media.geminiApiKey}`,
      {
        instances: [{ prompt }],
        parameters: { sampleCount: 1, aspectRatio: '16:9' },
      },
      { headers: { 'Content-Type': 'application/json' }, timeout: 60_000 }
    );
    const b64 = resp.data?.predictions?.[0]?.bytesBase64Encoded;
    if (!b64) throw new Error('Gemini Imagen API returned no image payload');
    return {
      provider: 'gemini',
      status: 'completed',
      assetUrl: `data:image/png;base64,${b64}`,
      externalJobId: '',
    };
  }

  if (provider === 'replicate') {
    if (!config.media.replicateApiToken) {
      throw new Error('REPLICATE_API_TOKEN is not configured in .env');
    }
    const resp = await axios.post(
      `https://api.replicate.com/v1/models/${config.media.replicateImageModel}/predictions`,
      { input: { prompt, aspect_ratio: '16:9' } },
      {
        headers: {
          Authorization: `Bearer ${config.media.replicateApiToken}`,
          'Content-Type': 'application/json',
          Prefer: 'wait=55',
        },
        timeout: 60_000,
      }
    );
    const out = resp.data?.output;
    const url = Array.isArray(out) ? out[0] : typeof out === 'string' ? out : '';
    return {
      provider: 'replicate',
      status: url ? 'completed' : resp.data?.status || 'processing',
      assetUrl: url,
      externalJobId: resp.data?.id || '',
    };
  }

  throw new Error(`Unsupported image provider "${provider}"`);
}

export async function generateAiVideo({ provider = 'mock', prompt, duration = 5, aspectRatio = '16:9' }) {
  if (!prompt || prompt.trim().length < 2) {
    throw new Error('prompt is required');
  }

  if (provider === 'mock') {
    return {
      provider: 'mock',
      status: 'completed',
      assetUrl: 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4',
      externalJobId: `mock-vid-${Date.now()}`,
    };
  }

  if (provider === 'replicate') {
    if (!config.media.replicateApiToken) {
      throw new Error('REPLICATE_API_TOKEN is not configured in .env');
    }
    const resp = await axios.post(
      `https://api.replicate.com/v1/models/${config.media.replicateVideoModel}/predictions`,
      { input: { prompt } },
      {
        headers: {
          Authorization: `Bearer ${config.media.replicateApiToken}`,
          'Content-Type': 'application/json',
          Prefer: 'wait=55',
        },
        timeout: 65_000,
      }
    );
    const out = resp.data?.output;
    const url = Array.isArray(out) ? out[0] : typeof out === 'string' ? out : '';
    return {
      provider: 'replicate',
      status: url ? 'completed' : resp.data?.status || 'processing',
      assetUrl: url,
      externalJobId: resp.data?.id || '',
    };
  }

  if (provider === 'runway') {
    if (!config.media.runwayApiKey) {
      throw new Error('RUNWAY_API_KEY is not configured in .env');
    }
    const resp = await axios.post(
      'https://api.dev.runwayml.com/v1/text_to_video',
      {
        model: 'gen4_turbo',
        promptText: prompt,
        duration,
        ratio: aspectRatio === '9:16' ? '720:1280' : '1280:720',
      },
      {
        headers: {
          Authorization: `Bearer ${config.media.runwayApiKey}`,
          'X-Runway-Version': '2024-11-06',
          'Content-Type': 'application/json',
        },
        timeout: 30_000,
      }
    );
    return {
      provider: 'runway',
      status: 'processing',
      assetUrl: resp.data?.output?.[0] || '',
      externalJobId: resp.data?.id || '',
    };
  }

  if (provider === 'custom_webhook') {
    if (!config.media.customVideoUrl) {
      throw new Error('VIDEO_GEN_CUSTOM_URL is not configured in .env');
    }
    const headers = { 'Content-Type': 'application/json' };
    if (config.media.customVideoApiKey) {
      headers.Authorization = `Bearer ${config.media.customVideoApiKey}`;
    }
    const resp = await axios.post(
      config.media.customVideoUrl,
      { prompt, duration, aspect_ratio: aspectRatio },
      { headers, timeout: 65_000 }
    );
    const url = resp.data?.url || resp.data?.video_url || resp.data?.output?.[0] || '';
    return {
      provider: 'custom_webhook',
      status: url ? 'completed' : resp.data?.status || 'processing',
      assetUrl: url,
      externalJobId: String(resp.data?.id || resp.data?.task_id || ''),
    };
  }

  throw new Error(`Unsupported video provider "${provider}"`);
}
