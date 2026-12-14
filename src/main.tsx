import { lazy, Suspense, useState, useEffect, useRef, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import {
  FileText,
  Folder,
  FolderOpen,
  ShieldCheck,
  ArrowLeft,
  ArrowLeftRight,
  X,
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
import './style.css';
const Text = lazy(() => import('./Text'));
type Pair = [Source | null, Source | null];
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

function Listing({ rows, show }: { rows: Row[]; show: (row: Row) => void }) {
  const [mode, setMode] = useState('all');
  const [include, setInclude] = useState('');
  const [exclude, setExclude] = useState('');
  const [selected, select] = useState('');
  const filtered = useMemo(() => {
    try {
      const options = { dot: true, strictBrackets: true, nonegate: true };
      const yes = include ? match(include, options) : () => true;
      const no = exclude ? match(exclude, options) : () => false;
      return rows.filter(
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
  }, [mode, rows, include, exclude]);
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
        {filtered?.length ?? 0} / {rows.length}개
      </div>
      <section className="list">
        <div className="row heading">
          {['left', 'right'].map((side) => (
            <div key={side} className={side}>
              <span>상대 경로</span>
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
          filtered.map((r) => (
            <button
              className={'row ' + r.status}
              key={r.path}
              title={r.error || r.path}
              aria-pressed={selected === r.path}
              onClick={() => select(r.path)}
              onDoubleClick={() => show(r)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') show(r);
              }}
            >
              {(['left', 'right'] as const).map((side) => {
                const f = r[side];
                return (
                  <div className={side} key={side}>
                    {f ? (
                      <>
                        <span>{r.path}</span>
                        <span>{f.size.toLocaleString()}</span>
                        <span>{date(f.modified)}</span>
                      </>
                    ) : r.error && !r.left && !r.right && side === 'left' ? (
                      r.path
                    ) : null}
                  </div>
                );
              })}
              <b title={r.error || modes[r.status]}>{glyph[r.status]}</b>
            </button>
          ))
        )}
      </section>
    </>
  );
}

function App() {
  const [pair, setPair] = useState<Pair>([null, null]);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [text, setText] = useState<[string, string] | null>(null);
  const [key, setKey] = useState('');
  const [error, fail] = useState('');
  const [busy, setBusy] = useState(false);
  const [hover, setHover] = useState(-1);
  const generation = useRef(0);
  const home = !rows && !text;
  function setSide(i: number, s: Source | null) {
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
        const x = p.position.x / devicePixelRatio,
          y = p.position.y / devicePixelRatio;
        const i = Array.from(document.querySelectorAll('.zone')).findIndex(
          (el) => {
            const r = el.getBoundingClientRect();
            return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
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
        if (id === generation.current) setRows(result);
      } else {
        const values = await Promise.all([read(a, path), read(b, path)]);
        if (id === generation.current) {
          setKey(path);
          setText(values);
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
    fail('');
    const [a, b] = pair;
    if (!a || !b) return;
    if (a.folder !== b.folder)
      return fail(
        '파일끼리 또는 폴더끼리 비교할 수 있습니다. 한쪽을 교체하세요.',
      );
    void run(a, b);
  }, [pair]);
  function back() {
    generation.current++;
    setBusy(false);
    fail('');
    if (text && rows) {
      setText(null);
      setKey('');
    } else {
      setRows(null);
      setText(null);
      setPair([null, null]);
      setKey('');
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
            {text && rows ? '폴더 목록' : '새 비교'}
          </button>
        )}
      </header>
      {home ? (
        <article>
          <h1>무엇을 비교할까요?</h1>
          <p>두 파일이나 두 폴더를 선택하면 바로 비교합니다.</p>
          <div className="zones">
            {pair.map((s, i) => (
              <section
                className={
                  'zone ' + (hover === i ? 'hover ' : '') + (s ? 'chosen' : '')
                }
                key={i}
                onDragOver={(e) => {
                  e.preventDefault();
                  setHover(i);
                }}
                onDragLeave={() => setHover(-1)}
                onDrop={(e) => {
                  e.preventDefault();
                  setHover(-1);
                  if (native) return;
                  if (e.dataTransfer.items[0]?.webkitGetAsEntry()?.isDirectory)
                    return fail('브라우저에서는 폴더 버튼으로 선택하세요.');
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
                <label>{i ? '오른쪽' : '왼쪽'}</label>
                {s && (
                  <button
                    className="clear"
                    aria-label="선택 해제"
                    onClick={() => setSide(i, null)}
                  >
                    <X size={15} />
                  </button>
                )}
                <div className="symbol">
                  {s && !s.folder ? <FileText /> : <FolderOpen />}
                </div>
                <strong title={s?.path}>
                  {s?.path ||
                    (native
                      ? '파일 또는 폴더를 놓으세요'
                      : '파일을 여기에 놓으세요')}
                </strong>
                <div className="actions">
                  {[false, true].map((folder) => (
                    <button
                      key={String(folder)}
                      onClick={() =>
                        pick(folder, (v) => setSide(i, v)).catch((e) =>
                          fail(String(e)),
                        )
                      }
                    >
                      {folder ? <Folder /> : <FileText />}
                      {folder ? '폴더' : '파일'} {s ? '교체' : '선택'}
                    </button>
                  ))}
                </div>
              </section>
            ))}
            <button
              className="swap"
              aria-label="좌우 바꾸기"
              onClick={() => setPair([pair[1], pair[0]])}
            >
              <ArrowLeftRight size={17} />
            </button>
          </div>
          <p>텍스트는 UTF-8 형식으로 파일당 5 MiB까지 열 수 있습니다.</p>
        </article>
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
      {rows && (
        <div className="folder" hidden={!!text}>
          <Listing
            rows={rows}
            show={(r) => {
              if (r.error || !r.left || !r.right)
                return fail(r.error || '양쪽에 파일이 있어야 열 수 있습니다.');
              void run(pair[0]!, pair[1]!, r.path);
            }}
          />
        </div>
      )}
      {text && (
        <Suspense fallback={<p>편집기 준비 중…</p>}>
          <Text values={text} />
        </Suspense>
      )}
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
