import { invoke } from '@tauri-apps/api/core';
import { useLayoutEffect, useRef } from 'react';
import { native } from './files';

type Status = 'none' | 'indeterminate' | 'normal' | 'paused' | 'error';

let revision = 0;

async function publish(status: Status, percent?: number) {
  // Keep the ordering across transfer owners and normal document remounts.
  revision = Math.max(
    revision + 1,
    Math.floor((performance.timeOrigin + performance.now()) * 1000),
  );
  try {
    await invoke('show_transfer_taskbar', {
      revision,
      display: percent === undefined ? { status } : { status, percent },
    });
  } catch {
    // The shell indicator is best effort and never participates in a transfer.
  }
}

export function useTransferTaskbar(status: Status, percent?: number) {
  const supported = native && navigator.platform.startsWith('Win');
  const shown = useRef(false);
  useLayoutEffect(() => {
    if (!supported) return;
    shown.current = status !== 'none';
    void publish(status, percent);
  }, [supported, status, percent]);

  useLayoutEffect(() => {
    if (!supported) return;
    return () => {
      if (shown.current) void publish('none');
      shown.current = false;
    };
  }, [supported]);
}
