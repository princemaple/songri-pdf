import type {Rule} from '../pdf/content';

export interface Grid {
  xs: number[];
  ys: number[];
  cells: {row: number; column: number; rows: number; columns: number}[];
}

/** Lines this close are the same one, or touch. */
const NEAR = 2.5;
/** Technical drawings have far more lines than any table. */
const MAX_RULES = 4000;

/** Finds the tables that are drawn with lines. */
export function findGrids(rules: Rule[]): Grid[] {
  const flat = join(rules.filter(rule => rule.flat));
  const upright = join(rules.filter(rule => !rule.flat));
  if (flat.length + upright.length > MAX_RULES) return [];
  return groups(flat, upright)
    .flatMap(group => toGrid(group.flat, group.upright) ?? [])
    .sort((a, b) => a.ys[0] - b.ys[0]);
}

/** Makes one line of the pieces that lie on it: most programs draw each cell by itself. */
function join(rules: Rule[]): Rule[] {
  const result: Rule[] = [];
  const places = cluster(rules.map(rule => rule.at));
  const at = (rule: Rule) => nearest(places, rule.at);
  for (const rule of rules
    .map(rule => ({...rule, at: places[at(rule)]}))
    .sort((a, b) => a.at - b.at || a.from - b.from)) {
    const last = result.at(-1);
    if (last && last.at === rule.at && rule.from <= last.to + NEAR)
      last.to = Math.max(last.to, rule.to);
    else result.push(rule);
  }
  return result;
}

function cluster(values: number[]): number[] {
  const result: number[] = [];
  for (const value of values.toSorted((a, b) => a - b))
    if (!result.length || value - result.at(-1)! > NEAR) result.push(value);
  return result;
}

function nearest(places: number[], value: number): number {
  let best = 0;
  places.forEach((place, i) => {
    if (Math.abs(place - value) < Math.abs(places[best] - value)) best = i;
  });
  return best;
}

function groups(flat: Rule[], upright: Rule[]) {
  const parent = [...flat, ...upright].map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i])));
  flat.forEach((h, i) =>
    upright.forEach((v, j) => {
      const touch =
        v.at >= h.from - NEAR &&
        v.at <= h.to + NEAR &&
        h.at >= v.from - NEAR &&
        h.at <= v.to + NEAR;
      if (touch) parent[root(i)] = root(flat.length + j);
    }),
  );
  const found = new Map<number, {flat: Rule[]; upright: Rule[]}>();
  [...flat, ...upright].forEach((rule, i) => {
    const key = root(i);
    if (!found.has(key)) found.set(key, {flat: [], upright: []});
    found.get(key)![rule.flat ? 'flat' : 'upright'].push(rule);
  });
  return [...found.values()];
}

function toGrid(flat: Rule[], upright: Rule[]): Grid | undefined {
  if (flat.length < 2 || !upright.length) return undefined;
  // Tables are often open at the sides; the flat lines show how far they reach.
  const xs = cluster([
    ...upright.map(rule => rule.at),
    Math.min(...flat.map(rule => rule.from)),
    Math.max(...flat.map(rule => rule.to)),
  ]);
  const ys = cluster([
    ...flat.map(rule => rule.at),
    Math.min(...upright.map(rule => rule.from)),
    Math.max(...upright.map(rule => rule.to)),
  ]);
  const [columns, rows] = [xs.length - 1, ys.length - 1];
  if (columns < 2 || rows < 1 || columns * rows > 20_000) return undefined;

  const crosses = (lines: Rule[], at: number, middle: number) =>
    lines.some(rule => Math.abs(rule.at - at) <= NEAR && rule.from <= middle && rule.to >= middle);
  const middleX = (column: number) => (xs[column] + xs[column + 1]) / 2;
  const middleY = (row: number) => (ys[row] + ys[row + 1]) / 2;
  const borderRight = (row: number, column: number) =>
    crosses(upright, xs[column + 1], middleY(row));
  const borderBelow = (row: number, column: number) => crosses(flat, ys[row + 1], middleX(column));

  const taken = new Set<number>();
  const cells: Grid['cells'] = [];
  for (let row = 0; row < rows; row++)
    for (let column = 0; column < columns; column++) {
      if (taken.has(row * columns + column)) continue;
      let [w, h] = [1, 1];
      while (
        column + w < columns &&
        !taken.has(row * columns + column + w) &&
        !borderRight(row, column + w - 1)
      )
        w++;
      const open = (below: number) =>
        Array.from({length: w}, (_, i) => column + i).every(
          x => !borderBelow(below, x) && !taken.has((below + 1) * columns + x),
        );
      while (row + h < rows && open(row + h - 1)) h++;
      for (let y = row; y < row + h; y++)
        for (let x = column; x < column + w; x++) taken.add(y * columns + x);
      cells.push({row, column, rows: h, columns: w});
    }
  return {xs, ys, cells};
}
