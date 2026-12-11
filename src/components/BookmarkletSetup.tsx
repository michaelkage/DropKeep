import React, { useMemo, useState } from 'react';
import { Bookmark, Copy, ExternalLink } from 'lucide-react';
import { buildCaptureBookmarklet } from '../lib/bookmarklet';

interface BookmarkletSetupProps {
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}

export const BookmarkletSetup: React.FC<BookmarkletSetupProps> = ({ onNotify }) => {
  const [instanceUrl, setInstanceUrl] = useState(
    typeof window !== 'undefined' ? window.location.origin + window.location.pathname : ''
  );
  const result = useMemo(() => {
    try {
      return { value: buildCaptureBookmarklet(instanceUrl), error: '' };
    } catch (error) {
      return { value: '', error: error instanceof Error ? error.message : 'Invalid DropKeep URL.' };
    }
  }, [instanceUrl]);

  const handleCopy = async () => {
    if (!result.value) return;
    try {
      await navigator.clipboard.writeText(result.value);
      onNotify('Bookmarklet copied. Create a browser bookmark and paste it into the URL field.');
    } catch {
      onNotify('Clipboard access is unavailable. Select and copy the bookmarklet text manually.', 'error');
    }
  };

  return (
    <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Bookmark className="w-4 h-4 text-blue-600 dark:text-blue-400" />
        <div>
          <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">Browser capture bookmarklet</h3>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">Save pages and selected text from any website.</p>
        </div>
      </div>
      <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300" htmlFor="dropkeep-instance-url">
        DropKeep app URL
      </label>
      <input
        id="dropkeep-instance-url"
        type="url"
        value={instanceUrl}
        onChange={(event) => setInstanceUrl(event.target.value)}
        placeholder="https://your-dropkeep.example"
        className="w-full min-h-[40px] rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 text-xs text-slate-800 dark:text-slate-100"
      />
      <textarea
        readOnly
        value={result.value}
        rows={3}
        aria-label="Generated DropKeep bookmarklet"
        className="w-full resize-y rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 p-2 font-mono text-[10px] text-slate-600 dark:text-slate-300"
      />
      {result.error && <p className="text-[11px] text-rose-600">{result.error}</p>}
      <button
        type="button"
        disabled={!result.value}
        onClick={() => void handleCopy()}
        className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 px-3 py-1.5 text-xs font-semibold text-white dark:text-slate-900 disabled:opacity-40"
      >
        <Copy className="w-3.5 h-3.5" /> Copy bookmarklet
      </button>
      <ol className="list-decimal pl-4 space-y-1 text-[10px] text-slate-500 dark:text-slate-400">
        <li>Create a new browser bookmark and name it <strong>Save to DropKeep</strong>.</li>
        <li>Edit that bookmark and paste the copied code into its URL/address field.</li>
        <li>On any page, select text if needed and click the bookmark to open a prefilled DropKeep capture.</li>
      </ol>
      <p className="inline-flex items-center gap-1 text-[10px] text-slate-400">
        <ExternalLink className="w-3 h-3" /> Captures page title, URL and selected text only.
      </p>
    </section>
  );
};
