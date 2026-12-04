import { handleGeminiRequest } from '../../../src/server/geminiHandlers';

interface PagesContext {
  request: Request;
  env: Record<string, string | undefined>;
  params: {
    path?: string | string[];
  };
}

export async function onRequest(context: PagesContext): Promise<Response> {
  const { request, env, params } = context;
  const pathParam = Array.isArray(params.path) ? params.path.join('/') : params.path || '';
  const url = new URL(request.url);
  if (pathParam && !url.searchParams.has('path')) {
    url.searchParams.set('path', pathParam);
  }

  const normalizedReq = new Request(url.toString(), request);
  return handleGeminiRequest(normalizedReq, {
    apiKey: env.GEMINI_API_KEY,
    accessPin: env.DROPKEEP_ACCESS_PIN,
    preferredTextModel: env.GEMINI_TEXT_MODEL,
  });
}
