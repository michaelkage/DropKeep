import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import type { Note } from '../src/types/note';
import { handleGeminiRequest } from '../src/server/geminiHandlers';
import {
  createVaultRecoveryBundle,
  decryptVaultBlob,
  decryptVaultBytes,
  encryptVaultBlob,
  encryptVaultBytes,
  generateVaultRecoveryKey,
  isEncryptedVaultBytes,
  recoverPassphraseFromBundle,
} from '../src/lib/cryptoVault';
import { mergeNotesLWW, resolveSyncConflict } from '../src/lib/driveSync';
import {
  computeBacklinks,
  extractDueDateFromText,
  extractWikiLinks,
  formatDueAt,
} from '../src/lib/heuristics';
import { parseAppleNotesHtml } from '../src/lib/parsers/appleNotesParser';
import { parseBearArchiveZip, parseBearMarkdownNote } from '../src/lib/parsers/bearParser';
import { exportWorkspaceZipArchive } from '../src/lib/workspaceExporter';
import { FALLBACK_TEXT_MODEL, PRIMARY_TEXT_MODEL } from '../src/lib/geminiResilience';

const ROOT = process.cwd();
const TSX_BIN = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const CLI_PATH = path.join(ROOT, 'src', 'cli.ts');

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    id: overrides.id || 'note-1',
    title: overrides.title ?? 'Sample Note',
    content: overrides.content ?? 'Body text',
    folder: overrides.folder ?? 'Inbox',
    tags: overrides.tags ?? [],
    color: overrides.color ?? 'default',
    isPinned: overrides.isPinned ?? false,
    isArchived: overrides.isArchived ?? false,
    isLocked: overrides.isLocked ?? false,
    attachments: overrides.attachments ?? [],
    relatedNoteIds: overrides.relatedNoteIds ?? [],
    history: overrides.history ?? [],
    createdAt: overrides.createdAt ?? 1_000,
    updatedAt: overrides.updatedAt ?? 2_000,
    deletedAt: overrides.deletedAt ?? null,
    ...overrides,
  };
}

function runCli(args: string[], cwd: string): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(TSX_BIN, [CLI_PATH, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
    return {
      status: typeof e.status === 'number' ? e.status : 1,
      stdout: typeof e.stdout === 'string' ? e.stdout : e.stdout?.toString('utf8') || '',
      stderr: typeof e.stderr === 'string' ? e.stderr : e.stderr?.toString('utf8') || '',
    };
  }
}

describe('M4 Unified Gemini Handlers & PIN/Lock Guardrails', () => {
  it('enforces access PIN, locked-note guardrails, and falls back from 503 with User-Agent header', async () => {
    const unauthorizedReq = new Request('http://localhost/api/gemini/format', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Test', content: 'Hello', isLocked: false }),
    });
    const res401 = await handleGeminiRequest(unauthorizedReq, {
      apiKey: 'test-key',
      accessPin: 'secret-pin',
    });
    expect(res401.status).toBe(401);

    const lockedReq = new Request('http://localhost/api/gemini/format', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-dropkeep-pin': 'secret-pin',
      },
      body: JSON.stringify({ title: 'Prod Keys', content: 'TOKEN=123', isLocked: true }),
    });
    const res400 = await handleGeminiRequest(lockedReq, {
      apiKey: 'test-key',
      accessPin: 'secret-pin',
    });
    expect(res400.status).toBe(400);

    const seenModels: string[] = [];
    const seenHeaders: string[] = [];
    let capturedPrompt = '';

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = String(input);
      seenModels.push(urlStr);
      const headers = new Headers(init?.headers);
      seenHeaders.push(headers.get('User-Agent') || '');
      capturedPrompt = String(init?.body || '');

      if (urlStr.includes(PRIMARY_TEXT_MODEL)) {
        return new Response(
          JSON.stringify({
            error: { code: 503, message: 'High demand', status: 'UNAVAILABLE' },
          }),
          { status: 503, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      title: 'Refined Note',
                      formattedContent: '## Key Action\n- [ ] Ship update',
                      suggestedFolder: 'Work/Engineering',
                      suggestedTags: ['release'],
                      summary: 'Structured into checklist',
                      clarificationQuestions: [],
                      suggestedAdditions: [],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const validReq = new Request('http://localhost/api/gemini/format', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-pin',
      },
      body: JSON.stringify({
        title: 'Raw',
        content: 'ship update soon',
        isLocked: false,
        userGuidance: 'Turn into a concise action checklist',
        attachmentContext: '[OCR from diagram.png]: Ship update v2',
      }),
    });

    const res200 = await handleGeminiRequest(validReq, {
      apiKey: 'test-key',
      accessPin: 'secret-pin',
      fetchImpl: mockFetch,
    });
    expect(res200.status).toBe(200);
    const data = (await res200.json()) as { title: string; suggestedFolder: string };
    expect(data.title).toBe('Refined Note');
    expect(data.suggestedFolder).toBe('Work/Engineering');
    expect(seenHeaders.every((h) => h === 'aistudio-build')).toBe(true);
    expect(seenModels.some((u) => u.includes(PRIMARY_TEXT_MODEL))).toBe(true);
    expect(seenModels.some((u) => u.includes(FALLBACK_TEXT_MODEL))).toBe(true);
    expect(capturedPrompt).toContain('Turn into a concise action checklist');
    expect(capturedPrompt).toContain('[OCR from diagram.png]');
  });
});

