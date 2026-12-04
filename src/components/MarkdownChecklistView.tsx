import React, { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Check, CheckSquare, Copy, ExternalLink, Square } from 'lucide-react';
import {
  safeExternalUrl,
  splitHighlightMatches,
  truncateMarkdownLinesSafe,
} from '../lib/heuristics';

interface MarkdownChecklistViewProps {
  content: string;
  onToggleCheckbox?: (lineIndex: number) => void;
  onMoveChecklistLine?: (lineIndex: number, direction: 'up' | 'down') => void;
  onClearCompleted?: () => void;
  compact?: boolean;
  highlightTerms?: string[];
}

const INLINE_TOKEN_RE =
  /(\[[^\]]+\]\(https?:\/\/[^)]+\)|https?:\/\/[^\s<>"'`)\]]+|`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|==[^=]+==|\*[^*\n]+\*|_[^_\n]+_)/g;

function renderHighlightedText(
  text: string,
  highlightTerms: string[] | undefined,
  keyPrefix: string
): React.ReactNode {
  if (!highlightTerms || highlightTerms.length === 0) return text;
  const segments = splitHighlightMatches(text, highlightTerms);
  if (segments.length <= 1 && (!segments[0] || !segments[0].matched)) return text;
  return segments.map((seg, idx) =>
    seg.matched ? (
      <mark
        key={`${keyPrefix}-hl-${idx}`}
        className="bg-yellow-200 dark:bg-yellow-700/60 text-slate-900 dark:text-yellow-100 rounded px-0.5"
      >
        {seg.text}
      </mark>
    ) : (
      <React.Fragment key={`${keyPrefix}-tx-${idx}`}>{seg.text}</React.Fragment>
    )
  );
}

function renderInlineTokens(
  text: string,
  highlightTerms?: string[]
): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const re = new RegExp(INLINE_TOKEN_RE.source, 'g');

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const plain = text.slice(lastIndex, match.index);
      parts.push(renderHighlightedText(plain, highlightTerms, `seg-${lastIndex}`));
    }
    const token = match[0];

    if (token.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/.exec(token);
      const safeHref = linkMatch ? safeExternalUrl(linkMatch[2]) : null;
      if (linkMatch && safeHref) {
        parts.push(
          <a
            key={`${match.index}-mdlink`}
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="inline-flex items-center gap-0.5 text-blue-600 dark:text-blue-400 underline decoration-blue-500/40 hover:decoration-blue-600 break-all"
          >
            {renderHighlightedText(linkMatch[1], highlightTerms, `lnk-${match.index}`)}
            <ExternalLink className="w-3 h-3 shrink-0 inline" />
          </a>
        );
      } else {
        parts.push(token);
      }
    } else if (token.startsWith('http://') || token.startsWith('https://')) {
      const cleaned = token.replace(/[.,;:!?]+$/, '');
      const trailing = token.slice(cleaned.length);
      const safeHref = safeExternalUrl(cleaned);
      if (safeHref) {
        parts.push(
          <React.Fragment key={`${match.index}-url`}>
            <a
              href={safeHref}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="text-blue-600 dark:text-blue-400 underline decoration-blue-500/40 hover:decoration-blue-600 break-all"
            >
              {cleaned}
            </a>
            {trailing}
          </React.Fragment>
        );
      } else {
        parts.push(token);
      }
    } else if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code
          key={`${match.index}-code`}
          className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 font-mono text-[0.85em] text-slate-800 dark:text-slate-200"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(
        <strong key={`${match.index}-bold`} className="font-semibold text-slate-900 dark:text-slate-100">
          {renderHighlightedText(token.slice(2, -2), highlightTerms, `b-${match.index}`)}
        </strong>
      );
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      parts.push(
        <del key={`${match.index}-del`} className="line-through text-slate-500 dark:text-slate-400">
          {renderHighlightedText(token.slice(2, -2), highlightTerms, `del-${match.index}`)}
        </del>
      );
    } else if (token.startsWith('==') && token.endsWith('==')) {
      parts.push(
        <mark
          key={`${match.index}-mark`}
          className="bg-amber-200/80 dark:bg-amber-700/50 text-slate-900 dark:text-amber-100 px-0.5 rounded"
        >
          {renderHighlightedText(token.slice(2, -2), highlightTerms, `mk-${match.index}`)}
        </mark>
      );
    } else if (
      (token.startsWith('*') && token.endsWith('*') && token.length > 2) ||
      (token.startsWith('_') && token.endsWith('_') && token.length > 2)
    ) {
      parts.push(
        <em key={`${match.index}-em`} className="italic">
          {renderHighlightedText(token.slice(1, -1), highlightTerms, `em-${match.index}`)}
        </em>
      );
    } else {
      parts.push(renderHighlightedText(token, highlightTerms, `tok-${match.index}`));
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    parts.push(renderHighlightedText(text.slice(lastIndex), highlightTerms, `tail-${lastIndex}`));
  }

  return parts;
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
}

