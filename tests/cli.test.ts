import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = process.cwd();
const TSX_BIN = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const CLI_PATH = path.join(ROOT, 'src', 'cli.ts');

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

describe('DropKeep Agent CLI Integration', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dropkeep-cli-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('supports init, add, move, update, folders rename, search, and enforces Sacred lock guardrails', () => {
    const initRes = runCli(['init', '--json'], tmpDir);
    expect(initRes.status).toBe(0);

    // Add an unlocked note and a locked sacred note
    const addNormal = runCli(
      ['add', '--title', 'Sprint Plan', '--content', 'Ship auth refactor', '--folder', 'Work/Q4', '--tags', 'ops', '--json'],
      tmpDir
    );
    expect(addNormal.status).toBe(0);
    const normalId = (JSON.parse(addNormal.stdout) as { note: { id: string } }).note.id;

    const addLocked = runCli(
      ['add', '--title', 'Prod Env', '--content', 'SECRET=12345', '--lock', '--json'],
      tmpDir
    );
    expect(addLocked.status).toBe(0);
    const lockedId = (JSON.parse(addLocked.stdout) as { note: { id: string } }).note.id;

    // Attempting AI format or merge on locked note MUST exit with code 3
    const lockedFormat = runCli(['format', lockedId], tmpDir);
    expect(lockedFormat.status).toBe(3);

    const lockedMerge = runCli(['merge', lockedId, normalId], tmpDir);
    expect(lockedMerge.status).toBe(3);

    // Moving and renaming folder works cleanly
    const moveRes = runCli(['move', normalId, 'Work/Alpha', '--json'], tmpDir);
    expect(moveRes.status).toBe(0);
    expect(JSON.parse(moveRes.stdout).folder).toBe('Work/Alpha');

    const renameRes = runCli(['folders', 'rename', 'Work/Alpha', 'Work/Beta', '--json'], tmpDir);
    expect(renameRes.status).toBe(0);
    expect(JSON.parse(renameRes.stdout).renamedTo).toBe('Work/Beta');

    // Hybrid search locates the moved note via folder operator
    const searchRes = runCli(['search', 'folder:Work/Beta', 'auth', '--json'], tmpDir);
    expect(searchRes.status).toBe(0);
    const searchPayload = JSON.parse(searchRes.stdout) as { hits: Array<{ id: string; note: { id: string } }> };
    expect(searchPayload.hits).toHaveLength(1);
    expect(searchPayload.hits[0].note.id).toBe(normalId);
  });

  it('imports Markdown notes cleanly and supports workspace JSON export', () => {
    runCli(['init'], tmpDir);
    const mdPath = path.join(tmpDir, 'meeting.md');
    fs.writeFileSync(
      mdPath,
      '---\ntitle: Design Review\nfolder: Work/Design\ntags: [ui]\n---\nApprove token contrast',
      'utf8'
    );

    const imp = runCli(['import', mdPath, '--json'], tmpDir);
    expect(imp.status).toBe(0);
    expect(JSON.parse(imp.stdout).importedCount).toBe(1);

    const expPath = path.join(tmpDir, 'out.json');
    const exp = runCli(['export', expPath], tmpDir);
    expect(exp.status).toBe(0);
    const exported = JSON.parse(fs.readFileSync(expPath, 'utf8')) as { notes: Array<{ title: string }> };
    expect(exported.notes.some((n) => n.title === 'Design Review')).toBe(true);
  });
});