describe('M5 & M14 Encrypted Binary Attachments & Vault Recovery Kit', () => {
  it('encrypts binary bytes & blobs with DKE1 envelope and recovers passphrase from Recovery Kit', async () => {
    const passphrase = 'sacred-vault-passphrase';
    const raw = new TextEncoder().encode('Confidential PDF bytes 12345');

    const encrypted = await encryptVaultBytes(raw, passphrase);
    expect(isEncryptedVaultBytes(encrypted)).toBe(true);
    expect(new TextDecoder().decode(encrypted)).not.toContain('Confidential PDF');

    // Double-encrypt call is idempotent
    const idempotent = await encryptVaultBytes(encrypted, passphrase);
    expect(idempotent.byteLength).toBe(encrypted.byteLength);

    const decrypted = await decryptVaultBytes(encrypted, passphrase);
    expect(Array.from(decrypted)).toEqual(Array.from(raw));
    await expect(decryptVaultBytes(encrypted, 'wrong-passphrase')).rejects.toThrow();

    const plainBlob = new Blob(['secret-png-binary'], { type: 'image/png' });
    const encBlob = await encryptVaultBlob(plainBlob, passphrase);
    const decBlob = await decryptVaultBlob(encBlob, passphrase, 'image/png');
    expect(decBlob.type).toBe('image/png');
    expect(await decBlob.text()).toBe('secret-png-binary');

    const recoveryKey = generateVaultRecoveryKey();
    expect(recoveryKey.startsWith('DKRK-')).toBe(true);
    const bundle = await createVaultRecoveryBundle(passphrase, 'c2FsdA==', recoveryKey);
    const recovered = await recoverPassphraseFromBundle(bundle, recoveryKey.toLowerCase());
    expect(recovered).toBe(passphrase);
    await expect(recoverPassphraseFromBundle(bundle, 'DKRK-WRONG-KEY1-ABCD-2345-EFGH')).rejects.toThrow();
  });
});

describe('M6 Interactive Sync Conflict Resolution', () => {
  it('resolves LWW conflicts with remote, local, and fork strategies', () => {
    const local = makeNote({
      id: 'n-1',
      title: 'Roadmap',
      content: 'Local draft',
      updatedAt: 5_000,
    });
    const remote = makeNote({
      id: 'n-1',
      title: 'Roadmap',
      content: 'Remote draft',
      folder: 'Work/Q1',
      updatedAt: 4_000,
    });
    const merged = mergeNotesLWW([local], [remote], {}, 3_000);
    expect(merged.conflicts).toHaveLength(1);
    const conflict = merged.conflicts[0];

    const forked = resolveSyncConflict({ notes: merged.notes, conflict, strategy: 'fork', now: 9_000 });
    expect(forked.notes).toHaveLength(2);
    expect(forked.forkedNoteId).toBeTruthy();
    expect(forked.notes.some((n) => n.content === 'Remote draft' && n.title.includes('(Conflict Copy)'))).toBe(true);

    const switchedRemote = resolveSyncConflict({ notes: merged.notes, conflict, strategy: 'remote', now: 9_500 });
    expect(switchedRemote.notes).toHaveLength(1);
    expect(switchedRemote.notes[0].content).toBe('Remote draft');
    expect(switchedRemote.notes[0].folder).toBe('Work/Q1');
    expect(switchedRemote.notes[0].history[0].content).toBe('Local draft');
  });
});

