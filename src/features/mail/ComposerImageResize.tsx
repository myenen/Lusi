import { useCallback, useLayoutEffect, useRef, type PointerEvent } from 'react';
import { useLabels } from '../../app/i18n';

const corners = [
  { id: 'nw', x: -1, y: -1 },
  { id: 'ne', x: 1, y: -1 },
  { id: 'sw', x: -1, y: 1 },
  { id: 'se', x: 1, y: 1 },
] as const;

export function ComposerImageResize({ image, editor, onResize }: {
  image: HTMLImageElement;
  editor: HTMLDivElement;
  onResize: () => void;
}) {
  const labels = useLabels();
  const outline = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; x: number; y: number; width: number; height: number; scale: number; changed: boolean } | null>(null);

  const alignOutline = useCallback(() => {
    const overlay = outline.current;
    if (!overlay || !editor.contains(image)) return;
    const area = editor.getBoundingClientRect();
    const picture = image.getBoundingClientRect();
    const scale = area.width / editor.offsetWidth || 1;
    overlay.style.left = `${(picture.left - area.left) / scale}px`;
    overlay.style.top = `${(picture.top - area.top) / scale}px`;
    overlay.style.width = `${picture.width / scale}px`;
    overlay.style.height = `${picture.height / scale}px`;
  }, [editor, image]);

  useLayoutEffect(() => { alignOutline(); });
  useLayoutEffect(() => {
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(alignOutline);
    observer?.observe(editor);
    observer?.observe(image);
    editor.addEventListener('scroll', alignOutline);
    image.addEventListener('load', alignOutline);
    return () => {
      observer?.disconnect();
      editor.removeEventListener('scroll', alignOutline);
      image.removeEventListener('load', alignOutline);
    };
  }, [alignOutline, editor, image]);

  function setWidth(requested: number) {
    const style = getComputedStyle(editor);
    const available = editor.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const max = available > 0 ? Math.floor(available) : 1200;
    const width = Math.round(Math.max(Math.min(24, max), Math.min(max, requested)));
    image.removeAttribute('height');
    image.setAttribute('width', String(width));
    alignOutline();
  }

  function finish(event: PointerEvent<HTMLButtonElement>) {
    if (drag.current?.pointerId !== event.pointerId) return;
    const { changed } = drag.current;
    drag.current = null;
    outline.current?.removeAttribute('data-resizing');
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (changed) onResize();
  }

  return <div className="composer-image-outline" ref={outline} role="group" aria-label={labels.resizeImage}>
    {corners.map((corner) => <button key={corner.id} type="button"
      className={`composer-image-handle composer-image-handle-${corner.id}`}
      aria-label={labels.resizeImageCorners[corner.id]}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return;
        event.preventDefault();
        const area = editor.getBoundingClientRect();
        const imageBounds = image.getBoundingClientRect();
        const scale = area.width / editor.offsetWidth || 1;
        const width = imageBounds.width || Number(image.getAttribute('width')) || image.naturalWidth;
        if (width === 0) return;
        drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY,
          width, height: imageBounds.height || width, scale, changed: false };
        outline.current?.setAttribute('data-resizing', corner.id);
        event.currentTarget.setPointerCapture?.(event.pointerId);
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (!start || start.pointerId !== event.pointerId) return;
        const dx = (event.clientX - start.x) * corner.x;
        const dy = (event.clientY - start.y) * corner.y;
        if (!dx && !dy && !start.changed) return;
        const ratio = start.height / start.width;
        const delta = (dx + ratio * dy) / (1 + ratio * ratio);
        setWidth((start.width + delta) / start.scale);
        start.changed = true;
      }}
      onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
      onKeyDown={(event) => {
        const changes = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 };
        const direction = changes[event.key as keyof typeof changes];
        if (!direction) return;
        event.preventDefault();
        setWidth((image.offsetWidth || image.naturalWidth) + direction * (event.shiftKey ? 25 : 5));
        onResize();
      }} />)}
  </div>;
}
