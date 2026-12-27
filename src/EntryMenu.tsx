import { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

export type MenuCommand = { disabled: boolean; run: () => void };
export type EntryAction = 'open' | 'reveal' | 'path';
export type EntryMenuItem = {
  label: string;
  run: () => void;
  shortcut?: string;
  disabled?: boolean;
};

export default function EntryMenu({
  label,
  position,
  items,
  close,
}: {
  label: string;
  position: { x: number; y: number };
  items: EntryMenuItem[];
  close: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const count = items.length;
  useLayoutEffect(() => {
    const element = menu.current!;
    const { width, height } = element.getBoundingClientRect();
    element.style.left = `${Math.max(4, Math.min(position.x, innerWidth - width - 4))}px`;
    element.style.top = `${Math.max(4, Math.min(position.y, innerHeight - height - 4))}px`;
    element.querySelector('button')?.focus({ preventScroll: true });
  }, [position, count]);
  useLayoutEffect(() => {
    function outside(event: MouseEvent) {
      if (event.target instanceof Node && !menu.current?.contains(event.target))
        close();
    }
    document.addEventListener('click', outside, true);
    document.addEventListener('contextmenu', outside, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('click', outside, true);
      document.removeEventListener('contextmenu', outside, true);
      window.removeEventListener('resize', close);
    };
  }, [close]);

  return createPortal(
    <div
      ref={menu}
      className="entry-menu"
      role="menu"
      aria-label={label}
      onKeyDown={(event) => {
        const buttons = Array.from(
          event.currentTarget.querySelectorAll('button'),
        );
        const current = buttons.indexOf(event.target as HTMLButtonElement);
        let next: number;
        switch (event.key) {
          case 'Escape':
          case 'Tab':
            event.preventDefault();
            event.stopPropagation();
            close();
            return;
          case 'ArrowDown':
            next = (current + 1) % count;
            break;
          case 'ArrowUp':
            next = (current + count - 1) % count;
            break;
          case 'Home':
            next = 0;
            break;
          case 'End':
            next = count - 1;
            break;
          default:
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        buttons[next]?.focus();
      }}
    >
      {items.map(({ label, run, shortcut, disabled }) => (
        <button
          key={label}
          type="button"
          role="menuitem"
          aria-disabled={disabled || undefined}
          tabIndex={-1}
          onClick={() => {
            if (disabled) return;
            close();
            run();
          }}
        >
          {label}
          {shortcut && <span aria-hidden="true"> · {shortcut}</span>}
        </button>
      ))}
    </div>,
    document.body,
  );
}

export async function copyEntryPath(path: Promise<string>) {
  const clipboard = navigator.clipboard;
  if (clipboard?.write && typeof ClipboardItem !== 'undefined') {
    // Start the write within the gesture; WKWebView can lose activation on await.
    await Promise.all([
      path,
      clipboard.write([
        new ClipboardItem({
          'text/plain': path.then(
            (value) => new Blob([value], { type: 'text/plain' }),
          ),
        }),
      ]),
    ]);
  } else {
    const value = await path;
    if (!clipboard?.writeText) throw Error('클립보드를 사용할 수 없습니다.');
    await clipboard.writeText(value);
  }
}
