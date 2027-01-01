import type {PageContent, Picture, RunStyle} from '../pdf/content';
import {findGrids} from './grid';

/** Text in one style. */
export interface Span {
  text: string;
  style: RunStyle;
}
/** Text without a wide gap in it. */
export interface Piece {
  x0: number;
  x1: number;
  spans: Span[];
}
/** What stands on one line. */
export interface Row {
  top: number;
  bottom: number;
  baseline: number;
  size: number;
  pieces: Piece[];
}
export interface Cell {
  column: number;
  columns: number;
  rows: number;
  rowsOfText: Row[];
  pictures: Picture[];
  fill?: string;
}
export interface Table {
  kind: 'table';
  top: number;
  bottom: number;
  bordered: boolean;
  /** The x of every column border, from the left of the first to the right of the last. */
  columns: number[];
  rows: {height: number; cells: Cell[]}[];
}
export interface Text {
  kind: 'text';
  top: number;
  bottom: number;
  rows: Row[];
}
export interface Image {
  kind: 'image';
  top: number;
  bottom: number;
  picture: Picture;
}
export type Block = Table | Text | Image;
export interface Page {
  width: number;
  height: number;
  blocks: Block[];
}

interface Glyph {
  char: string;
  x0: number;
  x1: number;
  top: number;
  bottom: number;
  baseline: number;
  style: RunStyle;
}

const CJK = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/;
export const isCjk = (char: string | undefined) => !!char && CJK.test(char);
export const textOf = (row: Row) =>
  row.pieces.map(piece => piece.spans.map(span => span.text).join('')).join('  ');

/** Works out which text makes tables, and puts everything in reading order. */
export function readPage(content: PageContent): Page {
  let glyphs = glyphsOf(content);
  const {width, height} = content;
  // A picture over the whole page is a scan or a background; the text is what counts then.
  let pictures = content.pictures.filter(
    picture => !glyphs.length || picture.width * picture.height < 0.8 * width * height,
  );

  const tables: Table[] = [];
  for (const grid of findGrids(content.rules)) {
    const inside = (x: number, y: number) =>
      x > grid.xs[0] && x < grid.xs.at(-1)! && y > grid.ys[0] && y < grid.ys.at(-1)!;
    const own = glyphs.filter(glyph => inside(...centre(glyph)));
    const ownPictures = pictures.filter(({x, y, width, height}) =>
      inside(x + width / 2, y + height / 2),
    );
    const table: Table = {
      kind: 'table',
      top: grid.ys[0],
      bottom: grid.ys.at(-1)!,
      bordered: true,
      columns: grid.xs,
      rows: grid.ys.slice(1).map((y, row) => ({height: y - grid.ys[row], cells: []})),
    };
    for (const {row, column, rows, columns} of grid.cells) {
      const [x0, x1] = [grid.xs[column], grid.xs[column + columns]];
      const [y0, y1] = [grid.ys[row], grid.ys[row + rows]];
      const within = (x: number, y: number) => x > x0 && x <= x1 && y > y0 && y <= y1;
      const [middleX, middleY] = [(x0 + x1) / 2, (y0 + y1) / 2];
      const fill = content.fills.findLast(
        ({x, y, width, height}) =>
          x <= middleX && x + width >= middleX && y <= middleY && y + height >= middleY,
      );
      table.rows[row].cells.push({
        column,
        columns,
        rows,
        rowsOfText: toRows(own.filter(glyph => within(...centre(glyph)))),
        pictures: ownPictures.filter(({x, y, width, height}) =>
          within(x + width / 2, y + height / 2),
        ),
        fill: fill && fill.color !== 'ffffff' ? fill.color : undefined,
      });
    }
    const filled = table.rows.flatMap(row => row.cells).filter(cell => cell.rowsOfText.length);
    // Otherwise it is a drawing, a chart or an empty frame.
    if (filled.length < 2) continue;
    splitRows(table);
    tables.push(table);
    glyphs = glyphs.filter(glyph => !own.includes(glyph));
    pictures = pictures.filter(picture => !ownPictures.includes(picture));
  }

  const images = pictures.map((picture): Image => ({
    kind: 'image',
    top: picture.y,
    bottom: picture.y + picture.height,
    picture,
  }));
  const turned = content.turned.map(({text, x, y, style}): Row => ({
    top: y,
    bottom: y + style.size,
    baseline: y + style.size,
    size: style.size,
    pieces: [{x0: x, x1: x + text.length * style.size * 0.5, spans: [{text, style}]}],
  }));

  const fixed: Block[] = [...tables, ...images];
  const loose = [...toRows(glyphs), ...turned].map((row): Text => ({
    kind: 'text',
    top: row.top,
    bottom: row.bottom,
    rows: [row],
  }));
  const blocks: Block[] = [];
  let rows: Row[] = [];
  const flush = () => {
    blocks.push(...readRows(rows));
    rows = [];
  };
  for (const block of [...fixed, ...loose].sort((a, b) => a.top - b.top)) {
    if (block.kind === 'text') rows.push(...block.rows);
    else {
      flush();
      blocks.push(block);
    }
  }
  flush();
  return {width, height, blocks};
}

