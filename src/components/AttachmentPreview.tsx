import React, { useEffect, useRef, useState } from 'react';
import {
  Download,
  Eye,
  FileAudio,
  FileText,
  Image as ImageIcon,
  Lock,
  ScanText,
  Sparkles,
  X,
} from 'lucide-react';
import type { Attachment, TranscriptSegment } from '../types/note';
import { acquireBlobUrl, releaseBlobUrl } from '../lib/blobUrlCache';
import { getAttachmentBlob } from '../lib/storage';
import { formatBytes } from '../lib/heuristics';

interface AttachmentItemProps {
  attachment: Attachment;
  onRemove?: (id: string) => void;
  compact?: boolean;
  isVaultLocked?: boolean;
  onDecryptBlob?: (attachment: Attachment) => Promise<Blob | undefined>;
  onTranscribeAudio?: (attachment: Attachment) => void | Promise<void>;
  transcriptSegments?: TranscriptSegment[];
}

function isTextPreviewable(att: Attachment): boolean {
  return (
    att.mimeType.startsWith('text/') ||
    att.mimeType === 'application/json' ||
    /\.(md|txt|json|csv|log|ts|tsx|js|jsx|py|yml|yaml|xml)$/i.test(att.name)
  );
}

export const AttachmentItem: React.FC<AttachmentItemProps> = ({
  attachment,
  onRemove,
  compact = false,
  isVaultLocked = false,
  onDecryptBlob,
  onTranscribeAudio,
  transcriptSegments = [],
}) => {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [textPreview, setTextPreview] = useState<string | null>(null);
  const [transcribing, setTranscribing] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const audioRef = useRef<HTMLAudioElement>(null);

  const isLockedEncrypted = Boolean(attachment.isEncrypted && isVaultLocked);
  const isImage = attachment.mimeType.startsWith('image/');
  const isPdf = attachment.mimeType === 'application/pdf' || /\.pdf$/i.test(attachment.name);
  const isAudio = attachment.mimeType.startsWith('audio/');
  const isText = isTextPreviewable(attachment);

  useEffect(() => {
    let active = true;
    const cacheKey = attachment.localBlobKey
      ? `${attachment.localBlobKey}:${attachment.isEncrypted ? 'enc' : 'plain'}`
      : '';

    if (isLockedEncrypted || !cacheKey) {
      setObjectUrl(null);
      setTextPreview(null);
      setLightboxOpen(false);
      return () => {
        active = false;
      };
    }

    const loader = () =>
      onDecryptBlob
        ? onDecryptBlob(attachment)
        : getAttachmentBlob(attachment.localBlobKey!);

    void acquireBlobUrl(cacheKey, loader)
      .then((url) => {
        if (active) setObjectUrl(url);
      })
      .catch(() => {
        if (active) setObjectUrl(null);
      });

    return () => {
      active = false;
      releaseBlobUrl(cacheKey);
      setObjectUrl(null);
    };
  }, [attachment, isLockedEncrypted, onDecryptBlob]);

  useEffect(() => {
    if (!lightboxOpen || !isText || !attachment.localBlobKey || isLockedEncrypted) return;
    let active = true;
    const loader = onDecryptBlob
      ? onDecryptBlob(attachment)
      : getAttachmentBlob(attachment.localBlobKey);
    loader
      .then(async (blob) => {
        if (!active || !blob) return;
        const raw = await blob.text();
        if (active) setTextPreview(raw.slice(0, 20_000));
      })
      .catch(() => {
        if (active) setTextPreview(null);
      });
    return () => {
      active = false;
      setTextPreview(null);
    };
  }, [lightboxOpen, isText, attachment, isLockedEncrypted, onDecryptBlob]);

  const handleDownload = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!objectUrl || isLockedEncrypted) return;
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = attachment.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const handleTranscribeClick = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!onTranscribeAudio || transcribing) return;
    setTranscribing(true);
    try {
      await onTranscribeAudio(attachment);
    } finally {
      setTranscribing(false);
    }
  };

  if (compact && isImage && objectUrl && !isLockedEncrypted) {
    return (
      <div className="relative overflow-hidden rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 h-20 w-24 shrink-0">
        <img
          src={objectUrl}
          alt={attachment.caption || attachment.name}
          referrerPolicy="no-referrer"
          className="h-full w-full object-cover"
        />
      </div>
    );
  }

  return (
    <>
      <div
        onClick={(e) => {
          e.stopPropagation();
          if (!compact && !isLockedEncrypted && (objectUrl || attachment.extractedText)) {
            setLightboxOpen(true);
          }
        }}
        className={`group flex items-center gap-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 px-2.5 py-2 text-xs ${
          !compact && !isLockedEncrypted && (objectUrl || attachment.extractedText)
            ? 'cursor-pointer hover:border-blue-400 dark:hover:border-blue-500 transition-colors'
            : ''
        }`}
      >
        {isLockedEncrypted ? (
          <div className="h-9 w-9 rounded bg-amber-100 dark:bg-amber-950/60 flex items-center justify-center shrink-0 text-amber-700 dark:text-amber-300">
            <Lock className="w-4 h-4" />
          </div>
        ) : isImage && objectUrl ? (
          <img
            src={objectUrl}
            alt={attachment.caption || attachment.name}
            referrerPolicy="no-referrer"
            className="h-10 w-10 rounded object-cover shrink-0 border border-slate-200 dark:border-slate-700"
          />
        ) : (
          <div className="h-9 w-9 rounded bg-slate-200/70 dark:bg-slate-700 flex items-center justify-center shrink-0 text-slate-600 dark:text-slate-300">
            {isImage ? (
              <ImageIcon className="w-4 h-4" />
            ) : isAudio ? (
              <FileAudio className="w-4 h-4" />
            ) : (
              <FileText className="w-4 h-4" />
            )}
          </div>
        )}

        <div className="min-w-0 flex-1">
          <p className="font-medium text-slate-800 dark:text-slate-100 truncate">
            {attachment.name}
          </p>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums truncate">
            {formatBytes(attachment.size)}
            {attachment.isEncrypted
              ? isVaultLocked
                ? ' · Encrypted (Vault locked)'
                : ' · Encrypted (AES-GCM)'
              : attachment.extractedText
              ? isAudio
                ? ' · Transcribed'
                : ' · OCR indexed'
              : ''}
          </p>
          {!compact && isAudio && objectUrl && !isLockedEncrypted && (
            <div className="mt-1.5 space-y-1.5">
              <audio
                ref={audioRef}
                controls
                src={objectUrl}
                onClick={(e) => e.stopPropagation()}
                onRateChange={(e) => setPlaybackRate(e.currentTarget.playbackRate)}
                className="h-8 w-full max-w-[260px]"
              />
              <label className="inline-flex items-center gap-1.5 text-[10px] text-slate-500">
                Speed
                <select
                  value={String(playbackRate)}
                  onChange={(e) => {
                    const rate = Number(e.target.value);
                    setPlaybackRate(rate);
                    if (audioRef.current) audioRef.current.playbackRate = rate;
                  }}
                  onClick={(e) => e.stopPropagation()}
                  className="rounded border border-slate-200 bg-white px-1.5 py-1 dark:border-slate-700 dark:bg-slate-900"
                >
                  {[0.75, 1, 1.25, 1.5, 2].map((rate) => <option key={rate} value={rate}>{rate}x</option>)}
                </select>
              </label>
              {transcriptSegments.length > 0 && (
                <div className="max-h-28 space-y-1 overflow-y-auto" aria-label="Timestamped transcript">
                  {transcriptSegments.map((segment) => (
                    <button key={segment.id} type="button" onClick={(e) => {
                      e.stopPropagation();
                      if (audioRef.current) {
                        audioRef.current.currentTime = segment.startMs / 1000;
                        void audioRef.current.play();
                      }
                    }} className="block w-full rounded px-1.5 py-1 text-left text-[11px] text-slate-600 hover:bg-blue-50 dark:text-slate-300 dark:hover:bg-blue-950/40">
                      <span className="mr-1.5 tabular-nums text-blue-600 dark:text-blue-400">{(segment.startMs / 1000).toFixed(1)}s</span>{segment.text}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {!compact &&
          isAudio &&
          onTranscribeAudio &&
          !attachment.extractedText &&
          !isLockedEncrypted &&
          !attachment.isEncrypted && (
            <button
              type="button"
              disabled={transcribing}
              onClick={(e) => void handleTranscribeClick(e)}
              title="Transcribe audio memo with AI"
              className="min-h-[30px] px-2 rounded-md border border-blue-200 dark:border-blue-800 bg-white dark:bg-slate-900 text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40 inline-flex items-center gap-1 whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Sparkles className="w-3 h-3" />
              {transcribing ? 'Transcribing...' : 'Transcribe'}
            </button>
          )}

        {!compact && !isLockedEncrypted && (objectUrl || attachment.extractedText) && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setLightboxOpen(true);
            }}
            title="Preview attachment"
            className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-md text-slate-500 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-slate-200/60 dark:hover:bg-slate-700 transition-colors"
          >
            <Eye className="w-4 h-4" />
          </button>
        )}

        {objectUrl && !compact && !isLockedEncrypted && (
          <button
            type="button"
            onClick={handleDownload}
            title="Download attachment"
            className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-200/60 dark:hover:bg-slate-700 transition-colors"
          >
            <Download className="w-4 h-4" />
          </button>
        )}

        {onRemove && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRemove(attachment.id);
            }}
            title="Remove attachment"
            className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-md text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {lightboxOpen && !isLockedEncrypted && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 no-print"
          onClick={(e) => {
            e.stopPropagation();
            setLightboxOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Preview ${attachment.name}`}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-4xl max-h-[90vh] flex flex-col rounded-2xl border border-slate-700 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden"
          >
            <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-slate-200 dark:border-slate-800">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                  {attachment.name}
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                  {attachment.mimeType} · {formatBytes(attachment.size)}
                </p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {objectUrl && (
                  <button
                    type="button"
                    onClick={handleDownload}
                    className="min-h-[36px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1.5"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Download
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setLightboxOpen(false)}
                  aria-label="Close attachment preview"
                  className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-800 dark:hover:text-white"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-4 bg-slate-50 dark:bg-slate-950">
              {isImage && objectUrl && (
                <div className="flex justify-center">
                  <img
                    src={objectUrl}
                    alt={attachment.caption || attachment.name}
                    className="max-h-[65vh] w-auto rounded-lg object-contain border border-slate-200 dark:border-slate-800"
                  />
                </div>
              )}

              {isPdf && objectUrl && (
                <iframe
                  title={attachment.name}
                  src={objectUrl}
                  className="w-full h-[65vh] rounded-lg border border-slate-200 dark:border-slate-800 bg-white"
                />
              )}

              {isAudio && objectUrl && (
                <div className="p-6 flex justify-center">
                  <audio controls src={objectUrl} className="w-full max-w-md" />
                </div>
              )}

              {isText && textPreview !== null && (
                <pre className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 font-mono text-xs text-slate-800 dark:text-slate-200 overflow-x-auto whitespace-pre-wrap break-words max-h-[55vh]">
                  {textPreview}
                </pre>
              )}

              {!isImage && !isPdf && !isAudio && !isText && (
                <div className="py-10 text-center text-sm text-slate-500 dark:text-slate-400">
                  Inline preview is unavailable for {attachment.mimeType}. Use Download to open this file.
                </div>
              )}

              {(attachment.caption || attachment.extractedText) && (
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
                    <ScanText className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                    <span>
                      {isAudio ? 'Audio Transcript & Summary' : 'Extracted Searchable Text & Caption'}
                    </span>
                  </div>
                  {attachment.caption && (
                    <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      {attachment.caption}
                    </p>
                  )}
                  {attachment.extractedText && (
                    <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] text-slate-600 dark:text-slate-400 bg-slate-50 dark:bg-slate-950 p-2.5 rounded-lg">
                      {attachment.extractedText}
                    </pre>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