describe('M9 & M11 Wiki-Links, Backlinks, and Due Dates', () => {
  it('extracts wiki-links, computes backlinks, and parses/formats reminders', () => {
    const noteA = makeNote({
      id: 'a',
      title: 'Architecture Spec',
      content: 'Core system overview',
    });
    const noteB = makeNote({
      id: 'b',
      title: 'API Notes',
      content: 'See [[Architecture Spec]] and [[Deployment|Prod Deploy]]',
    });
    const noteC = makeNote({
      id: 'c',
      title: 'Unrelated',
      relatedNoteIds: ['a'],
      content: 'Linked via AI graph',
    });

    expect(extractWikiLinks(noteB.content)).toEqual(['Architecture Spec', 'Deployment']);
    const backlinks = computeBacklinks(noteA, [noteA, noteB, noteC]);
    expect(backlinks.map((n) => n.id).sort()).toEqual(['b', 'c']);

    const fixedNow = new Date(2026, 11, 4, 10, 0, 0).getTime();
    const rel = extractDueDateFromText('Call dentist in 2 hours', fixedNow);
    expect(rel?.dueAt).toBe(fixedNow + 2 * 3_600_000);

    const tmrw = extractDueDateFromText('Submit taxes tomorrow 9:30am', fixedNow);
    expect(tmrw).not.toBeNull();
    expect(new Date(tmrw!.dueAt).getHours()).toBe(9);
    expect(new Date(tmrw!.dueAt).getMinutes()).toBe(30);

    const formatted = formatDueAt(fixedNow + 3_600_000, fixedNow);
    expect(formatted.isToday).toBe(true);
    expect(formatted.overdue).toBe(false);
    expect(formatted.label).toContain('Today');
  });
});