function glyphsOf({runs}: PageContent): Glyph[] {
  return runs.flatMap(({chars, left, right, top, bottom, baseline, style}) =>
    chars.map((char, i) => ({char, x0: left[i], x1: right[i], top, bottom, baseline, style})),
  );
}

const centre = ({x0, x1, top, bottom}: Glyph): [number, number] => [
  (x0 + x1) / 2,
  (top + bottom) / 2,
];

export function toRows(glyphs: Glyph[]): Row[] {
  const lines: Glyph[][] = [];
  for (const glyph of glyphs.toSorted((a, b) => a.baseline - b.baseline)) {
    const line = lines.at(-1);
    const size = Math.min(glyph.style.size, line?.[0].style.size ?? 0);
    if (line && glyph.baseline - line[0].baseline < size * 0.4) line.push(glyph);
    else lines.push([glyph]);
  }
  return lines.flatMap(line => {
    const pieces = toPieces(line.sort((a, b) => a.x0 - b.x0));
    if (!pieces.length) return [];
    const inked = line.filter(({char}) => char.trim());
    return [
      {
        top: Math.min(...inked.map(({top}) => top)),
        bottom: Math.max(...inked.map(({bottom}) => bottom)),
        baseline: inked[0].baseline,
        size: Math.max(...inked.map(({style}) => style.size)),
        pieces,
      },
    ];
  });
}

function toPieces(line: Glyph[]): Piece[] {
  const pieces: Piece[] = [];
  let last: Glyph | undefined;
  let spaced = false;
  for (const glyph of line) {
    if (!glyph.char.trim()) {
      spaced = true;
      continue;
    }
    const gap = last ? glyph.x0 - last.x1 : Infinity;
    const {size} = glyph.style;
    const wide = gap > size * 1.2;
    if (wide) pieces.push({x0: glyph.x0, x1: glyph.x1, spans: []});
    const piece = pieces.at(-1)!;
    const both = isCjk(last?.char) && isCjk(glyph.char);
    const space =
      !wide && ((spaced && gap > size * 0.1) || (gap > size * 0.25 && !both)) ? ' ' : '';
    const span = piece.spans.at(-1);
    if (span && sameStyle(span.style, glyph.style)) span.text += space + glyph.char;
    else {
      if (span) span.text += space;
      piece.spans.push({text: glyph.char, style: glyph.style});
    }
    piece.x1 = Math.max(piece.x1, glyph.x1);
    last = glyph;
    spaced = false;
  }
  return pieces;
}

const sameStyle = (a: RunStyle, b: RunStyle) =>
  a.font === b.font &&
  a.bold === b.bold &&
  a.italic === b.italic &&
  a.color === b.color &&
  Math.abs(a.size - b.size) < 0.3;

