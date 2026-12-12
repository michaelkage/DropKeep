# DropKeep full workspace backups

Use **Settings → Export ZIP** to create a portable workspace backup. Unlike selected-note Markdown exports, the workspace ZIP includes:

- Active and trashed notes, including their deletion timestamps.
- Complete note version history for notes whose history is not protected by Sacred Vault.
- Note metadata, attachments stored locally, folders (including deleted-folder metadata), and purged-note tombstones.
- Safe app preferences, including theme, view/sort preferences, saved views and Sacred Vault verifier metadata.

The archive contains a lossless `dropkeep-workspace.json` snapshot plus readable Markdown files for active notes and binary attachment files. The JSON snapshot is authoritative during DropKeep-to-DropKeep restore.

## Restore

Open **Import → DropKeep Workspace (.zip / .json)**, select the ZIP, review the dry-run preview, and confirm. The importer merges notes by ID/content fingerprint rather than deleting existing data. It restores trash, folder metadata, tombstones and safe settings alongside imported notes. Existing API access PIN settings are never overwritten by an archive. Remote sync cursors are deliberately reset so the restored device does not assume it has the same Drive sync state as the source device.

## Security boundaries

- The API access PIN is never included in the ZIP.
- Encrypted Sacred Vault note content is exported as its encrypted placeholder plus the encrypted payload, even if the vault is unlocked during export.
- Attachments protected by Sacred Vault remain encrypted in the archive.
- **History for encrypted Sacred Vault notes is omitted.** The current vault implementation does not encrypt historical note versions, so exporting them would leak plaintext. This is an intentional safety trade-off until encrypted history storage is implemented.
- The archive is a user-controlled local file. Store it somewhere private, especially if it contains unencrypted notes.

The backup is local-first and works on the GitHub Pages build without a backend.
