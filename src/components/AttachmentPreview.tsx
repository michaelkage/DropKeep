import React, { useEffect, useState } from 'react';
import { Download, FileText, Image as ImageIcon, X } from 'lucide-react';
import type { Attachment } from '../types/note';
import { getAttachmentBlob } from '../lib/storage';
import { formatBytes } from '../lib/heuristics';

interface AttachmentItemProps {
  attachment: Attachment;
  onRemove?: (id: string) => void;
  compact?: boolean;
}

export const AttachmentItem: React.FC<AttachmentItemProps> = ({
  attachment,
  onRemove,
  compact = false,
}) => {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const isImage = attachment.mimeType.startsWith('image/');

  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;

    if (attachment.localBlobKey) {
      getAttachmentBlob(attachment.localBlobKey).then((blob) => {
        if (!active || !blob) return;
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);
      });
    }

    return () => {
      active = false;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [attachment.localBlobKey]);

  const handleDownload = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!objectUrl) return;
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = attachment.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  if (compact && isImage && objectUrl) {
    return (
      <div className="relative overflow-hidden rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 h-20 w-24 shrink-0">
        <img
          src={objectUrl}
          alt={attachment.name}
          referrerPolicy="no-referrer"
          className="h-full w-full object-cover"
        />
      </div>
    );
  }

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      className="group flex items-center gap-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 px-2.5 py-2 text-xs"
    >
      {isImage && objectUrl ? (
        <img
          src={objectUrl}
          alt={attachment.name}
          referrerPolicy="no-referrer"
          className="h-10 w-10 rounded object-cover shrink-0 border border-slate-200 dark:border-slate-700"
        />
      ) : (
        <div className="h-9 w-9 rounded bg-slate-200/70 dark:bg-slate-700 flex items-center justify-center shrink-0 text-slate-600 dark:text-slate-300">
          {isImage ? <ImageIcon className="w-4 h-4" /> : <FileText className="w-4 h-4" />}
        </div>
      )}

      <div className="min-w-0 flex-1">
        <p className="font-medium text-slate-800 dark:text-slate-100 truncate">{attachment.name}</p>
        <p className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
          {formatBytes(attachment.size)}
        </p>
      </div>

      {objectUrl && !compact && (
        <button
          type="button"
          onClick={handleDownload}
          title="Download attachment"
          className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/60 dark:hover:bg-slate-700 transition-colors"
        >
          <Download className="w-4 h-4" />
        </button>
      )}

      {onRemove && (
        <button
          type="button"
          onClick={() => onRemove(attachment.id)}
          title="Remove attachment"
          className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-md text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors"
        >
          <X className="w-4 h-4" />
        </button>
      )}
    </div>
  );
};
