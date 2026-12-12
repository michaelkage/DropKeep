import React, { useEffect, useMemo, useState } from 'react';
import { loadNoteTemplates, saveNoteTemplate, type NoteTemplate } from '../lib/templateStore';
import { checklistToText, findChecklistDuplicate, findTextMatches, replaceText, textToChecklist } from '../lib/advancedWorkspace';

interface Props {
  content: string;
  onContentChange: (content: string) => void;
  localOnly: boolean;
  onLocalOnlyChange: (value: boolean) => void;
  background: string;
  onBackgroundChange: (value: string) => void;
  disabled?: boolean;
  title: string;
  onApplyTemplate: (title: string, content: string) => void;
  onNavigateMatch: (start: number, end: number) => void;
}

export const AdvancedNoteTools: React.FC<Props> = ({ content, onContentChange, localOnly, onLocalOnlyChange, background, onBackgroundChange, title, onApplyTemplate, onNavigateMatch, disabled = false }) => {
  const [find, setFind] = useState('');
  const [replacement, setReplacement] = useState('');
  const [candidate, setCandidate] = useState('');
  const [duplicatePrompt, setDuplicatePrompt] = useState<string | null>(null);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [showFind, setShowFind] = useState(false);
  const [activeMatch, setActiveMatch] = useState(0);
  const [templates, setTemplates] = useState<NoteTemplate[]>([]);
  const [templateBusy, setTemplateBusy] = useState(false);
  useEffect(() => { let active = true; void loadNoteTemplates().then((items) => { if (active) setTemplates(items); }); return () => { active = false; }; }, []);
  const handleSaveTemplate = async () => {
    const name = window.prompt('Template name', title.trim() || 'Reusable note');
    if (!name?.trim()) return;
    setTemplateBusy(true);
    try { await saveNoteTemplate({ id: 'draft', title, content, folder: 'Inbox', tags: [], color: 'default', isPinned: false, isArchived: false, isLocked: false, attachments: [], relatedNoteIds: [], history: [], createdAt: Date.now(), updatedAt: Date.now() }, name); setTemplates(await loadNoteTemplates()); }
    finally { setTemplateBusy(false); }
  };
  const matches = useMemo(() => findTextMatches(content, find, caseSensitive), [content, find, caseSensitive]);
  useEffect(() => { setActiveMatch(0); }, [find, content, caseSensitive]);
  useEffect(() => {
    const handleFindShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setShowFind(true);
      }
    };
    window.addEventListener('keydown', handleFindShortcut);
    return () => window.removeEventListener('keydown', handleFindShortcut);
  }, []);
  const convert = () => {
    const isChecklist = content.split('\n').some((line) => /^\s*-\s+\[[ xX]\]\s+/.test(line));
    onContentChange(isChecklist ? checklistToText(content) : textToChecklist(content));
  };
  const appendCandidate = (force = false) => {
    const clean = candidate.trim();
    if (!clean) return;
    const duplicate = findChecklistDuplicate(content, clean);
    if (duplicate && !force) { setDuplicatePrompt(duplicate); return; }
    onContentChange((content.trimEnd() ? content.trimEnd() + '\n' : '') + '- [ ] ' + clean);
    setCandidate('');
    setDuplicatePrompt(null);
  };
  const applyReplace = (all: boolean) => {
    if (!find) return;
    if (all) {
      onContentChange(replaceText(content, find, replacement, caseSensitive).content);
      return;
    }
    const match = matches[activeMatch];
    if (match) onContentChange(content.slice(0, match.start) + replacement + content.slice(match.end));
  };
  return (
    <section className="no-print space-y-2 rounded-xl border border-slate-200/80 dark:border-slate-700/80 bg-white/60 dark:bg-slate-950/30 p-3" aria-label="Advanced note tools">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={disabled || !content.trim()} onClick={convert} className="min-h-9 rounded-lg border px-3 text-xs font-medium disabled:opacity-40">
          {content.split('\n').some((line) => /^\s*-\s+\[[ xX]\]\s+/.test(line)) ? 'Convert checklist to text' : 'Convert text to checklist'}
        </button>
        <button type="button" disabled={disabled} onClick={() => setShowFind((value) => !value)} className="min-h-9 rounded-lg border px-3 text-xs font-medium">
          Find & Replace
        </button>
        <button type="button" disabled={disabled || templateBusy} onClick={() => void handleSaveTemplate()} className="min-h-9 rounded-lg border px-3 text-xs font-medium">
          {templateBusy ? 'Saving…' : 'Save template'}
        </button>
        {templates.length > 0 && (
          <select aria-label="Apply a saved template" defaultValue="" disabled={disabled} onChange={(event) => {
            const template = templates.find((item) => item.id === event.target.value);
            if (template) onApplyTemplate(template.title, template.content);
            event.currentTarget.value = '';
          }} className="min-h-9 max-w-40 rounded-lg border bg-transparent px-2 text-xs">
            <option value="">Templates…</option>
            {templates.map((template) => <option key={template.id} value={template.id}>{template.name}</option>)}
          </select>
        )}
        <label className="inline-flex min-h-9 items-center gap-2 text-xs font-medium">
          Background
          <input aria-label="Custom note background" type="color" value={background || '#ffffff'} disabled={disabled} onChange={(event) => onBackgroundChange(event.target.value)} />
        </label>
        {background && <button type="button" disabled={disabled} onClick={() => onBackgroundChange('')} className="min-h-9 rounded-lg border px-2 text-xs">Reset color</button>}
        <label className="ml-auto inline-flex min-h-9 items-center gap-2 text-xs font-medium">
          <input type="checkbox" checked={localOnly} disabled={disabled} onChange={(event) => onLocalOnlyChange(event.target.checked)} />
          Local-only (never sync)
        </label>
      </div>
      {showFind && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_auto]">
          <label className="space-y-1 text-xs"><span>Find</span><input value={find} onChange={(event) => setFind(event.target.value)} className="w-full rounded-lg border bg-transparent px-2 py-2" /></label>
          <label className="space-y-1 text-xs"><span>Replace with</span><input value={replacement} onChange={(event) => setReplacement(event.target.value)} className="w-full rounded-lg border bg-transparent px-2 py-2" /></label>
          <div className="flex items-end gap-1">
            <button type="button" onClick={() => { const index = (activeMatch - 1 + matches.length) % matches.length; setActiveMatch(index); const match = matches[index]; if (match) onNavigateMatch(match.start, match.end); }} disabled={!matches.length} className="rounded-lg border px-2 py-2 text-xs disabled:opacity-40" aria-label="Previous match">Prev</button>
            <button type="button" onClick={() => { const index = (activeMatch + 1) % matches.length; setActiveMatch(index); const match = matches[index]; if (match) onNavigateMatch(match.start, match.end); }} disabled={!matches.length} className="rounded-lg border px-2 py-2 text-xs disabled:opacity-40" aria-label="Next match">Next</button>
            <button type="button" onClick={() => applyReplace(false)} disabled={!matches.length} className="rounded-lg border px-2 py-2 text-xs disabled:opacity-40">Replace</button>
            <button type="button" onClick={() => applyReplace(true)} disabled={!matches.length} className="rounded-lg border px-2 py-2 text-xs disabled:opacity-40">All</button>
          </div>
          <div className="flex items-center justify-between text-xs text-slate-500 sm:col-span-3">
            <label className="inline-flex items-center gap-2"><input type="checkbox" checked={caseSensitive} onChange={(event) => setCaseSensitive(event.target.checked)} /> Match case</label>
            <span>{matches.length ? activeMatch + 1 : 0} / {matches.length} matches</span>
          </div>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <input value={candidate} onChange={(event) => { setCandidate(event.target.value); setDuplicatePrompt(null); }} onKeyDown={(event) => { if (event.key === 'Enter') appendCandidate(); }} placeholder="Add checklist item…" disabled={disabled} className="min-w-0 flex-1 rounded-lg border bg-transparent px-3 py-2 text-xs" />
        <button type="button" onClick={() => appendCandidate()} disabled={disabled || !candidate.trim()} className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white disabled:opacity-40 dark:bg-white dark:text-slate-900">Add item</button>
      </div>
      {duplicatePrompt && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
          <span>Already on this list: “{duplicatePrompt}”. Add anyway?</span>
          <button type="button" onClick={() => appendCandidate(true)} className="rounded-md border border-current px-2 py-1">Add anyway</button>
        </div>
      )}
      <p className="text-[11px] text-slate-500">Tip: select a checklist line and use Tab / Shift+Tab in the editor to indent it.</p>
    </section>
  );
};
