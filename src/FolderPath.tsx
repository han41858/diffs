import { useEffect, useLayoutEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { native, pick, type Source } from './files';

export default function FolderPath({
  path,
  side,
  revision,
  disabled,
  onChange,
}: {
  path: string;
  side: string;
  revision: number;
  disabled: boolean;
  onChange: (choose: () => Promise<Source | null>) => void;
}) {
  const [draft, setDraft] = useState(path);
  const [parent, setParent] = useState<{ path: string; value: string }>();
  const up = parent?.path === path ? parent.value : null;
  useLayoutEffect(() => setDraft(path), [path, revision]);
  useEffect(() => {
    if (!native) return;
    let active = true;
    setParent(undefined);
    void invoke<string | null>('folder_parent', { path }).then(
      (value) => {
        if (active && value) setParent({ path, value });
      },
      () => {
        // If the parent cannot be determined, do not offer navigation.
      },
    );
    return () => {
      active = false;
    };
  }, [path, revision]);

  return (
    <form
      className="folder-path"
      aria-label={`${side} 폴더 경로`}
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled && native)
          onChange(async () => ({ path: draft, folder: true }));
      }}
    >
      <span>{side}</span>
      <strong title={path}>{path}</strong>
      {native && (
        <input
          aria-label={`${side} 경로 입력`}
          spellCheck={false}
          autoComplete="off"
          value={draft}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || draft === path) return;
            event.preventDefault();
            setDraft(path);
          }}
        />
      )}
      <div className="folder-path-actions">
        <button
          type="button"
          aria-label={`${side} 폴더 선택`}
          disabled={disabled}
          onClick={() => onChange(() => pick(true))}
        >
          폴더 선택
        </button>
        {native && (
          <>
            <button
              type="submit"
              aria-label={`${side} 경로 적용`}
              disabled={disabled}
            >
              적용
            </button>
            <button
              type="button"
              aria-label={`${side} 상위 폴더`}
              title={up ?? '이동할 상위 폴더가 없습니다.'}
              disabled={disabled || !up}
              onClick={() => {
                if (up) onChange(async () => ({ path: up, folder: true }));
              }}
            >
              상위 폴더
            </button>
          </>
        )}
      </div>
    </form>
  );
}
