import { FileTypeIcon } from './file-type-icons';
import { memo, type RefObject } from 'react';
import { ChevronDown, ChevronRight, Folder, FolderOpen } from 'lucide-react';
import { native } from './files';
import StatusIcon, {
  comparisonStatusLabel,
  type ComparisonStatus,
} from './StatusIcon';
import { capacity } from './TransferProgress';

type Side = 'left' | 'right';
type Position = { x: number; y: number };
type RowActions = {
  select: (path: string) => void;
  toggle: (path: string) => void;
  choose: (
    path: string,
    side: Side,
    action: 'single' | 'toggle' | 'range',
  ) => void;
  cancelCollapse: () => void;
  finishCollapse: (path: string, side: Side) => void;
  openRow: (path: string, trigger: HTMLElement) => void;
  openMenu: (
    path: string,
    side: Side,
    trigger: HTMLElement,
    position: Position,
  ) => void;
};

type Props = {
  id: string;
  path: string;
  name: string;
  depth: number;
  folder: boolean;
  expanded: boolean | undefined;
  status: ComparisonStatus;
  error: string | undefined;
  waiting: number;
  scanning: boolean;
  partial: boolean;
  busy: boolean;
  current: boolean;
  setSelectedRow: (element: HTMLElement | null) => void;
  actions: RefObject<RowActions>;
  leftSource: Side | undefined;
  leftDir: boolean;
  leftBytes: number | null | undefined;
  leftModified: number | undefined;
  leftPicked: boolean;
  rightSource: Side | undefined;
  rightDir: boolean;
  rightBytes: number | null | undefined;
  rightModified: number | undefined;
  rightPicked: boolean;
};

function date(ms: number) {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    d.getFullYear() +
    '-' +
    [d.getMonth() + 1, d.getDate()].map(pad).join('-') +
    ' ' +
    [d.getHours(), d.getMinutes(), d.getSeconds()].map(pad).join(':')
  );
}

