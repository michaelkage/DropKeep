#!/usr/bin/env tsx
import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import JSZip from 'jszip';
import { GoogleGenAI, Type } from '@google/genai';
import type {
  FolderItem,
  FormatNoteResult,
  Note,
  NoteColor,
  NoteVersion,
  SmartOrganizePlan,
} from './types/note';
import {
  buildFolderTree,
  ensureFolderHierarchy,
  isFolderOrDescendant,
  normalizeFolderPath,
  type FolderTreeNode,
} from './lib/folders';
import { extractUrls, looksLikeSacredContent } from './lib/heuristics';

interface WorkspaceFile {
  app: 'DropKeep';
  version: 1;
  exportedAt: string;
  folders: FolderItem[];
  notes: Note[];
}

type CliImportFormat = 'auto' | 'keep' | 'markdown' | 'evernote' | 'notion' | 'dropkeep';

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
  };
  fs.writeFileSync(wsPath, JSON.stringify(payload, null, 2), 'utf8');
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

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  const booleanFlags = new Set([
    'json',
    'pin',
    'unpin',
    'lock',
    'unlock',
    'archive',
    'unarchive',
    'archived',
    'trashed',
    'locked',
    'permanent',
    'apply',
    'auto-sort',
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

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new CliError(
      'GEMINI_API_KEY environment variable is required for AI commands (format, classify, organize, --auto-sort).',
      'MISSING_GEMINI_API_KEY',
      2
    );
  }
  return new GoogleGenAI({ apiKey });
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

  const response = await ai.models.generateContent({
    model: 'gemini-3.8-flash',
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
  });

  return JSON.parse((response.text ?? '{}').trim()) as {
    suggestedFolder: string;
    suggestedTags: string[];
    suggestedTitle: string;
    reason: string;
  };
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
    '3. Do not invent facts or drop any detail from the original text.',
    `4. Prefer an existing folder or subfolder from [${folderList}] if appropriate, or suggest "Parent/Subfolder".`,
    '',
    `Current title: ${params.note.title}`,
    `Current folder: ${params.note.folder}`,
    `Current tags: ${params.note.tags.join(', ')}`,
    '',
    'Original note content:',
    params.note.content,
  ].join('\n');

  const response = await ai.models.generateContent({
    model: 'gemini-3.8-flash',
    contents: prompt,
    config: {
      systemInstruction: 'You are DropKeep, a meticulous personal knowledge organizer. Return valid JSON matching the schema.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING },
          formattedContent: { type: Type.STRING },
          suggestedFolder: { type: Type.STRING },
          suggestedTags: { type: Type.ARRAY, items: { type: Type.STRING } },
          summary: { type: Type.STRING },
        },
        required: ['title', 'formattedContent', 'suggestedFolder', 'suggestedTags', 'summary'],
      },
    },
  });

  return JSON.parse((response.text ?? '{}').trim()) as FormatNoteResult;
}

