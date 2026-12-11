# DropKeep external capture API

DropKeep exposes an optional local capture endpoint for browser extensions, bookmarklets and trusted companion clients.

## Enable it

Set DROPKEEP_ACCESS_PIN in the server environment and restart DropKeep. The endpoint deliberately returns 503 when no access PIN is configured. Do not expose this endpoint directly to the public internet.

## Request

Send a same-origin request to POST /api/capture:

\`\`\`http
POST /api/capture
Content-Type: application/json
X-DropKeep-PIN: your-configured-pin
\`\`\`

\`\`\`json
{
  "title": "Reference: Web Share API",
  "text": "Useful documentation for a future capture integration.",
  "url": "https://developer.mozilla.org/en-US/docs/Web/API/Navigator/share"
}
\`\`\`

At least one of title, text or url is required. URLs must use HTTP or HTTPS. Title is limited to 300 characters and text to 100,000 characters.

Successful requests return 201 with the new note ID. The note is appended to the local bridge workspace and broadcast to connected bridge clients. The endpoint is rate-limited and uses the existing bridge origin/PIN checks.

## Security notes

- Keep DROPKEEP_ACCESS_PIN secret and use HTTPS for remote access.
- Do not pass credentials, private tokens or sensitive content through third-party capture clients.
- The endpoint accepts text and URLs only; file upload and audio streaming are not part of this API.
