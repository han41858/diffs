import { invoke } from '@tauri-apps/api/core';
import { useState } from 'react';

export type Progress = { path: string; bytes: number; committed: number };
export function capacity(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return (
    bytes.toLocaleString('ko-KR', { maximumFractionDigits: 2 }) +
    ' ' +
    units[unit]
  );
}

export default function TransferProgress({
  id,
  progress,
  total,
  moving,
}: {
  id: number;
  progress?: Progress;
  total: number;
  moving: boolean;
}) {
  const [state, setState] = useState<'resume' | 'pause' | 'cancel'>('resume');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const bytes = progress?.bytes ?? 0;
  const paused = state === 'pause';
  const cancelled = state === 'cancel';
  const percent = total
    ? Math.min(
        progress?.committed === total ? 100 : 99,
        Math.floor((bytes / total) * 100),
      )
    : 0;
  async function change(action: typeof state) {
    setPending(true);
    try {
      await invoke('transfer_control', { id, action });
      setState(action);
      setError('');
    } catch (e) {
      setError(String(e));
    } finally {
      setPending(false);
    }
  }
  const disabled = !progress || pending || cancelled;
  return (
    <section className="transfer">
      <strong role="status">
        {cancelled
          ? '취소 중…'
          : paused
            ? '일시중지됨'
            : bytes === total && total > 0
              ? '파일 확인 중…'
              : moving
                ? '이동 중…'
                : '복사 중…'}
      </strong>
      <p>
        <bdi>{progress?.path}</bdi>
      </p>
      <progress
        aria-label="전송 진행률"
        max={100}
        value={total ? percent : undefined}
      />
      <div>
        {capacity(bytes)} / {capacity(total)}{' '}
        {total > 0 && ' · ' + percent + '%'}
      </div>
      <p>취소해도 이미 {moving ? '이동' : '복사'}한 파일은 유지됩니다.</p>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button
          disabled={disabled}
          onClick={() => void change(paused ? 'resume' : 'pause')}
        >
          {paused ? '계속' : '일시중지'}
        </button>
        <button disabled={disabled} onClick={() => void change('cancel')}>
          취소
        </button>
      </footer>
    </section>
  );
}
