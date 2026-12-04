import React, { useRef, useState } from 'react';
import { FileText, FolderArchive, Terminal, Upload, X } from 'lucide-react';
import type { ImportSourceFormat } from '../lib/noteImporters';

interface ImportModalProps {
  open: boolean;
  importing: boolean;
  onClose: () => void;
  onImportFiles: (files: FileList, format: ImportSourceFormat) => void;
}

const SOURCES: Array<{
  id: ImportSourceFormat;
  label: string;
  accept: string;
  detail: string;
}> = [
  {
    id: 'keep',
    label: 'Google Keep (Takeout)',
    accept: '.zip,.json,application/zip,application/json',
    detail: 'Parses Takeout .zip or .json files including checklists, labels, colors, pins, links, and media attachments.',
  },
  {
    id: 'apple',
    label: 'Apple Notes (.html / .zip)',
    accept: '.html,.htm,.zip,text/html,application/zip',
    detail: 'Converts Apple Notes HTML exports and archives cleanly into Markdown paragraphs, lists, and checklists.',
  },
  {
    id: 'bear',
    label: 'Bear (.bear2bk / .md)',
    accept: '.bear2bk,.zip,.md,.markdown,application/zip',
    detail: 'Maps Bear nested #parent/subtag hierarchies directly into DropKeep folders & subfolders plus attachments.',
  },
  {
    id: 'markdown',
    label: 'Markdown / Obsidian',
    accept: '.zip,.md,.markdown,.txt',
    detail: 'Imports .md/.txt files or .zip vaults, preserving directory hierarchy as DropKeep subfolders and frontmatter tags.',
  },
  {
    id: 'evernote',
    label: 'Evernote (.enex)',
    accept: '.enex,.xml',
    detail: 'Converts ENML notes, <en-todo> checklists, tags, timestamps, and embedded base64 attachments.',
  },
  {
    id: 'notion',
    label: 'Notion Export (.zip / .csv)',
    accept: '.zip,.csv,.md',
    detail: 'Imports Notion Markdown + CSV exports and strips Notion UUID suffixes from titles and folder paths.',
  },
  {
    id: 'dropkeep',
    label: 'DropKeep Workspace (.zip / .json)',
    accept: '.zip,.json,application/zip,application/json',
    detail: 'Loads a DropKeep .zip workspace archive (with attachments) or dropkeep-workspace.json backup snapshot.',
  },
];

export const ImportModal: React.FC<ImportModalProps> = ({
  open,
  importing,
  onClose,
  onImportFiles,
}) => {
  const [selectedFormat, setSelectedFormat] = useState<ImportSourceFormat>('keep');
  const [isDragging, setIsDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  if (!open) return null;

  const activeSource = SOURCES.find((s) => s.id === selectedFormat) || SOURCES[0];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 no-print"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-modal-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[88vh] flex flex-col rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden"
      >
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <FolderArchive className="w-5 h-5 text-blue-600 dark:text-blue-400" />
            <h2
              id="import-modal-title"
              className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100"
            >
              Import Notes (Client-Side)
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close import modal"
            className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
            All archives are parsed locally on your device with automatic duplicate hashing and background semantic indexing—nothing is uploaded to an import server.
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {SOURCES.map((src) => {
              const active = src.id === selectedFormat;
              return (
                <button
                  key={src.id}
                  type="button"
                  onClick={() => setSelectedFormat(src.id)}
                  className={`text-left rounded-xl border p-3.5 transition-colors ${
                    active
                      ? 'border-blue-600 bg-blue-50/70 dark:bg-blue-950/40 dark:border-blue-500'
                      : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <FileText
                      className={`w-4 h-4 shrink-0 ${
                        active ? 'text-blue-600 dark:text-blue-400' : 'text-slate-400'
                      }`}
                    />
                    <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {src.label}
                    </span>
                  </div>
                  <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                    {src.detail}
                  </p>
                </button>
              );
            })}
          </div>

          <input
            ref={inputRef}
            type="file"
            multiple
            accept={activeSource.accept}
            className="hidden"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                onImportFiles(e.target.files, selectedFormat);
                onClose();
              }
              e.target.value = '';
            }}
          />

          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                onImportFiles(e.dataTransfer.files, selectedFormat);
                onClose();
              }
            }}
            className={`rounded-2xl border-2 border-dashed p-8 text-center transition-colors ${
              isDragging
                ? 'border-blue-500 bg-blue-50/50 dark:bg-blue-950/30'
                : 'border-slate-300 dark:border-slate-700'
            }`}
          >
            <Upload className="w-7 h-7 text-blue-600 dark:text-blue-400 mx-auto mb-2.5" />
            <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Drop files for {activeSource.label}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Accepted: {activeSource.accept}
            </p>
            <button
              type="button"
              disabled={importing}
              onClick={() => inputRef.current?.click()}
              className="mt-4 min-h-[42px] px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-xs font-semibold transition-colors"
            >
              {importing ? 'Importing...' : 'Choose Files'}
            </button>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 p-3.5 flex items-start gap-2.5 text-xs text-slate-600 dark:text-slate-300">
            <Terminal className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
            <div>
              <p className="font-medium text-slate-800 dark:text-slate-100">
                Using DropKeep from an AI agent or terminal?
              </p>
              <p className="mt-0.5 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                npm run cli -- import ./archive.zip --format {selectedFormat} --json
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
