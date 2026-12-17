import {
  lazy,
  Suspense,
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
} from 'react';
import { createRoot } from 'react-dom/client';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import {
  ChevronRight,
  ChevronDown,
  FileText,
  Folder,
  FolderOpen,
  ShieldCheck,
  ArrowLeft,
} from 'lucide-react';
import match from 'picomatch';
import {
  compare,
  fromFiles,
  fromPath,
  native,
  pick,
  read,
  type Source,
  type Row,
} from './files';
import ImageView from './ImageView';
import { imageType } from './image-format';
import { buildTree, filterTree, visibleRows, type Entry } from './tree';
import './style.css';
const Text = lazy(() => import('./Text'));
type Pair = [Source | null, Source | null];
type RecentPaths = [string, string];
type Recent = {
  id: number;
  paths: RecentPaths;
  sources?: [Source, Source];
};
const recentKey = 'diffs.recent.v1';
const recentLimit = 10;
const prompt = '파일 또는 폴더를 끌어놓거나 클릭하세요';

function isRecentPaths(value: unknown): value is RecentPaths {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((path) => typeof path === 'string' && path.length > 0)
  );
}

function loadRecent(): { items: Recent[]; warning: string } {
  if (!native) return { items: [], warning: '' };
  try {
    const paths: unknown = JSON.parse(localStorage.getItem(recentKey) ?? '[]');
    if (!Array.isArray(paths) || !paths.every(isRecentPaths)) {
      throw Error('최근 비교 형식 오류');
    }
    return {
      items: paths.slice(0, recentLimit).map((paths, id) => ({ id, paths })),
      warning: '',
    };
  } catch {
    return { items: [], warning: '최근 비교를 불러올 수 없습니다.' };
  }
}

const modes = {
  all: '◫  전체',
  diff: '±  차이만',
  changed: '≠  내용 다름',
  left: '■□  왼쪽에만',
  right: '□■  오른쪽에만',
  same: '=  동일',
  error: '!  오류',
};
const glyph = { changed: '≠', left: '■□', right: '□■', same: '=', error: '!' };
function date(ms: number) {
  const d = new Date(ms);
  return (
    d.getFullYear() +
    '-' +
    [d.getMonth() + 1, d.getDate()].map(pad).join('-') +
    ' ' +
    [d.getHours(), d.getMinutes(), d.getSeconds()].map(pad).join(':')
  );
}
function pad(n: number) {
  return String(n).padStart(2, '0');
}

