const ALLOWED_ACTIONS = new Set([
  'gemini-3.8-flash:generateContent',
  'gemini-embedding-001:embedContent',
]);

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

interface PagesContext {
  request: Request;
  env: Record<string, string | undefined>;
  params: {
    path?: string | string[];
  };
}

export async function onRequest(context: PagesContext): Promise<Response> {
  const { request, env, params } = context;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }

  if (request.method !== 'POST') {
    return Response.json({ error: 'Method not allowed' }, { status: 405 });
  }

  const expectedPin = env.DROPKEEP_ACCESS_PIN?.trim();
  if (expectedPin) {
    const pinHeader = request.headers.get('x-dropkeep-pin') || '';
    const authHeader = request.headers.get('authorization') || '';
    const bearer = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';
    const provided = pinHeader || bearer;

    if (!provided || !constantTimeEqual(provided, expectedPin)) {
      return Response.json({ error: 'Unauthorized: invalid access PIN.' }, { status: 401 });
    }
  }

  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    return Response.json({ error: 'Server GEMINI_API_KEY is not configured.' }, { status: 500 });
  }

  const pathParam = Array.isArray(params.path) ? params.path.join('/') : params.path || '';
  const cleanPath = pathParam.replace(/^v1beta\/models\//, '').replace(/^models\//, '').replace(/^\/+/, '');

  if (!ALLOWED_ACTIONS.has(cleanPath)) {
    return Response.json({ error: 'Disallowed Gemini endpoint.' }, { status: 403 });
  }

  const body = await request.text();
  const upstream = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${cleanPath}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body,
    }
  );

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      'Content-Type': upstream.headers.get('Content-Type') || 'application/json',
    },
  });
}
