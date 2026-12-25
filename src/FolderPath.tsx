import { useLayoutEffect, useState } from 'react';
import { native } from './files';

export default function FolderPath({
  path,
  side,
  revision,
  disabled,
  onCommit,
}: {
  path: string;
  side: string;
  revision: number;
  disabled: boolean;
  onCommit: (path: string) => void;
}) {
  const [draft, setDraft] = useState(path);
  useLayoutEffect(() => setDraft(path), [path, revision]);

  return (
    <div className="folder-path">
      <span>{side}</span>
      {native ? (
        <input
          aria-label={`${side} 경로 입력`}
          spellCheck={false}
          autoComplete="off"
          value={draft}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            // Some IMEs report key code 229 when committing a composition.
            if (event.nativeEvent.isComposing || event.keyCode === 229) {
              if (event.key === 'Escape') event.stopPropagation();
              return;
            }
            if (disabled || draft === path) return;
            if (event.key === 'Escape') {
              event.preventDefault();
              setDraft(path);
            } else if (event.key === 'Enter') {
              event.preventDefault();
              // Display the installed path until the comparison succeeds.
              setDraft(path);
              onCommit(draft);
            }
          }}
        />
      ) : (
        <strong title={path}>{path}</strong>
      )}
    </div>
  );
}