/** Many invoices only have lines between the columns. Then the lines of text make the rows. */
function splitRows(table: Table) {
  table.rows = table.rows.flatMap(row => {
    const {cells, height} = row;
    const counts = cells.map(cell => cell.rowsOfText.length);
    const most = Math.max(0, ...counts);
    const full = counts.filter(count => count === most).length;
    const plain = cells.every(cell => cell.rows === 1 && !cell.pictures.length);
    if (most < 2 || full < 3 || !plain) return [row];
    const model = cells[counts.indexOf(most)].rowsOfText;
    const near = (a: Row, b: Row) => Math.abs(a.baseline - b.baseline) < b.size * 0.4;
    if (!cells.every(cell => cell.rowsOfText.every(text => model.some(row => near(text, row)))))
      return [row];
    return model.map(line => ({
      height: height / model.length,
      cells: cells.map(cell => ({
        ...cell,
        rowsOfText: cell.rowsOfText.filter(text => near(text, line)),
      })),
    }));
  });
}

const gapAfter = (row: Row, next: Row) => next.top - row.bottom;

/** Finds the tables that have no lines: rows whose text stands in columns. */
function readRows(rows: Row[]): Block[] {
  const blocks: Block[] = [];
  let text: Row[] = [];
  const flush = () => {
    if (text.length)
      blocks.push({kind: 'text', top: text[0].top, bottom: text.at(-1)!.bottom, rows: text});
    text = [];
  };
  for (let i = 0; i < rows.length;) {
    let end = i;
    if (rows[i].pieces.length > 1) {
      end = i + 1;
      while (end < rows.length && gapAfter(rows[end - 1], rows[end]) < rows[end].size * 2.2) end++;
      // Single pieces at the end are text below the table, unless they go on in a later column.
      const goesOn = (row: Row, above: Row) =>
        row.baseline - above.baseline < row.size * 1.4 &&
        row.pieces[0].x0 > rows[i].pieces[0].x0 + row.size;
      while (rows[end - 1].pieces.length < 2 && !goesOn(rows[end - 1], rows[end - 2])) end--;
    }
    const found = end > i ? columnsOf(rows.slice(i, end)) : undefined;
    if (found) {
      flush();
      blocks.push(...found);
      i = end;
    } else text.push(rows[i++]);
  }
  flush();
  return blocks;
}

