export type WaitingTransfer = {
  key: number;
  action: '복사' | '이동';
  destination: string;
  from: string;
  to: string;
  paths: string[];
  reason?: string;
  sync?: 'copy' | 'trash';
};

export default function TransferQueue({
  jobs,
  paused,
  busy,
  needsRecovery,
  recovering,
  onPauseChange,
  onReorder,
  onRemove,
  onRemoveAll,
  onReview,
}: {
  jobs: WaitingTransfer[];
  paused?: string;
  busy: boolean;
  needsRecovery: boolean;
  recovering: boolean;
  onPauseChange: (pause: boolean) => void;
  onReorder: (key: number, offset: -1 | 1) => void;
  onRemove: (key: number) => void;
  onRemoveAll: () => void;
  onReview: (key: number) => void;
}) {
  if (!jobs.length) return null;
  const blocked = jobs[0].reason;
  return (
    <details className="transfer-queue">
      <summary>
        전송 대기 {jobs.length}건
        {paused || blocked || needsRecovery ? ' · 대기열 중지됨' : ''}
      </summary>
      {paused && <p role="status">{paused}</p>}
      {blocked && !needsRecovery && (
        <p role="status">첫 대기 작업을 재확인하거나 제거하세요.</p>
      )}
      <div className="transfer-queue-actions">
        <button
          type="button"
          disabled={needsRecovery || (Boolean(paused) && Boolean(blocked))}
          onClick={() => onPauseChange(!paused)}
        >
          {paused || needsRecovery ? '대기열 계속' : '대기열 일시중지'}
        </button>
        <button type="button" disabled={recovering} onClick={onRemoveAll}>
          전체 대기 작업 제거
        </button>
      </div>
      <ol aria-label="전송 대기 순서">
        {jobs.map(
          ({ key, action, destination, from, to, paths, reason, sync }, i) => {
            const trash = sync === 'trash';
            const label = `${i + 1}. ${trash ? `${destination} 항목을 휴지통으로 이동` : `${destination}으로 ${action}`}`;
            const description = `${paths[0] ?? ''} · ${paths.length}개 항목`;
            const roots = trash ? `${from} → 휴지통` : `${from} → ${to}`;
            return (
              <li key={key}>
                <strong>{label}</strong>
                <div
                  className="transfer-queue-path"
                  title={description}
                  tabIndex={0}
                >
                  <bdi>{description}</bdi>
                </div>
                <div className="transfer-queue-path" title={roots} tabIndex={0}>
                  <bdi>{from}</bdi> → {trash ? '휴지통' : <bdi>{to}</bdi>}
                </div>
                {sync && reason && (
                  <details>
                    <summary>남은 상대 경로</summary>
                    <ul>
                      {paths.map((path) => (
                        <li key={path}>
                          <bdi>{path}</bdi>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                {reason && <p>{reason}</p>}
                <div className="transfer-queue-actions">
                  {([-1, 1] as const).map((offset) => {
                    const neighbor = jobs[i + offset];
                    const disabled =
                      needsRecovery ||
                      !neighbor ||
                      !!sync ||
                      !!neighbor.sync ||
                      !!reason ||
                      !!neighbor.reason;
                    const direction = offset < 0 ? '위로' : '아래로';
                    return (
                      <button
                        key={offset}
                        type="button"
                        aria-label={`${label} ${direction}`}
                        aria-disabled={disabled}
                        onClick={() => {
                          if (!disabled) onReorder(key, offset);
                        }}
                      >
                        {direction}
                      </button>
                    );
                  })}
                  {reason && !sync && (
                    <button
                      type="button"
                      disabled={busy || needsRecovery}
                      aria-label={`${label} 재확인`}
                      onClick={() => onReview(key)}
                    >
                      재확인
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={recovering}
                    aria-label={`${label} 제거`}
                    onClick={(event) => {
                      event.currentTarget
                        .closest('details')
                        ?.querySelector('summary')
                        ?.focus({ preventScroll: true });
                      onRemove(key);
                    }}
                  >
                    제거
                  </button>
                </div>
              </li>
            );
          },
        )}
      </ol>
    </details>
  );
}
