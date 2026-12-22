import { useState } from 'react';

export function usePages() {
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [refresh, setRefresh] = useState(0);
  const cursor = cursors.at(-1) ?? null;
  return {
    cursor, key: String(cursor) + '/' + refresh, hasPrevious: cursors.length > 1,
    next: (value: string) => setCursors(past => past.at(-1) === value ? past : [...past.slice(-31), value]),
    previous: () => setCursors(past => past.length > 1 ? past.slice(0, -1) : past),
    locate: (path:(string|null)[]) => setCursors(path),
    first: () => setCursors([null]), reload: () => setRefresh(value => value + 1),
  };
}
export type Pages = ReturnType<typeof usePages>;

export function PageButtons({ pages, next }: { pages: Pages; next: string | null }) {
  return <div className="workbench-history-pages">
    {pages.cursor && <button type="button" onClick={pages.first}>首页</button>}
    {pages.hasPrevious && <button type="button" onClick={pages.previous}>上一页</button>}
    {next && <button type="button" onClick={() => pages.next(next)}>下一页</button>}
  </div>;
}
