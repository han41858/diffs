import { useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import type { MenuCommand } from './EntryMenu';

const mac = navigator.platform.startsWith('Mac');
export const folderShortcutPlatform =
  mac || navigator.platform.startsWith('Win');

type Binding = {
  key: string;
  primary?: boolean;
  shift?: boolean;
  option?: boolean;
  code?: string;
  label?: string;
};

const bindings = {
  copyRight: { key: 'r', primary: true },
  copyLeft: { key: 'l', primary: true },
  moveRight: { key: 'r', primary: true, shift: true },
  moveLeft: { key: 'l', primary: true, shift: true },
  refresh: mac
    ? { key: 'r', primary: true, option: true, code: 'KeyR' }
    : { key: 'F5' },
  rename: { key: 'F2' },
  trash: mac
    ? { key: 'Backspace', primary: true, label: '⌫' }
    : { key: 'Delete' },
  selectAll: { key: 'a', primary: true },
} satisfies Record<string, Binding>;

export type FolderShortcut = keyof typeof bindings;
const shortcuts = Object.keys(bindings) as FolderShortcut[];

export function matchesFolderShortcut(
  event: KeyboardEvent,
  shortcut: FolderShortcut,
) {
  const { key, primary, shift, option, code }: Binding = bindings[shortcut];
  return (
    event.metaKey === Boolean(mac && primary) &&
    event.ctrlKey === Boolean(!mac && primary) &&
    event.shiftKey === Boolean(shift) &&
    event.altKey === Boolean(option) &&
    // Option can change the character in WKWebView without changing its code.
    (event.key.toLowerCase() === key.toLowerCase() ||
      (code !== undefined && event.code === code))
  );
}

export function folderShortcutLabel(shortcut: FolderShortcut) {
  if (!folderShortcutPlatform) return undefined;
  const { key, primary, shift, option, label }: Binding = bindings[shortcut];
  return (
    (primary ? (mac ? '⌘' : 'Ctrl+') : '') +
    (shift ? (mac ? '⇧' : 'Shift+') : '') +
    (option ? '⌥' : '') +
    (label ?? (key.length === 1 ? key.toUpperCase() : key))
  );
}

export function folderCommandTitle(
  label: string,
  shortcut: FolderShortcut,
  disabled: boolean,
) {
  const keys = !disabled && folderShortcutLabel(shortcut);
  return keys ? `${label} (${keys})` : label;
}

export function ignoreFolderShortcut(event: KeyboardEvent, inDetail = false) {
  return (
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    document.designMode === 'on' ||
    event.composedPath().some((node) => {
      if (!(node instanceof Element)) return false;
      if (node.matches('[role="menu"]')) return true;
      if (inDetail && node.closest('.monaco-editor')) return false;
      return (
        (node instanceof HTMLElement && node.isContentEditable) ||
        node.matches('input, textarea, select, [role="textbox"]')
      );
    }) ||
    Boolean(
      document.querySelector(
        'dialog[open], .entry-menu, .status-menu, .glob-editor',
      ),
    )
  );
}

export function DifferenceNavigation({
  previous,
  next,
  status,
  detailPath,
}: {
  previous: (() => void) | undefined;
  next: (() => void) | undefined;
  status: string;
  detailPath: string | undefined;
}) {
  const group = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (detailPath && document.activeElement === document.body)
      group.current?.focus({ preventScroll: true });
  }, [detailPath]);

  useLayoutEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if (
        (event.key !== 'PageUp' && event.key !== 'PageDown') ||
        event.metaKey !== mac ||
        event.ctrlKey !== !mac ||
        !event.altKey ||
        event.shiftKey ||
        event.getModifierState('AltGraph') ||
        ignoreFolderShortcut(event, Boolean(detailPath))
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      const run = event.key === 'PageUp' ? previous : next;
      if (run && !event.repeat) flushSync(run);
    }
    // Monaco may consume keydowns before they bubble out of the editor.
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [detailPath, previous, next]);

  const keys = mac ? 'Meta+Alt+' : 'Control+Alt+';
  const shortcut = mac ? '⌘⌥' : 'Ctrl+Alt+';
  return (
    <div
      className="tools difference-navigation"
      role="group"
      aria-label="차이 파일 탐색"
      tabIndex={-1}
      ref={group}
    >
      <button
        type="button"
        aria-disabled={!previous}
        aria-keyshortcuts={`${keys}PageUp`}
        title={`이전 차이 파일 (${shortcut}PageUp)`}
        onClick={previous}
      >
        이전 차이 파일
      </button>
      <button
        type="button"
        aria-disabled={!next}
        aria-keyshortcuts={`${keys}PageDown`}
        title={`다음 차이 파일 (${shortcut}PageDown)`}
        onClick={next}
      >
        다음 차이 파일
      </button>
      <span role="status" title={status}>
        {status}
      </span>
    </div>
  );
}

export function FolderShortcutListener({
  active,
  blocked,
  commands,
  beforeRun,
}: {
  active: boolean;
  blocked: boolean;
  commands: Partial<Record<Exclude<FolderShortcut, 'selectAll'>, MenuCommand>>;
  beforeRun: () => void;
}) {
  useLayoutEffect(() => {
    if (!active || !folderShortcutPlatform) return;
    function handleKey(event: KeyboardEvent) {
      const skipCommand = blocked || ignoreFolderShortcut(event);
      const shortcut = shortcuts.find((key) =>
        matchesFolderShortcut(event, key),
      );
      const reloadF5 =
        event.key === 'F5' &&
        !event.altKey &&
        !event.metaKey &&
        (!mac || (!event.ctrlKey && !event.shiftKey));
      // Suppress WebView reload even when a dialog or lock forbids commands.
      if (
        shortcut === 'copyRight' ||
        shortcut === 'moveRight' ||
        shortcut === 'refresh' ||
        reloadF5
      )
        event.preventDefault();
      if (skipCommand || !shortcut || shortcut === 'selectAll') return;
      const command = commands[shortcut];
      if (!command || command.disabled) return;
      event.preventDefault();
      if (event.repeat) return;
      // Publish the existing dialog or working-state lock before another keydown.
      flushSync(() => {
        beforeRun();
        command.run();
      });
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [active, blocked, commands, beforeRun]);
  return null;
}
