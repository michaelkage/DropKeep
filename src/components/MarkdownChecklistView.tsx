import React from 'react';
import { CheckSquare, Square, ExternalLink } from 'lucide-react';
import { safeExternalUrl } from '../lib/heuristics';

interface MarkdownChecklistViewProps {
  content: string;
  onToggleCheckbox?: (lineIndex: number) => void;
  compact?: boolean;
}

const INLINE_TOKEN_RE = /(\[[^\]]+\]\(https?:\/\/[^)]+\)|https?:\/\/[^\s<>"'`)\]]+|`[^`]+`|\*\*[^*]+\*\*)/g;

function renderInlineTokens(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const re = new RegExp(INLINE_TOKEN_RE.source, 'g');

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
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
            {linkMatch[1]}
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
          {token.slice(2, -2)}
        </strong>
      );
    } else {
      parts.push(token);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }

  return parts;
}

export const MarkdownChecklistView: React.FC<MarkdownChecklistViewProps> = ({
  content,
  onToggleCheckbox,
  compact = false,
}) => {
  const lines = content.split('\n');
  const visibleLines = compact ? lines.slice(0, 12) : lines;

  const elements: React.ReactNode[] = [];
  let inCodeBlock = false;
  let codeBuffer: string[] = [];

  visibleLines.forEach((line, idx) => {
    if (line.trim().startsWith('```')) {
      if (inCodeBlock) {
        elements.push(
          <pre
            key={`code-${idx}`}
            className="my-2 p-3 rounded-lg bg-slate-900 text-slate-100 dark:bg-slate-950 font-mono text-xs overflow-x-auto border border-slate-800"
          >
            <code>{codeBuffer.join('\n')}</code>
          </pre>
        );
        codeBuffer = [];
        inCodeBlock = false;
      } else {
        inCodeBlock = true;
      }
      return;
    }

    if (inCodeBlock) {
      codeBuffer.push(line);
      return;
    }

    const checkboxMatch = /^\s*-\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (checkboxMatch) {
      const checked = checkboxMatch[1].toLowerCase() === 'x';
      const label = checkboxMatch[2];
      elements.push(
        <div
          key={`chk-${idx}`}
          className={`flex items-start gap-2 ${compact ? 'py-0.5' : 'py-1'}`}
        >
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleCheckbox?.(idx);
            }}
            aria-label={checked ? `Uncheck ${label}` : `Check ${label}`}
            className={`shrink-0 flex items-center justify-center rounded transition-colors ${
              compact ? 'w-6 h-6 -ml-1' : 'min-w-[32px] min-h-[32px] -ml-1'
            } ${
              checked
                ? 'text-blue-600 dark:text-blue-400'
                : 'text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
            }`}
          >
            {checked ? <CheckSquare className="w-4 h-4" /> : <Square className="w-4 h-4" />}
          </button>
          <span
            className={`text-sm leading-relaxed break-words ${
              checked
                ? 'line-through text-slate-400 dark:text-slate-500'
                : 'text-slate-700 dark:text-slate-200'
            }`}
          >
            {renderInlineTokens(label)}
          </span>
        </div>
      );
      return;
    }

    const headingMatch = /^(#{1,3})\s+(.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      elements.push(
        <div
          key={`h-${idx}`}
          className={`font-display font-semibold text-slate-900 dark:text-slate-100 ${
            level === 1
              ? 'text-base mt-3 mb-1'
              : level === 2
              ? 'text-sm mt-2.5 mb-1'
              : 'text-xs uppercase tracking-wide text-slate-600 dark:text-slate-400 mt-2 mb-0.5'
          }`}
        >
          {renderInlineTokens(text)}
        </div>
      );
      return;
    }

    const bulletMatch = /^\s*[-*]\s+(.*)$/.exec(line);
    if (bulletMatch) {
      elements.push(
        <div key={`li-${idx}`} className="flex items-start gap-2 py-0.5 text-sm text-slate-700 dark:text-slate-200">
          <span className="text-slate-400 select-none mt-0.5">•</span>
          <span className="leading-relaxed break-words">{renderInlineTokens(bulletMatch[1])}</span>
        </div>
      );
      return;
    }

    if (!line.trim()) {
      elements.push(<div key={`sp-${idx}`} className={compact ? 'h-1.5' : 'h-2.5'} />);
      return;
    }

    elements.push(
      <p key={`p-${idx}`} className="text-sm leading-relaxed text-slate-700 dark:text-slate-200 break-words">
        {renderInlineTokens(line)}
      </p>
    );
  });

  if (inCodeBlock && codeBuffer.length > 0) {
    elements.push(
      <pre
        key="code-unclosed"
        className="my-2 p-3 rounded-lg bg-slate-900 text-slate-100 font-mono text-xs overflow-x-auto"
      >
        <code>{codeBuffer.join('\n')}</code>
      </pre>
    );
  }

  return (
    <div className="space-y-0.5">
      {elements}
      {compact && lines.length > 12 && (
        <p className="text-xs text-slate-400 dark:text-slate-500 pt-1">
          +{lines.length - 12} more lines
        </p>
      )}
    </div>
  );
};
