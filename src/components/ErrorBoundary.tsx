import React from 'react';
import { AlertTriangle, Download, RotateCcw } from 'lucide-react';
import { loadFolders, loadNotes } from '../lib/storage';

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  exporting: boolean;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, errorMessage: '', exporting: false };
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return {
      hasError: true,
      errorMessage: error?.message || 'Unexpected rendering error.',
    };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('DropKeep UI ErrorBoundary caught error:', error, info);
  }

  private handleEmergencyExport = async () => {
    this.setState({ exporting: true });
    try {
      const [notes, folders] = await Promise.all([loadNotes(), loadFolders()]);
      const payload = {
        app: 'DropKeep',
        version: 1,
        emergencyExport: true,
        exportedAt: new Date().toISOString(),
        folders,
        notes,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `dropkeep-emergency-notes-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } finally {
      this.setState({ exporting: false });
    }
  };

  override render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex items-center justify-center p-6">
        <div className="max-w-md w-full rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-xl space-y-4">
          <div className="flex items-start gap-3">
            <div className="p-2.5 rounded-xl bg-rose-100 dark:bg-rose-950/60 text-rose-600 dark:text-rose-400">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <div className="space-y-1">
              <h1 className="font-display text-base font-bold">DropKeep encountered an issue</h1>
              <p className="text-xs text-slate-600 dark:text-slate-400 break-words">
                {this.state.errorMessage}
              </p>
            </div>
          </div>

          <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
            Your notes remain stored locally in IndexedDB. You can download a JSON backup before reloading the workspace.
          </p>

          <div className="flex flex-wrap gap-2 pt-1">
            <button
              type="button"
              disabled={this.state.exporting}
              onClick={() => void this.handleEmergencyExport()}
              className="flex-1 min-h-[40px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold inline-flex items-center justify-center gap-1.5 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60"
            >
              <Download className="w-4 h-4" />
              {this.state.exporting ? 'Exporting...' : 'Emergency JSON Backup'}
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="flex-1 min-h-[40px] px-3 py-2 rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold inline-flex items-center justify-center gap-1.5 hover:opacity-90"
            >
              <RotateCcw className="w-4 h-4" />
              Reload DropKeep
            </button>
          </div>
        </div>
      </div>
    );
  }
}