// Compare scalar display values and the stable interaction references only.
export default memo(function ComparisonRow({
  id,
  path,
  name,
  depth,
  folder,
  expanded,
  status,
  error,
  waiting,
  scanning,
  partial,
  busy,
  current,
  setSelectedRow,
  actions,
  leftSource,
  leftDir,
  leftBytes,
  leftModified,
  leftPicked,
  rightSource,
  rightDir,
  rightBytes,
  rightModified,
  rightPicked,
}: Props) {
  const selectable = Boolean(leftSource || rightSource);
  const RowTag = selectable ? 'div' : 'button';
  const expandable = expanded !== undefined;
  const Arrow = expanded ? ChevronDown : ChevronRight;
  const FolderIcon = expanded ? FolderOpen : Folder;
  const metadataOnly =
    status === 'metadata-same' || status === 'metadata-different';
  const pendingId = waiting && !metadataOnly ? `${id}-pending` : undefined;
  const pendingLabel = folder
    ? `하위 정밀 비교 대기 ${waiting}개`
    : '정밀 비교 대기';
  const statusId = `${id}-status`;
  const statusLabel = scanning
    ? '파일 정보 확인 대기'
    : status === 'pending'
      ? partial && folder
        ? '폴더 상태 집계 대기'
        : (!waiting && error) || pendingLabel
      : `${error || comparisonStatusLabel(status)}${pendingId ? ` · ${pendingLabel}` : ''}`;

  function renderCell(
    side: Side,
    source: Side | undefined,
    directory: boolean,
    bytes: number | null | undefined,
    modified: number | undefined,
    picked: boolean,
  ) {
    const metadataId = `${id}-${side}`;
    const describedBy = [
      source && bytes !== undefined ? `${metadataId}-size` : '',
      source && modified !== undefined ? `${metadataId}-modified` : '',
      metadataOnly ? statusId : pendingId,
    ]
      .filter(Boolean)
      .join(' ');
    const Cell = source ? 'button' : 'div';
    const showEntry =
      directory ||
      source ||
      modified !== undefined ||
      (error &&
        leftModified === undefined &&
        rightModified === undefined &&
        !folder &&
        side === 'left');
    return (
      <Cell
        className={side}
        data-picked={picked || undefined}
        data-source={source}
        aria-pressed={source ? picked : undefined}
        aria-label={
          source
            ? `${side === 'left' ? '왼쪽' : '오른쪽'} ${partial ? '항목' : native ? '전송 선택' : '항목 선택'}: ${path}`
            : undefined
        }
        aria-describedby={describedBy || undefined}
        aria-disabled={source && !partial ? busy : undefined}
        aria-haspopup={
          native && source && !partial && !error ? 'menu' : undefined
        }
        onContextMenu={
          native
            ? (event) => {
                event.preventDefault();
                if (!source) return;
                const trigger = event.currentTarget;
                const rect = trigger.getBoundingClientRect();
                const position =
                  event.clientX === 0 && event.clientY === 0
                    ? { x: rect.left, y: rect.bottom }
                    : { x: event.clientX, y: event.clientY };
                actions.current.openMenu(path, source, trigger, position);
              }
            : undefined
        }
        onKeyDown={
          native && source
            ? (event) => {
                if (
                  event.key !== 'ContextMenu' &&
                  !(event.shiftKey && event.key === 'F10')
                )
                  return;
                event.preventDefault();
                event.stopPropagation();
                if (event.repeat || event.nativeEvent.isComposing) return;
                const trigger = event.currentTarget;
                const rect = trigger.getBoundingClientRect();
                actions.current.openMenu(path, source, trigger, {
                  x: rect.left,
                  y: rect.bottom,
                });
              }
            : undefined
        }
        onMouseDown={
          source
            ? (event) => {
                // Keep focus on the button during a second click in WebKit.
                if (event.button === 0 && event.detail > 1) {
                  event.preventDefault();
                  actions.current.cancelCollapse();
                }
              }
            : undefined
        }
        onClick={
          source
            ? (event) => {
                event.stopPropagation();
                event.currentTarget.focus({ preventScroll: true });
                if (partial) {
                  actions.current.select(path);
                  return;
                }
                if (event.detail > 1) {
                  actions.current.cancelCollapse();
                  return;
                }
                const toggle = navigator.platform.startsWith('Mac')
                  ? event.metaKey
                  : event.ctrlKey;
                actions.current.choose(
                  path,
                  source,
                  event.shiftKey
                    ? 'range'
                    : toggle || event.detail === 0
                      ? 'toggle'
                      : 'single',
                );
              }
            : undefined
        }
        onBlur={
          source
            ? () => actions.current.finishCollapse(path, source)
            : undefined
        }
      >
        {showEntry && (
          <span className="entry" style={{ paddingLeft: depth * 18 }}>
            {directory && expandable ? (
              <Arrow
                size={15}
                aria-hidden="true"
                data-folder-toggle
                onClick={
                  source
                    ? (event) => {
                        event.stopPropagation();
                        actions.current.cancelCollapse();
                        if (event.detail < 2) actions.current.toggle(path);
                      }
                    : undefined
                }
                onDoubleClick={
                  source ? (event) => event.stopPropagation() : undefined
                }
              />
            ) : (
              <i aria-hidden="true" />
            )}
            {directory ? (
              <FolderIcon size={16} />
            ) : (
              <FileTypeIcon
                name={source || modified !== undefined ? name : ''}
              />
            )}
            <span>{name}</span>
          </span>
        )}
        {bytes !== undefined && (
          <span className="row-metadata" id={`${metadataId}-size`}>
            {bytes === null ? (
              <abbr
                title={partial ? '폴더 크기 집계 대기' : '폴더 크기 확인 불가'}
              >
                —
              </abbr>
            ) : (
              capacity(bytes)
            )}
          </span>
        )}
        {modified !== undefined && (
          <span className="row-metadata" id={`${metadataId}-modified`}>
            {date(modified)}
          </span>
        )}
      </Cell>
    );
  }

  return (
    <div className="row-controls">
      <RowTag
        id={id}
        role={selectable ? 'group' : undefined}
        aria-label={selectable ? path : undefined}
        aria-describedby={selectable ? pendingId : statusId}
        tabIndex={selectable ? -1 : undefined}
        data-current={current || undefined}
        className={'row ' + status + (folder ? ' directory' : '')}
        data-row-path={path}
        title={error || path}
        aria-expanded={expanded}
        ref={current ? setSelectedRow : undefined}
        aria-pressed={selectable ? undefined : current}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          actions.current.select(path);
          if (expandable && event.detail < 2) actions.current.toggle(path);
          if (!expandable && folder && error)
            actions.current.openRow(path, event.currentTarget);
        }}
        onDoubleClick={(event) => {
          const cell = (event.target as Element).closest<HTMLElement>(
            '[data-source]',
          );
          if (!folder)
            actions.current.openRow(path, cell ?? event.currentTarget);
          else if (expandable && cell) {
            actions.current.cancelCollapse();
            actions.current.toggle(path);
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !folder) {
            event.preventDefault();
            actions.current.select(path);
            actions.current.openRow(path, event.target as HTMLElement);
          }
          if (
            expandable &&
            (event.key === 'ArrowRight' ||
              event.key === 'ArrowLeft' ||
              (selectable && event.key === 'Enter'))
          ) {
            event.preventDefault();
            actions.current.cancelCollapse();
            if (
              event.key === 'Enter' ||
              expanded !== (event.key === 'ArrowRight')
            )
              actions.current.toggle(path);
          }
        }}
      >
        {renderCell(
          'left',
          leftSource,
          leftDir,
          leftBytes,
          leftModified,
          leftPicked,
        )}
        {renderCell(
          'right',
          rightSource,
          rightDir,
          rightBytes,
          rightModified,
          rightPicked,
        )}
        <span
          id={statusId}
          className="comparison-status"
          role="img"
          aria-label={statusLabel}
          title={statusLabel}
        >
          <StatusIcon status={status} />
        </span>
        {pendingId && (
          <span className="sort-announcement" id={pendingId}>
            {pendingLabel}
          </span>
        )}
      </RowTag>
    </div>
  );
});
