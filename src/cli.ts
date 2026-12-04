#!/usr/bin/env tsx
import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import JSZip from 'jszip';
import { GoogleGenAI, Type } from '@google/genai';
import type {
  Attachment,
  EncryptedPayload,
  FolderItem,
  FormatNoteResult,
  Note,
  NoteColor,
  NoteRecurrence,
  NoteVersion,
  SmartOrganizePlan,
} from './types/note';
import {
  buildFolderTree,
  ensureFolderHierarchy,
  isFolderOrDescendant,
  normalizeFolderPath,
  renameFolderHierarchy,
  type FolderTreeNode,
} from './lib/folders';
import { extractDueDateFromText, extractUrls, looksLikeSacredContent } from './lib/heuristics';
import { parseKeepJsonNote } from './lib/parsers/keepParser';
import { parseMarkdownNote } from './lib/parsers/markdownParser';
import { parseCsvNotes } from './lib/parsers/csvParser';
import { parseEnexXml } from './lib/parsers/enexParser';
import { parseAppleNotesHtml } from './lib/parsers/appleNotesParser';
import { parseBearArchiveZip, parseBearMarkdownNote } from './lib/parsers/bearParser';
import { exportWorkspaceZipArchive } from './lib/workspaceExporter';
import { searchNotesHybrid } from './lib/searchEngine';
import { mergeFoldersLWW, mergeNotesLWW, mergePurgedIds } from './lib/driveSync';
import {
  filterEligibleNotesForClean,
  normalizeClarificationQuestions,
  normalizeSuggestedAdditions,
} from './lib/aiCleanHelpers';
import {
  PRIMARY_EMBEDDING_MODEL,
  getTextModelChain,
  parseGeminiError,
  withModelRetryAndFallback,
} from './lib/geminiResilience';

interface WorkspaceFile {
  app: 'DropKeep';
  version: 1;
  exportedAt: string;
  folders: FolderItem[];
  notes: Note[];
  purgedNoteIds?: Record<string, number>;
  vaultSalt?: string;
  vaultVerifier?: EncryptedPayload;
}

type CliImportFormat =
  | 'auto'
  | 'keep'
  | 'markdown'
  | 'evernote'
  | 'notion'
  | 'apple'
  | 'bear'
  | 'dropkeep';

const DEFAULT_CLI_FOLDERS: FolderItem[] = [
  { id: 'folder-inbox', name: 'Inbox', createdAt: 1700000000000, updatedAt: 1700000000000 },
  { id: 'folder-work', name: 'Work', createdAt: 1700000001000, updatedAt: 1700000001000 },
  { id: 'folder-work-projects', name: 'Work/Projects', createdAt: 1700000001500, updatedAt: 1700000001500 },
  { id: 'folder-personal', name: 'Personal', createdAt: 1700000002000, updatedAt: 1700000002000 },
  { id: 'folder-reference', name: 'Reference', createdAt: 1700000003000, updatedAt: 1700000003000 },
];

class CliError extends Error {
  code: string;
  exitCode: number;
  constructor(message: string, code = 'CLI_ERROR', exitCode = 1) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
  }
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input.trim(), 'utf8').digest('hex').slice(0, 32);
}

function l2Normalize(vec: number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) sumSq += vec[i] * vec[i];
  const norm = Math.sqrt(sumSq);
  return norm === 0 ? vec : vec.map((v) => v / norm);
}

function cloneDefaultFolders(): FolderItem[] {
  return DEFAULT_CLI_FOLDERS.map((f) => ({ ...f }));
}

function loadWorkspace(wsPath: string): WorkspaceFile {
  if (!fs.existsSync(wsPath)) {
    return {
      app: 'DropKeep',
      version: 1,
      exportedAt: new Date().toISOString(),
      folders: cloneDefaultFolders(),
      notes: [],
      purgedNoteIds: {},
    };
  }
  const raw = fs.readFileSync(wsPath, 'utf8');
  const parsed = JSON.parse(raw) as Partial<WorkspaceFile>;
  return {
    app: 'DropKeep',
    version: 1,
    exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : new Date().toISOString(),
    folders:
      Array.isArray(parsed.folders) && parsed.folders.length > 0
        ? parsed.folders
        : cloneDefaultFolders(),
    notes: Array.isArray(parsed.notes) ? parsed.notes : [],
    purgedNoteIds: parsed.purgedNoteIds && typeof parsed.purgedNoteIds === 'object' ? parsed.purgedNoteIds : {},
    vaultSalt: typeof parsed.vaultSalt === 'string' ? parsed.vaultSalt : undefined,
    vaultVerifier: parsed.vaultVerifier && typeof parsed.vaultVerifier === 'object' ? parsed.vaultVerifier : undefined,
  };
}

function saveWorkspace(wsPath: string, ws: WorkspaceFile): void {
  const dir = path.dirname(wsPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const payload: WorkspaceFile = {
    app: 'DropKeep',
    version: 1,
    exportedAt: new Date().toISOString(),
    folders: ws.folders,
    notes: ws.notes,
    purgedNoteIds: ws.purgedNoteIds || {},
    ...(ws.vaultSalt ? { vaultSalt: ws.vaultSalt } : {}),
    ...(ws.vaultVerifier ? { vaultVerifier: ws.vaultVerifier } : {}),
  };
  fs.writeFileSync(wsPath, JSON.stringify(payload, null, 2), 'utf8');
}

const VAULT_PBKDF2_ITERATIONS = 210_000;
const VAULT_VERIFIER_PLAINTEXT = 'DROPKEEP_VAULT_OK_V1';
const VAULT_BINARY_MAGIC = Buffer.from([0x44, 0x4b, 0x45, 0x31]); // 'DKE1'
const ENCRYPTED_PLACEHOLDER = '[Encrypted Sacred Note]';

function deriveVaultKeyNode(passphrase: string, saltBytes: Buffer): Buffer {
  return crypto.pbkdf2Sync(passphrase, saltBytes, VAULT_PBKDF2_ITERATIONS, 32, 'sha256');
}

function encryptVaultTextNode(
  plaintext: string,
  passphrase: string,
  saltBase64?: string
): EncryptedPayload {
  const saltBytes = saltBase64 ? Buffer.from(saltBase64, 'base64') : crypto.randomBytes(16);
  const key = deriveVaultKeyNode(passphrase, saltBytes);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: 1,
    iv: iv.toString('base64'),
    salt: saltBytes.toString('base64'),
    ciphertext: Buffer.concat([enc, tag]).toString('base64'),
  };
}

function decryptVaultTextNode(payload: EncryptedPayload, passphrase: string): string {
  const saltBytes = Buffer.from(payload.salt, 'base64');
  const iv = Buffer.from(payload.iv, 'base64');
  const raw = Buffer.from(payload.ciphertext, 'base64');
  if (raw.byteLength < 16) {
    throw new CliError('Corrupt encrypted payload.', 'VAULT_DECRYPT_FAILED', 1);
  }
  const tag = raw.subarray(raw.byteLength - 16);
  const ciphertext = raw.subarray(0, raw.byteLength - 16);
  const key = deriveVaultKeyNode(passphrase, saltBytes);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function isEncryptedVaultBuffer(buf: Buffer): boolean {
  return buf.byteLength >= 48 && buf.subarray(0, 4).equals(VAULT_BINARY_MAGIC);
}

function encryptVaultBytesNode(
  plainBytes: Buffer,
  passphrase: string,
  saltBase64?: string
): Buffer {
  if (isEncryptedVaultBuffer(plainBytes)) {
    return Buffer.from(plainBytes);
  }
  const saltBytes = saltBase64 ? Buffer.from(saltBase64, 'base64') : crypto.randomBytes(16);
  const key = deriveVaultKeyNode(passphrase, saltBytes);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plainBytes), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([VAULT_BINARY_MAGIC, saltBytes.subarray(0, 16), iv, enc, tag]);
}

function decryptVaultBytesNode(encryptedBytes: Buffer, passphrase: string): Buffer {
  if (!isEncryptedVaultBuffer(encryptedBytes)) {
    return encryptedBytes;
  }
  const saltBytes = encryptedBytes.subarray(4, 20);
  const iv = encryptedBytes.subarray(20, 32);
  const body = encryptedBytes.subarray(32);
  const tag = body.subarray(body.byteLength - 16);
  const ciphertext = body.subarray(0, body.byteLength - 16);
  const key = deriveVaultKeyNode(passphrase, saltBytes);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function verifyVaultPassphraseNode(passphrase: string, verifier: EncryptedPayload): boolean {
  try {
    return decryptVaultTextNode(verifier, passphrase) === VAULT_VERIFIER_PLAINTEXT;
  } catch {
    return false;
  }
}

function guessMimeFromExt(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  const map: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf',
    '.webm': 'audio/webm',
    '.wav': 'audio/wav',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.ogg': 'audio/ogg',
    '.md': 'text/markdown',
    '.txt': 'text/plain',
    '.json': 'application/json',
    '.csv': 'text/csv',
  };
  return map[ext] || 'application/octet-stream';
}

