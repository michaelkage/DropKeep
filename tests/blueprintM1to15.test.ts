import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Note } from '../src/types/note';
import { migrateWorkspacePayload } from '../src/lib/schemaMigration';
import {
  computeNextRecurrence,
  getSnoozeTarget,
  splitHighlightMatches,
  truncateMarkdownLinesSafe,
} from '../src/lib/heuristics';
import { handleGeminiRequest } from '../src/server/geminiHandlers';
import {
  buildMarkdownWithFrontmatter,
  buildStandaloneHtmlNote,
} from '../src/lib/workspaceExporter';
import { previewImportArchive } from '../src/lib/noteImporters';
import {
  decryptVaultBytes,
  decryptVaultText,
  isEncryptedVaultBytes,
} from '../src/lib/cryptoVault';

const ROOT = process.cwd();
const TSX_BIN = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const CLI_PATH = path.join(ROOT, 'src', 'cli.ts');

function runCli(
  args: string[],
  cwd: string,
  stdinText?: string
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(TSX_BIN, [CLI_PATH, ...args], {
      cwd,
      encoding: 'utf8',
      input: stdinText,
      stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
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

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    id: overrides.id || 'note-bp-1',
    title: overrides.title ?? 'Blueprint Spec',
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
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    updatedAt: overrides.updatedAt ?? 1_700_000_050_000,
    deletedAt: overrides.deletedAt ?? null,
    ...overrides,
  };
}

describe('M3 Schema Migration & Corrupt Record Quarantine', () => {
  it('migrates legacy string folders, sanitizes partial notes, and quarantines invalid entries', () => {
    const rawWorkspace = {
      version: 0,
      folders: ['Inbox', 'Work/Projects', 42, { bad: true }],
      notes: [
        { id: 'n-ok', title: 'Valid', content: 'Hello', folder: '/Work//Q1/', tags: ['Dev', 'dev'] },
        { title: 'Missing ID' },
        'corrupt-string-entry',
      ],
      purgedNoteIds: { 'deleted-1': 12345, bad: 'nope' },
    };

    const migrated = migrateWorkspacePayload(rawWorkspace, 9999);
    expect(migrated.migratedFromVersion).toBe(0);
    expect(migrated.notes).toHaveLength(1);
    expect(migrated.notes[0].id).toBe('n-ok');
    expect(migrated.notes[0].folder).toBe('Work/Q1');
    expect(migrated.notes[0].tags).toEqual(['dev']);
    expect(migrated.folders.map((f) => f.name)).toEqual(['Inbox', 'Work/Projects']);
    expect(migrated.purgedNoteIds).toEqual({ 'deleted-1': 12345 });
    expect(migrated.quarantine).toHaveLength(4);
    expect(migrated.quarantine.filter((q) => q.entity === 'note')).toHaveLength(2);
    expect(migrated.quarantine.filter((q) => q.entity === 'folder')).toHaveLength(2);
  });
});

describe('M5 Search Highlighting & Fence-Safe Preview Truncation', () => {
  it('splits highlight matches case-insensitively and closes dangling code fences on truncation', () => {
    const segments = splitHighlightMatches('Review Alpha and alpha-sync specs', ['alpha']);
    expect(segments.filter((s) => s.matched).map((s) => s.text)).toEqual(['Alpha', 'alpha']);

    const markdown = [
      'Intro line',
      '```ts',
      'const a = 1;',
      'const b = 2;',
      'const c = 3;',
      '```',
      'Tail line',
    ].join('\n');
    const truncated = truncateMarkdownLinesSafe(markdown, 4);
    expect(truncated.truncated).toBe(true);
    expect(truncated.text.endsWith('```')).toBe(true);

    const short = truncateMarkdownLinesSafe('Line 1\nLine 2', 14);
    expect(short.truncated).toBe(false);
    expect(short.text).toBe('Line 1\nLine 2');
  });
});

describe('M7 & M9 Voice Memo Transcription Endpoint (gemini-3.5-transcribe)', () => {
  it('routes valid audio payloads to gemini-3.5-transcribe and rejects unsupported MIME types', async () => {
    const badMimeReq = new Request('http://localhost/api/gemini/transcribe-audio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'bad.txt',
        mimeType: 'text/plain',
        base64Data: Buffer.from('hello').toString('base64'),
      }),
    });
    const res400 = await handleGeminiRequest(badMimeReq, { apiKey: 'test-key' });
    expect(res400.status).toBe(400);

    let calledUrl = '';
    const mockFetch = (async (input: RequestInfo | URL) => {
      calledUrl = String(input);
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      transcript: 'Buy milk and review architecture.',
                      summary: '- Buy milk\n- Review architecture',
                      suggestedTags: ['Errands', 'Architecture'],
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

    const audioReq = new Request('http://localhost/api/gemini/transcribe-audio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'memo.webm',
        mimeType: 'audio/webm;codecs=opus',
        base64Data: Buffer.from('fake-webm-audio').toString('base64'),
      }),
    });

    const res200 = await handleGeminiRequest(audioReq, {
      apiKey: 'test-key',
      fetchImpl: mockFetch,
    });
    expect(res200.status).toBe(200);
    expect(calledUrl).toContain('gemini-3.5-transcribe');
    const json = (await res200.json()) as {
      transcript: string;
      summary: string;
      suggestedTags: string[];
    };
    expect(json.transcript).toBe('Buy milk and review architecture.');
    expect(json.summary).toContain('Buy milk');
    expect(json.suggestedTags).toEqual(['errands', 'architecture']);
  });
});