async function aiOrganizeWorkspace(notes: Note[], folders: string[]): Promise<SmartOrganizePlan> {
  const active = notes.filter((n) => !n.deletedAt && !n.isArchived);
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

  const response = await ai.models.generateContent({
    model: 'gemini-3.8-flash',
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
  });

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

// --- Node-compatible Multi-App Importers ---
function mapKeepColor(keepColor?: string): NoteColor {
  switch ((keepColor || '').toUpperCase()) {
    case 'YELLOW':
    case 'ORANGE':
    case 'BROWN':
      return 'amber';
    case 'GREEN':
    case 'TEAL':
      return 'emerald';
    case 'BLUE':
    case 'CERULEAN':
      return 'sky';
    case 'PURPLE':
      return 'violet';
    case 'PINK':
    case 'RED':
      return 'rose';
    case 'GRAY':
      return 'slate';
    default:
      return 'default';
  }
}

function parseKeepJsonString(
  jsonText: string,
  existingHashes: Set<string>
): { note: Note | null; folder?: string; skippedDuplicate?: boolean; skippedTrashed?: boolean } {
  let raw: {
    title?: string;
    textContent?: string;
    listContent?: Array<{ text?: string; isChecked?: boolean }>;
    labels?: Array<{ name?: string }>;
    annotations?: Array<{ url?: string; title?: string }>;
    isPinned?: boolean;
    isArchived?: boolean;
    isTrashed?: boolean;
    color?: string;
    createdTimestampUsec?: number;
    userEditedTimestampUsec?: number;
  };
  try {
    raw = JSON.parse(jsonText);
  } catch {
    return { note: null };
  }
  if (raw.isTrashed) return { note: null, skippedTrashed: true };

  const parts: string[] = [];
  if (raw.textContent?.trim()) parts.push(raw.textContent.trim());
  if (Array.isArray(raw.listContent) && raw.listContent.length > 0) {
    const checklist = raw.listContent
      .filter((item) => typeof item.text === 'string' && item.text.trim().length > 0)
      .map((item) => `${item.isChecked ? '- [x]' : '- [ ]'} ${item.text!.trim()}`)
      .join('\n');
    if (checklist) parts.push(checklist);
  }
  const combinedSoFar = parts.join('\n\n');
  if (Array.isArray(raw.annotations) && raw.annotations.length > 0) {
    const links = raw.annotations
      .filter((a) => a.url && !combinedSoFar.includes(a.url))
      .map((a) => (a.title ? `- [${a.title}](${a.url})` : `- ${a.url}`));
    if (links.length > 0) parts.push(links.join('\n'));
  }

  const title = (raw.title || '').trim();
  const content = parts.join('\n\n').trim();
  if (!title && !content) return { note: null };

  const createdMs = raw.createdTimestampUsec ? Math.round(raw.createdTimestampUsec / 1000) : Date.now();
  const updatedMs = raw.userEditedTimestampUsec ? Math.round(raw.userEditedTimestampUsec / 1000) : createdMs;
  const labels = Array.isArray(raw.labels) ? raw.labels.map((l) => (l.name || '').trim()).filter(Boolean) : [];
  const tags = labels.map((l) => l.toLowerCase().replace(/\s+/g, '-'));
  const folder = normalizeFolderPath(labels[0] || 'Keep Import');

  const hash = sha256Hex(`${title}|${content}|${createdMs}|${labels.join(',')}`);
  if (existingHashes.has(hash)) return { note: null, skippedDuplicate: true };
  existingHashes.add(hash);

  return {
    note: {
      id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      title,
      content,
      folder,
      tags,
      color: mapKeepColor(raw.color),
      isPinned: Boolean(raw.isPinned),
      isArchived: Boolean(raw.isArchived),
      isLocked: false,
      attachments: [],
      relatedNoteIds: [],
      history: [],
      takeoutSourceHash: hash,
      createdAt: createdMs,
      updatedAt: updatedMs,
      deletedAt: null,
    },
    folder,
  };
}

function parseMarkdownString(
  rawText: string,
  relPath: string,
  existingHashes: Set<string>,
  defaultFolder: string,
  cleanNotionIds = false
): { note: Note | null; folder?: string; skippedDuplicate?: boolean } {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(rawText);
  const meta: Record<string, string | string[] | boolean> = {};
  let body = rawText;

  if (fmMatch) {
    body = fmMatch[2];
    let currentKey: string | null = null;
    for (const line of fmMatch[1].split(/\r?\n/)) {
      const arr = /^\s*-\s+(.*)$/.exec(line);
      if (arr && currentKey) {
        const cur = Array.isArray(meta[currentKey]) ? (meta[currentKey] as string[]) : [];
        meta[currentKey] = [...cur, arr[1].trim().replace(/^["']|["']$/g, '')];
        continue;
      }
      currentKey = null;
      const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
      if (!kv) continue;
      const k = kv[1].toLowerCase();
      const v = kv[2].trim();
      if (!v) {
        currentKey = k;
        meta[k] = [];
      } else if (v.startsWith('[') && v.endsWith(']')) {
        meta[k] = v.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
      } else if (v === 'true' || v === 'false') {
        meta[k] = v === 'true';
      } else {
        meta[k] = v.replace(/^["']|["']$/g, '');
      }
    }
  }

  const cleanNotion = (s: string) => s.replace(/\s+[0-9a-f]{32}(\.[^.]+)?$/i, '$1').trim();
  const parts = relPath.replace(/\\/g, '/').replace(/^\/+/, '').split('/').filter(Boolean);
  const fileName = parts.pop() || 'Imported Note';
  const baseTitle = (cleanNotionIds ? cleanNotion(fileName) : fileName).replace(/\.(md|markdown|txt)$/i, '');

  let folder = defaultFolder;
  if (typeof meta.folder === 'string' && meta.folder.trim()) {
    folder = normalizeFolderPath(meta.folder);
  } else if (parts.length > 0) {
    folder = normalizeFolderPath((cleanNotionIds ? parts.map(cleanNotion) : parts).join('/'));
  }

  let title = typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : '';
  let content = body.trim();
  if (!title) {
    const h1 = /^#\s+(.+)\r?\n?([\s\S]*)$/.exec(content);
    if (h1) {
      title = (cleanNotionIds ? cleanNotion(h1[1]) : h1[1]).trim();
      content = h1[2].trim();
    } else {
      title = baseTitle;
    }
  }

  const inlineTags = Array.from(
    new Set(
      (content.match(/(?:^|\s)#([A-Za-z][A-Za-z0-9_-]{1,30})/g) || []).map((m) =>
        m.trim().slice(1).toLowerCase()
      )
    )
  );
  const fmTags = Array.isArray(meta.tags)
    ? meta.tags.map((t) => String(t).replace(/^#/, '').toLowerCase())
    : typeof meta.tags === 'string'
    ? meta.tags.split(',').map((t) => t.trim().replace(/^#/, '').toLowerCase()).filter(Boolean)
    : [];
  const tags = Array.from(new Set([...fmTags, ...inlineTags]));

  const hash = sha256Hex(`md|${folder}|${title}|${content}`);
  if (existingHashes.has(hash)) return { note: null, skippedDuplicate: true };
  existingHashes.add(hash);

  const now = Date.now();
  return {
    note: {
      id: `note-${now}-${Math.random().toString(36).slice(2, 8)}`,
      title,
      content,
      folder,
      tags,
      color: 'default',
      isPinned: Boolean(meta.pinned),
      isArchived: Boolean(meta.archived),
      isLocked: Boolean(meta.locked),
      attachments: [],
      relatedNoteIds: [],
      history: [],
      takeoutSourceHash: hash,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    },
    folder,
  };
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function parseEvernoteXmlNode(
  xmlText: string,
  existingHashes: Set<string>
): { notes: Note[]; skippedDuplicates: number; folders: string[] } {
  const notes: Note[] = [];
  const folders = new Set<string>();
  let skippedDuplicates = 0;

  const noteBlocks = xmlText.match(/<note\b[^>]*>[\s\S]*?<\/note>/gi) || [];
  for (const block of noteBlocks) {
    const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(block);
    const title = decodeXmlEntities((titleMatch?.[1] || '').trim());

    const contentMatch = /<content>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([\s\S]*?))<\/content>/i.exec(block);
    const rawEnml = contentMatch?.[1] ?? contentMatch?.[2] ?? '';
    const cleaned = rawEnml
      .replace(/<en-todo\b[^>]*checked=["']true["'][^>]*\/?>/gi, '\n- [x] ')
      .replace(/<en-todo\b[^>]*\/?>/gi, '\n- [ ] ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(div|p|li|h[1-6])>/gi, '\n')
      .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
        const cleanLabel = decodeXmlEntities(String(label).replace(/<[^>]+>/g, '').trim());
        return cleanLabel && cleanLabel !== href ? `[${cleanLabel}](${href})` : href;
      })
      .replace(/<[^>]+>/g, '');
    const content = decodeXmlEntities(cleaned).replace(/\n{3,}/g, '\n\n').trim();

    const tags: string[] = [];
    const tagRegex = /<tag>([\s\S]*?)<\/tag>/gi;
    let tm: RegExpExecArray | null;
    while ((tm = tagRegex.exec(block)) !== null) {
      const t = decodeXmlEntities(tm[1]).trim().toLowerCase().replace(/\s+/g, '-');
      if (t) tags.push(t);
    }

    const parseDate = (tagName: string): number => {
      const m = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, 'i').exec(block);
      const dm = m ? /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec(m[1].trim()) : null;
      if (!dm) return Date.now();
      return Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), Number(dm[4]), Number(dm[5]), Number(dm[6]));
    };

    const created = parseDate('created');
    const updated = parseDate('updated');
    const hash = sha256Hex(`enex|${title}|${content}|${created}`);
    if (existingHashes.has(hash)) {
      skippedDuplicates += 1;
      continue;
    }
    existingHashes.add(hash);

    const folder = 'Evernote Import';
    folders.add(folder);
    notes.push({
      id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      title,
      content,
      folder,
      tags,
      color: 'default',
      isPinned: false,
      isArchived: false,
      isLocked: false,
      attachments: [],
      relatedNoteIds: [],
      history: [],
      takeoutSourceHash: hash,
      createdAt: created,
      updatedAt: updated,
      deletedAt: null,
    });
  }

  return { notes, skippedDuplicates, folders: Array.from(folders) };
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
        'Notes with isLocked=true block AI text rewrites (`format`) and AI merges (`organize`). Folder/tag classification leaves content untouched.',
    },
    commands: [
      'init [--workspace <path>] [--json]',
      'status [--workspace <path>] [--json]',
      'schema [--json]',
      'list [--folder <path>] [--tag <tag>] [--archived] [--trashed] [--locked] [--query <q>] [--json]',
      'get <id> [--json]',
      'add [--title <t>] [--content <text|->] [--folder <path>] [--tags <a,b>] [--pin] [--lock] [--auto-sort] [--json]',
      'update <id> [--title <t>] [--content <text|->] [--append <text>] [--folder <path>] [--tags <a,b>] [--pin|--unpin] [--lock|--unlock] [--archive|--unarchive] [--json]',
      'delete <id> [--permanent] [--json]',
      'restore <id> [--version <versionId>] [--json]',
      'history <id> [--json]',
      'folders list|add|tree [path] [--json]',
      'import <path...> [--format auto|keep|markdown|evernote|notion|dropkeep] [--json]',
      'export <outPath> [--json]',
      'format <id> [--apply] [--json]',
      'classify <id> [--apply] [--json]',
      'organize [--apply] [--json]',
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
      archivedNotes: ws.notes.filter((n) => !n.deletedAt && n.isArchived).length,
      trashedNotes: ws.notes.filter((n) => Boolean(n.deletedAt)).length,
      folders: ws.folders.filter((f) => !f.deletedAt).map((f) => f.name),
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    };
    printOutput(
      summary,
      [
        `Workspace: ${wsPath}`,
        `Active: ${summary.activeNotes} | Pinned: ${summary.pinnedNotes} | Locked: ${summary.lockedNotes} | Archived: ${summary.archivedNotes} | Trash: ${summary.trashedNotes}`,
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

    const matched = ws.notes
      .filter((n) => {
        if (showTrashed) return Boolean(n.deletedAt);
        if (n.deletedAt) return false;
        if (showArchived) return n.isArchived;
        if (n.isArchived) return false;
        if (folderFilter && !isFolderOrDescendant(n.folder || 'Inbox', folderFilter)) return false;
        if (tagFilter && !n.tags.some((t) => t.toLowerCase() === tagFilter)) return false;
        if (onlyLocked && !n.isLocked) return false;
        if (query) {
          const hay = `${n.title}\n${n.content}\n${n.folder}\n${n.tags.join(' ')}`.toLowerCase();
          if (!hay.includes(query)) return false;
        }
        return true;
      })
      .sort((a, b) => Number(b.isPinned) - Number(a.isPinned) || b.updatedAt - a.updatedAt);

    printOutput(
      { ok: true, count: matched.length, notes: matched },
      matched.length === 0
        ? ['No matching notes.']
        : matched.map(
            (n) =>
              `${n.id}  [${n.folder}]${n.isPinned ? ' *PIN' : ''}${n.isLocked ? ' [LOCKED]' : ''}  ${
                n.title || '(Untitled)'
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
        `Folder: ${note.folder} | Tags: ${note.tags.join(', ') || 'none'} | Locked: ${note.isLocked} | Pinned: ${note.isPinned}`,
        '---',
        note.content,
      ],
      jsonMode
    );
    return;
  }

  if (command === 'add') {
    const now = Date.now();
    const title = getStrFlag(flags, 'title') || '';
    const content = readStdinIfDash(getStrFlag(flags, 'content'));
    if (!title.trim() && !content.trim()) {
      throw new CliError('Provide --title and/or --content.', 'EMPTY_NOTE');
    }

    let folder = normalizeFolderPath(getStrFlag(flags, 'folder') || 'Inbox');
    const rawTags = getStrFlag(flags, 'tags') || '';
    let tags = rawTags
      .split(',')
      .map((t) => t.trim().toLowerCase().replace(/^#/, ''))
      .filter(Boolean);

    const sacred = looksLikeSacredContent(content);
    const isLocked = getBoolFlag(flags, 'lock');
    let finalTitle = title;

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
        `Created ${note.id} in [${note.folder}]${note.isLocked ? ' (Sacred Locked)' : ''}`,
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
    const nextTitle = getStrFlag(flags, 'title');
    const nextContentFlag = getStrFlag(flags, 'content');
    const appendFlag = getStrFlag(flags, 'append');
    const nextFolderFlag = getStrFlag(flags, 'folder');
    const nextTagsFlag = getStrFlag(flags, 'tags');

    let updatedTitle = nextTitle !== undefined ? nextTitle : note.title;
    let updatedContent = note.content;
    if (nextContentFlag !== undefined) {
      updatedContent = readStdinIfDash(nextContentFlag);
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
        : note.tags;

    const updated: Note = {
      ...note,
      title: updatedTitle,
      content: updatedContent,
      folder,
      tags,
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

  if (command === 'delete') {
    const id = positionals[1];
    if (!id) throw new CliError('Usage: dropkeep delete <id> [--permanent]', 'MISSING_ARG');
    const idx = ws.notes.findIndex((n) => n.id === id);
    if (idx < 0) throw new CliError(`Note not found: ${id}`, 'NOT_FOUND');

    if (getBoolFlag(flags, 'permanent')) {
      ws.notes.splice(idx, 1);
      saveWorkspace(wsPath, ws);
      printOutput({ ok: true, deletedPermanent: id }, [`Permanently deleted ${id}`], jsonMode);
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
      throw new CliError('Usage: dropkeep import <path...> [--format auto|keep|markdown|evernote|notion|dropkeep]', 'MISSING_ARG');
    }
    const format = (getStrFlag(flags, 'format') || 'auto') as CliImportFormat;
    const existingHashes = new Set(ws.notes.map((n) => n.takeoutSourceHash).filter((h): h is string => Boolean(h)));
    const existingIds = new Set(ws.notes.map((n) => n.id));

    const importedNotes: Note[] = [];
    const newFolders: string[] = [];
    let skippedDuplicates = 0;
    let skippedTrashed = 0;

    for (const target of targets) {
      for (const { fullPath, relPath } of collectFilesRecursively(target)) {
        const lower = relPath.toLowerCase();

        if (format === 'evernote' || lower.endsWith('.enex')) {
          const xml = fs.readFileSync(fullPath, 'utf8');
          const res = parseEvernoteXmlNode(xml, existingHashes);
          importedNotes.push(...res.notes);
          newFolders.push(...res.folders);
          skippedDuplicates += res.skippedDuplicates;
          continue;
        }

        if (lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.txt')) {
          const text = fs.readFileSync(fullPath, 'utf8');
          const res = parseMarkdownString(
            text,
            relPath,
            existingHashes,
            format === 'notion' ? 'Notion Import' : 'Markdown Import',
            format === 'notion'
          );
          if (res.skippedDuplicate) skippedDuplicates += 1;
          else if (res.note) {
            importedNotes.push(res.note);
            if (res.folder) newFolders.push(res.folder);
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
              importedNotes.push({ ...n, folder });
            }
          } else {
            const res = parseKeepJsonString(text, existingHashes);
            if (res.skippedTrashed) skippedTrashed += 1;
            else if (res.skippedDuplicate) skippedDuplicates += 1;
            else if (res.note) {
              importedNotes.push(res.note);
              if (res.folder) newFolders.push(res.folder);
            }
          }
          continue;
        }

        if (lower.endsWith('.zip')) {
          const buf = fs.readFileSync(fullPath);
          const zip = await JSZip.loadAsync(buf);
          const entries = Object.values(zip.files).filter((e) => !e.dir);
          const mdEntries = entries.filter((e) => /\.(md|markdown|txt)$/i.test(e.name));
          const jsonEntries = entries.filter(
            (e) => e.name.toLowerCase().endsWith('.json') && !e.name.toLowerCase().includes('labels.json')
          );
          const useMd = (format === 'markdown' || format === 'notion' || (jsonEntries.length === 0 && mdEntries.length > 0)) && format !== 'keep';

          if (useMd) {
            for (const entry of mdEntries) {
              const text = await entry.async('string');
              const res = parseMarkdownString(
                text,
                entry.name,
                existingHashes,
                format === 'notion' ? 'Notion Import' : 'Markdown Import',
                format === 'notion'
              );
              if (res.skippedDuplicate) skippedDuplicates += 1;
              else if (res.note) {
                importedNotes.push(res.note);
                if (res.folder) newFolders.push(res.folder);
              }
            }
          } else {
            for (const entry of jsonEntries) {
              const text = await entry.async('string');
              const res = parseKeepJsonString(text, existingHashes);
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
        skippedDuplicates,
        skippedTrashed,
        newFolders: Array.from(new Set(newFolders)),
        importedIds: importedNotes.map((n) => n.id),
      },
      [
        `Imported ${importedNotes.length} notes (${skippedDuplicates} duplicates, ${skippedTrashed} trashed skipped).`,
      ],
      jsonMode
    );
    return;
  }

  if (command === 'export') {
    const outPath = positionals[1];
    if (!outPath) throw new CliError('Usage: dropkeep export <outPath.json>', 'MISSING_ARG');
    const resolvedOut = path.resolve(outPath);
    saveWorkspace(resolvedOut, ws);
    printOutput(
      { ok: true, exportedTo: resolvedOut, notes: ws.notes.length, folders: ws.folders.length },
      [`Exported DropKeep workspace JSON (${ws.notes.length} notes) to ${resolvedOut}`],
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
    const apply = getBoolFlag(flags, 'apply');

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
