export const config = {
  runtime: 'edge',
};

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

export default async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }

  if (req.method !== 'POST') {
    return Response.json({ error: 'Method not allowed' }, { status: 405 });
  }

  const expectedPin = process.env.DROPKEEP_ACCESS_PIN?.trim();
  if (expectedPin) {
    const pinHeader = req.headers.get('x-dropkeep-pin') || '';
    const authHeader = req.headers.get('authorization') || '';
    const bearer = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';
    const provided = pinHeader || bearer;

    if (!provided || !constantTimeEqual(provided, expectedPin)) {
      return Response.json({ error: 'Unauthorized: invalid access PIN.' }, { status: 401 });
    }
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return Response.json({ error: 'Server GEMINI_API_KEY is not configured.' }, { status: 500 });
  }

  const url = new URL(req.url);
  const rawPath = url.searchParams.get('path') || url.pathname.replace(/^\/api\/gemini\/?/, '');
  const cleanPath = rawPath.replace(/^v1beta\/models\//, '').replace(/^models\//, '').replace(/^\/+/, '');

  if (!ALLOWED_ACTIONS.has(cleanPath)) {
    return Response.json({ error: 'Disallowed Gemini endpoint.' }, { status: 403 });
  }

  const body = await req.text();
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