describe('M10 Recurrence & Reminder Snooze Calculations', () => {
  it('computes daily, weekday (skipping weekend), weekly, monthly clamped recurrences, and snooze targets', () => {
    // Friday Dec 4, 2026 09:00
    const fridayMorning = new Date(2026, 11, 4, 9, 0, 0).getTime();

    const nextDaily = computeNextRecurrence(fridayMorning, 'daily', fridayMorning);
    expect(new Date(nextDaily!).getDate()).toBe(5);

    const nextWeekday = computeNextRecurrence(fridayMorning, 'weekdays', fridayMorning);
    // Skips Sat Dec 5 & Sun Dec 6 -> Mon Dec 7
    expect(new Date(nextWeekday!).getDay()).toBe(1);
    expect(new Date(nextWeekday!).getDate()).toBe(7);

    const nextWeekly = computeNextRecurrence(fridayMorning, 'weekly', fridayMorning);
    expect(new Date(nextWeekly!).getDate()).toBe(11);

    // Jan 31 -> Feb 28 (non-leap year 2026)
    const jan31 = new Date(2026, 0, 31, 9, 0, 0).getTime();
    const nextMonthly = computeNextRecurrence(jan31, 'monthly', jan31);
    expect(new Date(nextMonthly!).getMonth()).toBe(1);
    expect(new Date(nextMonthly!).getDate()).toBe(28);

    expect(getSnoozeTarget('15m', fridayMorning)).toBe(fridayMorning + 15 * 60_000);
    expect(getSnoozeTarget('1h', fridayMorning)).toBe(fridayMorning + 60 * 60_000);
    const tmrw9 = new Date(getSnoozeTarget('tomorrow9am', fridayMorning));
    expect(tmrw9.getDate()).toBe(5);
    expect(tmrw9.getHours()).toBe(9);
    expect(tmrw9.getMinutes()).toBe(0);
  });
});

describe('M13 Markdown/HTML Single-Note Exports & Dry-Run Import Preview', () => {
  it('generates Markdown YAML frontmatter, standalone HTML, and previews imports cleanly', async () => {
    const sample = makeNote({
      title: 'Release Checklist',
      folder: 'Work/Release',
      tags: ['launch', 'qa'],
      recurrence: 'weekly',
      dueAt: 1_765_000_000_000,
      content: '## Steps\n- [x] Build\n- [ ] Tag **v2.0** ==ready==',
    });

    const md = buildMarkdownWithFrontmatter(sample);
    expect(md).toContain('folder: Work/Release');
    expect(md).toContain('recurrence: weekly');
    expect(md).toContain('# Release Checklist');

    const html = buildStandaloneHtmlNote(sample);
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<title>Release Checklist</title>');
    expect(html).toContain('<strong>v2.0</strong>');
    expect(html).toContain('<mark>ready</mark>');

    const mdFile = new File(['---\ntitle: Imported Spec\n---\nSome content'], 'spec.md', {
      type: 'text/markdown',
    });
    const preview = await previewImportArchive([mdFile], [sample], 'markdown');
    expect(preview.totalNotes).toBe(1);
    expect(preview.sampleTitles).toEqual(['Imported Spec']);
  });
});

