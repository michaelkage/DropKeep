import type { Attachment, Note } from '../../types/note';
import { computeTextHash } from '../heuristics';

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function base64ToUint8Array(base64: string): Uint8Array {
  const cleaned = base64.replace(/\s+/g, '');
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(cleaned, 'base64'));
  }
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function parseEvernoteDate(raw?: string | null): number {
  if (!raw) return Date.now();
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec(raw.trim());
  if (!m) return Date.now();
  return Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6])
  );
}

export function enmlToMarkdown(rawEnml: string): string {
  const cleaned = rawEnml
    .replace(/<en-todo\b[^>]*checked=["']true["'][^>]*\/?>/gi, '\n- [x] ')
    .replace(/<en-todo\b[^>]*\/?>/gi, '\n- [ ] ')
    .replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, (_, t) => `\n# ${String(t).replace(/<[^>]+>/g, '').trim()}\n`)
    .replace(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi, (_, t) => `\n## ${String(t).replace(/<[^>]+>/g, '').trim()}\n`)
    .replace(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi, (_, t) => `\n### ${String(t).replace(/<[^>]+>/g, '').trim()}\n`)
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, t) => {
      const inner = String(t).replace(/<[^>]+>/g, '').trim();
      return inner.startsWith('- [') ? `\n${inner}` : `\n- ${inner}`;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(div|p)>/gi, '\n')
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
      const cleanLabel = decodeXmlEntities(String(label).replace(/<[^>]+>/g, '').trim());
      return cleanLabel && cleanLabel !== href ? `[${cleanLabel}](${href})` : href;
    })
    .replace(/<[^>]+>/g, '');

  return decodeXmlEntities(cleaned).replace(/\n{3,}/g, '\n\n').trim();
}

export async function parseEnexXml(params: {
  xmlText: string;
  existingHashes: Set<string>;
  onResource?: (res: {
    bytes: Uint8Array;
    mimeType: string;
    fileName: string;
    createdAt: number;
  }) => Promise<Attachment | null>;
}): Promise<{
  notes: Note[];
  skippedDuplicates: number;
  importedAttachments: number;
  folders: string[];
}> {
  const { xmlText, existingHashes, onResource } = params;
  const notes: Note[] = [];
  const folders = new Set<string>();
  let skippedDuplicates = 0;
  let importedAttachments = 0;

  const noteBlocks = xmlText.match(/<note\b[^>]*>[\s\S]*?<\/note>/gi) || [];
  for (const block of noteBlocks) {
    const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(block);
    const title = decodeXmlEntities((titleMatch?.[1] || '').trim());

    const contentMatch =
      /<content>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([\s\S]*?))<\/content>/i.exec(block);
    const rawEnml = contentMatch?.[1] ?? contentMatch?.[2] ?? '';
    const content = enmlToMarkdown(rawEnml);

    const createdMatch = /<created>([\s\S]*?)<\/created>/i.exec(block);
    const updatedMatch = /<updated>([\s\S]*?)<\/updated>/i.exec(block);
    const created = parseEvernoteDate(createdMatch?.[1]);
    const updated = parseEvernoteDate(updatedMatch?.[1] || createdMatch?.[1]);

    const tags: string[] = [];
    const tagRegex = /<tag>([\s\S]*?)<\/tag>/gi;
    let tm: RegExpExecArray | null;
    while ((tm = tagRegex.exec(block)) !== null) {
      const t = decodeXmlEntities(tm[1]).trim().toLowerCase().replace(/\s+/g, '-');
      if (t) tags.push(t);
    }

    const hash = await computeTextHash(`enex|${title}|${content}|${created}`);
    if (existingHashes.has(hash)) {
      skippedDuplicates += 1;
      continue;
    }
    existingHashes.add(hash);

    const attachments: Attachment[] = [];
    if (onResource) {
      const resBlocks = block.match(/<resource\b[^>]*>[\s\S]*?<\/resource>/gi) || [];
      for (const resBlock of resBlocks) {
        const dataMatch = /<data\b[^>]*>([\s\S]*?)<\/data>/i.exec(resBlock);
        if (!dataMatch?.[1]) continue;
        const mimeMatch = /<mime>([\s\S]*?)<\/mime>/i.exec(resBlock);
        const fileNameMatch = /<file-name>([\s\S]*?)<\/file-name>/i.exec(resBlock);
        const mimeType = decodeXmlEntities((mimeMatch?.[1] || '').trim()) || 'application/octet-stream';
        const fileName =
          decodeXmlEntities((fileNameMatch?.[1] || '').trim()) ||
          `evernote-attachment-${attachments.length + 1}`;
        try {
          const bytes = base64ToUint8Array(dataMatch[1]);
          const att = await onResource({
            bytes,
            mimeType,
            fileName,
            createdAt: created,
          });
          if (att) {
            attachments.push(att);
            importedAttachments += 1;
          }
        } catch {
          // Skip malformed resource
        }
      }
    }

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
      attachments,
      relatedNoteIds: [],
      history: [],
      takeoutSourceHash: hash,
      createdAt: created,
      updatedAt: updated,
      deletedAt: null,
    });
  }

  return {
    notes,
    skippedDuplicates,
    importedAttachments,
    folders: Array.from(folders),
  };
}