describe('M13 Parsers (Apple Notes, Bear), ZIP Exporter & M11/M13 CLI', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropkeep-bp-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses Apple Notes HTML and Bear Markdown/.bear2bk archives with nested subfolders', async () => {
    const html = `<!doctype html>
<html><head><title>Weekend Trip</title></head>
<body>
  <h1>Weekend Trip</h1>
  <ul>
    <li><input type="checkbox" checked /> Book train</li>
    <li><input type="checkbox" /> Pack camera</li>
  </ul>
  <p>Remember #travel</p>
</body></html>`;

    const appleRes = await parseAppleNotesHtml({
      htmlText: html,
      relativePath: 'Apple Notes/Personal/Trips/Weekend Trip.html',
      existingHashes: new Set<string>(),
    });
    expect(appleRes.note?.title).toBe('Weekend Trip');
    expect(appleRes.note?.folder).toBe('Personal/Trips');
    expect(appleRes.note?.content).toContain('- [x] Book train');
    expect(appleRes.note?.content).toContain('- [ ] Pack camera');
    expect(appleRes.note?.tags).toContain('travel');

    const bearMd = `# Bear API Note\nCheck endpoint health #work/backend/cache\n![arch](assets/arch.png)`;
    const bearZip = new JSZip();
    bearZip.file('Bear API Note.md', bearMd);
    bearZip.file('assets/arch.png', new Uint8Array([137, 80, 78, 71]));
    const bearBuf = await bearZip.generateAsync({ type: 'uint8array' });

    const bearParsed = await parseBearArchiveZip({
      file: bearBuf,
      existingHashes: new Set<string>(),
      onAsset: async ({ bytes, fileName, mimeType }) => ({
        id: 'att-bear-1',
        name: fileName,
        mimeType,
        size: bytes.byteLength,
        createdAt: 1000,
      }),
    });
    expect(bearParsed.notes).toHaveLength(1);
    expect(bearParsed.notes[0].folder).toBe('work/backend/cache');
    expect(bearParsed.notes[0].attachments).toHaveLength(1);
    expect(bearParsed.importedAttachments).toBe(1);

    const bearSingle = await parseBearMarkdownNote({
      rawText: '# Quick Bear\nIdea #ideas/mobile',
      relativePath: 'Quick Bear.md',
      existingHashes: new Set<string>(),
    });
    expect(bearSingle.folder).toBe('ideas/mobile');
  });

  it('exports portable DropKeep ZIP archive preserving folders, frontmatter, and attachments', async () => {
    const n1 = makeNote({
      id: 'n-exp-1',
      title: 'Specs',
      content: '## Goals\n- Fast sync',
      folder: 'Work/Core',
      tags: ['sync'],
      attachments: [
        {
          id: 'att-1',
          name: 'diagram.txt',
          mimeType: 'text/plain',
          size: 11,
          localBlobKey: 'local-att-1',
          createdAt: 1000,
        },
      ],
    });
    const trashed = makeNote({ id: 'n-trashed', title: 'Trash', deletedAt: 5000 });

    const zipRes = await exportWorkspaceZipArchive({
      notes: [n1, trashed],
      folders: ['Inbox', 'Work/Core'],
      readAttachmentBytes: async (key) =>
        key === 'local-att-1' ? new TextEncoder().encode('hello diagram') : null,
    });
    expect(zipRes.exportedNotes).toBe(1);
    expect(zipRes.exportedAttachments).toBe(1);

    const loaded = await JSZip.loadAsync(zipRes.uint8);
    const mdText = await loaded.file('Work/Core/Specs.md')?.async('string');
    expect(mdText).toContain('folder: Work/Core');
    expect(mdText).toContain('## Goals');
    const attText = await loaded.file('attachments/n-exp-1/diagram.txt')?.async('string');
    expect(attText).toBe('hello diagram');
    expect(loaded.file('dropkeep-workspace.json')).not.toBeNull();
  });

  it('supports --due, --upcoming, apple/bear imports, and ZIP export in CLI', async () => {
    expect(runCli(['init'], tmpDir).status).toBe(0);

    const addDue = runCli(
      ['add', '--title', 'Pay Rent', '--content', 'Transfer funds', '--due', '2026-12-20 09:00', '--json'],
      tmpDir
    );
    expect(addDue.status).toBe(0);
    const dueId = (JSON.parse(addDue.stdout) as { note: Note }).note.id;
    expect((JSON.parse(addDue.stdout) as { note: Note }).note.dueAt).toBeTypeOf('number');

    const upcoming = runCli(['list', '--upcoming', '--json'], tmpDir);
    expect(upcoming.status).toBe(0);
    expect((JSON.parse(upcoming.stdout) as { notes: Note[] }).notes).toHaveLength(1);

    const htmlPath = path.join(tmpDir, 'apple-note.html');
    fs.writeFileSync(htmlPath, '<html><title>Apple Recipe</title><body><p>Add basil</p></body></html>', 'utf8');
    const impApple = runCli(['import', htmlPath, '--format', 'apple', '--json'], tmpDir);
    expect(impApple.status).toBe(0);
    expect(JSON.parse(impApple.stdout).importedCount).toBe(1);

    const zipOut = path.join(tmpDir, 'bundle.zip');
    const expZip = runCli(['export', zipOut, '--format', 'zip', '--json'], tmpDir);
    expect(expZip.status).toBe(0);
    expect(fs.existsSync(zipOut)).toBe(true);
    expect(JSON.parse(expZip.stdout).notes).toBe(2);

    const clearRes = runCli(['update', dueId, '--clear-due', '--json'], tmpDir);
    expect(clearRes.status).toBe(0);
    expect((JSON.parse(clearRes.stdout) as { note: Note }).note.dueAt).toBeNull();
  });
});
