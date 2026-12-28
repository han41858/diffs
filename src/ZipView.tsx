import type { FileViewer } from './file-viewer';
import { readBinary, withReadRequest, type Source } from './files';
import { compareZip, parseZip } from './zip';

const labels = {
  left: '왼쪽 전용',
  right: '오른쪽 전용',
  same: '동일',
  changed: '차이',
  unknown: '미확정',
};

function kind(dir: boolean | undefined) {
  return dir === undefined ? '없음' : dir ? '폴더' : '파일';
}

export const zipViewer: FileViewer = {
  label: 'ZIP',
  async open({ sources, path, signal }) {
    const [left, right] = await withReadRequest(signal, async (requestId) => {
      const read = async (source: Source | null) =>
        source
          ? parseZip(await readBinary(source, path, requestId, signal))
          : new Map<string, never>();
      return [await read(sources[0]), await read(sources[1])] as const;
    });
    const rows = await compareZip(left, right, signal);
    return function OpenZip({ swapped }) {
      return (
        <section className="zip-view" aria-label="ZIP 내부 비교">
          <div className="tools">
            <strong>ZIP 내부 비교 · 읽기 전용</strong>
          </div>
          {rows.length === 0 ? (
            <p>ZIP 내부 항목이 없습니다.</p>
          ) : (
            <div className="zip-scroll" tabIndex={0}>
              <table>
                <thead>
                  <tr>
                    <th scope="col">내부 상대 경로</th>
                    <th scope="col">왼쪽</th>
                    <th scope="col">오른쪽</th>
                    <th scope="col">비교 결과</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(({ path, left, right, status, notice }) => {
                    if (swapped && (status === 'left' || status === 'right'))
                      status = status === 'left' ? 'right' : 'left';
                    return (
                      <tr key={path}>
                        <th scope="row">{path}</th>
                        <td>{kind(swapped ? right : left)}</td>
                        <td>{kind(swapped ? left : right)}</td>
                        <td>
                          {notice
                            ? `${labels[status]} · ${notice}`
                            : labels[status]}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      );
    };
  },
};
