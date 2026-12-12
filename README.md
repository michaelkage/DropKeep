# DropKeep

DropKeep is a local-first notes workspace built with React, TypeScript, Vite and IndexedDB, with optional Google Drive sync and an optional Gemini-backed API.

## Open the app

**GitHub Pages:** [https://michaelkage.github.io/DropKeep/](https://michaelkage.github.io/DropKeep/)

The Pages deployment is published from `main` by GitHub Actions after repository Pages is configured to use **GitHub Actions**. A feature branch or draft pull request does not publish the live site.

## GitHub Pages architecture

GitHub Pages hosts the static frontend only. Browser-side notes, IndexedDB storage, offline/PWA behavior, local encryption, Google Drive client sync and portable workspace backup/restore work in the browser.

The Express server is not run by GitHub Pages. Gemini features, PIN sessions, the local CLI bridge and external capture require the optional separately hosted Node API. See [GitHub Pages deployment](docs/GITHUB_PAGES.md) for the API origin, CORS allow-list and deployment configuration.

## Local development

```bash
npm install
npm run dev
```

Run checks and production builds:

```bash
npm run lint
npm test
npm run build
GITHUB_PAGES=true npm run build
```

## Backups

Use **Settings → Export ZIP** for a portable workspace archive. It preserves active and trashed notes, eligible note history, folder records, tombstones, safe preferences and locally stored attachments. The access PIN is never exported. History for encrypted Sacred Vault notes is intentionally omitted until history storage is encrypted.

See [Workspace backup and restore](docs/WORKSPACE_BACKUP.md).

## Security and deployment

- Never put Gemini keys, API access PINs or server secrets in `VITE_*` variables.
- Keep the static frontend public; GitHub Pages is not private hosting.
- Configure the API's exact allowed frontend origin with `DROPKEEP_CORS_ORIGINS`.
- Browser geofence monitoring is subject to browser background throttling and is not an OS-level always-on geofence.

See [GitHub Pages deployment](docs/GITHUB_PAGES.md) and the [cloud storage and collaboration architecture](docs/CLOUD_STORAGE_ARCHITECTURE.md). The provider-neutral cloud contract, account-isolated IndexedDB namespaces, Supabase RLS schema bootstrap, Supabase browser adapter and provider-neutral sync engine are implemented and covered by protocol/unit tests. Provider sign-in, account/workspace UI integration, live remote sync activation, and the Neon API adapter remain outstanding. The SQL has not been applied to a live Supabase project. See [Supabase BYO-project setup](docs/SUPABASE_SETUP.md) and [cloud storage and collaboration architecture](docs/CLOUD_STORAGE_ARCHITECTURE.md).
