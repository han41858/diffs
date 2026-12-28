import { invoke } from '@tauri-apps/api/core';
import { useRef, useState } from 'react';

export type Progress = {
  index: number;
  path: string;
  bytes: number;
  committed: number;
  copied: number;
  renamed: number;
  write_sample?: { elapsed_ms: number; epoch: number };
  failed: boolean;
};
export function capacityParts(bytes: number): [string, string] {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return [
    bytes.toLocaleString('ko-KR', { maximumFractionDigits: 2 }),
    units[unit],
  ];
}

export function capacity(bytes: number) {
  return capacityParts(bytes).join(' ');
}

export function spaceLabel(bytes: number | null, label = '여유 공간') {
  return bytes === null
    ? '여유 공간 확인 불가'
    : `${label}: ${capacity(bytes)}`;
}

export function transferPercent(
  total: number,
  progress?: Progress,
  moving = false,
) {
  if (!progress || total <= 0) return undefined;
  return Math.min(
    !moving && progress.committed === total ? 100 : 99,
    Math.floor((progress.bytes / total) * 100),
  );
}

type Action = 'resume' | 'pause' | 'cancel';
export type TransferControlChange =
  { pending: true } | { pending: false; action: Action; epoch?: number };

export default function TransferProgress({
  id,
  progress,
  total,
  count,
  moving,
  trash,
  includesFolders,
  percent,
  estimate,
  paused,
  onControl,
}: {
  id: number;
  progress?: Progress;
  total: number;
  count: number;
  moving: boolean;
  trash?: boolean;
  includesFolders: boolean;
  percent?: number;
  estimate?: string;
  paused: boolean;
  onControl: (change: TransferControlChange) => void;
}) {
  const [cancelAccepted, setCancelAccepted] = useState(false);
  const [pending, setPending] = useState<Action>();
  const changing = useRef(false);
  const [error, setError] = useState('');
  const bytes = progress?.bytes ?? 0;
  const cancelled = cancelAccepted || pending === 'cancel';
  async function change(action: Action) {
    if (!progress || changing.current || cancelled) return;
    changing.current = true;
    setPending(action);
    setError('');
    onControl({ pending: true });
    let epoch: number | undefined;
    try {
      epoch = await invoke<number>('transfer_control', { id, action });
      if (action === 'cancel') setCancelAccepted(true);
    } catch (e) {
      setError(String(e));
    } finally {
      changing.current = false;
      setPending(undefined);
      onControl({ pending: false, action, epoch });
    }
  }
  const disabled = !progress || !!pending || cancelled;
  const operation = trash ? '휴지통 이동' : moving ? '이동' : '복사';
  const item = includesFolders ? '항목' : '파일';
  return (
    <section className="transfer" aria-label="파일 전송 진행">
      <div className="transfer-info">
        <strong role="status">
          {operation} ·{' '}
          {cancelled
            ? '취소 중…'
            : paused
              ? '일시중지됨'
              : !progress
                ? '준비 중…'
                : bytes === total && total > 0
                  ? `${item} 확인 중…`
                  : '전송 중…'}
        </strong>
        {estimate && !paused && !pending && !cancelled && (
          <div className="transfer-estimate" title={estimate}>
            {estimate}
          </div>
        )}
        {progress && (
          <div className="transfer-file" title={progress.path} tabIndex={0}>
            {progress.index} / {count}번째 {item} · <bdi>{progress.path}</bdi>
          </div>
        )}
        <progress aria-label="전송 진행률" max={100} value={percent} />
        <div className="transfer-amount">
          {capacity(bytes)} / {capacity(total)}
          {percent !== undefined && ' · ' + percent + '%'}
        </div>
        {error && (
          <div className="transfer-error" role="alert">
            {error}
          </div>
        )}
      </div>
      <footer>
        <button
          type="button"
          aria-disabled={disabled}
          onClick={() => void change(paused ? 'resume' : 'pause')}
        >
          {paused ? '계속' : '일시중지'}
        </button>
        <button
          type="button"
          aria-disabled={disabled}
          title={`취소해도 이미 ${operation}한 파일은 유지됩니다.`}
          onClick={() => void change('cancel')}
        >
          취소
        </button>
      </footer>
    </section>
  );
}
