import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { FileText, Folder } from 'lucide-react';
import type { Source } from './files';

type Entry = Source & { name: string };
type Listing = {
  path: string | null;
  parent: string | null;
  entries: Entry[];
  selected: string | null;
};

export default function HomePicker({
  side,
  start,
  trigger,
  onCancel,
  onChoose,
}: {
  side: string;
  start: string | null;
  trigger: HTMLButtonElement | null;
  onCancel: () => void;
  onChoose: (source: Source, location: string | null) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const address = useRef<HTMLInputElement>(null);
  const request = useRef(0);
  const [listing, setListing] = useState<Listing | null>(null);
  const [path, setPath] = useState(start ?? '');
  const [selected, select] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const browse = useCallback(async (path: string | null) => {
    const id = ++request.current;
    setBusy(true);
    setError('');
    try {
      const result = await invoke<Listing>('browse_picker', { path });
      if (request.current !== id) return;
      setListing(result);
      setPath(result.path ?? '');
      select(result.selected);
    } catch (err) {
      if (request.current === id) setError(String(err));
    } finally {
      if (request.current === id) setBusy(false);
    }
  }, []);

  useLayoutEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    address.current?.focus();
    void browse(start);
    return () => {
      request.current++;
      panel.close();
      if (trigger?.isConnected) trigger.focus();
    };
  }, [browse, start, trigger]);

  const entry = listing?.entries.find((entry) => entry.path === selected);
  const target = selected ?? listing?.path;
  const folder = selected === null || entry?.folder === true;
  const ready = Boolean(
    target && !busy && !error && path === (listing?.path ?? ''),
  );

  async function confirm() {
    if (!ready || !target) return;
    const id = ++request.current;
    setBusy(true);
    try {
      const actualFolder = await invoke<boolean>('picker_source', {
        path: target,
      });
      if (request.current !== id) return;
      if (actualFolder !== folder) {
        throw Error('항목 종류가 변경되었습니다. 경로를 다시 확인하세요.');
      }
      onChoose(
        { path: target, folder: actualFolder },
        listing?.path ?? (actualFolder ? target : null),
      );
    } catch (err) {
      if (request.current === id) setError(String(err));
    } finally {
      if (request.current === id) setBusy(false);
    }
  }

  function cancel() {
    request.current++;
    onCancel();
  }

  return (
    <dialog
      className="copy-dialog home-picker"
      ref={dialog}
      aria-labelledby="home-picker-title"
      onCancel={(event) => {
        event.preventDefault();
        cancel();
      }}
    >
      <h2 id="home-picker-title">{side} 파일·폴더 선택</h2>
      <div className="picker-actions">
        <button type="button" onClick={() => void browse(null)}>
          탐색 위치
        </button>
        <button
          type="button"
          disabled={!listing?.path}
          onClick={() => void browse(listing?.parent ?? null)}
        >
          상위 폴더
        </button>
      </div>
      <label className="picker-address">
        경로
        <input
          ref={address}
          value={path}
          placeholder="절대 경로를 입력하고 Enter"
          spellCheck={false}
          onChange={(event) => {
            request.current++;
            setBusy(false);
            setError('');
            setPath(event.currentTarget.value);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (path) void browse(path);
            }
          }}
        />
      </label>
      {busy && <p role="status">경로 확인 중…</p>}
      {error && <p role="alert">{error}</p>}
      <ul className="picker-entries" aria-label="파일과 폴더">
        {listing?.entries.map(({ name, path, folder }) => (
          <li key={path}>
            <button
              type="button"
              title={path}
              aria-label={`${folder ? '폴더' : '파일'}: ${name}`}
              aria-pressed={selected === path}
              onClick={() => {
                if (busy) return;
                setError('');
                setPath(listing.path ?? '');
                select(selected === path ? null : path);
              }}
              onDoubleClick={() => {
                if (folder) void browse(path);
              }}
              onKeyDown={(event) => {
                if (
                  folder &&
                  event.key === 'Enter' &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  void browse(path);
                  address.current?.focus();
                }
              }}
            >
              {folder ? (
                <Folder size={16} aria-hidden="true" />
              ) : (
                <FileText size={16} aria-hidden="true" />
              )}
              <span>{name}</span>
            </button>
          </li>
        ))}
      </ul>
      {listing && !listing.entries.length && !busy && !error && (
        <p>표시할 항목이 없습니다.</p>
      )}
      {target && (
        <p className="picker-target">
          {selected ? (folder ? '폴더' : '파일') : '현재 폴더'}: {target}
        </p>
      )}
      <div className="picker-actions picker-footer">
        {entry?.folder && (
          <button type="button" onClick={() => void browse(entry.path)}>
            폴더 열기
          </button>
        )}
        <button type="button" onClick={cancel}>
          취소
        </button>
        <button type="button" disabled={!ready} onClick={() => void confirm()}>
          {selected
            ? folder
              ? '폴더 선택 확정'
              : '파일 선택 확정'
            : '현재 폴더 선택 확정'}
        </button>
      </div>
    </dialog>
  );
}
