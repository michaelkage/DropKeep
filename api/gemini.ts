import { handleGeminiRequest } from '../src/server/geminiHandlers';

export const config = {
  runtime: 'edge',
};

export default async function handler(req: Request): Promise<Response> {
  return handleGeminiRequest(req, {
    apiKey: process.env.GEMINI_API_KEY,
    accessPin: process.env.DROPKEEP_ACCESS_PIN,
    preferredTextModel: process.env.GEMINI_TEXT_MODEL,
  });
}