export const MarkdownChecklistView: React.FC<MarkdownChecklistViewProps> = ({
  content,
  onToggleCheckbox,
  onMoveChecklistLine,
  onClearCompleted,
  compact = false,
  highlightTerms,
}) => {
  const [copiedBlockKey, setCopiedBlockKey] = useState<string | null>(null);

  const lines = useMemo(() => content.split('\n'), [content]);
  const visibleLines = useMemo(() => {
    if (!compact) return lines;
    return truncateMarkdownLinesSafe(content, 14).text.split('\n');
  }, [compact, content, lines]);

  const checklistStats = useMemo(() => {
    let total = 0;
    let done = 0;
    for (const line of lines) {
      const m = /^\s*-\s+\[([ xX])\]\s+/.exec(line);
      if (m) {
        total += 1;
        if (m[1].toLowerCase() === 'x') done += 1;
      }
    }
    return { total, done };
  }, [lines]);

  const handleCopyCode = async (e: React.MouseEvent, key: string, code: string) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(code);
      setCopiedBlockKey(key);
      setTimeout(() => {
        setCopiedBlockKey((cur) => (cur === key ? null : cur));
      }, 1400);
    } catch {
      // Clipboard blocked in non-secure context
    }
  };

  const elements: React.ReactNode[] = [];
  let i = 0;

  while (i < visibleLines.length) {
    const line = visibleLines[i];
    const trimmed = line.trim();

    // Fenced code blocks
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const startIdx = i;
      const codeBuffer: string[] = [];
      i += 1;
      while (i < visibleLines.length && !visibleLines[i].trim().startsWith('```')) {
        codeBuffer.push(visibleLines[i]);
        i += 1;
      }
      if (i < visibleLines.length && visibleLines[i].trim().startsWith('```')) {
        i += 1;
      }
      const codeText = codeBuffer.join('\n');
      const blockKey = `code-${startIdx}`;

      elements.push(
        <div
          key={blockKey}
          onClick={(e) => e.stopPropagation()}
          className="my-2 rounded-xl overflow-hidden border border-slate-800 bg-slate-900 dark:bg-slate-950 text-slate-100"
        >
          {!compact && (
            <div className="flex items-center justify-between px-3 py-1.5 border-b border-slate-800 bg-slate-950/70 text-[11px] text-slate-400">
              <span className="font-mono lowercase">{lang || 'text'}</span>
              <button
                type="button"
                onClick={(e) => void handleCopyCode(e, blockKey, codeText)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded hover:bg-slate-800 text-slate-300 transition-colors"
              >
                {copiedBlockKey === blockKey ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-400" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            </div>
          )}
          <pre className="p-3 font-mono text-xs overflow-x-auto leading-relaxed">
            <code>{codeText}</code>
          </pre>
        </div>
      );
      continue;
    }

    // GFM Markdown Tables
    if (
      line.includes('|') &&
      i + 1 < visibleLines.length &&
      isTableSeparator(visibleLines[i + 1])
    ) {
      const headers = splitTableCells(line);
      const startIdx = i;
      i += 2;
      const rows: string[][] = [];
      while (i < visibleLines.length && visibleLines[i].includes('|') && visibleLines[i].trim()) {
        rows.push(splitTableCells(visibleLines[i]));
        i += 1;
      }

      elements.push(
        <div
          key={`tbl-${startIdx}`}
          className="my-2 overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-700"
        >
          <table className="w-full text-left border-collapse text-xs">
            <thead className="bg-slate-100/80 dark:bg-slate-800/80 text-slate-700 dark:text-slate-200">
              <tr>
                {headers.map((h, hIdx) => (
                  <th
                    key={hIdx}
                    className="px-3 py-1.5 font-semibold border-b border-slate-200 dark:border-slate-700"
                  >
                    {renderInlineTokens(h, highlightTerms)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800">
              {rows.map((row, rIdx) => (
                <tr key={rIdx} className="bg-white/60 dark:bg-slate-900/40">
                  {headers.map((_, cIdx) => (
                    <td
                      key={cIdx}
                      className="px-3 py-1.5 text-slate-700 dark:text-slate-300 align-top"
                    >
                      {renderInlineTokens(row[cIdx] || '', highlightTerms)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Checklists (supports nested indentation while keeping exact line index)
    const checkboxMatch = /^(\s*)-\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (checkboxMatch) {
      const indentDepth = Math.min(4, Math.floor(checkboxMatch[1].length / 2));
      const checked = checkboxMatch[2].toLowerCase() === 'x';
      const label = checkboxMatch[3];
      const lineIdx = i;

      elements.push(
        <div
          key={`chk-${lineIdx}`}
          style={{ marginLeft: indentDepth > 0 ? `${indentDepth * 16}px` : undefined }}
          className={`group/chk flex items-start gap-2 ${compact ? 'py-0.5' : 'py-1'}`}
        >
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleCheckbox?.(lineIdx);
            }}
            aria-label={checked ? `Uncheck ${label}` : `Check ${label}`}
            className={`shrink-0 flex items-center justify-center rounded transition-colors ${
              compact ? 'w-6 h-6 -ml-1' : 'min-w-[30px] min-h-[30px] -ml-1'
            } ${
              checked
                ? 'text-blue-600 dark:text-blue-400'
                : 'text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
            }`}
          >
            {checked ? <CheckSquare className="w-4 h-4" /> : <Square className="w-4 h-4" />}
          </button>
          <span
            className={`flex-1 text-sm leading-relaxed break-words ${
              checked
                ? 'line-through text-slate-400 dark:text-slate-500'
                : 'text-slate-700 dark:text-slate-200'
            }`}
          >
            {renderInlineTokens(label, highlightTerms)}
          </span>
          {!compact && onMoveChecklistLine && (
            <span className="no-print inline-flex items-center gap-0.5 opacity-0 group-hover/chk:opacity-100 focus-within:opacity-100 transition-opacity shrink-0">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onMoveChecklistLine(lineIdx, 'up');
                }}
                aria-label="Move task up"
                title="Move task up"
                className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <ArrowUp className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onMoveChecklistLine(lineIdx, 'down');
                }}
                aria-label="Move task down"
                title="Move task down"
                className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <ArrowDown className="w-3.5 h-3.5" />
              </button>
            </span>
          )}
        </div>
      );
      i += 1;
      continue;
    }

    // Blockquotes
    const quoteMatch = /^>\s?(.*)$/.exec(trimmed);
    if (quoteMatch) {
      elements.push(
        <blockquote
          key={`bq-${i}`}
          className="my-1 pl-3 border-l-2 border-slate-300 dark:border-slate-600 text-sm italic text-slate-600 dark:text-slate-300 leading-relaxed break-words"
        >
          {renderInlineTokens(quoteMatch[1], highlightTerms)}
        </blockquote>
      );
      i += 1;
      continue;
    }

    // Horizontal rules
    if (/^(\*{3,}|-{3,}|_{3,})$/.test(trimmed)) {
      elements.push(
        <hr key={`hr-${i}`} className="my-2.5 border-slate-200 dark:border-slate-800" />
      );
      i += 1;
      continue;
    }

    // Headings
    const headingMatch = /^(#{1,3})\s+(.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      elements.push(
        <div
          key={`h-${i}`}
          className={`font-display font-semibold text-slate-900 dark:text-slate-100 ${
            level === 1
              ? 'text-base mt-3 mb-1'
              : level === 2
              ? 'text-sm mt-2.5 mb-1'
              : 'text-xs uppercase tracking-wide text-slate-600 dark:text-slate-400 mt-2 mb-0.5'
          }`}
        >
          {renderInlineTokens(text, highlightTerms)}
        </div>
      );
      i += 1;
      continue;
    }

    // Nested bullet lists
    const bulletMatch = /^(\s*)[-*]\s+(.*)$/.exec(line);
    if (bulletMatch) {
      const indentDepth = Math.min(4, Math.floor(bulletMatch[1].length / 2));
      elements.push(
        <div
          key={`li-${i}`}
          style={{ marginLeft: indentDepth > 0 ? `${indentDepth * 16}px` : undefined }}
          className="flex items-start gap-2 py-0.5 text-sm text-slate-700 dark:text-slate-200"
        >
          <span className="text-slate-400 select-none mt-0.5">
            {indentDepth % 2 === 1 ? '◦' : '•'}
          </span>
          <span className="leading-relaxed break-words">
            {renderInlineTokens(bulletMatch[2], highlightTerms)}
          </span>
        </div>
      );
      i += 1;
      continue;
    }

    // Blank spacer
    if (!trimmed) {
      elements.push(<div key={`sp-${i}`} className={compact ? 'h-1.5' : 'h-2.5'} />);
      i += 1;
      continue;
    }

    // Standard paragraph line
    elements.push(
      <p key={`p-${i}`} className="text-sm leading-relaxed text-slate-700 dark:text-slate-200 break-words">
        {renderInlineTokens(line, highlightTerms)}
      </p>
    );
    i += 1;
  }

  const pct =
    checklistStats.total > 0
      ? Math.round((checklistStats.done / checklistStats.total) * 100)
      : 0;

  return (
    <div className="space-y-0.5">
      {!compact && checklistStats.total > 0 && (
        <div className="mb-3 pb-2 border-b border-slate-200/70 dark:border-slate-800 flex items-center gap-3">
          <div className="flex-1 h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
            <div
              className="h-full rounded-full bg-blue-600 dark:bg-blue-500 transition-all duration-300"
              style={{ width: `${pct}%` }}
            />
          </div>
          <span className="text-[11px] font-medium tabular-nums text-slate-500 dark:text-slate-400 shrink-0">
            {checklistStats.done}/{checklistStats.total} ({pct}%)
          </span>
          {checklistStats.done > 0 && onClearCompleted && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onClearCompleted();
              }}
              className="no-print text-[11px] font-medium text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 transition-colors shrink-0"
            >
              Clear completed
            </button>
          )}
        </div>
      )}

      {elements}

      {compact && lines.length > 14 && (
        <p className="text-xs text-slate-400 dark:text-slate-500 pt-1">
          +{lines.length - 14} more lines
        </p>
      )}
    </div>
  );
};