function makeVersion(note: Note, reason: NoteVersion['reason']): NoteVersion {
  return {
    id: `ver-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    title: note.title,
    content: note.content,
    timestamp: Date.now(),
    reason,
  };
}

function readStdinIfDash(val: string | undefined): string {
  if (val === undefined) return '';
  if (val === '-') {
    return fs.readFileSync(0, 'utf8');
  }
  return val;
}

function readStdinStructured(): {
  title?: string;
  content?: string;
  folder?: string;
  tags?: string[];
  dueAt?: number | null;
  recurrence?: NoteRecurrence;
} {
  const raw = fs.readFileSync(0, 'utf8');
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      return {
        title: typeof parsed.title === 'string' ? parsed.title : undefined,
        content: typeof parsed.content === 'string' ? parsed.content : undefined,
        folder: typeof parsed.folder === 'string' ? parsed.folder : undefined,
        tags: Array.isArray(parsed.tags)
          ? parsed.tags.map((t) => String(t).trim().toLowerCase().replace(/^#/, '')).filter(Boolean)
          : undefined,
        dueAt: typeof parsed.dueAt === 'number' || parsed.dueAt === null ? parsed.dueAt : undefined,
        recurrence:
          typeof parsed.recurrence === 'string'
            ? parseRecurrenceFlag(parsed.recurrence)
            : undefined,
      };
    } catch {
      // Fallback to raw text content
    }
  }
  return { content: raw };
}

function parseRecurrenceFlag(raw: string | undefined): NoteRecurrence | undefined {
  if (raw === undefined) return undefined;
  const clean = raw.trim().toLowerCase();
  if (
    clean === 'none' ||
    clean === 'daily' ||
    clean === 'weekdays' ||
    clean === 'weekly' ||
    clean === 'monthly'
  ) {
    return clean;
  }
  throw new CliError(
    `Invalid --recurrence "${raw}". Expected none, daily, weekdays, weekly, or monthly.`,
    'INVALID_RECURRENCE'
  );
}

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  const booleanFlags = new Set([
    'json',
    'stdin',
    'dry-run',
    'pin',
    'unpin',
    'lock',
    'unlock',
    'archive',
    'unarchive',
    'archived',
    'trashed',
    'locked',
    'upcoming',
    'clear-due',
    'permanent',
    'apply',
    'auto-sort',
    'semantic',
    'help',
    'h',
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx > 2) {
        flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
      } else {
        const key = arg.slice(2);
        if (booleanFlags.has(key)) {
          flags.set(key, true);
        } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
          flags.set(key, argv[i + 1]);
          i += 1;
        } else {
          flags.set(key, true);
        }
      }
    } else if (arg === '-h') {
      flags.set('help', true);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function getStrFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const v = flags.get(key);
  return typeof v === 'string' ? v : undefined;
}

function getBoolFlag(flags: Map<string, string | boolean>, key: string): boolean {
  return flags.get(key) === true;
}

function parseDueInput(raw: string): number | null {
  const clean = raw.trim();
  if (!clean || clean.toLowerCase() === 'none' || clean.toLowerCase() === 'clear') {
    return null;
  }
  const nl = extractDueDateFromText(clean);
  if (nl) return nl.dueAt;
  const parsed = Date.parse(clean);
  if (Number.isFinite(parsed)) return parsed;
  throw new CliError(
    `Invalid --due date/time "${raw}". Use ISO date (2026-12-10 09:00) or natural phrase ("tomorrow 9am", "in 2 hours").`,
    'INVALID_DUE'
  );
}

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new CliError(
      'GEMINI_API_KEY environment variable is required for AI commands (format, classify, organize, embed, search --semantic, --auto-sort).',
      'MISSING_GEMINI_API_KEY',
      2
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function wrapCliGeminiError(err: unknown): never {
  const parsed = parseGeminiError(err);
  throw new CliError(
    parsed.userMessage,
    parsed.grpcStatus || 'AI_ERROR',
    parsed.retryable ? 4 : 1
  );
}

async function aiEmbedText(text: string): Promise<number[]> {
  const ai = getAiClient();
  try {
    const { result: res } = await withModelRetryAndFallback({
      models: [PRIMARY_EMBEDDING_MODEL],
      maxAttemptsPerModel: 4,
      baseDelayMs: 650,
      invoke: (model) =>
        ai.models.embedContent({
          model,
          contents: text.slice(0, 8000),
          config: { outputDimensionality: 768 },
        }),
    });
    const values = res.embeddings?.[0]?.values;
    if (!values || values.length === 0) {
      throw new CliError('Empty embedding returned from Gemini.', 'EMBED_ERROR', 1);
    }
    return l2Normalize(values);
  } catch (err) {
    if (err instanceof CliError) throw err;
    wrapCliGeminiError(err);
  }
}

async function aiClassifyNote(params: {
  title: string;
  content: string;
  tags: string[];
  existingFolders: string[];
}): Promise<{ suggestedFolder: string; suggestedTags: string[]; suggestedTitle: string; reason: string }> {
  const ai = getAiClient();
  const folderList = params.existingFolders.join(', ') || 'Inbox';
  const prompt = [
    'Classify this personal note into the best folder or subfolder path.',
    'RULES:',
    `1. Reuse an existing folder/subfolder from [${folderList}] whenever it fits well.`,
    '2. If a dedicated subfolder makes the hierarchy noticeably clearer, suggest a clean 2-level path like "Work/Engineering", "Personal/Health", or "Reference/Snippets".',
    '3. Return up to 3 concise lowercase topic tags and an optional short title ONLY if the current title is empty.',
    '4. Never rewrite or modify the note text itself.',
    '',
    `Current title: ${params.title}`,
    `Current tags: ${params.tags.join(', ')}`,
    `Note text:\n${params.content.slice(0, 2000)}`,
  ].join('\n');

  try {
    const { result: response } = await withModelRetryAndFallback({
      models: getTextModelChain(process.env.GEMINI_TEXT_MODEL),
      maxAttemptsPerModel: 3,
      baseDelayMs: 600,
      invoke: (model) =>
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            systemInstruction: 'You are DropKeep auto-folder router. Return valid JSON matching the schema.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                suggestedFolder: { type: Type.STRING },
                suggestedTags: { type: Type.ARRAY, items: { type: Type.STRING } },
                suggestedTitle: { type: Type.STRING },
                reason: { type: Type.STRING },
              },
              required: ['suggestedFolder', 'suggestedTags', 'suggestedTitle', 'reason'],
            },
          },
        }),
    });

    return JSON.parse((response.text ?? '{}').trim()) as {
      suggestedFolder: string;
      suggestedTags: string[];
      suggestedTitle: string;
      reason: string;
    };
  } catch (err) {
    if (err instanceof CliError) throw err;
    wrapCliGeminiError(err);
  }
}

async function aiFormatNote(params: {
  note: Note;
  existingFolders: string[];
}): Promise<FormatNoteResult> {
  if (params.note.isLocked) {
    throw new CliError(
      `Note "${params.note.id}" has Sacred Lock enabled (isLocked=true). Unlock it first or omit formatting.`,
      'LOCKED_NOTE_GUARDRAIL',
      3
    );
  }
  const ai = getAiClient();
  const folderList = params.existingFolders.join(', ') || 'Inbox';
  const prompt = [
    'Reorganize and clean up this personal note into crisp, structured Markdown.',
    'STRICT RULES:',
    '1. Preserve 100% of factual details: URLs, numbers, commands, code snippets, names, dates, prices, and caveats.',
    '2. Use clean Markdown: ## section headings where helpful, bullet lists, and - [ ] checkboxes for actionable tasks.',
    '3. Keep uncertain deletions/changes intact inside `formattedContent` and add entries to `clarificationQuestions` asking before deleting or changing ambiguous lines.',
    '4. Populate `suggestedAdditions` with 0-4 helpful opt-in additions (missing context, next steps, warnings). Do NOT insert them into formattedContent.',
    `5. Prefer an existing folder or subfolder from [${folderList}] if appropriate, or suggest "Parent/Subfolder".`,
    '',
    `Current title: ${params.note.title}`,
    `Current folder: ${params.note.folder}`,
    `Current tags: ${params.note.tags.join(', ')}`,
    '',
    'Original note content:',
    params.note.content,
  ].join('\n');

  try {
    const { result: response } = await withModelRetryAndFallback({
      models: getTextModelChain(process.env.GEMINI_TEXT_MODEL),
      maxAttemptsPerModel: 3,
      baseDelayMs: 600,
      invoke: (model) =>
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            systemInstruction:
              'You are DropKeep, a meticulous personal knowledge organizer. Return valid JSON matching the schema.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                title: { type: Type.STRING },
                formattedContent: { type: Type.STRING },
                suggestedFolder: { type: Type.STRING },
                suggestedTags: { type: Type.ARRAY, items: { type: Type.STRING } },
                summary: { type: Type.STRING },
                clarificationQuestions: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      id: { type: Type.STRING },
                      kind: { type: Type.STRING },
                      targetSnippet: { type: Type.STRING },
                      question: { type: Type.STRING },
                      reason: { type: Type.STRING },
                      options: {
                        type: Type.ARRAY,
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            id: { type: Type.STRING },
                            label: { type: Type.STRING },
                            action: { type: Type.STRING },
                            replacementText: { type: Type.STRING },
                          },
                          required: ['id', 'label', 'action'],
                        },
                      },
                    },
                    required: ['id', 'kind', 'targetSnippet', 'question', 'reason', 'options'],
                  },
                },
                suggestedAdditions: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      id: { type: Type.STRING },
                      category: { type: Type.STRING },
                      title: { type: Type.STRING },
                      contentToAdd: { type: Type.STRING },
                      reason: { type: Type.STRING },
                    },
                    required: ['id', 'category', 'title', 'contentToAdd', 'reason'],
                  },
                },
              },
              required: [
                'title',
                'formattedContent',
                'suggestedFolder',
                'suggestedTags',
                'summary',
                'clarificationQuestions',
                'suggestedAdditions',
              ],
            },
          },
        }),
    });

    const parsed = JSON.parse((response.text ?? '{}').trim()) as FormatNoteResult;
    return {
      ...parsed,
      clarificationQuestions: normalizeClarificationQuestions(parsed.clarificationQuestions),
      suggestedAdditions: normalizeSuggestedAdditions(parsed.suggestedAdditions),
    };
  } catch (err) {
    if (err instanceof CliError) throw err;
    wrapCliGeminiError(err);
  }
}

async function aiOrganizeWorkspace(notes: Note[], folders: string[]): Promise<SmartOrganizePlan> {
  const active = notes.filter((n) => !n.deletedAt && !n.isArchived && !n.isEncrypted);
  if (active.length === 0) {
    return { folderMoves: [], mergeProposals: [], linkProposals: [] };
  }
  const lockedIds = new Set(active.filter((n) => n.isLocked).map((n) => n.id));
  const ai = getAiClient();
  const digestNotes = active.slice(0, 60).map((n) => ({
    id: n.id,
    title: n.title || 'Untitled',
    folder: n.folder || 'Inbox',
    tags: n.tags,
    isLocked: n.isLocked,
    excerpt: n.content.slice(0, 600),
  }));

  const prompt = [
    'Analyze these active personal notes and propose clean workspace organization.',
    'HARD RULES:',
    '1. folderMoves: Suggest cleaner folder or hierarchical subfolder paths (e.g. "Work/API", "Personal/Travel") and tag assignments.',
    '2. mergeProposals: ONLY propose merging unlocked notes (isLocked === false). NEVER include any note where isLocked === true in mergeProposals.',
    '3. linkProposals: Propose complementary note pairs that should cross-link via relatedNoteIds.',
    '',
    `Existing folders: ${folders.join(', ')}`,
    `Notes JSON: ${JSON.stringify(digestNotes)}`,
  ].join('\n');

  let response;
  try {
    ({ result: response } = await withModelRetryAndFallback({
      models: getTextModelChain(process.env.GEMINI_TEXT_MODEL),
      maxAttemptsPerModel: 3,
      baseDelayMs: 650,
      invoke: (model) =>
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            systemInstruction: 'You are DropKeep Smart Organize. Return structured JSON proposals. Never propose merging locked notes.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                folderMoves: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      noteId: { type: Type.STRING },
                      suggestedFolder: { type: Type.STRING },
                      suggestedTags: { type: Type.ARRAY, items: { type: Type.STRING } },
                      reason: { type: Type.STRING },
                    },
                    required: ['noteId', 'suggestedFolder', 'suggestedTags', 'reason'],
                  },
                },
                mergeProposals: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      targetNoteId: { type: Type.STRING },
                      sourceNoteIds: { type: Type.ARRAY, items: { type: Type.STRING } },
                      mergedTitle: { type: Type.STRING },
                      mergedContent: { type: Type.STRING },
                      reason: { type: Type.STRING },
                    },
                    required: ['targetNoteId', 'sourceNoteIds', 'mergedTitle', 'mergedContent', 'reason'],
                  },
                },
                linkProposals: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      noteIdA: { type: Type.STRING },
                      noteIdB: { type: Type.STRING },
                      reason: { type: Type.STRING },
                    },
                    required: ['noteIdA', 'noteIdB', 'reason'],
                  },
                },
              },
              required: ['folderMoves', 'mergeProposals', 'linkProposals'],
            },
          },
        }),
    }));
  } catch (err) {
    if (err instanceof CliError) throw err;
    wrapCliGeminiError(err);
  }

  const parsed = JSON.parse((response.text ?? '{}').trim()) as {
    folderMoves?: Array<{ noteId: string; suggestedFolder: string; suggestedTags: string[]; reason: string }>;
    mergeProposals?: Array<{
      targetNoteId: string;
      sourceNoteIds: string[];
      mergedTitle: string;
      mergedContent: string;
      reason: string;
    }>;
    linkProposals?: Array<{ noteIdA: string; noteIdB: string; reason: string }>;
  };

  return {
    folderMoves: (parsed.folderMoves || []).map((m) => ({
      ...m,
      isLocked: lockedIds.has(m.noteId),
    })),
    mergeProposals: (parsed.mergeProposals || []).filter(
      (m) =>
        !lockedIds.has(m.targetNoteId) &&
        Array.isArray(m.sourceNoteIds) &&
        m.sourceNoteIds.length > 0 &&
        m.sourceNoteIds.every((id) => !lockedIds.has(id) && id !== m.targetNoteId)
    ),
    linkProposals: (parsed.linkProposals || []).filter((l) => l.noteIdA !== l.noteIdB),
  };
}

function collectFilesRecursively(targetPath: string): Array<{ fullPath: string; relPath: string }> {
  const abs = path.resolve(targetPath);
  if (!fs.existsSync(abs)) {
    throw new CliError(`Import path does not exist: ${targetPath}`, 'ENOENT', 1);
  }
  const stat = fs.statSync(abs);
  if (stat.isFile()) {
    return [{ fullPath: abs, relPath: path.basename(abs) }];
  }
  const results: Array<{ fullPath: string; relPath: string }> = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) results.push({ fullPath: full, relPath: rel });
    }
  };
  walk(abs, '');
  return results;
}

function formatTreeText(nodes: FolderTreeNode[]): string[] {
  const lines: string[] = [];
  const walk = (node: FolderTreeNode, indent: string) => {
    lines.push(`${indent}- ${node.path} (${node.totalCount})`);
    node.children.forEach((c) => walk(c, `${indent}  `));
  };
  nodes.forEach((n) => walk(n, ''));
  return lines;
}

function printOutput(data: unknown, textLines: string[], jsonMode: boolean) {
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  } else {
    process.stdout.write(`${textLines.join('\n')}\n`);
  }
}

function printHelp(jsonMode: boolean) {
  const schema = {
    cli: 'dropkeep',
    workspaceEnv: 'DROPKEEP_WORKSPACE',
    defaultWorkspace: '.dropkeep/workspace.json',
    guardrails: {
      isLocked:
        'Notes with isLocked=true block AI text rewrites (`format`) and merges (`organize`, `merge`). Folder/tag classification leaves content untouched.',
    },
    commands: [
      'init [--workspace <path>] [--json]',
      'status [--workspace <path>] [--json]',
      'schema [--json]',
      'list [--folder <path>] [--tag <tag>] [--archived] [--trashed] [--locked] [--upcoming] [--query <q>] [--json]',
      'search <query> [--semantic] [--json]',
      'get <id> [--json]',
      'add [--title <t>] [--content <text|->] [--stdin] [--folder <path>] [--tags <a,b>] [--due <when>] [--recurrence none|daily|weekdays|weekly|monthly] [--pin] [--lock] [--auto-sort] [--json]',
      'update <id> [--title <t>] [--content <text|->] [--append <text>] [--stdin] [--folder <path>] [--tags <a,b>] [--due <when>|--clear-due] [--recurrence <mode>] [--pin|--unpin] [--lock|--unlock] [--archive|--unarchive] [--json]',
      'move <id> <folderPath> [--json]',
      'merge <targetId> <sourceId...> [--dry-run] [--json]',
      'delete <id> [--permanent] [--dry-run] [--json]',
      'restore <id> [--version <versionId>] [--json]',
      'history <id> [--json]',
      'attach list <id> [--json]',
      'attach add <id> <filePath> [--passphrase <p>] [--json]',
      'attach extract <id> <attachmentId> <outPath> [--passphrase <p>] [--json]',
      'vault status|verify|encrypt|decrypt [--passphrase <p>] [--json]',
      'folders list|add|tree|rename [path] [newPath] [--json]',
      'import <path...> [--format auto|keep|markdown|evernote|notion|apple|bear|dropkeep] [--json]',
      'export <outPath> [--format json|zip] [--json]',
      'embed [--json]',
      'format <id> [--apply] [--json]',
      'clean-all [--folder <path>] [--apply] [--dry-run] [--json]',
      'classify <id> [--apply] [--json]',
      'organize [--apply] [--dry-run] [--json]',
      'sync [--bridge <url>] [--pin <pin>] [--direction both|push|pull] [--json]',
    ],
  };

  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(schema, null, 2)}\n`);
    return;
  }

  process.stdout.write(
    [
      'DropKeep CLI — AI-Agent & Terminal Workspace Interface',
      '',
      'Usage: dropkeep <command> [args] [--workspace <path>] [--json]',
      `Default workspace: ${schema.defaultWorkspace} (override with --workspace or DROPKEEP_WORKSPACE)`,
      '',
      'Commands:',
      ...schema.commands.map((c) => `  ${c}`),
      '',
      'Guardrail:',
      `  ${schema.guardrails.isLocked}`,
      '',
    ].join('\n')
  );
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const jsonMode = getBoolFlag(flags, 'json');
  const command = positionals[0] || 'help';

  if (command === 'help' || getBoolFlag(flags, 'help')) {
    printHelp(jsonMode);
    return;
  }

  if (command === 'schema') {
    printHelp(true);
    return;
  }

  const wsPath = path.resolve(
    getStrFlag(flags, 'workspace') || process.env.DROPKEEP_WORKSPACE || '.dropkeep/workspace.json'
  );
  const attachmentsDir = path.join(path.dirname(wsPath), 'attachments');

  const saveNodeAttachment = (
    bytes: Uint8Array,
    fileName: string,
    mimeType: string,
    createdAt: number
  ): Attachment => {
    if (!fs.existsSync(attachmentsDir)) {
      fs.mkdirSync(attachmentsDir, { recursive: true });
    }
    const attId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const safeName = path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_');
    const storedName = `${attId}_${safeName}`;
    fs.writeFileSync(path.join(attachmentsDir, storedName), bytes);
    return {
      id: attId,
      name: fileName,
      mimeType,
      size: bytes.byteLength,
      localBlobKey: `fs:${storedName}`,
      createdAt,
    };
  };

  if (command === 'init') {
    const ws = loadWorkspace(wsPath);
    saveWorkspace(wsPath, ws);
    printOutput(
      { ok: true, workspace: wsPath, notes: ws.notes.length, folders: ws.folders.length },
      [`Initialized DropKeep workspace at ${wsPath} (${ws.notes.length} notes, ${ws.folders.length} folders).`],
      jsonMode
    );
    return;
  }

  const ws = loadWorkspace(wsPath);

  if (command === 'status') {
    const active = ws.notes.filter((n) => !n.deletedAt && !n.isArchived);
    const summary = {
      ok: true,
      workspace: wsPath,
      exists: fs.existsSync(wsPath),
      totalNotes: ws.notes.length,
      activeNotes: active.length,
      pinnedNotes: active.filter((n) => n.isPinned).length,
      lockedNotes: active.filter((n) => n.isLocked).length,
      embeddedNotes: active.filter((n) => Array.isArray(n.embedding) && n.embedding.length > 0).length,
      archivedNotes: ws.notes.filter((n) => !n.deletedAt && n.isArchived).length,
      trashedNotes: ws.notes.filter((n) => Boolean(n.deletedAt)).length,
      purgedTombstones: Object.keys(ws.purgedNoteIds || {}).length,
      folders: ws.folders.filter((f) => !f.deletedAt).map((f) => f.name),
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    };
    printOutput(
      summary,
      [
        `Workspace: ${wsPath}`,
        `Active: ${summary.activeNotes} | Pinned: ${summary.pinnedNotes} | Locked: ${summary.lockedNotes} | Embedded: ${summary.embeddedNotes} | Trash: ${summary.trashedNotes}`,
        `Folders (${summary.folders.length}): ${summary.folders.join(', ')}`,
      ],
      jsonMode
    );
    return;
  }

  if (command === 'list') {
    const folderFilter = getStrFlag(flags, 'folder');
    const tagFilter = getStrFlag(flags, 'tag')?.toLowerCase().replace(/^#/, '');
    const query = getStrFlag(flags, 'query')?.toLowerCase();
    const showArchived = getBoolFlag(flags, 'archived');
    const showTrashed = getBoolFlag(flags, 'trashed');
    const onlyLocked = getBoolFlag(flags, 'locked');
    const onlyUpcoming = getBoolFlag(flags, 'upcoming');

    const base = ws.notes.filter((n) => {
      if (showTrashed) return Boolean(n.deletedAt);
      if (n.deletedAt) return false;
      if (showArchived) return n.isArchived;
      if (n.isArchived) return false;
      if (folderFilter && !isFolderOrDescendant(n.folder || 'Inbox', folderFilter)) return false;
      if (tagFilter && !n.tags.some((t) => t.toLowerCase() === tagFilter)) return false;
      if (onlyLocked && !n.isLocked) return false;
      if (onlyUpcoming && typeof n.dueAt !== 'number') return false;
      return true;
    });

    const matched = query
      ? searchNotesHybrid({ notes: base, rawQuery: query }).map((h) => h.note)
      : onlyUpcoming
      ? [...base].sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity))
      : [...base].sort((a, b) => Number(b.isPinned) - Number(a.isPinned) || b.updatedAt - a.updatedAt);

    printOutput(
      { ok: true, count: matched.length, notes: matched },
      matched.length === 0
        ? ['No matching notes.']
        : matched.map(
            (n) =>
              `${n.id}  [${n.folder}]${n.isPinned ? ' *PIN' : ''}${n.isLocked ? ' [LOCKED]' : ''}${
                typeof n.dueAt === 'number' ? ` [DUE ${new Date(n.dueAt).toISOString().slice(0, 16)}]` : ''
              }  ${n.title || '(Untitled)'}`
          ),
      jsonMode
    );
    return;
  }

  if (command === 'search') {
    const rawQuery = positionals.slice(1).join(' ').trim();
    if (!rawQuery) {
      throw new CliError('Usage: dropkeep search <query> [--semantic] [--json]', 'MISSING_ARG');
    }
    const active = ws.notes.filter((n) => !n.deletedAt && !n.isArchived);
    let queryEmbedding: number[] | null = null;
    if (getBoolFlag(flags, 'semantic') && process.env.GEMINI_API_KEY) {
      queryEmbedding = await aiEmbedText(rawQuery);
    }
    const hits = searchNotesHybrid({
      notes: active,
      rawQuery,
      queryEmbedding,
    });

    printOutput(
      {
        ok: true,
        query: rawQuery,
        semanticUsed: Boolean(queryEmbedding),
        count: hits.length,
        hits: hits.map((h) => ({
          id: h.note.id,
          title: h.note.title,
          folder: h.note.folder,
          score: Number(h.score.toFixed(3)),
          matchedIn: h.matchedIn,
          note: h.note,
        })),
      },
      hits.length === 0
        ? ['No matching notes.']
        : hits.map(
            (h) =>
              `${h.note.id}  (${h.score.toFixed(2)} via ${h.matchedIn.join(',') || 'filter'})  [${h.note.folder}]  ${
                h.note.title || '(Untitled)'
              }`
          ),
      jsonMode
    );
    return;
  }

  if (command === 'get') {
    const id = positionals[1];
    if (!id) throw new CliError('Usage: dropkeep get <id>', 'MISSING_ARG');
    const note = ws.notes.find((n) => n.id === id);
    if (!note) throw new CliError(`Note not found: ${id}`, 'NOT_FOUND');
    printOutput(
      { ok: true, note },
      [
        `ID: ${note.id}`,
        `Title: ${note.title || '(Untitled)'}`,
        `Folder: ${note.folder} | Tags: ${note.tags.join(', ') || 'none'} | Locked: ${note.isLocked} | Pinned: ${note.isPinned}${
          typeof note.dueAt === 'number' ? ` | Due: ${new Date(note.dueAt).toISOString()}` : ''
        }`,
        '---',
        note.content,
      ],
      jsonMode
    );
    return;
  }

  if (command === 'add') {
    const now = Date.now();
    const stdinData = getBoolFlag(flags, 'stdin') ? readStdinStructured() : {};
    const title = getStrFlag(flags, 'title') ?? stdinData.title ?? '';
    const contentFlag = getStrFlag(flags, 'content');
    const content =
      contentFlag !== undefined ? readStdinIfDash(contentFlag) : (stdinData.content ?? '');
    if (!title.trim() && !content.trim()) {
      throw new CliError('Provide --title, --content, or --stdin.', 'EMPTY_NOTE');
    }

    let folder = normalizeFolderPath(getStrFlag(flags, 'folder') || stdinData.folder || 'Inbox');
    const rawTags = getStrFlag(flags, 'tags');
    let tags =
      rawTags !== undefined
        ? rawTags
            .split(',')
            .map((t) => t.trim().toLowerCase().replace(/^#/, ''))
            .filter(Boolean)
        : (stdinData.tags || []);

    const sacred = looksLikeSacredContent(content);
    const isLocked = getBoolFlag(flags, 'lock');
    let finalTitle = title;
    const dueFlag = getStrFlag(flags, 'due');
    const dueAt =
      dueFlag !== undefined
        ? parseDueInput(dueFlag)
        : stdinData.dueAt !== undefined
        ? stdinData.dueAt
        : extractDueDateFromText(`${title}\n${content}`)?.dueAt ?? null;
    const recurrence =
      parseRecurrenceFlag(getStrFlag(flags, 'recurrence')) || stdinData.recurrence || 'none';

    if (getBoolFlag(flags, 'auto-sort')) {
      const existingFolders = ws.folders.filter((f) => !f.deletedAt).map((f) => f.name);
      const res = await aiClassifyNote({ title, content, tags, existingFolders });
      folder = normalizeFolderPath(res.suggestedFolder || folder);
      if (!finalTitle.trim() && res.suggestedTitle) finalTitle = res.suggestedTitle;
      tags = Array.from(new Set([...tags, ...(res.suggestedTags || []).map((t) => t.toLowerCase())]));
    }

    const note: Note = {
      id: `note-${now}-${Math.random().toString(36).slice(2, 8)}`,
      title: finalTitle,
      content,
      folder,
      tags,
      color: 'default',
      isPinned: getBoolFlag(flags, 'pin'),
      isArchived: false,
      isLocked,
      dueAt,
      recurrence,
      attachments: [],
      relatedNoteIds: [],
      history: [],
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };

    ws.folders = ensureFolderHierarchy([folder], ws.folders);
    ws.notes.unshift(note);
    saveWorkspace(wsPath, ws);

    printOutput(
      {
        ok: true,
        note,
        urlsDetected: extractUrls(content),
        sacredHeuristic: sacred,
      },
      [
        `Created ${note.id} in [${note.folder}]${note.isLocked ? ' (Sacred Locked)' : ''}${
          typeof note.dueAt === 'number'
            ? ` · Due ${new Date(note.dueAt).toISOString()}${note.recurrence && note.recurrence !== 'none' ? ` (${note.recurrence})` : ''}`
            : ''
        }`,
        sacred.isSacred && !note.isLocked ? `Hint: ${sacred.reason} — consider --lock.` : '',
      ].filter(Boolean),
      jsonMode
    );
    return;
  }

  if (command === 'update') {
    const id = positionals[1];
    if (!id) throw new CliError('Usage: dropkeep update <id> [options]', 'MISSING_ARG');
    const idx = ws.notes.findIndex((n) => n.id === id);
    if (idx < 0) throw new CliError(`Note not found: ${id}`, 'NOT_FOUND');

    const note = ws.notes[idx];
    const stdinData = getBoolFlag(flags, 'stdin') ? readStdinStructured() : {};
    const nextTitle = getStrFlag(flags, 'title') ?? stdinData.title;
    const nextContentFlag = getStrFlag(flags, 'content');
    const appendFlag = getStrFlag(flags, 'append');
    const nextFolderFlag = getStrFlag(flags, 'folder') ?? stdinData.folder;
    const nextTagsFlag = getStrFlag(flags, 'tags');
    const dueFlag = getStrFlag(flags, 'due');
    const clearDue = getBoolFlag(flags, 'clear-due');
    const recurrenceFlag = parseRecurrenceFlag(getStrFlag(flags, 'recurrence'));

    const updatedTitle = nextTitle !== undefined ? nextTitle : note.title;
    let updatedContent = note.content;
    if (nextContentFlag !== undefined) {
      updatedContent = readStdinIfDash(nextContentFlag);
    } else if (stdinData.content !== undefined && appendFlag === undefined) {
      updatedContent = stdinData.content;
    }
    if (appendFlag !== undefined) {
      const addText = readStdinIfDash(appendFlag);
      updatedContent = updatedContent ? `${updatedContent.trimEnd()}\n\n${addText}` : addText;
    }

    const changedText = updatedTitle !== note.title || updatedContent !== note.content;
    const history = changedText ? [makeVersion(note, 'manual'), ...(note.history || [])].slice(0, 40) : note.history;

    const folder = nextFolderFlag ? normalizeFolderPath(nextFolderFlag) : note.folder;
    const tags =
      nextTagsFlag !== undefined
        ? nextTagsFlag
            .split(',')
            .map((t) => t.trim().toLowerCase().replace(/^#/, ''))
            .filter(Boolean)
        : stdinData.tags !== undefined
        ? stdinData.tags
        : note.tags;

    const nextDueAt = clearDue
      ? null
      : dueFlag !== undefined
      ? parseDueInput(dueFlag)
      : stdinData.dueAt !== undefined
      ? stdinData.dueAt
      : note.dueAt;

    const updated: Note = {
      ...note,
      title: updatedTitle,
      content: updatedContent,
      folder,
      tags,
      dueAt: nextDueAt,
      recurrence: recurrenceFlag ?? stdinData.recurrence ?? note.recurrence,
      remindedAt: dueFlag !== undefined || clearDue ? undefined : note.remindedAt,
      isPinned: getBoolFlag(flags, 'pin') ? true : getBoolFlag(flags, 'unpin') ? false : note.isPinned,
      isLocked: getBoolFlag(flags, 'lock') ? true : getBoolFlag(flags, 'unlock') ? false : note.isLocked,
      isArchived: getBoolFlag(flags, 'archive') ? true : getBoolFlag(flags, 'unarchive') ? false : note.isArchived,
      history,
      updatedAt: Date.now(),
    };

    ws.notes[idx] = updated;
    ws.folders = ensureFolderHierarchy([folder], ws.folders);
    saveWorkspace(wsPath, ws);

    printOutput(
      { ok: true, note: updated },
      [`Updated ${updated.id} [${updated.folder}] (history entries: ${updated.history.length})`],
      jsonMode
    );
    return;
  }

  if (command === 'move') {
    const id = positionals[1];
    const dest = positionals[2];
    if (!id || !dest) throw new CliError('Usage: dropkeep move <id> <folderPath>', 'MISSING_ARG');
    const idx = ws.notes.findIndex((n) => n.id === id);
    if (idx < 0) throw new CliError(`Note not found: ${id}`, 'NOT_FOUND');
    const normalized = normalizeFolderPath(dest);
    ws.notes[idx] = { ...ws.notes[idx], folder: normalized, updatedAt: Date.now() };
    ws.folders = ensureFolderHierarchy([normalized], ws.folders);
    saveWorkspace(wsPath, ws);
    printOutput(
      { ok: true, noteId: id, folder: normalized },
      [`Moved ${id} -> [${normalized}]`],
      jsonMode
    );
    return;
  }

  if (command === 'merge') {
    const targetId = positionals[1];
    const sourceIds = positionals.slice(2);
    if (!targetId || sourceIds.length === 0) {
      throw new CliError('Usage: dropkeep merge <targetId> <sourceId...>', 'MISSING_ARG');
    }
    const target = ws.notes.find((n) => n.id === targetId);
    if (!target) throw new CliError(`Target note not found: ${targetId}`, 'NOT_FOUND');
    if (target.isLocked) {
      throw new CliError(
        `Cannot merge into Sacred Locked note "${targetId}".`,
        'LOCKED_NOTE_GUARDRAIL',
        3
      );
    }

    const sources: Note[] = [];
    for (const sid of sourceIds) {
      if (sid === targetId) continue;
      const s = ws.notes.find((n) => n.id === sid);
      if (!s) throw new CliError(`Source note not found: ${sid}`, 'NOT_FOUND');
      if (s.isLocked) {
        throw new CliError(
          `Cannot merge Sacred Locked source note "${sid}".`,
          'LOCKED_NOTE_GUARDRAIL',
          3
        );
      }
      sources.push(s);
    }
    if (sources.length === 0) {
      throw new CliError('Provide at least one distinct source note ID.', 'MISSING_ARG');
    }

    const dryRun = getBoolFlag(flags, 'dry-run');
    const now = Date.now();
    const additions = sources
      .map((s) => [s.title.trim(), s.content.trim()].filter(Boolean).join('\n'))
      .filter(Boolean);
    const mergedContent = [target.content.trim(), ...additions].filter(Boolean).join('\n\n');

    if (dryRun) {
      printOutput(
        {
          ok: true,
          dryRun: true,
          targetId: target.id,
          mergedSourceIds: sources.map((s) => s.id),
          previewContentLength: mergedContent.length,
        },
        [
          `[dry-run] Would merge ${sources.length} note(s) into ${target.id} (result length ${mergedContent.length} chars).`,
        ],
        jsonMode
      );
      return;
    }

    target.history = [makeVersion(target, 'merge'), ...(target.history || [])].slice(0, 40);
    target.content = mergedContent;
    target.tags = Array.from(new Set([...target.tags, ...sources.flatMap((s) => s.tags)]));
    target.attachments = [...(target.attachments || []), ...sources.flatMap((s) => s.attachments || [])];
    target.updatedAt = now;

    for (const s of sources) {
      s.deletedAt = now;
      s.isPinned = false;
      s.updatedAt = now;
    }

    saveWorkspace(wsPath, ws);
    printOutput(
      { ok: true, targetId: target.id, mergedSourceIds: sources.map((s) => s.id), note: target },
      [`Merged ${sources.length} note(s) into ${target.id} (snapshot saved in History).`],
      jsonMode
    );
    return;
  }

  if (command === 'delete') {
    const id = positionals[1];
    if (!id) throw new CliError('Usage: dropkeep delete <id> [--permanent] [--dry-run]', 'MISSING_ARG');
    const idx = ws.notes.findIndex((n) => n.id === id);
    if (idx < 0) throw new CliError(`Note not found: ${id}`, 'NOT_FOUND');

    const permanent = getBoolFlag(flags, 'permanent');
    const dryRun = getBoolFlag(flags, 'dry-run');
    if (dryRun) {
      printOutput(
        {
          ok: true,
          dryRun: true,
          action: permanent ? 'permanent-delete' : 'move-to-trash',
          noteId: id,
          title: ws.notes[idx].title,
        },
        [`[dry-run] Would ${permanent ? 'permanently delete' : 'move to Trash'} ${id}.`],
        jsonMode
      );
      return;
    }

    if (permanent) {
      const now = Date.now();
      ws.notes.splice(idx, 1);
      ws.purgedNoteIds = { ...(ws.purgedNoteIds || {}), [id]: now };
      saveWorkspace(wsPath, ws);
      printOutput({ ok: true, deletedPermanent: id, purgedAt: now }, [`Permanently deleted ${id}`], jsonMode);
      return;
    }

    const now = Date.now();
    ws.notes[idx] = { ...ws.notes[idx], deletedAt: now, isPinned: false, updatedAt: now };
    saveWorkspace(wsPath, ws);
    printOutput({ ok: true, trashed: id, deletedAt: now }, [`Moved ${id} to Trash`], jsonMode);
    return;
  }

  if (command === 'history') {
    const id = positionals[1];
    if (!id) throw new CliError('Usage: dropkeep history <id>', 'MISSING_ARG');
    const note = ws.notes.find((n) => n.id === id);
    if (!note) throw new CliError(`Note not found: ${id}`, 'NOT_FOUND');
    printOutput(
      { ok: true, noteId: id, history: note.history || [] },
      (note.history || []).length === 0
        ? ['No version snapshots recorded.']
        : note.history.map((v) => `${v.id}  ${new Date(v.timestamp).toISOString()}  (${v.reason})  ${v.title || '(Untitled)'}`),
      jsonMode
    );
    return;
  }

  if (command === 'restore') {
    const id = positionals[1];
    if (!id) throw new CliError('Usage: dropkeep restore <id> [--version <verId>]', 'MISSING_ARG');
    const idx = ws.notes.findIndex((n) => n.id === id);
    if (idx < 0) throw new CliError(`Note not found: ${id}`, 'NOT_FOUND');

    const note = ws.notes[idx];
    const verId = getStrFlag(flags, 'version');
    if (verId) {
      const targetVer = (note.history || []).find((v) => v.id === verId);
      if (!targetVer) throw new CliError(`Version not found: ${verId}`, 'NOT_FOUND');
      const snapshot = makeVersion(note, 'restore');
      ws.notes[idx] = {
        ...note,
        title: targetVer.title,
        content: targetVer.content,
        history: [snapshot, ...(note.history || [])].slice(0, 40),
        updatedAt: Date.now(),
      };
      saveWorkspace(wsPath, ws);
      printOutput({ ok: true, restoredVersion: verId, note: ws.notes[idx] }, [`Restored version ${verId} on ${id}`], jsonMode);
      return;
    }

    ws.notes[idx] = { ...note, deletedAt: null, updatedAt: Date.now() };
    saveWorkspace(wsPath, ws);
    printOutput({ ok: true, restoredFromTrash: id, note: ws.notes[idx] }, [`Restored ${id} from Trash`], jsonMode);
    return;
  }

  if (command === 'attach') {
    const sub = positionals[1];
    const noteId = positionals[2];
    if (!sub || !noteId) {
      throw new CliError(
        'Usage: dropkeep attach <list|add|extract> <noteId> [filePath|attId] [outPath]',
        'MISSING_ARG'
      );
    }
    const idx = ws.notes.findIndex((n) => n.id === noteId);
    if (idx < 0) throw new CliError(`Note not found: ${noteId}`, 'NOT_FOUND');
    const note = ws.notes[idx];

    if (sub === 'list') {
      const atts = note.attachments || [];
      printOutput(
        { ok: true, noteId, count: atts.length, attachments: atts },
        atts.length === 0
          ? [`No attachments on ${noteId}.`]
          : atts.map(
              (a) =>
                `${a.id}  ${a.name}  (${a.mimeType}, ${a.size} B)${a.isEncrypted ? ' [DKE1 Encrypted]' : ''}`
            ),
        jsonMode
      );
      return;
    }

    if (sub === 'add') {
      const filePath = positionals[3];
      if (!filePath) throw new CliError('Usage: dropkeep attach add <noteId> <filePath>', 'MISSING_ARG');
      const absFile = path.resolve(filePath);
      if (!fs.existsSync(absFile)) throw new CliError(`File not found: ${filePath}`, 'ENOENT');

      const rawBytes = fs.readFileSync(absFile);
      const fileName = path.basename(absFile);
      const mimeType = guessMimeFromExt(fileName);
      const passphrase = getStrFlag(flags, 'passphrase') || process.env.DROPKEEP_VAULT_PASSPHRASE;
      const shouldEncrypt = Boolean(note.isEncrypted || (note.isLocked && passphrase));

      if (note.isEncrypted && !passphrase) {
        throw new CliError(
          'Note is vault-encrypted; pass --passphrase or DROPKEEP_VAULT_PASSPHRASE to encrypt attachment.',
          'VAULT_PASSPHRASE_REQUIRED',
          3
        );
      }

      const bytesToStore =
        shouldEncrypt && passphrase
          ? encryptVaultBytesNode(rawBytes, passphrase, ws.vaultSalt)
          : rawBytes;
      const att = saveNodeAttachment(bytesToStore, fileName, mimeType, Date.now());
      att.size = rawBytes.byteLength;
      if (shouldEncrypt && passphrase) {
        att.isEncrypted = true;
      }

      ws.notes[idx] = {
        ...note,
        attachments: [...(note.attachments || []), att],
        updatedAt: Date.now(),
      };
      saveWorkspace(wsPath, ws);
      printOutput(
        { ok: true, noteId, attachment: att },
        [`Attached ${att.id} (${att.name}, ${att.size} B) to ${noteId}.`],
        jsonMode
      );
      return;
    }

    if (sub === 'extract') {
      const attId = positionals[3];
      const outPath = positionals[4];
      if (!attId || !outPath) {
        throw new CliError(
          'Usage: dropkeep attach extract <noteId> <attachmentId> <outPath> [--passphrase <p>]',
          'MISSING_ARG'
        );
      }
      const att = (note.attachments || []).find((a) => a.id === attId);
      if (!att) throw new CliError(`Attachment not found: ${attId}`, 'NOT_FOUND');
      if (!att.localBlobKey?.startsWith('fs:')) {
        throw new CliError(`Attachment ${attId} does not have a local disk blob (${att.localBlobKey || 'none'}).`, 'NO_LOCAL_BLOB');
      }
      const diskPath = path.join(attachmentsDir, att.localBlobKey.slice(3));
      if (!fs.existsSync(diskPath)) throw new CliError(`Attachment blob missing on disk: ${diskPath}`, 'ENOENT');

      const rawDiskBytes = fs.readFileSync(diskPath);
      const needsDecrypt = Boolean(att.isEncrypted || isEncryptedVaultBuffer(rawDiskBytes));
      let outBytes: Buffer = rawDiskBytes;
      if (needsDecrypt) {
        const passphrase = getStrFlag(flags, 'passphrase') || process.env.DROPKEEP_VAULT_PASSPHRASE;
        if (!passphrase) {
          throw new CliError(
            'Attachment is DKE1-encrypted; provide --passphrase or DROPKEEP_VAULT_PASSPHRASE.',
            'VAULT_PASSPHRASE_REQUIRED',
            3
          );
        }
        outBytes = Buffer.from(decryptVaultBytesNode(rawDiskBytes, passphrase));
      }

      const resolvedOut = path.resolve(outPath);
      const outDir = path.dirname(resolvedOut);
      if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(resolvedOut, outBytes);
      printOutput(
        { ok: true, noteId, attachmentId: attId, extractedTo: resolvedOut, bytes: outBytes.byteLength },
        [`Extracted ${att.name} (${outBytes.byteLength} B) -> ${resolvedOut}`],
        jsonMode
      );
      return;
    }

    throw new CliError(`Unknown attach subcommand: ${sub}`, 'UNKNOWN_SUBCOMMAND');
  }

  if (command === 'vault') {
    const sub = positionals[1] || 'status';
    const passphrase = getStrFlag(flags, 'passphrase') || process.env.DROPKEEP_VAULT_PASSPHRASE;

    if (sub === 'status') {
      const configured = Boolean(ws.vaultVerifier);
      const lockedNotes = ws.notes.filter((n) => !n.deletedAt && n.isLocked).length;
      const encryptedNotes = ws.notes.filter((n) => !n.deletedAt && n.isEncrypted).length;
      const encryptedAtts = ws.notes.reduce(
        (acc, n) => acc + (n.attachments || []).filter((a) => a.isEncrypted).length,
        0
      );
      printOutput(
        { ok: true, configured, lockedNotes, encryptedNotes, encryptedAttachments: encryptedAtts },
        [
          `Vault configured: ${configured ? 'Yes' : 'No'} | Locked notes: ${lockedNotes} | AES-GCM encrypted notes: ${encryptedNotes} | DKE1 attachments: ${encryptedAtts}`,
        ],
        jsonMode
      );
      return;
    }

    if (!passphrase) {
      throw new CliError(
        `Provide --passphrase or DROPKEEP_VAULT_PASSPHRASE for vault ${sub}.`,
        'VAULT_PASSPHRASE_REQUIRED',
        3
      );
    }

    if (sub === 'verify') {
      if (!ws.vaultVerifier) {
        throw new CliError('Vault is not configured in this workspace.', 'VAULT_NOT_CONFIGURED');
      }
      const valid = verifyVaultPassphraseNode(passphrase, ws.vaultVerifier);
      if (!valid) {
        throw new CliError('Invalid Sacred Vault passphrase.', 'VAULT_INVALID_PASSPHRASE', 3);
      }
      printOutput({ ok: true, verified: true }, ['Sacred Vault passphrase verified.'], jsonMode);
      return;
    }

    if (sub === 'encrypt') {
      if (passphrase.trim().length < 6) {
        throw new CliError('Vault passphrase must be at least 6 characters.', 'VAULT_WEAK_PASSPHRASE');
      }
      if (ws.vaultVerifier && !verifyVaultPassphraseNode(passphrase, ws.vaultVerifier)) {
        throw new CliError('Passphrase does not match existing vault verifier.', 'VAULT_INVALID_PASSPHRASE', 3);
      }
      if (!ws.vaultVerifier) {
        const salt = crypto.randomBytes(16).toString('base64');
        ws.vaultSalt = salt;
        ws.vaultVerifier = encryptVaultTextNode(VAULT_VERIFIER_PLAINTEXT, passphrase, salt);
      }
      let encryptedNotesCount = 0;
      let encryptedAttsCount = 0;
      const now = Date.now();
      for (let i = 0; i < ws.notes.length; i++) {
        const n = ws.notes[i];
        if (!n.isLocked) continue;
        let updatedAtts = n.attachments || [];
        updatedAtts = updatedAtts.map((att) => {
          if (att.isEncrypted || !att.localBlobKey?.startsWith('fs:')) return att;
          const diskPath = path.join(attachmentsDir, att.localBlobKey.slice(3));
          if (fs.existsSync(diskPath)) {
            const raw = fs.readFileSync(diskPath);
            fs.writeFileSync(diskPath, encryptVaultBytesNode(raw, passphrase, ws.vaultSalt));
            encryptedAttsCount += 1;
            return { ...att, isEncrypted: true };
          }
          return att;
        });

        if (!n.isEncrypted) {
          const payload = encryptVaultTextNode(n.content, passphrase, ws.vaultSalt);
          ws.notes[i] = {
            ...n,
            content: ENCRYPTED_PLACEHOLDER,
            isEncrypted: true,
            encryptedPayload: payload,
            attachments: updatedAtts,
            embedding: undefined,
            embeddingTextHash: undefined,
            updatedAt: now,
          };
          encryptedNotesCount += 1;
        } else {
          ws.notes[i] = { ...n, attachments: updatedAtts };
        }
      }
      saveWorkspace(wsPath, ws);
      printOutput(
        { ok: true, encryptedNotesCount, encryptedAttsCount },
        [`Encrypted ${encryptedNotesCount} locked note(s) and ${encryptedAttsCount} attachment(s).`],
        jsonMode
      );
      return;
    }

    if (sub === 'decrypt') {
      if (ws.vaultVerifier && !verifyVaultPassphraseNode(passphrase, ws.vaultVerifier)) {
        throw new CliError('Invalid Sacred Vault passphrase.', 'VAULT_INVALID_PASSPHRASE', 3);
      }
      let decryptedNotesCount = 0;
      let decryptedAttsCount = 0;
      const now = Date.now();
      for (let i = 0; i < ws.notes.length; i++) {
        const n = ws.notes[i];
        const updatedAtts = (n.attachments || []).map((att) => {
          if (!att.isEncrypted || !att.localBlobKey?.startsWith('fs:')) return att;
          const diskPath = path.join(attachmentsDir, att.localBlobKey.slice(3));
          if (fs.existsSync(diskPath)) {
            const raw = fs.readFileSync(diskPath);
            fs.writeFileSync(diskPath, decryptVaultBytesNode(raw, passphrase));
            decryptedAttsCount += 1;
            return { ...att, isEncrypted: false };
          }
          return att;
        });

        if (n.isEncrypted && n.encryptedPayload) {
          const plain = decryptVaultTextNode(n.encryptedPayload, passphrase);
          ws.notes[i] = {
            ...n,
            content: plain,
            isEncrypted: false,
            encryptedPayload: undefined,
            attachments: updatedAtts,
            updatedAt: now,
          };
          decryptedNotesCount += 1;
        } else {
          ws.notes[i] = { ...n, attachments: updatedAtts };
        }
      }
      saveWorkspace(wsPath, ws);
      printOutput(
        { ok: true, decryptedNotesCount, decryptedAttsCount },
        [`Decrypted ${decryptedNotesCount} note(s) and ${decryptedAttsCount} attachment(s).`],
        jsonMode
      );
      return;
    }

    throw new CliError(`Unknown vault subcommand: ${sub}`, 'UNKNOWN_SUBCOMMAND');
  }

  if (command === 'folders') {
    const sub = positionals[1] || 'list';
    if (sub === 'add') {
      const target = positionals[2];
      if (!target) throw new CliError('Usage: dropkeep folders add <Folder/Subfolder>', 'MISSING_ARG');
      const normalized = normalizeFolderPath(target);
      ws.folders = ensureFolderHierarchy([normalized], ws.folders);
      saveWorkspace(wsPath, ws);
      printOutput({ ok: true, folder: normalized }, [`Ensured folder hierarchy: ${normalized}`], jsonMode);
      return;
    }
    if (sub === 'rename') {
      const oldPath = positionals[2];
      const newPath = positionals[3];
      if (!oldPath || !newPath) {
        throw new CliError('Usage: dropkeep folders rename <Old/Path> <New/Path>', 'MISSING_ARG');
      }
      const renamed = renameFolderHierarchy({
        oldPath,
        newPath,
        folders: ws.folders,
        notes: ws.notes,
      });
      ws.folders = renamed.folders;
      ws.notes = renamed.notes;
      saveWorkspace(wsPath, ws);
      printOutput(
        { ok: true, renamedTo: renamed.renamedPath, movedNotesCount: renamed.movedNotesCount },
        [`Renamed folder to "${renamed.renamedPath}" (${renamed.movedNotesCount} notes updated).`],
        jsonMode
      );
      return;
    }
    const activeNotes = ws.notes.filter((n) => !n.deletedAt && !n.isArchived);
    const tree = buildFolderTree(ws.folders, activeNotes, 'alpha');
    if (sub === 'tree') {
      printOutput({ ok: true, tree }, formatTreeText(tree), jsonMode);
      return;
    }
    const activeFolders = ws.folders.filter((f) => !f.deletedAt).map((f) => f.name);
    printOutput({ ok: true, folders: activeFolders, tree }, activeFolders, jsonMode);
    return;
  }

  if (command === 'import') {
    const targets = positionals.slice(1);
    if (targets.length === 0) {
      throw new CliError(
        'Usage: dropkeep import <path...> [--format auto|keep|markdown|evernote|notion|apple|bear|dropkeep]',
        'MISSING_ARG'
      );
    }
    const format = (getStrFlag(flags, 'format') || 'auto') as CliImportFormat;
    const existingHashes = new Set(ws.notes.map((n) => n.takeoutSourceHash).filter((h): h is string => Boolean(h)));
    const existingIds = new Set(ws.notes.map((n) => n.id));

    const importedNotes: Note[] = [];
    const newFolders: string[] = [];
    let skippedDuplicates = 0;
    let skippedTrashed = 0;
    let importedAttachments = 0;

    for (const target of targets) {
      for (const { fullPath, relPath } of collectFilesRecursively(target)) {
        const lower = relPath.toLowerCase();

        if (format === 'evernote' || lower.endsWith('.enex')) {
          const xmlText = fs.readFileSync(fullPath, 'utf8');
          const res = await parseEnexXml({
            xmlText,
            existingHashes,
            onResource: async ({ bytes, mimeType, fileName, createdAt }) =>
              saveNodeAttachment(bytes, fileName, mimeType, createdAt),
          });
          importedNotes.push(...res.notes);
          newFolders.push(...res.folders);
          skippedDuplicates += res.skippedDuplicates;
          importedAttachments += res.importedAttachments;
          continue;
        }

        if (lower.endsWith('.html') || lower.endsWith('.htm')) {
          const htmlText = fs.readFileSync(fullPath, 'utf8');
          const res = await parseAppleNotesHtml({
            htmlText,
            relativePath: relPath,
            existingHashes,
          });
          if (res.skippedDuplicate) skippedDuplicates += 1;
          else if (res.note) {
            importedNotes.push(res.note);
            newFolders.push(res.folder);
          }
          continue;
        }

        if ((format === 'notion' && lower.endsWith('.csv')) || lower.endsWith('.csv')) {
          const csvText = fs.readFileSync(fullPath, 'utf8');
          const res = await parseCsvNotes({
            csvText,
            existingHashes,
            defaultFolder: format === 'notion' ? 'Notion Import' : 'Imported CSV',
          });
          importedNotes.push(...res.notes);
          newFolders.push(...res.folders);
          skippedDuplicates += res.skippedDuplicates;
          continue;
        }

        if (lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.txt')) {
          const text = fs.readFileSync(fullPath, 'utf8');
          if (format === 'bear') {
            const res = await parseBearMarkdownNote({
              rawText: text,
              relativePath: relPath,
              existingHashes,
            });
            if (res.skippedDuplicate) skippedDuplicates += 1;
            else if (res.note) {
              importedNotes.push(res.note);
              newFolders.push(res.folder);
            }
          } else {
            const res = await parseMarkdownNote({
              rawText: text,
              relativePath: relPath,
              existingHashes,
              defaultFolder: format === 'notion' ? 'Notion Import' : 'Markdown Import',
              cleanNotionIds: format === 'notion',
            });
            if (res.skippedDuplicate) skippedDuplicates += 1;
            else if (res.note) {
              importedNotes.push(res.note);
              newFolders.push(res.folder);
            }
          }
          continue;
        }

        if (lower.endsWith('.json')) {
          const text = fs.readFileSync(fullPath, 'utf8');
          let parsed: Record<string, unknown> | null = null;
          try {
            parsed = JSON.parse(text) as Record<string, unknown>;
          } catch {
            parsed = null;
          }
          if (parsed && (parsed.app === 'DropKeep' || Array.isArray(parsed.notes)) && format !== 'keep') {
            const rawNotes = Array.isArray(parsed.notes) ? (parsed.notes as Note[]) : [];
            for (const n of rawNotes) {
              if (n.deletedAt) {
                skippedTrashed += 1;
                continue;
              }
              const hash = sha256Hex(`dk|${n.id}|${n.title}|${n.content}`);
              if (existingIds.has(n.id) || existingHashes.has(hash)) {
                skippedDuplicates += 1;
                continue;
              }
              existingIds.add(n.id);
              existingHashes.add(hash);
              const folder = normalizeFolderPath(n.folder || 'Inbox');
              newFolders.push(folder);
              importedNotes.push({
                ...n,
                folder,
                color: (n.color || 'default') as NoteColor,
                attachments: n.attachments || [],
                relatedNoteIds: n.relatedNoteIds || [],
                history: n.history || [],
                tags: n.tags || [],
              });
            }
          } else {
            const res = await parseKeepJsonNote({ jsonText: text, existingHashes });
            if (res.skippedTrashed) skippedTrashed += 1;
            else if (res.skippedDuplicate) skippedDuplicates += 1;
            else if (res.note) {
              importedNotes.push(res.note);
              if (res.folder) newFolders.push(res.folder);
            }
          }
          continue;
        }

        if (lower.endsWith('.zip') || lower.endsWith('.bear2bk')) {
          const buf = fs.readFileSync(fullPath);
          if (format === 'bear' || lower.endsWith('.bear2bk')) {
            const bearRes = await parseBearArchiveZip({
              file: buf,
              existingHashes,
              onAsset: async ({ bytes, fileName, mimeType }) =>
                saveNodeAttachment(bytes, fileName, mimeType, Date.now()),
            });
            importedNotes.push(...bearRes.notes);
            newFolders.push(...bearRes.folders);
            skippedDuplicates += bearRes.skippedDuplicates;
            importedAttachments += bearRes.importedAttachments;
            continue;
          }

          const zip = await JSZip.loadAsync(buf);
          const dkSnapshot = zip.file('dropkeep-workspace.json');
          if (dkSnapshot && format !== 'keep') {
            const rawSnap = await dkSnapshot.async('string');
            const parsedSnap = JSON.parse(rawSnap) as { notes?: Note[] };
            const entryByAttPrefix = Object.values(zip.files).filter((e) => !e.dir);
            for (const n of Array.isArray(parsedSnap.notes) ? parsedSnap.notes : []) {
              if (n.deletedAt) {
                skippedTrashed += 1;
                continue;
              }
              const hash = sha256Hex(`dk|${n.id}|${n.title}|${n.content}`);
              if (existingIds.has(n.id) || existingHashes.has(hash)) {
                skippedDuplicates += 1;
                continue;
              }
              existingIds.add(n.id);
              existingHashes.add(hash);
              const restoredAtts: Attachment[] = [];
              for (const att of n.attachments || []) {
                const match = entryByAttPrefix.find(
                  (e) =>
                    e.name.startsWith(`attachments/${n.id}/`) &&
                    e.name.toLowerCase().endsWith(att.name.toLowerCase())
                );
                if (match) {
                  const bytes = await match.async('uint8array');
                  importedAttachments += 1;
                  restoredAtts.push(saveNodeAttachment(bytes, att.name, att.mimeType, att.createdAt));
                } else {
                  restoredAtts.push(att);
                }
              }
              const folder = normalizeFolderPath(n.folder || 'Inbox');
              newFolders.push(folder);
              importedNotes.push({
                ...n,
                folder,
                color: (n.color || 'default') as NoteColor,
                attachments: restoredAtts,
                relatedNoteIds: n.relatedNoteIds || [],
                history: n.history || [],
                tags: n.tags || [],
              });
            }
            continue;
          }

          const entries = Object.values(zip.files).filter((e) => !e.dir);
          const htmlEntries = entries.filter((e) => /\.(html|htm)$/i.test(e.name));
          const mdEntries = entries.filter((e) => /\.(md|markdown|txt)$/i.test(e.name));
          const csvEntries = entries.filter((e) => /\.csv$/i.test(e.name));
          const jsonEntries = entries.filter(
            (e) => e.name.toLowerCase().endsWith('.json') && !e.name.toLowerCase().includes('labels.json')
          );

          if (format === 'apple' || (htmlEntries.length > 0 && jsonEntries.length === 0 && mdEntries.length === 0)) {
            for (const entry of htmlEntries) {
              const htmlText = await entry.async('string');
              const res = await parseAppleNotesHtml({
                htmlText,
                relativePath: entry.name,
                existingHashes,
              });
              if (res.skippedDuplicate) skippedDuplicates += 1;
              else if (res.note) {
                importedNotes.push(res.note);
                newFolders.push(res.folder);
              }
            }
            continue;
          }

          const useMd =
            (format === 'markdown' ||
              format === 'notion' ||
              (jsonEntries.length === 0 && (mdEntries.length > 0 || csvEntries.length > 0))) &&
            format !== 'keep';

          if (useMd) {
            for (const entry of mdEntries) {
              const text = await entry.async('string');
              const res = await parseMarkdownNote({
                rawText: text,
                relativePath: entry.name,
                existingHashes,
                defaultFolder: format === 'notion' ? 'Notion Import' : 'Markdown Import',
                cleanNotionIds: format === 'notion',
              });
              if (res.skippedDuplicate) skippedDuplicates += 1;
              else if (res.note) {
                importedNotes.push(res.note);
                newFolders.push(res.folder);
              }
            }
            for (const entry of csvEntries) {
              const text = await entry.async('string');
              const res = await parseCsvNotes({
                csvText: text,
                existingHashes,
                defaultFolder: format === 'notion' ? 'Notion Import' : 'Imported CSV',
              });
              importedNotes.push(...res.notes);
              newFolders.push(...res.folders);
              skippedDuplicates += res.skippedDuplicates;
            }
          } else {
            for (const entry of jsonEntries) {
              const text = await entry.async('string');
              const dirIdx = entry.name.lastIndexOf('/');
              const dir = dirIdx >= 0 ? entry.name.slice(0, dirIdx + 1) : '';
              const res = await parseKeepJsonNote({
                jsonText: text,
                existingHashes,
                resolveAttachment: async (att, createdMs) => {
                  if (!att.filePath) return null;
                  const targetBase = att.filePath.split('/').pop()?.toLowerCase() || att.filePath.toLowerCase();
                  const candidatePath = dir ? `${dir}${att.filePath}` : att.filePath;
                  const matched =
                    zip.file(candidatePath) ||
                    zip.file(att.filePath) ||
                    entries.find(
                      (e) =>
                        e.name.toLowerCase().endsWith(`/${targetBase}`) ||
                        e.name.toLowerCase() === targetBase
                    );
                  if (!matched) return null;
                  const bytes = await matched.async('uint8array');
                  importedAttachments += 1;
                  return saveNodeAttachment(
                    bytes,
                    att.filePath.split('/').pop() || 'attachment',
                    att.mimetype || 'application/octet-stream',
                    createdMs
                  );
                },
              });
              if (res.skippedTrashed) skippedTrashed += 1;
              else if (res.skippedDuplicate) skippedDuplicates += 1;
              else if (res.note) {
                importedNotes.push(res.note);
                if (res.folder) newFolders.push(res.folder);
              }
            }
          }
        }
      }
    }

    ws.notes = [...importedNotes, ...ws.notes];
    if (newFolders.length > 0) {
      ws.folders = ensureFolderHierarchy(newFolders, ws.folders);
    }
    saveWorkspace(wsPath, ws);

    printOutput(
      {
        ok: true,
        importedCount: importedNotes.length,
        importedAttachments,
        skippedDuplicates,
        skippedTrashed,
        newFolders: Array.from(new Set(newFolders)),
        importedIds: importedNotes.map((n) => n.id),
      },
      [
        `Imported ${importedNotes.length} notes (${importedAttachments} attachments, ${skippedDuplicates} duplicates, ${skippedTrashed} trashed skipped).`,
      ],
      jsonMode
    );
    return;
  }

  if (command === 'export') {
    const outPath = positionals[1];
    if (!outPath) throw new CliError('Usage: dropkeep export <outPath> [--format json|zip]', 'MISSING_ARG');
    const resolvedOut = path.resolve(outPath);
    const expFormat = getStrFlag(flags, 'format') || (resolvedOut.toLowerCase().endsWith('.zip') ? 'zip' : 'json');

    if (expFormat === 'zip') {
      const zipRes = await exportWorkspaceZipArchive({
        notes: ws.notes,
        folders: ws.folders.filter((f) => !f.deletedAt).map((f) => f.name),
        purgedNoteIds: ws.purgedNoteIds || {},
        readAttachmentBytes: async (localBlobKey) => {
          if (!localBlobKey.startsWith('fs:')) return null;
          const diskPath = path.join(attachmentsDir, localBlobKey.slice(3));
          return fs.existsSync(diskPath) ? new Uint8Array(fs.readFileSync(diskPath)) : null;
        },
      });
      const outDir = path.dirname(resolvedOut);
      if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(resolvedOut, zipRes.uint8);
      printOutput(
        {
          ok: true,
          format: 'zip',
          exportedTo: resolvedOut,
          notes: zipRes.exportedNotes,
          attachments: zipRes.exportedAttachments,
        },
        [
          `Exported portable DropKeep ZIP (${zipRes.exportedNotes} notes, ${zipRes.exportedAttachments} attachments) to ${resolvedOut}`,
        ],
        jsonMode
      );
      return;
    }

    saveWorkspace(resolvedOut, ws);
    printOutput(
      { ok: true, format: 'json', exportedTo: resolvedOut, notes: ws.notes.length, folders: ws.folders.length },
      [`Exported DropKeep workspace JSON (${ws.notes.length} notes) to ${resolvedOut}`],
      jsonMode
    );
    return;
  }

  if (command === 'embed') {
    const active = ws.notes.filter((n) => !n.deletedAt && !n.isEncrypted && (n.title.trim() || n.content.trim()));
    let updatedCount = 0;
    for (const note of active) {
      const combined = `${note.title}\n${note.content}`.trim();
      if (combined.length < 10) continue;
      const hash = sha256Hex(combined);
      if (note.embedding && note.embedding.length > 0 && note.embeddingTextHash === hash) continue;
      note.embedding = await aiEmbedText(combined);
      note.embeddingTextHash = hash;
      updatedCount += 1;
    }
    saveWorkspace(wsPath, ws);
    printOutput(
      { ok: true, embeddedCount: updatedCount, totalActive: active.length },
      [`Generated 768-d L2 embeddings for ${updatedCount} note(s).`],
      jsonMode
    );
    return;
  }

  if (command === 'format') {
    const id = positionals[1];
    if (!id) throw new CliError('Usage: dropkeep format <id> [--apply]', 'MISSING_ARG');
    const idx = ws.notes.findIndex((n) => n.id === id);
    if (idx < 0) throw new CliError(`Note not found: ${id}`, 'NOT_FOUND');

    const note = ws.notes[idx];
    const existingFolders = ws.folders.filter((f) => !f.deletedAt).map((f) => f.name);
    const result = await aiFormatNote({ note, existingFolders });
    const apply = getBoolFlag(flags, 'apply');

    if (apply) {
      const targetFolder = normalizeFolderPath(result.suggestedFolder || note.folder);
      const snapshot = makeVersion(note, 'ai-format');
      ws.notes[idx] = {
        ...note,
        title: result.title || note.title,
        content: result.formattedContent || note.content,
        folder: targetFolder,
        tags: Array.from(new Set([...note.tags, ...(result.suggestedTags || []).map((t) => t.toLowerCase())])),
        history: [snapshot, ...(note.history || [])].slice(0, 40),
        updatedAt: Date.now(),
      };
      ws.folders = ensureFolderHierarchy([targetFolder], ws.folders);
      saveWorkspace(wsPath, ws);
    }

    printOutput(
      { ok: true, applied: apply, noteId: id, result },
      [
        `${apply ? 'Applied' : 'Previewed'} Gemini format for ${id} -> [${result.suggestedFolder}]`,
        `Summary: ${result.summary}`,
        ...(result.clarificationQuestions?.length
          ? [
              `Clarification questions (${result.clarificationQuestions.length}):`,
              ...result.clarificationQuestions.map((q) => `  ? ${q.question}`),
            ]
          : []),
        ...(result.suggestedAdditions?.length
          ? [
              `Suggested additions (${result.suggestedAdditions.length}):`,
              ...result.suggestedAdditions.map((a) => `  + ${a.title} (${a.category})`),
            ]
          : []),
      ],
      jsonMode
    );
    return;
  }

  if (command === 'clean-all') {
    const folderFilter = getStrFlag(flags, 'folder');
    const apply = getBoolFlag(flags, 'apply') && !getBoolFlag(flags, 'dry-run');
    const existingFolders = ws.folders.filter((f) => !f.deletedAt).map((f) => f.name);
    const { eligible, excludedLockedCount, excludedEncryptedCount } =
      filterEligibleNotesForClean(ws.notes, { folderFilter });

    const results: Array<{ noteId: string; result: FormatNoteResult }> = [];
    const newFolderPaths: string[] = [];

    for (const note of eligible) {
      const formatted = await aiFormatNote({ note, existingFolders });
      results.push({ noteId: note.id, result: formatted });

      if (apply) {
        const idx = ws.notes.findIndex((n) => n.id === note.id);
        if (idx >= 0) {
          const targetFolder = normalizeFolderPath(formatted.suggestedFolder || note.folder);
          newFolderPaths.push(targetFolder);
          const snapshot = makeVersion(note, 'ai-clean');
          ws.notes[idx] = {
            ...note,
            title: formatted.title || note.title,
            content: formatted.formattedContent || note.content,
            folder: targetFolder,
            tags: Array.from(
              new Set([...note.tags, ...(formatted.suggestedTags || []).map((t) => t.toLowerCase())])
            ),
            history: [snapshot, ...(note.history || [])].slice(0, 40),
            updatedAt: Date.now(),
          };
        }
      }
    }

    if (apply && results.length > 0) {
      if (newFolderPaths.length > 0) {
        ws.folders = ensureFolderHierarchy(newFolderPaths, ws.folders);
      }
      saveWorkspace(wsPath, ws);
    }

    const totalQuestions = results.reduce(
      (acc, r) => acc + (r.result.clarificationQuestions?.length || 0),
      0
    );
    const totalSuggestions = results.reduce(
      (acc, r) => acc + (r.result.suggestedAdditions?.length || 0),
      0
    );

    printOutput(
      {
        ok: true,
        applied: apply,
        processedCount: results.length,
        excludedLockedCount,
        excludedEncryptedCount,
        totalQuestions,
        totalSuggestions,
        items: results,
      },
      [
        `${apply ? 'Applied' : 'Previewed'} auto-clean on ${results.length} unlocked notes (skipped ${
          excludedLockedCount + excludedEncryptedCount
        } Sacred Locked/encrypted).`,
        `Questions awaiting confirmation: ${totalQuestions} | Suggested additions: ${totalSuggestions}`,
      ],
      jsonMode
    );
    return;
  }

  if (command === 'classify') {
    const id = positionals[1];
    if (!id) throw new CliError('Usage: dropkeep classify <id> [--apply]', 'MISSING_ARG');
    const idx = ws.notes.findIndex((n) => n.id === id);
    if (idx < 0) throw new CliError(`Note not found: ${id}`, 'NOT_FOUND');

    const note = ws.notes[idx];
    const existingFolders = ws.folders.filter((f) => !f.deletedAt).map((f) => f.name);
    const result = await aiClassifyNote({
      title: note.title,
      content: note.content,
      tags: note.tags,
      existingFolders,
    });
    const apply = getBoolFlag(flags, 'apply');
    if (apply) {
      const targetFolder = normalizeFolderPath(result.suggestedFolder || note.folder);
      ws.notes[idx] = {
        ...note,
        title: note.title.trim() ? note.title : result.suggestedTitle || note.title,
        folder: targetFolder,
        tags: Array.from(new Set([...note.tags, ...(result.suggestedTags || []).map((t) => t.toLowerCase())])),
        updatedAt: Date.now(),
      };
      ws.folders = ensureFolderHierarchy([targetFolder], ws.folders);
      saveWorkspace(wsPath, ws);
    }

    printOutput(
      { ok: true, applied: apply, noteId: id, result },
      [`${apply ? 'Moved' : 'Suggested'} ${id} -> [${result.suggestedFolder}] (${result.reason})`],
      jsonMode
    );
    return;
  }

  if (command === 'organize') {
    const existingFolders = ws.folders.filter((f) => !f.deletedAt).map((f) => f.name);
    const plan = await aiOrganizeWorkspace(ws.notes, existingFolders);
    const apply = getBoolFlag(flags, 'apply') && !getBoolFlag(flags, 'dry-run');

    if (apply) {
      const now = Date.now();
      const lockedSet = new Set(ws.notes.filter((n) => n.isLocked).map((n) => n.id));
      const newPaths: string[] = [];

      for (const move of plan.folderMoves) {
        const target = move.suggestedFolder ? normalizeFolderPath(move.suggestedFolder) : '';
        if (target) newPaths.push(target);
        const targetNote = ws.notes.find((n) => n.id === move.noteId);
        if (targetNote) {
          targetNote.folder = target || targetNote.folder;
          targetNote.tags = Array.from(
            new Set([...targetNote.tags, ...(move.suggestedTags || []).map((t) => t.toLowerCase())])
          );
          targetNote.updatedAt = now;
        }
      }

      const mergedSources = new Set<string>();
      for (const merge of plan.mergeProposals) {
        if (lockedSet.has(merge.targetNoteId) || merge.sourceNoteIds.some((sid) => lockedSet.has(sid))) {
          continue;
        }
        const targetNote = ws.notes.find((n) => n.id === merge.targetNoteId);
        if (!targetNote) continue;
        targetNote.history = [makeVersion(targetNote, 'smart-organize'), ...(targetNote.history || [])].slice(0, 40);
        targetNote.title = merge.mergedTitle || targetNote.title;
        targetNote.content = merge.mergedContent || targetNote.content;
        targetNote.updatedAt = now;
        merge.sourceNoteIds.forEach((sid) => mergedSources.add(sid));
      }

      for (const n of ws.notes) {
        if (mergedSources.has(n.id)) {
          n.deletedAt = now;
          n.isPinned = false;
          n.updatedAt = now;
        }
      }

      for (const link of plan.linkProposals) {
        const a = ws.notes.find((n) => n.id === link.noteIdA);
        const b = ws.notes.find((n) => n.id === link.noteIdB);
        if (a && b) {
          a.relatedNoteIds = Array.from(new Set([...(a.relatedNoteIds || []), b.id]));
          b.relatedNoteIds = Array.from(new Set([...(b.relatedNoteIds || []), a.id]));
        }
      }

      if (newPaths.length > 0) {
        ws.folders = ensureFolderHierarchy(newPaths, ws.folders);
      }
      saveWorkspace(wsPath, ws);
    }

    printOutput(
      { ok: true, applied: apply, plan },
      [
        `Smart Organize (${apply ? 'applied' : 'dry-run'}): ${plan.folderMoves.length} moves, ${plan.mergeProposals.length} merges, ${plan.linkProposals.length} links`,
      ],
      jsonMode
    );
    return;
  }

  if (command === 'sync') {
    const bridgeBase = (getStrFlag(flags, 'bridge') || 'http://localhost:3000').replace(/\/+$/, '');
    const pin = getStrFlag(flags, 'pin') || process.env.DROPKEEP_ACCESS_PIN || '';
    const direction = getStrFlag(flags, 'direction') || 'both';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (pin) headers['X-DropKeep-Pin'] = pin;

    const getRes = await fetch(`${bridgeBase}/api/bridge/workspace`, { headers });
    if (!getRes.ok) {
      throw new CliError(`Bridge GET failed (${getRes.status})`, 'BRIDGE_ERROR', 1);
    }
    const remoteData = (await getRes.json()) as {
      exists: boolean;
      workspace: WorkspaceFile | null;
    };

    const remoteWs = remoteData.workspace;
    const purged = mergePurgedIds(ws.purgedNoteIds || {}, remoteWs?.purgedNoteIds || {});
    let finalNotes = ws.notes;
    let finalFolders = ws.folders;

    if (direction === 'pull' && remoteWs) {
      finalNotes = mergeNotesLWW([], remoteWs.notes || [], purged).notes;
      finalFolders = remoteWs.folders || ws.folders;
    } else if (direction === 'both' && remoteWs) {
      finalNotes = mergeNotesLWW(ws.notes, remoteWs.notes || [], purged).notes;
      finalFolders = mergeFoldersLWW(ws.folders, remoteWs.folders || []);
    }

    ws.notes = finalNotes;
    ws.folders = finalFolders;
    ws.purgedNoteIds = purged;
    saveWorkspace(wsPath, ws);

    if (direction === 'both' || direction === 'push') {
      const postRes = await fetch(`${bridgeBase}/api/bridge/workspace`, {
        method: 'POST',
        headers,
        body: JSON.stringify(ws),
      });
      if (!postRes.ok) {
        throw new CliError(`Bridge POST failed (${postRes.status})`, 'BRIDGE_ERROR', 1);
      }
    }

    printOutput(
      { ok: true, direction, bridge: bridgeBase, notes: ws.notes.length, folders: ws.folders.length },
      [`Synchronized workspace (${direction}) with ${bridgeBase} (${ws.notes.length} notes).`],
      jsonMode
    );
    return;
  }

  throw new CliError(`Unknown command: ${command}. Run "dropkeep help".`, 'UNKNOWN_COMMAND');
}

main().catch((err: unknown) => {
  const jsonMode = process.argv.includes('--json');
  const message = err instanceof Error ? err.message : String(err);
  const code = err instanceof CliError ? err.code : 'CLI_ERROR';
  const exitCode = err instanceof CliError ? err.exitCode : 1;

  if (jsonMode) {
    process.stderr.write(`${JSON.stringify({ ok: false, code, error: message })}\n`);
  } else {
    process.stderr.write(`Error [${code}]: ${message}\n`);
  }
  process.exit(exitCode);
});
