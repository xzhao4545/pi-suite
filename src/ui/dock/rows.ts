import type { DockRow } from '../dock.ts';

/** Gaps stay at their actual sibling positions, including gaps before a selected tail. */
function withGaps(rows: DockRow[], ids: Set<string>, rootUnit: string): DockRow[] {
  const children = new Map<string, DockRow[]>();
  for (const row of rows) if (row.parentId) {
    const siblings = children.get(row.parentId) ?? [];
    siblings.push(row); children.set(row.parentId, siblings);
  }
  const result: DockRow[] = [];
  const append = (siblings: DockRow[], parentId?: string): void => {
    let start = 0;
    const flush = (end: number): void => {
      const count = end - start;
      if (count === 1) result.push(siblings[start]); // A single object costs the same row as its hint.
      else if (count) result.push({id: `overflow:${parentId ?? ''}:${start}`, parentId, priority: 0, selectable: false,
        text: `${end === siblings.length ? '↓' : start === 0 ? '↑' : '↕'} … ${count} more ${parentId ? 'items' : rootUnit}`});
    };
    siblings.forEach((row, index) => {
      if (!ids.has(row.id)) return;
      flush(index); result.push(row); start = index + 1;
      const items = children.get(row.id);
      if (items) append(items, row.id);
    });
    flush(siblings.length);
  };
  append(rows.filter(row => !row.parentId));
  return result;
}

function counts(above: number, below: number): string {
  return [above ? `↑${above}` : '', below ? `↓${below}` : ''].filter(Boolean).join(' ');
}

export interface DockWindow { rows: DockRow[]; compactHint?: string }
/** Priority selects idle membership; active navigation retains neighbours around the stable selected ID. */
export function dockWindow(rows: DockRow[], capacity: number, selectedId?: string, rootUnit = 'items'): DockWindow {
  if (!rows.length || capacity < 1) return {rows: []};
  const focus = rows.findIndex(row => row.id === selectedId);
  const ranked = rows.map((row, index) => ({row, index})).filter(({row}) => focus >= 0 || !row.foldWhenIdle)
    .sort((a, b) => focus >= 0 ? Math.abs(a.index - focus) - Math.abs(b.index - focus) || a.index - b.index
      : b.row.priority - a.row.priority);
  const byId = new Map(rows.map(row => [row.id, row]));
  const ids = new Set<string>();
  const add = (row: DockRow): string[] => {
    const parent = row.parentId ? byId.get(row.parentId) : undefined;
    if (row.parentId && !parent) return [];
    const added = [parent, row].filter((item): item is DockRow => !!item && !ids.has(item.id)).map(item => item.id);
    added.forEach(id => ids.add(id)); return added;
  };
  // Reserve the actual selection (or the idle group's current child) before charging
  // for gaps. A short Dock must never trade that object for an overflow marker.
  const first = ranked[0].row;
  const child = focus < 0 ? ranked[1]?.row : rows[focus + 1];
  const anchor = capacity > 1 && child?.parentId === first.id ? child : first;
  add(anchor);
  let shown = withGaps(rows, ids, rootUnit);
  if (shown.length > capacity) {
    // Keep group directions in place if only the child gaps are too tall. Move the
    // child counts into the heading instead of making both group hints disappear.
    const roots = shown.filter(row => !row.parentId);
    if (anchor.parentId && capacity > 1) {
      const siblings = rows.filter(row => row.parentId === anchor.parentId);
      const parent = byId.get(anchor.parentId)!;
      const visible = roots.length < capacity ? roots : [parent];
      const size = Math.min(siblings.length, capacity - visible.length);
      const start = Math.max(0, Math.min(siblings.indexOf(anchor) - Math.floor(size / 2), siblings.length - size));
      const hints: string[] = [];
      if (visible !== roots) {
        const groups = rows.filter(row => !row.parentId), index = groups.indexOf(parent);
        hints.push(`${counts(index, groups.length - index - 1)} ${rootUnit}`);
      }
      if (size < siblings.length) hints.push(`${counts(start, siblings.length - start - size)} items`);
      visible.splice(visible.indexOf(parent) + 1, 0, ...siblings.slice(start, start + size));
      return {rows: visible, compactHint: hints.join(' · ')};
    }
    const above = rows.indexOf(anchor);
    return {rows: [anchor], compactHint: counts(above, rows.length - above - 1)};
  }
  for (const {row} of ranked) {
    if (shown.length === capacity) break;
    const added = add(row);
    if (!added.length) continue;
    const next = withGaps(rows, ids, rootUnit);
    if (next.length > capacity) added.forEach(id => ids.delete(id));
    else shown = next;
  }
  return {rows: shown};
}