function Listing({
  rows,
  active,
  show,
}: {
  rows: Row[];
  active: boolean;
  show: (row: Row) => void;
}) {
  const list = useRef<HTMLElement>(null);
  const scroll = useRef({ top: 0, left: 0 });
  useLayoutEffect(() => {
    if (active) list.current?.scrollTo(scroll.current);
  }, [active]);
  function openRow(row: Row) {
    if (list.current) {
      scroll.current = {
        top: list.current.scrollTop,
        left: list.current.scrollLeft,
      };
    }
    show(row);
  }
  const [mode, setMode] = useState('all');
  const [include, setInclude] = useState('');
  const [exclude, setExclude] = useState('');
  const [selected, select] = useState('');
  const tree = useMemo(() => buildTree(rows), [rows]);
  const [open, setOpen] = useState(new Set<string>());
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const filtering = mode !== 'all' || !!include || !!exclude;
  useEffect(() => {
    setCollapsed(new Set());
  }, [mode, include, exclude]);
  function expanded(node: Entry) {
    return filtering ? !collapsed.has(node.path) : open.has(node.path);
  }
  function toggle(path: string) {
    const update = filtering ? setCollapsed : setOpen;
    update((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }
  const filtered = useMemo(() => {
    if (!filtering) return tree;
    try {
      const options = { dot: true, strictBrackets: true, nonegate: true };
      const yes = include ? match(include, options) : () => true;
      const no = exclude ? match(exclude, options) : () => false;
      return filterTree(
        tree,
        (r) =>
          (mode === 'all' ||
            (mode === 'diff'
              ? ['left', 'right', 'changed'].includes(r.status)
              : r.status === mode)) &&
          yes(r.path) &&
          !no(r.path),
      );
    } catch {
      return null;
    }
  }, [mode, tree, include, exclude, filtering]);
  const visible = visibleRows(filtered ?? [], expanded);
  const folders = useMemo(
    () => rows.filter((r) => r.left_dir || r.right_dir).map((r) => r.path),
    [rows],
  );
  function expandAll(value: boolean) {
    if (filtering) setCollapsed(new Set(value ? [] : folders));
    else setOpen(new Set(value ? folders : []));
  }
  return (
    <>
      <div className="tools">
        <select
          aria-label="상태"
          value={mode}
          onChange={(e) => setMode(e.target.value)}
        >
          {Object.entries(modes).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
        <input
          placeholder="Include  **/*.ts"
          value={include}
          onChange={(e) => setInclude(e.target.value)}
        />
        <input
          placeholder="Exclude  **/dist/**"
          value={exclude}
          onChange={(e) => setExclude(e.target.value)}
        />
        <span className="spacer" />
        {folders.length > 0 && (
          <>
            <button onClick={() => expandAll(true)}>모두 펼치기</button>
            <button onClick={() => expandAll(false)}>모두 접기</button>
          </>
        )}
        {visible.length} / {rows.length}개
      </div>
      <section className="list" ref={list}>
        <div className="row heading">
          {['left', 'right'].map((side) => (
            <div key={side} className={side}>
              <span>이름</span>
              <span>크기 (B)</span>
              <span>수정 일시</span>
            </div>
          ))}
        </div>
        {!filtered ? (
          <p role="alert">잘못된 glob 패턴입니다.</p>
        ) : !filtered.length ? (
          <p>표시할 파일이 없습니다.</p>
        ) : (
          visible.map((r) => {
            const expandable = r.children.length > 0;
            const opened = expandable && expanded(r);
            const Arrow = opened ? ChevronDown : ChevronRight;
            const Icon = opened ? FolderOpen : Folder;
            return (
              <button
                className={'row ' + r.status + (r.folder ? ' directory' : '')}
                key={r.path}
                title={r.error || r.path}
                aria-expanded={expandable ? opened : undefined}
                aria-pressed={selected === r.path}
                onClick={(e) => {
                  select(r.path);
                  if (expandable && e.detail < 2) toggle(r.path);
                  if (!expandable && r.folder && r.error) show(r);
                }}
                onDoubleClick={() => {
                  if (!r.folder) openRow(r);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !r.folder) {
                    e.preventDefault();
                    select(r.path);
                    openRow(r);
                  }
                  if (
                    expandable &&
                    (e.key === 'ArrowRight' || e.key === 'ArrowLeft')
                  ) {
                    e.preventDefault();
                    if (opened !== (e.key === 'ArrowRight')) toggle(r.path);
                  }
                }}
              >
                {(['left', 'right'] as const).map((side) => {
                  const f = r[side];
                  const dir = side === 'left' ? r.left_dir : r.right_dir;
                  return (
                    <div className={side} key={side}>
                      {(dir ||
                        f ||
                        (r.error &&
                          !r.left &&
                          !r.right &&
                          !r.folder &&
                          side === 'left')) && (
                        <span
                          className="entry"
                          style={{ paddingLeft: r.depth * 18 }}
                        >
                          {dir && expandable ? <Arrow size={15} /> : <i />}
                          {dir ? <Icon size={16} /> : <FileText size={15} />}
                          <span>{r.name}</span>
                        </span>
                      )}
                      {f && (
                        <>
                          <span>{f.size.toLocaleString()}</span>
                          <span>{date(f.modified)}</span>
                        </>
                      )}
                    </div>
                  );
                })}
                <b title={r.error || modes[r.status]}>{glyph[r.status]}</b>
              </button>
            );
          })
        )}
      </section>
    </>
  );
}

function App() {
  const [pair, setPair] = useState<Pair>([null, null]);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [text, setText] = useState<[string, string] | null>(null);
  const [image, setImage] = useState<Pair | null>(null);
  const detail = !!(text || image);
  const [key, setKey] = useState('');
  const [error, fail] = useState('');
  const [busy, setBusy] = useState(false);
  const [hover, setHover] = useState(-1);
  const [chooser, setChooser] = useState<number | null>(null);
  const triggers = useRef<(HTMLButtonElement | null)[]>([]);
  const generation = useRef(0);
  const [initialRecent] = useState(loadRecent);
  const [recent, setRecent] = useState(initialRecent.items);
  const [recentWarning, setRecentWarning] = useState(initialRecent.warning);
  const nextRecentId = useRef(initialRecent.items.length);
  const recentRequest = useRef(0);
  const home = !rows && !detail;

  useEffect(() => {
    if (!native || recent === initialRecent.items) return;
    try {
      localStorage.setItem(
        recentKey,
        JSON.stringify(recent.map((r) => r.paths)),
      );
      setRecentWarning('');
    } catch {
      setRecentWarning('최근 비교를 저장할 수 없습니다.');
    }
  }, [recent, initialRecent]);

  function remember(a: Source, b: Source) {
    const entry: Recent = {
      id: nextRecentId.current++,
      paths: [a.path, b.path],
      sources: native ? undefined : [a, b],
    };
    setRecent((old) => {
      const others = old.filter((r) =>
        native
          ? r.paths[0] !== a.path || r.paths[1] !== b.path
          : r.sources?.[0] !== a || r.sources?.[1] !== b,
      );
      return [entry, ...others].slice(0, recentLimit);
    });
  }

  async function reopen(entry: Recent) {
    const id = ++recentRequest.current;
    setChooser(null);
    fail('');
    try {
      const sources =
        entry.sources ??
        (await Promise.all([
          fromPath(entry.paths[0]),
          fromPath(entry.paths[1]),
        ]));
      if (id === recentRequest.current) setPair([...sources]);
    } catch (e) {
      if (id === recentRequest.current) fail(String(e));
    }
  }

  function closeChooser(i: number) {
    triggers.current[i]?.focus();
    setChooser(null);
  }

  function setSide(i: number, s: Source | null) {
    recentRequest.current++;
    setChooser(null);
    fail('');
    setPair((old) => (i === 0 ? [s, old[1]] : [old[0], s]));
  }
  useEffect(() => {
    if (!native || !home) return;
    const listen = getCurrentWebview().onDragDropEvent(
      async ({ payload: p }) => {
        if (p.type === 'leave') {
          setHover(-1);
          return;
        }
        // Wry 0.58 reports AppKit points on macOS, but physical pixels on Windows.
        const scale = navigator.platform.startsWith('Mac')
          ? 1
          : devicePixelRatio;
        const x = p.position.x / scale;
        const y = p.position.y / scale;
        const i = Array.from(document.querySelectorAll('.zone')).findIndex(
          (el) => {
            const r = el.getBoundingClientRect();
            return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
          },
        );
        setHover(p.type === 'drop' ? -1 : i);
        if (p.type === 'drop' && i >= 0) {
          if (p.paths.length !== 1) return fail('한 번에 하나만 놓으세요.');
          try {
            setSide(i, await fromPath(p.paths[0]));
          } catch (e) {
            fail(String(e));
          }
        }
      },
    );
    return () => {
      listen.then((stop) => stop());
    };
  }, [home]);
  async function run(a: Source, b: Source, path = '') {
    const id = ++generation.current;
    setBusy(true);
    fail('');
    try {
      if (a.folder && !path) {
        const result = await compare(a, b);
        if (id === generation.current) {
          setRows(result);
          remember(a, b);
        }
      } else {
        const values = await Promise.all([read(a, path), read(b, path)]);
        if (id === generation.current) {
          setKey(path);
          setText(values);
          if (!path) remember(a, b);
        }
      }
    } catch (e) {
      if (id === generation.current) fail(String(e));
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }
  useEffect(() => {
    generation.current++;
    setBusy(false);
    setRows(null);
    setText(null);
    setImage(null);
    setKey('');
    fail('');
    const [a, b] = pair;
    if (!a || !b) return;
    if (a.folder !== b.folder)
      return fail(
        '파일끼리 또는 폴더끼리 비교할 수 있습니다. 한쪽을 교체하세요.',
      );
    if (!a.folder) {
      const leftType = imageType(a.path);
      const rightType = imageType(b.path);
      if (leftType && rightType) {
        setImage([a, b]);
        remember(a, b);
        return;
      }
      if (leftType || rightType) {
        return fail(
          '이미지와 텍스트는 함께 비교할 수 없습니다. PNG, JPEG, WebP 정지 이미지 두 개 또는 텍스트 두 개를 선택하세요.',
        );
      }
    }
    void run(a, b);
  }, [pair]);
  function back() {
    generation.current++;
    recentRequest.current++;
    setChooser(null);
    setBusy(false);
    fail('');
    setText(null);
    setImage(null);
    setKey('');
    if (!detail || !rows) {
      setRows(null);
      setPair([null, null]);
      setHover(-1);
    }
  }
  return (
    <main>
      <header>
        <img src="/mark.svg" width="30" alt="" />
        Diffs
        <span className="spacer" />
        <small>
          <ShieldCheck size={15} />
          읽기 전용
        </small>
        {!home && (
          <button onClick={back}>
            <ArrowLeft size={15} />
            {detail && rows ? '폴더 목록' : '새 비교'}
          </button>
        )}
      </header>
      {home ? (
        <div className="zones">
          {pair.map((s, i) => (
            <section
              className={
                'zone' + (hover === i ? ' hover' : '') + (s ? ' chosen' : '')
              }
              key={i}
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget)) {
                  setChooser((side) => (side === i ? null : side));
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && chooser === i) closeChooser(i);
              }}
              onDragOver={(e) => {
                if (native || !e.dataTransfer.types.includes('Files')) return;
                e.preventDefault();
                setHover(i);
              }}
              onDragLeave={(e) => {
                if (
                  !native &&
                  !(
                    e.relatedTarget instanceof Node &&
                    e.currentTarget.contains(e.relatedTarget)
                  )
                ) {
                  setHover((side) => (side === i ? -1 : side));
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (native) return;
                setHover(-1);
                setChooser(null);
                if (e.dataTransfer.items[0]?.webkitGetAsEntry()?.isDirectory)
                  return fail(
                    '브라우저에서는 영역을 클릭해 폴더를 선택하세요.',
                  );
                try {
                  setSide(
                    i,
                    fromFiles(Array.from(e.dataTransfer.files), false),
                  );
                } catch (err) {
                  fail(String(err));
                }
              }}
            >
              <button
                type="button"
                className="zone-trigger"
                ref={(el) => {
                  triggers.current[i] = el;
                }}
                aria-label={`${i ? '오른쪽' : '왼쪽'}: ${s ? `${s.path} 교체` : prompt}`}
                aria-expanded={chooser === i}
                title={s?.path}
                onClick={(e) => {
                  e.currentTarget.focus();
                  setChooser((side) => (side === i ? null : i));
                }}
              >
                {s ? (
                  <>
                    <strong>
                      {s.path.split(/[\\/]/).filter(Boolean).at(-1) ?? s.path}
                    </strong>
                    <span className="source-path">{s.path}</span>
                  </>
                ) : (
                  <span>{prompt}</span>
                )}
              </button>
              {chooser === i && (
                <div
                  className="source-options"
                  onMouseDown={(e) => {
                    // WebKit can blur the trigger before an option is clicked.
                    e.preventDefault();
                  }}
                >
                  {[false, true].map((folder) => (
                    <button
                      key={String(folder)}
                      onClick={() => {
                        closeChooser(i);
                        void pick(folder, (v) => setSide(i, v)).catch((e) =>
                          fail(String(e)),
                        );
                      }}
                    >
                      {folder ? '폴더 선택' : '파일 선택'}
                    </button>
                  ))}
                  {s && (
                    <button
                      onClick={() => {
                        closeChooser(i);
                        setSide(i, null);
                      }}
                    >
                      선택 해제
                    </button>
                  )}
                </div>
              )}
            </section>
          ))}
        </div>
      ) : (
        <div className="paths">
          {pair.map((s, i) => (
            <strong key={i} title={s!.path}>
              {s!.path}
              {key && '/' + key}
            </strong>
          ))}
        </div>
      )}
      {busy && <p role="status">비교 중…</p>}
      {error && <p role="alert">{error}</p>}
      {home && (
        <details className="recent">
          <summary>최근 비교</summary>
          {recentWarning && <p role="status">{recentWarning}</p>}
          {recent.length ? (
            <ul>
              {recent.map((entry) => {
                const label = entry.paths.join(' ↔ ');
                return (
                  <li key={entry.id}>
                    <button
                      className="recent-open"
                      title={label}
                      disabled={busy}
                      onClick={() => void reopen(entry)}
                    >
                      <span>{label}</span>
                    </button>
                    <button
                      aria-label={`기록 제거: ${label}`}
                      onClick={() => {
                        recentRequest.current++;
                        setRecent((old) =>
                          old.filter((r) => r.id !== entry.id),
                        );
                      }}
                    >
                      제거
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p>최근 비교가 없습니다.</p>
          )}
        </details>
      )}
      {rows && (
        <div className="folder" hidden={detail}>
          <Listing
            rows={rows}
            active={!detail}
            show={(r) => {
              if (r.error) return fail(r.error);
              if (imageType(r.path) && (r.left || r.right)) {
                generation.current++;
                setBusy(false);
                fail('');
                setKey(r.path);
                setImage([r.left ? pair[0] : null, r.right ? pair[1] : null]);
                return;
              }
              if (!r.left || !r.right)
                return fail('양쪽에 파일이 있어야 열 수 있습니다.');
              void run(pair[0]!, pair[1]!, r.path);
            }}
          />
        </div>
      )}
      {image && <ImageView key={key} path={key} sources={image} />}
      {text && (
        <Suspense fallback={<p>편집기 준비 중…</p>}>
          <Text values={text} />
        </Suspense>
      )}
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
