import type { Note } from '../../types/note';
import { normalizeFolderPath } from '../folders';
import { computeTextHash } from '../heuristics';

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    });
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, '')).trim();
}

export function appleHtmlToMarkdown(html: string): {
  title: string;
  markdown: string;
  createdAt?: number;
  updatedAt?: number;
  inlineTags: string[];
} {
  // Remove scripts/styles completely before processing
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '');

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(cleaned);
  let title = titleMatch ? stripTags(titleMatch[1]) : '';

  const createdMeta = /<meta[^>]+name=["']created["'][^>]+content=["']([^"']+)["']/i.exec(cleaned);
  const updatedMeta = /<meta[^>]+name=["'](?:updated|modified)["'][^>]+content=["']([^"']+)["']/i.exec(cleaned);
  const createdMs = createdMeta ? Date.parse(createdMeta[1]) : NaN;
  const updatedMs = updatedMeta ? Date.parse(updatedMeta[1]) : NaN;

  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(cleaned);
  let work = bodyMatch ? bodyMatch[1] : cleaned;

  // Preserve pre/code blocks first
  const codeBlocks: string[] = [];
  work = work.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner) => {
    const codeText = decodeHtmlEntities(inner.replace(/<code[^>]*>|<\/code>/gi, '').replace(/<br\s*\/?>/gi, '\n')).trim();
    const token = `__DK_CODE_${codeBlocks.length}__`;
    codeBlocks.push(`\n\`\`\`\n${codeText}\n\`\`\`\n`);
    return token;
  });

  // Inline formatting and semantic blocks
  work = work
    .replace(/<hr\s*\/?>/gi, '\n---\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, (_m, t) => `\n# ${stripTags(t)}\n`)
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, (_m, t) => `\n## ${stripTags(t)}\n`)
    .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, (_m, t) => `\n### ${stripTags(t)}\n`)
    .replace(/<h[4-6][^>]*>([\s\S]*?)<\/h[4-6]>/gi, (_m, t) => `\n#### ${stripTags(t)}\n`)
    .replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
      const cleanLabel = stripTags(label) || href;
      return `[${cleanLabel}](${decodeHtmlEntities(href)})`;
    })
    .replace(/<(?:b|strong)[^>]*>([\s\S]*?)<\/(?:b|strong)>/gi, (_m, t) => `**${stripTags(t)}**`)
    .replace(/<(?:i|em)[^>]*>([\s\S]*?)<\/(?:i|em)>/gi, (_m, t) => `*${stripTags(t)}*`)
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_m, t) => `\`${stripTags(t)}\``)
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, item) => {
      const hasChecked =
        /<input[^>]+type=["']checkbox["'][^>]+checked/i.test(item) ||
        /^\s*[☑✓✔]/u.test(stripTags(item));
      const hasUnchecked =
        /<input[^>]+type=["']checkbox["']/i.test(item) ||
        /^\s*[☐]/u.test(stripTags(item));
      const txt = stripTags(item).replace(/^[☑✓✔☐]\s*/u, '');
      if (!txt) return '';
      if (hasChecked) return `\n- [x] ${txt}`;
      if (hasUnchecked) return `\n- [ ] ${txt}`;
      return `\n- ${txt}`;
    })
    .replace(/<\/(?:p|div|tr|blockquote)>/gi, '\n')
    .replace(/<(?:td|th)[^>]*>([\s\S]*?)<\/(?:td|th)>/gi, (_m, cell) => `${stripTags(cell)} | `)
    .replace(/<[^>]+>/g, '');

  let markdown = decodeHtmlEntities(work)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Restore code blocks
  codeBlocks.forEach((block, idx) => {
    markdown = markdown.replace(`__DK_CODE_${idx}__`, block);
  });

  // Promote first H1 to note title if missing
  if (!title) {
    const h1Line = /^#\s+(.+)(?:\n([\s\S]*))?$/.exec(markdown);
    if (h1Line) {
      title = h1Line[1].trim();
      markdown = (h1Line[2] || '').trim();
    } else {
      const firstLine = markdown.split('\n').find((l) => l.trim().length > 0) || '';
      title = firstLine.replace(/^#+\s*/, '').slice(0, 72) || 'Apple Note';
    }
  } else {
    const escapedTitle = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    markdown = markdown.replace(new RegExp(`^#\\s+${escapedTitle}\\s*\\n?`, 'i'), '').trim();
  }

  const inlineTags = Array.from(
    new Set(
      (markdown.match(/(?:^|\s)#([A-Za-z][A-Za-z0-9_-]{1,30})/g) || []).map((t) =>
        t.trim().slice(1).toLowerCase()
      )
    )
  );

  return {
    title: title || 'Apple Note',
    markdown: markdown.trim(),
    createdAt: Number.isFinite(createdMs) ? createdMs : undefined,
    updatedAt: Number.isFinite(updatedMs) ? updatedMs : undefined,
    inlineTags,
  };
}

export async function parseAppleNotesHtml(params: {
  htmlText: string;
  relativePath: string;
  existingHashes: Set<string>;
  defaultFolder?: string;
}): Promise<{ note: Note | null; folder: string; skippedDuplicate: boolean }> {
  const { htmlText, relativePath, existingHashes, defaultFolder = 'Apple Notes' } = params;
  const parsed = appleHtmlToMarkdown(htmlText);

  const normalizedRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalizedRel.split('/').filter(Boolean);
  parts.pop(); // drop filename
  const cleanFolderSegments = parts.filter(
    (p) => !/^apple\s*notes$/i.test(p) && !/^notes$/i.test(p)
  );
  const folder =
    cleanFolderSegments.length > 0
      ? normalizeFolderPath(cleanFolderSegments.join('/'))
      : normalizeFolderPath(defaultFolder);

  const hash = await computeTextHash(`apple|${folder}|${parsed.title}|${parsed.markdown}`);
  if (existingHashes.has(hash)) {
    return { note: null, folder, skippedDuplicate: true };
  }
  existingHashes.add(hash);

  const now = Date.now();
  const createdAt = parsed.createdAt ?? now;
  const updatedAt = parsed.updatedAt ?? createdAt;

  return {
    note: {
      id: `note-${now}-${Math.random().toString(36).slice(2, 8)}`,
      title: parsed.title,
      content: parsed.markdown,
      folder,
      tags: parsed.inlineTags,
      color: 'default',
      isPinned: false,
      isArchived: false,
      isLocked: false,
      attachments: [],
      relatedNoteIds: [],
      history: [],
      takeoutSourceHash: hash,
      createdAt,
      updatedAt,
      deletedAt: null,
    },
    folder,
    skippedDuplicate: false,
  };
}
