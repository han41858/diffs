import { X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

export type TransferResult = {
  path: string;
  status:
    | 'copied'
    | 'moved'
    | 'trashed'
    | 'failed'
    | 'skipped'
    | 'cancelled'
    | 'detected';
  error?: string;
  changed?: boolean;
  published?: boolean;
  policy?: string;
  notes?: string[];
};
export type TransferReport = {
  operation: '복사' | '이동' | '휴지통 이동';
  results: TransferResult[];
  keep?: boolean;
};

const labels = {
  detected: '파일 변경 감지',
  copied: '성공',
  moved: '성공',
  trashed: '성공',
  skipped: '건너뜀',
  failed: '실패',
  cancelled: '취소',
} as const;

export default function TransferNotice({
  report,
  dismiss,
  restoreFocus,
}: {
  report?: TransferReport;
  dismiss: () => void;
  restoreFocus: () => void;
}) {
  const details = useRef<HTMLDialogElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const policy = report?.results.find((item) => item.policy)?.policy;
  const visible = Boolean(report?.results.length);
  const counts = { 성공: 0, 건너뜀: 0, 실패: 0, 취소: 0 };
  for (const result of report?.results ?? [])
    if (result.status !== 'detected') counts[labels[result.status]]++;
  const allSucceeded = visible && counts.성공 === report?.results.length;
  let summary = '';
  if (visible && report?.results.every((item) => item.status === 'detected')) {
    summary = '파일 변경 감지 · 전송을 시작하지 않았습니다';
  } else if (report && visible) {
    summary = allSucceeded
      ? `${counts.성공}개 ${report.operation} 완료`
      : [
          `${report.operation} 결과`,
          ...Object.entries(counts)
            .filter(([, count]) => count > 0)
            .map(([label, count]) => `${label} ${count}개`),
        ].join(' · ');
    if (report.results.some((item) => item.changed))
      summary += ' · 파일 변경 감지';
  }

  useEffect(() => {
    if (!allSucceeded || report?.keep || hovered || focused || detailsOpen)
      return;
    const timer = window.setTimeout(dismiss, 5000);
    return () => window.clearTimeout(timer);
  }, [report, allSucceeded, hovered, focused, detailsOpen, dismiss]);

  return (
    <div className="transfer-notice-area">
      <div
        className="transfer-notice"
        data-visible={visible || undefined}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
        }}
      >
        <span role="status" aria-atomic="true">
          {summary}
        </span>
        {report && visible && (
          <>
            <div className="transfer-notice-actions">
              <button
                type="button"
                aria-haspopup="dialog"
                onClick={(e) => {
                  e.currentTarget.focus({ preventScroll: true });
                  details.current?.showModal();
                  setDetailsOpen(true);
                }}
              >
                상세 보기
              </button>
              <button
                type="button"
                aria-label={`${report.operation} 결과 닫기`}
                onClick={(e) => {
                  if (
                    e.currentTarget
                      .closest('.transfer-notice')
                      ?.contains(document.activeElement)
                  ) {
                    restoreFocus();
                  }
                  setHovered(false);
                  setFocused(false);
                  dismiss();
                }}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <dialog
              className="copy-dialog copy-results"
              aria-labelledby="transfer-result-title"
              aria-describedby="transfer-result-summary"
              ref={details}
              onClose={() => setDetailsOpen(false)}
            >
              <h2 id="transfer-result-title">{report.operation} 결과 상세</h2>
              <p id="transfer-result-summary">{summary}</p>
              {policy && <p>{policy}</p>}
              <ul role="list" tabIndex={0} aria-label="파일별 전송 결과">
                {report.results.map(
                  ({ path, status, error, changed, notes }) => (
                    <li key={path}>
                      <strong className={status}>{labels[status]}</strong>{' '}
                      <bdi>{path}</bdi>
                      {changed && <div>파일 변경 감지</div>}
                      {error && <div>{error}</div>}
                      {notes?.map((note, index) => (
                        <div key={index}>{note}</div>
                      ))}
                    </li>
                  ),
                )}
              </ul>
              <footer>
                <button type="button" onClick={() => details.current?.close()}>
                  상세 닫기
                </button>
              </footer>
            </dialog>
          </>
        )}
      </div>
    </div>
  );
}
