import { useCallback, useEffect, useRef, useState } from 'react';

function pickSupportedAudioMime(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
    'audio/wav',
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

function extensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('mp4') || lower.includes('m4a')) return 'm4a';
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  return 'webm';
}

export function useVoiceRecorder() {
  const [isRecording, setIsRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const resolveStopRef = useRef<((file: File | null) => void) | null>(null);

  const supported =
    typeof window !== 'undefined' &&
    typeof MediaRecorder !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia);

  const cleanupMedia = useCallback(() => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    recorderRef.current = null;
    setIsRecording(false);
  }, []);

  useEffect(() => {
    return () => {
      cleanupMedia();
    };
  }, [cleanupMedia]);

  const startRecording = useCallback(async (): Promise<boolean> => {
    if (!supported) {
      setError('Microphone recording is not supported in this browser.');
      return false;
    }
    if (recorderRef.current && recorderRef.current.state === 'recording') {
      return true;
    }
    setError(null);
    chunksRef.current = [];

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mimeType = pickSupportedAudioMime();
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = () => {
        const finalMime = recorder.mimeType || mimeType || 'audio/webm';
        const blob = new Blob(chunksRef.current, { type: finalMime });
        chunksRef.current = [];
        cleanupMedia();
        const ext = extensionForMime(finalMime);
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const file =
          blob.size > 0
            ? new File([blob], `voice-memo-${timestamp}.${ext}`, { type: finalMime.split(';')[0] })
            : null;
        if (resolveStopRef.current) {
          const resolve = resolveStopRef.current;
          resolveStopRef.current = null;
          resolve(file);
        }
      };

      recorderRef.current = recorder;
      recorder.start(250);
      setElapsedSec(0);
      setIsRecording(true);
      timerRef.current = window.setInterval(() => {
        setElapsedSec((prev) => prev + 1);
      }, 1000);
      return true;
    } catch (err) {
      cleanupMedia();
      setError(
        err instanceof Error ? err.message : 'Microphone permission denied or unavailable.'
      );
      return false;
    }
  }, [cleanupMedia, supported]);

  const stopRecording = useCallback(async (): Promise<File | null> => {
    const rec = recorderRef.current;
    if (!rec || rec.state === 'inactive') {
      cleanupMedia();
      return null;
    }
    return new Promise((resolve) => {
      resolveStopRef.current = resolve;
      try {
        rec.stop();
      } catch {
        resolveStopRef.current = null;
        cleanupMedia();
        resolve(null);
      }
    });
  }, [cleanupMedia]);

  return {
    supported,
    isRecording,
    elapsedSec,
    error,
    startRecording,
    stopRecording,
  };
}
