import { useLayoutEffect } from 'react';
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

export function ignoreFolderShortcut(event: KeyboardEvent) {
  return (
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    document.designMode === 'on' ||
    event
      .composedPath()
      .some(
        (node) =>
          (node instanceof HTMLElement && node.isContentEditable) ||
          (node instanceof Element &&
            node.matches(
              'input, textarea, select, [role="textbox"], [role="menu"]',
            )),
      ) ||
    Boolean(
      document.querySelector(
        'dialog[open], .entry-menu, .status-menu, .glob-editor',
      ),
    )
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