function columnsOf(rows: Row[]): Block[] | undefined {
  const several = rows.filter(row => row.pieces.length > 1);
  if (several.length < 2 || several.length < rows.length / 2) return undefined;
  if (several.length < 3 && several.some(row => row.pieces.length < 3)) return undefined;

  const pieces = several.flatMap(row => row.pieces);
  const from = Math.floor(Math.min(...pieces.map(({x0}) => x0)));
  const to = Math.ceil(Math.max(...pieces.map(({x1}) => x1)));
  const cover = new Uint16Array(to - from + 1);
  for (const {x0, x1} of pieces)
    for (let x = Math.floor(x0) - from; x < Math.ceil(x1) - from; x++) cover[x]++;
  // A title over several columns may cross a gap between them.
  const allowed = Math.floor(several.length * 0.12);
  const columns: {x0: number; x1: number}[] = [];
  let gap = Infinity;
  for (let x = 0; x < cover.length; x++) {
    if (cover[x] <= allowed) {
      gap++;
      continue;
    }
    if (gap >= 3) columns.push({x0: from + x, x1: from + x + 1});
    else columns.at(-1)!.x1 = from + x + 1;
    gap = 0;
  }
  if (columns.length < 2) return undefined;

  const prose = several.filter(
    row => row.pieces.length === 2 && row.pieces.every(piece => lengthOf(piece) > 25),
  );
  if (columns.length === 2 && prose.length > several.length * 0.6) return sideBySide(rows, columns);

  const borders = [
    columns[0].x0 - 2,
    ...columns.slice(1).map(({x0}, i) => (columns[i].x1 + x0) / 2),
    columns.at(-1)!.x1 + 2,
  ];
  const overlap = (piece: Piece, column: number) =>
    Math.min(piece.x1, columns[column].x1) - Math.max(piece.x0, columns[column].x0);
  const table: Table = {
    kind: 'table',
    top: rows[0].top,
    bottom: rows.at(-1)!.bottom,
    bordered: false,
    columns: borders,
    rows: [],
  };
  let filled = 0;
  const pitches = rows.slice(1).map((row, i) => row.baseline - rows[i].baseline);
  const usual = pitches.toSorted((a, b) => a - b)[Math.floor(pitches.length / 2)];
  rows.forEach((row, index) => {
    const cells: Cell[] = [];
    for (const piece of row.pieces) {
      const hit = columns.map((_, column) => column).filter(column => overlap(piece, column) > 2);
      const middle = (piece.x0 + piece.x1) / 2;
      let first =
        hit[0] ??
        Math.max(
          0,
          borders.findLastIndex(border => border < middle),
        );
      first = Math.min(first, columns.length - 1);
      const line: Row = {...row, pieces: [piece]};
      const last = cells.at(-1);
      if (last && first < last.column + last.columns) {
        // Two pieces in one column, or after a piece that reaches into this one.
        last.rowsOfText[0].pieces.push(piece);
        last.columns = Math.max(last.columns, (hit.at(-1) ?? first) - last.column + 1);
        continue;
      }
      const columnCount = (hit.at(-1) ?? first) - first + 1;
      cells.push({column: first, columns: columnCount, rows: 1, rowsOfText: [line], pictures: []});
    }
    filled += cells.length;
    const previous = table.rows.at(-1);
    const wrapped =
      previous &&
      // Text in the first column starts a row, unless it stands much closer than rows do.
      (cells[0].column > 0 || (cells.length === 1 && pitches[index - 1] < usual * 0.8)) &&
      cells.length < columns.length / 2 &&
      pitches[index - 1] < row.size * 1.4 &&
      cells.every(cell =>
        previous.cells.some(
          above => above.column === cell.column && above.columns === cell.columns,
        ),
      );
    if (wrapped) {
      for (const cell of cells)
        previous.cells
          .find(above => above.column === cell.column)!
          .rowsOfText.push(...cell.rowsOfText);
      previous.height += row.bottom - rows[index - 1].bottom;
    } else {
      const next = rows[index + 1];
      table.rows.push({height: (next ? next.top : row.bottom) - row.top, cells});
    }
  });
  if (filled < rows.length * columns.length * 0.4) return undefined;
  for (const row of table.rows) fillGaps(row.cells, columns.length);
  return [table];
}

function fillGaps(cells: Cell[], columns: number) {
  for (let column = 0; column < columns; column++)
    if (!cells.some(cell => column >= cell.column && column < cell.column + cell.columns))
      cells.push({column, columns: 1, rows: 1, rowsOfText: [], pictures: []});
  cells.sort((a, b) => a.column - b.column);
}

const lengthOf = (piece: Piece) => piece.spans.reduce((sum, span) => sum + span.text.length, 0);

/** Running text in two columns, as in a newspaper: first the left one, then the right one. */
function sideBySide(rows: Row[], columns: {x0: number; x1: number}[]): Block[] {
  const middle = (columns[0].x1 + columns[1].x0) / 2;
  return [0, 1].map((side): Text => {
    const own = rows.flatMap(row => {
      const pieces = row.pieces.filter(({x0, x1}) => Number((x0 + x1) / 2 > middle) === side);
      return pieces.length ? [{...row, pieces}] : [];
    });
    return {kind: 'text', top: rows[0].top, bottom: rows.at(-1)!.bottom, rows: own};
  });
}
