import React, { useEffect, useRef, useState } from 'react';

interface Props { onSave: (file: File) => Promise<void> | void; disabled?: boolean }

export const DrawingCanvas: React.FC<Props> = ({ onSave, disabled = false }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [open, setOpen] = useState(false);
  const [color, setColor] = useState('#172554');
  const [width, setWidth] = useState(4);
  const [saving, setSaving] = useState(false);
  const drawingRef = useRef(false);
  const lastRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!open || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    canvas.width = Math.max(1, Math.floor(rect.width * ratio));
    canvas.height = Math.max(1, Math.floor(rect.height * ratio));
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.scale(ratio, ratio);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, rect.width, rect.height);
    }
  }, [open]);

  const point = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  const start = (event: React.PointerEvent<HTMLCanvasElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drawingRef.current = true;
    lastRef.current = point(event);
  };
  const move = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current || !lastRef.current) return;
    event.preventDefault();
    const next = point(event);
    const ctx = event.currentTarget.getContext('2d');
    if (!ctx) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(lastRef.current.x, lastRef.current.y);
    ctx.lineTo(next.x, next.y);
    ctx.stroke();
    lastRef.current = next;
  };
  const stop = () => { drawingRef.current = false; lastRef.current = null; };
  const clear = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const rect = canvas.getBoundingClientRect();
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, rect.width, rect.height);
  };
  const save = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    setSaving(true);
    try {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('Could not export drawing.');
      await onSave(new File([blob], 'dropkeep-drawing-' + Date.now() + '.png', { type: 'image/png' }));
      setOpen(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <button type="button" disabled={disabled} onClick={() => setOpen(true)} className="min-h-9 rounded-lg border px-3 text-xs font-medium disabled:opacity-40">Draw</button>
      {open && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-3" role="dialog" aria-modal="true" aria-label="Drawing canvas">
          <div className="w-full max-w-3xl space-y-3 rounded-2xl bg-white p-4 shadow-2xl dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold">Drawing</h2>
              <div className="flex items-center gap-2">
                <label className="text-xs">Ink <input aria-label="Ink color" type="color" value={color} onChange={(e) => setColor(e.target.value)} /></label>
                <label className="text-xs">Size <input aria-label="Stroke size" type="range" min="1" max="16" value={width} onChange={(e) => setWidth(Number(e.target.value))} /></label>
                <button type="button" onClick={clear} className="rounded-lg border px-2 py-1 text-xs">Clear</button>
              </div>
            </div>
            <canvas ref={canvasRef} onPointerDown={start} onPointerMove={move} onPointerUp={stop} onPointerCancel={stop} onPointerLeave={stop} className="h-[55vh] w-full touch-none rounded-lg border border-slate-300 bg-white dark:border-slate-700" />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setOpen(false)} className="rounded-lg border px-3 py-2 text-xs">Cancel</button>
              <button type="button" onClick={() => void save()} disabled={saving} className="rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">{saving ? 'Saving…' : 'Attach drawing'}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
