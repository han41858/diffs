import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type KeyboardEvent,
} from 'react';
import { flushSync } from 'react-dom';
import type { VisibleGroup } from './visible-folder-rows';

const margin = 8;
// Keep small lists mounted so native tabbing and in-page search remain intact.
const smallList = 64;
// Default .row-controls height: 18px line + 8px padding + 1px border.
const initial = { height: 27, first: 0, count: 20 };
type FocusOptions = { source?: string; reveal: boolean };
type Focus = FocusOptions & { index: number };

export function useRowWindow(
  list: RefObject<HTMLElement | null>,
  visible: VisibleGroup,
  active: boolean,
) {
  const [view, setView] = useState(initial);
  const [focused, setFocused] = useState<string>();
  const pending = useRef<(FocusOptions & { path: string }) | null>(null);
  const resizedTop = useRef<number | null>(null);
  const { height, first, count } = view;
  const length = visible.length;
  const indices = useMemo(() => {
    const size =
      length <= smallList ? length : Math.min(length, count + 2 * margin);
    const start = Math.max(0, Math.min(length - size, first - margin));
    const result = Array.from({ length: size }, (_, i) => i + start);
    // Keep keyboard focus even if the user scrolls away with the mouse.
    const pin = focused === undefined ? -1 : visible.indexOf(focused);
    if (pin >= 0 && pin < start) result.unshift(pin);
    if (pin >= start + size) result.push(pin);
    return result;
  }, [visible, first, count, length, focused]);

  useLayoutEffect(() => {
    const el = list.current;
    if (!el || !active || !length) return;
    // Apply the scaled offset only once the new total height is in the DOM.
    // Otherwise the browser clamps it to the old maximum near the last row.
    if (resizedTop.current !== null) {
      el.scrollTop = resizedTop.current;
      resizedTop.current = null;
    }
    const heading = el.firstElementChild!;
    const sample = el.querySelector<HTMLElement>('.row-controls')!;
    function measure() {
      const height = sample.getBoundingClientRect().height;
      if (!height || !el?.clientHeight) return;
      const count =
        Math.ceil(
          (el.clientHeight - heading.getBoundingClientRect().height) / height,
        ) + 1;
      if (height !== view.height)
        resizedTop.current = (el.scrollTop / view.height) * height;
      const first = Math.floor((resizedTop.current ?? el.scrollTop) / height);
      if (
        height !== view.height ||
        count !== view.count ||
        first !== view.first
      )
        setView({ height, count, first });
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(sample);
    observer.observe(el);
    observer.observe(heading);
    return () => observer.disconnect();
  }, [list, active, length, view, indices]);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el || !active || length <= smallList) return;
    const scroll = () => {
      const next = Math.floor(el.scrollTop / height);
      if (Math.abs(first - next) >= margin / 2)
        flushSync(() => setView({ ...view, first: next }));
    };
    el.addEventListener('scroll', scroll);
    return () => el.removeEventListener('scroll', scroll);
  }, [list, active, view, length]);

  function mount(target: Focus) {
    const el = list.current;
    pending.current = null;
    const row = visible.at(target.index);
    if (!row || !el) return;
    if (target.reveal) {
      const top = target.index * height;
      const bottom =
        top +
        height +
        el.firstElementChild!.getBoundingClientRect().height -
        el.clientHeight;
      if (top < el.scrollTop) el.scrollTop = top;
      else if (bottom > el.scrollTop) el.scrollTop = bottom;
    }
    const node = el.querySelector<HTMLElement>(
      `[aria-posinset="${target.index + 1}"] [data-row-path]`,
    );
    if (!node) {
      pending.current = {
        path: row.path,
        source: target.source,
        reveal: target.reveal,
      };
      setFocused(row.path);
      setView({ ...view, first: Math.floor(el.scrollTop / height) });
      return;
    }
    const cell = target.source
      ? (node.querySelector<HTMLElement>(`[data-source="${target.source}"]`) ??
        node.querySelector<HTMLElement>('[data-source]'))
      : null;
    (cell ?? node).focus({ preventScroll: true });
  }
  function focusPath(path: string, options: FocusOptions) {
    const index = visible.indexOf(path);
    if (index < 0) return false;
    mount({ ...options, index });
    return true;
  }
  useLayoutEffect(() => {
    if (!active || !pending.current) return;
    const { path, ...options } = pending.current;
    pending.current = null;
    focusPath(path, options);
  });

  function navigate(event: KeyboardEvent<HTMLElement>) {
    if (
      event.defaultPrevented ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey
    )
      return;
    const target = event.target as HTMLElement;
    const item = target.closest('[aria-posinset]');
    if (!item) return;
    const index = Number(item.getAttribute('aria-posinset')) - 1;
    let next;
    switch (event.key) {
      case 'ArrowDown':
        next = index + 1;
        break;
      case 'ArrowUp':
        next = index - 1;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = length - 1;
        break;
      case 'PageDown':
        next = index + Math.max(1, count - 2);
        break;
      case 'PageUp':
        next = index - Math.max(1, count - 2);
        break;
      default:
        return;
    }
    event.preventDefault();
    mount({
      index: Math.max(0, Math.min(length - 1, next)),
      source: target.dataset.source,
      reveal: true,
    });
  }
  return { height, indices, mount, focusPath, navigate, focused, setFocused };
}
