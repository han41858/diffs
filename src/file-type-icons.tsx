import { useLayoutEffect, useRef, type RefObject } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { FileText } from 'lucide-react';
import { native } from './files';
import { viewportRows } from './precision';

const supported = native && /^(Win|Mac)/.test(navigator.platform);
const cacheLimit = 128;
const imageLimit = 24 * 1024;
// This webview uses one OS and one native icon resolution for its lifetime.
const cache = new Map<string, string | null>();
const listeners = new Set<() => void>();
let loading = false;

function extension(name: string) {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return undefined;
  const suffix = name.slice(dot + 1);
  if (!suffix || suffix.length > 32 || /[^A-Za-z0-9_+\-]/.test(suffix))
    return undefined;
  return suffix.toLowerCase();
}

export function FileTypeIcon({ name }: { name: string }) {
  return (
    <i
      className="file-type-icon"
      aria-hidden="true"
      data-icon-extension={supported ? extension(name) : undefined}
    >
      <FileText size={15} />
    </i>
  );
}

async function fetchIcon(extension: string): Promise<string | null> {
  const bytes = new Uint8Array(
    await invoke<ArrayBuffer>('file_type_icon', { extension }),
  );
  if (bytes.length === 1 + 32 * 32 * 4 && bytes[0] === 0x52) {
    // The Windows response is a tagged, fixed-size straight-alpha RGBA raster.
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.putImageData(
      new ImageData(new Uint8ClampedArray(bytes.subarray(1)), 32, 32),
      0,
      0,
    );
    return canvas.toDataURL('image/png');
  }
  if (bytes.length < 33 || bytes.length > imageLimit) return null;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    header.getUint32(0) !== 0x89504e47 ||
    header.getUint32(4) !== 0x0d0a1a0a ||
    header.getUint32(8) !== 13 ||
    header.getUint32(12) !== 0x49484452
  )
    return null;
  const width = header.getUint32(16);
  const height = header.getUint32(20);
  if (!width || !height || width > 64 || height > 64) return null;
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const image = new Image();
  const url = `data:image/png;base64,${btoa(binary)}`;
  image.src = url;
  await image.decode();
  return url;
}

function request(extension: string) {
  if (loading) return;
  loading = true;
  void fetchIcon(extension)
    .catch(() => null)
    .then((icon) => {
      cache.set(extension, icon);
      if (cache.size > cacheLimit) cache.delete(cache.keys().next().value!);
      loading = false;
      for (const schedule of listeners) schedule();
    });
}

function paint(slot: HTMLElement, icon?: string) {
  // Only this controller owns the slot's decoration; React owns its content.
  slot.style.backgroundImage = icon ? `url("${icon}")` : '';
  slot.toggleAttribute('data-system-icon', Boolean(icon));
}

export function useVisibleFileTypeIcons(
  list: RefObject<HTMLElement | null>,
  active: boolean,
  content: unknown,
) {
  const refresh = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const element = list.current;
    if (!supported || !active || !element) return;
    let frame: number | null = null;
    let painted = new Map<HTMLElement, string>();

    function update(element: HTMLElement) {
      const bounds = element.getBoundingClientRect();
      const left = Math.max(0, bounds.left + element.clientLeft);
      const right = Math.min(window.innerWidth, left + element.clientWidth);
      const icons = new Map<string, string | null | undefined>();
      const next = new Map<HTMLElement, string>();
      let missing: string | undefined;
      for (const row of viewportRows(element)) {
        for (const slot of row.querySelectorAll<HTMLElement>(
          '[data-icon-extension]',
        )) {
          const box = slot.getBoundingClientRect();
          if (box.right <= left || box.left >= right) continue;
          const extension = slot.dataset.iconExtension!;
          if (!icons.has(extension)) {
            const icon = cache.get(extension);
            if (icon !== undefined) {
              cache.delete(extension);
              cache.set(extension, icon);
            } else {
              missing ??= extension;
            }
            icons.set(extension, icon);
          }
          const icon = icons.get(extension);
          if (icon) next.set(slot, icon);
        }
      }
      // Recheck the committed viewport, never paint a node captured by an IPC request.
      for (const slot of painted.keys()) if (!next.has(slot)) paint(slot);
      for (const [slot, icon] of next) {
        if (painted.get(slot) !== icon) paint(slot, icon);
      }
      painted = next;
      if (missing) request(missing);
    }

    const schedule = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        update(element);
      });
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    element.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    listeners.add(schedule);
    refresh.current = schedule;
    schedule();
    return () => {
      refresh.current = null;
      listeners.delete(schedule);
      observer.disconnect();
      element.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      if (frame !== null) window.cancelAnimationFrame(frame);
      for (const slot of painted.keys()) paint(slot);
    };
  }, [active, list]);

  useLayoutEffect(() => {
    refresh.current?.();
  }, [content]);
}
