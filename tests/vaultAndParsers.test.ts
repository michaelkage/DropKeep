import { describe, expect, it } from 'vitest';
import type { Attachment } from '../src/types/note';
import {
  createVaultVerifier,
  decryptVaultText,
  encryptVaultText,
  verifyVaultPassphrase,
} from '../src/lib/cryptoVault';
import { parseKeepJsonNote } from '../src/lib/parsers/keepParser';
import { parseMarkdownNote } from '../src/lib/parsers/markdownParser';
import { parseCsvNotes } from '../src/lib/parsers/csvParser';
import { parseEnexXml } from '../src/lib/parsers/enexParser';

describe('Sacred Vault WebCrypto Encryption', () => {
  it('encrypts, verifies, and decrypts Sacred text with PBKDF2 + AES-GCM', async () => {
    const passphrase = 'correct-horse-battery-staple';
    const secret = 'API_KEY=dk_live_987654321\nssh-ed25519 AAAA...';

    const { vaultSalt, vaultVerifier } = await createVaultVerifier(passphrase);
    expect(await verifyVaultPassphrase(passphrase, vaultVerifier)).toBe(true);
    expect(await verifyVaultPassphrase('wrong-passphrase', vaultVerifier)).toBe(false);

    const cipher = await encryptVaultText(secret, passphrase, vaultSalt);
    expect(cipher.ciphertext).not.toContain('dk_live');
    expect(await decryptVaultText(cipher, passphrase)).toBe(secret);
    await expect(decryptVaultText(cipher, 'wrong-passphrase')).rejects.toThrow();
  });
});

describe('Isomorphic Multi-App Parsers', () => {
  it('parses Google Keep JSON checklists, labels, and trashed guard', async () => {
    const hashes = new Set<string>();
    const parsed = await parseKeepJsonNote({
      jsonText: JSON.stringify({
        title: 'Packing List',
        listContent: [
          { text: 'Passport', isChecked: true },
          { text: 'Charger', isChecked: false },
        ],
        labels: [{ name: 'Travel/Japan' }],
        isPinned: true,
        color: 'BLUE',
      }),
      existingHashes: hashes,
    });

    expect(parsed.note).not.toBeNull();
    expect(parsed.note?.folder).toBe('Travel/Japan');
    expect(parsed.note?.isPinned).toBe(true);
    expect(parsed.note?.color).toBe('sky');
    expect(parsed.note?.content).toContain('- [x] Passport');
    expect(parsed.note?.content).toContain('- [ ] Charger');

    const trashed = await parseKeepJsonNote({
      jsonText: JSON.stringify({ title: 'Trash', textContent: 'bye', isTrashed: true }),
      existingHashes: hashes,
    });
    expect(trashed.note).toBeNull();
    expect(trashed.skippedTrashed).toBe(true);
  });

  it('parses Markdown frontmatter and strips Notion trailing UUIDs', async () => {
    const md = `---
title: Architecture Notes
folder: Engineering/Backend
tags: [postgres, cache]
pinned: true
locked: true
---
Primary DB connection details.`;

    const parsed = await parseMarkdownNote({
      rawText: md,
      relativePath: 'Obsidian/Architecture Notes 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d.md',
      existingHashes: new Set<string>(),
      defaultFolder: 'Imported',
      cleanNotionIds: true,
    });
    expect(parsed.note).not.toBeNull();
    expect(parsed.note?.title).toBe('Architecture Notes');
    expect(parsed.note?.folder).toBe('Engineering/Backend');
    expect(parsed.note?.tags).toEqual(['postgres', 'cache']);
    expect(parsed.note?.isPinned).toBe(true);
    expect(parsed.note?.isLocked).toBe(true);
    expect(parsed.note?.content).toBe('Primary DB connection details.');
  });

  it('parses CSV notes cleanly with quoted multiline fields', async () => {
    const csv = `title,content,folder,tags
"Q4 Goals","Line 1
Line 2",Work/Planning,"okr;q4"`;
    const result = await parseCsvNotes({
      csvText: csv,
      existingHashes: new Set<string>(),
      defaultFolder: 'CSV',
    });
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0].title).toBe('Q4 Goals');
    expect(result.notes[0].folder).toBe('Work/Planning');
    expect(result.notes[0].tags).toEqual(['okr', 'q4']);
    expect(result.notes[0].content).toContain('Line 2');
  });

  it('parses Evernote ENEX checklists and extracts base64 <resource> attachments', async () => {
    const helloBase64 = Buffer.from('hello attachment', 'utf8').toString('base64');
    const enex = `<?xml version="1.0" encoding="UTF-8"?>
<en-export>
  <note>
    <title>Runbook</title>
    <content><![CDATA[<en-note><en-todo checked="true"/>Verify TLS<div>Check logs</div></en-note>]]></content>
    <tag>ops</tag>
    <resource>
      <data encoding="base64">${helloBase64}</data>
      <mime>text/plain</mime>
      <resource-attributes><file-name>notes.txt</file-name></resource-attributes>
    </resource>
  </note>
</en-export>`;

    const capturedBytes: Uint8Array[] = [];
    const parsed = await parseEnexXml({
      xmlText: enex,
      existingHashes: new Set<string>(),
      onResource: async ({ bytes, mimeType, fileName, createdAt }): Promise<Attachment> => {
        capturedBytes.push(bytes);
        return {
          id: 'att-test-1',
          name: fileName,
          mimeType,
          size: bytes.byteLength,
          createdAt,
        };
      },
    });
    expect(parsed.notes).toHaveLength(1);
    expect(parsed.notes[0].title).toBe('Runbook');
    expect(parsed.notes[0].content).toContain('- [x] Verify TLS');
    expect(parsed.notes[0].tags).toEqual(['ops']);
    expect(parsed.importedAttachments).toBe(1);
    expect(parsed.notes[0].attachments).toHaveLength(1);
    expect(parsed.notes[0].attachments[0].name).toBe('notes.txt');
    expect(Buffer.from(capturedBytes[0]).toString('utf8')).toBe('hello attachment');
  });
});
