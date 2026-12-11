# Deploy DropKeep on GitHub Pages

DropKeep now supports deployment as a static project site at:

`https://michaelkage.github.io/DropKeep/`

The GitHub Pages build uses the repository subpath as Vite's asset base. The web manifest, service-worker share target, notification links and static assets are also scoped to that subpath. Normal local and Express-hosted builds continue to use the domain root.

## Enable deployment

1. Open the repository's **Settings → Pages**.
2. Set the build and deployment source to **GitHub Actions**.
3. Merge the deployment workflow into `main` (or run **Deploy GitHub Pages** manually from Actions).
4. Wait for the **Deploy GitHub Pages** workflow to finish. The site URL is shown in the workflow's deployment environment.

The workflow builds `dist/` and publishes it with the official Pages artifact/deployment actions. It does not run the Express server.

## What works on GitHub Pages

- Notes, folders, tags, search, templates, drawing, attachments, reminders and other browser-side features.
- IndexedDB persistence and offline/PWA behavior.
- Google Drive sync, provided the Google OAuth client is configured for the deployed origin and the user signs in.
- Local-only notes and client-side vault encryption.

## Features that need a separate API

GitHub Pages cannot run Express, Node processes, server routes or secrets. Gemini-powered formatting, classification, transcription and embeddings, PIN sessions, the localhost/CLI bridge and the external capture API need a separately hosted DropKeep API.

To connect one:

1. Deploy the existing `server.ts` application to a Node-compatible host with HTTPS.
2. Set the GitHub repository variable `DROPKEEP_API_BASE_URL` to the API origin, for example `https://api.example.com` (no trailing slash). This value is injected at build time as `VITE_API_BASE_URL`.
3. Set `DROPKEEP_CORS_ORIGINS` on the API host to the exact frontend origin, for example `https://michaelkage.github.io`. Multiple origins can be comma-separated.
4. Configure the API host's required secrets independently, including `GEMINI_API_KEY`, `DROPKEEP_ACCESS_PIN` and a stable `DROPKEEP_SESSION_SECRET` where those features are enabled.
5. Re-run the Pages deployment workflow so the frontend is built with the API URL.

The API uses credentialed CORS with an explicit origin allow-list. Do not use `*` for credentialed access. Do not put API keys, access PINs or server secrets in `VITE_*` variables: Vite embeds those values in public browser assets.

## Important deployment limits

- The Pages site is public. It is not a private hosting environment and does not protect browser-delivered source code.
- A GitHub Pages deployment alone is a static client. It does not make server-only features available.
- Background geofence checks still depend on browser geolocation scheduling and the app remaining active; Pages does not change that limitation.
- Google OAuth and Drive API configuration must include the Pages origin and the relevant browser OAuth settings.
