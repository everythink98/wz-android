import { planForumTableSection } from './forumTableGrid';
import { safeCssColor } from './safeCssColor';
import { fits, measure, union, withChildren, type Piece } from './forumRowNodes';
import { SelectionWriter } from './forumRowSelection';
import type { ForumCodeTextRun, ForumCodeTextStyle, NodeMetrics } from './forumRowTypes';

function codeStyle(parent: ForumCodeTextStyle, css: string | undefined) {
  if (!css) return parent;
  const result = { ...parent };
  for (const rule of css.split(';')) {
    const [key, value] = rule.split(':').map((v) => v.trim());
    if (!value) continue;
    switch (key.toLowerCase()) {
      case 'color':
      case 'background-color': {
        const color = /^[a-z]+$/i.test(value) ? value.toLowerCase() : safeCssColor(value.toLowerCase());
        if (color) result[key.toLowerCase() === 'color' ? 'color' : 'backgroundColor'] = color;
        break;
      }
      case 'font-style':
        if (value === 'normal' || value === 'italic') result.fontStyle = value;
        break;
      case 'font-weight':
        if (/^(?:normal|bold|[1-9]00)$/.test(value)) result.fontWeight = value as ForumCodeTextStyle['fontWeight'];
        break;
      case 'text-decoration':
      case 'text-decoration-line':
        if (value === 'line-through' || value === 'none' || value === 'underline' || value === 'underline line-through')
          result.textDecorationLine = value;
    }
  }
  return result;
}

export function codeBlock(node: Piece, terminal: boolean) {
  const runs: ForumCodeTextRun[] = [];
  let previous = '',
    serializedChars = 1;
  function write(n: Piece, parent: ForumCodeTextStyle) {
    const style = codeStyle(parent, n.attrs.style);
    const text = n.tag === 'br' ? '\n' : terminal ? n.text.replace(/\u00a0/g, ' ') : n.text;
    if (text) {
      const key = JSON.stringify(style);
      const last = runs.at(-1);
      if (last && key === previous) runs[runs.length - 1] = { ...last, text: last.text + text };
      else {
        runs.push(key === '{}' ? { text } : { style, text });
        serializedChars += (key === '{}' ? 4 : key.length) + 1;
        previous = key;
      }
    }
    for (const child of n.children) write(child, style);
  }
  write(node, {});
  const text = runs.map((r) => r.text).join('');
  const metrics = {
    ...measure(),
    domNodes: runs.length + 1,
    elementDepth: 2,
    serializedChars: serializedChars + text.length,
    textChars: text.length
  };
  return { text, runs, metrics };
}

type Group = { shell?: Piece; rows: Piece[] };
type Placement = ReturnType<typeof planForumTableSection>[number];
type Line = { group: Group; row: Piece; cells: Piece[]; placement: Placement };
type TableFragment = { node: Piece; columns: number; cellPositions: Placement['positions'][]; selectionToken: string };

function tableGroups(node: Piece) {
  const groups: Group[] = [];
  let implicit: Group | undefined;
  for (const child of node.children) {
    if (child.tag === 'tr') {
      if (!implicit) {
        implicit = { rows: [] };
        groups.push(implicit);
      }
      implicit.rows.push(child);
    } else if (['thead', 'tbody', 'tfoot'].includes(child.tag)) {
      implicit = undefined;
      groups.push({ shell: child, rows: child.children.filter((n) => n.tag === 'tr') });
    }
  }
  return groups;
}

function connect(group: Group): Line[][] {
  const cells = group.rows.map((r) => r.children.filter((c) => c.tag === 'th' || c.tag === 'td'));
  const plan = planForumTableSection(cells, (cell, name) => cell.attrs[name]);
  const units: Line[][] = [];
  let through = -1;
  plan.forEach((placement, i) => {
    if (i > through) units.push([]);
    units.at(-1)!.push({ group, row: group.rows[i], cells: cells[i], placement });
    through = Math.max(through, i + placement.spanToFollowingRows);
  });
  return units;
}

function tableSelection(rows: Line[]) {
  const writer = new SelectionWriter();
  for (const {
    cells,
    placement: { positions }
  } of rows) {
    if (positions[0]?.column) writer.separate('\t'.repeat(positions[0].column));
    for (let i = 0; i < cells.length; i++) {
      writer.cell(cells[i].children);
      const current = positions[i];
      const distance = positions[i + 1] ? positions[i + 1].column - current.column : current.span - 1;
      if (distance > 0) writer.separate('\t'.repeat(distance));
    }
    if (cells.length) writer.separate();
  }
  return writer.finish();
}

export function tableFragments(table: Piece): TableFragment[] | null {
  const parts: Line[][] = [];
  let pending: Line[] = [];
  const shell = withChildren(table, []).metrics;
  let usage = shell,
    columns = 1;
  const append = (cost: NodeMetrics, piece: Piece) => union(cost, { ...piece.metrics, domNodes: piece.elements });
  for (const group of tableGroups(table)) {
    const section = group.shell ? withChildren(group.shell, []) : undefined;
    for (const unit of connect(group)) {
      const nextCost = (cost: NodeMetrics, starts: boolean) => {
        let sum = starts && section ? append(cost, section) : cost;
        for (const { row } of unit) sum = append(sum, row);
        return sum;
      };
      let next = nextCost(usage, pending.at(-1)?.group !== group);
      if (!fits(next) && pending.length) {
        parts.push(pending);
        pending = [];
        next = nextCost(shell, true);
      }
      if (!fits(next)) return null;
      usage = next;
      for (const line of unit) {
        pending.push(line);
        columns = Math.max(columns, line.placement.columns);
      }
    }
  }
  if (pending.length) parts.push(pending);
  const seen = new Set<Group>();
  return parts.map((rows, index) => {
    const children: Piece[] = [];
    for (let i = 0; i < rows.length;) {
      const group = rows[i].group,
        items: Piece[] = [];
      while (rows[i]?.group === group) items.push(rows[i++].row);
      if (group.shell) children.push(withChildren(group.shell, items, seen.has(group)));
      else for (const row of items) children.push(row);
      seen.add(group);
    }
    const node = withChildren(table, children, index > 0);
    return {
      node,
      columns,
      cellPositions: rows.map((r) => r.placement.positions),
      selectionToken: tableSelection(rows)
    };
  });
}