describe('M10 & M14 CLI Stdin, Dry-Run, Attach & Cross-Compatible AES-256-GCM Vault', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropkeep-m14-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('supports --stdin, --recurrence, --dry-run, attach list|add|extract, and vault encrypt/verify/decrypt compatible with WebCrypto', async () => {
    expect(runCli(['init'], tmpDir).status).toBe(0);

    // 1. Add note via --stdin JSON & --recurrence
    const addRes = runCli(
      ['add', '--stdin', '--lock', '--json'],
      tmpDir,
      JSON.stringify({
        title: 'API Secrets',
        content: 'STRIPE_KEY=sk_test_12345',
        folder: 'Work/Security',
        tags: ['secrets'],
        dueAt: 1_765_000_000_000,
        recurrence: 'monthly',
      })
    );
    expect(addRes.status).toBe(0);
    const noteId = (JSON.parse(addRes.stdout) as { note: Note }).note.id;

    // 2. Second unlocked note + --dry-run delete leaves workspace intact
    const addRes2 = runCli(
      ['add', '--title', 'Scratch', '--content', 'Temp note', '--json'],
      tmpDir
    );
    const scratchId = (JSON.parse(addRes2.stdout) as { note: Note }).note.id;

    const delDry = runCli(['delete', scratchId, '--dry-run', '--json'], tmpDir);
    expect(delDry.status).toBe(0);
    expect(JSON.parse(delDry.stdout).dryRun).toBe(true);
    const stillPresent = runCli(['get', scratchId, '--json'], tmpDir);
    expect(stillPresent.status).toBe(0);

    // 3. Attach binary file to locked note before encryption, then encrypt vault
    const sampleFile = path.join(tmpDir, 'cert.txt');
    fs.writeFileSync(sampleFile, 'PRIVATE-CERT-PAYLOAD-V1', 'utf8');
    const attAdd = runCli(['attach', 'add', noteId, sampleFile, '--json'], tmpDir);
    expect(attAdd.status).toBe(0);
    const attId = (JSON.parse(attAdd.stdout) as { attachment: { id: string } }).attachment.id;

    const attList = runCli(['attach', 'list', noteId, '--json'], tmpDir);
    expect(attList.status).toBe(0);
    expect(JSON.parse(attList.stdout).count).toBe(1);

    const passphrase = 'cli-vault-pass-99';
    const encRes = runCli(['vault', 'encrypt', '--passphrase', passphrase, '--json'], tmpDir);
    expect(encRes.status).toBe(0);
    expect(JSON.parse(encRes.stdout).encryptedNotesCount).toBe(1);
    expect(JSON.parse(encRes.stdout).encryptedAttsCount).toBe(1);

    // 4. Verify CLI-generated ciphertext & DKE1 blob decrypt cleanly using browser WebCrypto module (cryptoVault.ts)
    const wsRaw = JSON.parse(
      fs.readFileSync(path.join(tmpDir, '.dropkeep', 'workspace.json'), 'utf8')
    ) as { notes: Note[] };
    const encryptedNote = wsRaw.notes.find((n) => n.id === noteId)!;
    expect(encryptedNote.isEncrypted).toBe(true);
    expect(encryptedNote.encryptedPayload).toBeTruthy();

    const browserDecryptedText = await decryptVaultText(
      encryptedNote.encryptedPayload!,
      passphrase
    );
    expect(browserDecryptedText).toBe('STRIPE_KEY=sk_test_12345');

    const attBlobKey = encryptedNote.attachments[0].localBlobKey!;
    const diskBytes = fs.readFileSync(
      path.join(tmpDir, '.dropkeep', 'attachments', attBlobKey.slice(3))
    );
    expect(isEncryptedVaultBytes(diskBytes)).toBe(true);
    const browserDecryptedAtt = await decryptVaultBytes(diskBytes, passphrase);
    expect(new TextDecoder().decode(browserDecryptedAtt)).toBe('PRIVATE-CERT-PAYLOAD-V1');

    // 5. Extract encrypted attachment via CLI and decrypt workspace via CLI
    const extractedOut = path.join(tmpDir, 'restored-cert.txt');
    const extRes = runCli(
      ['attach', 'extract', noteId, attId, extractedOut, '--passphrase', passphrase, '--json'],
      tmpDir
    );
    expect(extRes.status).toBe(0);
    expect(fs.readFileSync(extractedOut, 'utf8')).toBe('PRIVATE-CERT-PAYLOAD-V1');

    const verifyRes = runCli(['vault', 'verify', '--passphrase', passphrase, '--json'], tmpDir);
    expect(verifyRes.status).toBe(0);
    expect(JSON.parse(verifyRes.stdout).verified).toBe(true);

    const decRes = runCli(['vault', 'decrypt', '--passphrase', passphrase, '--json'], tmpDir);
    expect(decRes.status).toBe(0);
    expect(JSON.parse(decRes.stdout).decryptedNotesCount).toBe(1);
    expect(JSON.parse(decRes.stdout).decryptedAttsCount).toBe(1);
  });
});
