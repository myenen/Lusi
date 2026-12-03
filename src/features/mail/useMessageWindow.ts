import { useLayoutEffect, useState, type RefObject } from 'react';

const OVERSCAN = 6;
const initialMetrics = { first: 0, height: 500, stride: 84, measured: false };

export function useMessageWindow(
  viewport: RefObject<HTMLDivElement | null>, origin: RefObject<HTMLLIElement | null>,
  enabled: boolean, count: number, pinnedIndex: number,
) {
  const [metrics, setMetrics] = useState(initialMetrics);
  useLayoutEffect(() => {
    const pane = viewport.current;
    const marker = origin.current;
    const container = marker?.parentElement;
    if (!enabled || !pane || !marker || !container) return;
    let frame = 0;
    function schedule() {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const row = container?.querySelector<HTMLElement>('.message-list-item');
        const margin = row ? parseFloat(getComputedStyle(row).marginBottom) || 0 : 0;
        const stride = row?.offsetHeight ? row.offsetHeight + margin : initialMetrics.stride;
        if (!pane || !marker || pane.clientHeight === 0) return;
        const scrolled = Math.max(0, pane.getBoundingClientRect().top - marker.getBoundingClientRect().top);
        const next = { first: Math.floor(scrolled / stride), height: pane.clientHeight, stride, measured: true };
        setMetrics((previous) => previous.measured && previous.first === next.first && previous.height === next.height
          && previous.stride === next.stride ? previous : next);
      });
    }
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule);
    resize?.observe(pane);
    resize?.observe(container);
    pane.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    schedule();
    return () => {
      resize?.disconnect();
      pane.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      cancelAnimationFrame(frame);
    };
  }, [enabled, viewport, origin, count]);

  if (!enabled) return { ranges: [[0, count]], stride: 0, measured: true };
  const start = Math.max(0, Math.min(count - 1, metrics.first - OVERSCAN));
  const end = Math.min(count, metrics.first + Math.ceil(metrics.height / metrics.stride) + OVERSCAN + 1);
  const ranges = [[start, end]];
  // Keep keyboard focus alive even when the user scrolls away from the focused row.
  if (pinnedIndex >= 0 && pinnedIndex < start) ranges.unshift([pinnedIndex, pinnedIndex + 1]);
  if (pinnedIndex >= end) ranges.push([pinnedIndex, pinnedIndex + 1]);
  return { ranges, stride: metrics.stride, measured: metrics.measured };
}
