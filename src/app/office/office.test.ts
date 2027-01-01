import {expect, test} from 'bun:test';
import {strFromU8, unzipSync} from 'fflate';
import * as mupdf from 'mupdf';

import {Engine} from '../pdf/engine';
import {toExcel} from './excel';
import {type Table, readPage, textOf} from './layout';
import {readNumber} from './numbers';
import {paragraphs, toWord} from './word';

/** Pages made of PDF operators. */
function contents(...pages: string[]) {
  const doc = new mupdf.PDFDocument();
  const square = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 20, 20], false);
  square.clear(99);
  const resources = doc.addObject({
    Font: {
      H: doc.addSimpleFont(new mupdf.Font('Helvetica')),
      B: doc.addSimpleFont(new mupdf.Font('Helvetica-Bold')),
    },
    XObject: {I: doc.addImage(new mupdf.Image(square))},
  });
  for (const page of pages) doc.insertPage(-1, doc.addPage([0, 0, 600, 800], 0, resources, page));
  const engine = new Engine(mupdf);
  engine.open(1, doc.saveToBuffer('').asUint8Array().slice(), false);
  return engine.content(pages.map((_, index) => ({source: 1, index, turns: 0, marks: []})));
}
const put = (x: number, y: number, text: string, font = 'H') =>
  `BT /${font} 11 Tf ${x} ${y} Td (${text}) Tj ET\n`;
const box = (x: number, y: number, w: number, h: number) => `${x} ${y} ${w} ${h} re S\n`;

const ROWS = [
  ['Item', 'Qty', 'Price'],
  ['Switch A12', '500', '3.20'],
  ['Socket B7', '1,200', '4.85'],
  ['Plate C3', '80', '11.00'],
];
const XS = [50, 250, 350, 500];
const ruled = (top = 700, rows = ROWS) =>
  rows
    .flatMap((row, r) =>
      row.map(
        (text, c) =>
          box(XS[c], top - r * 20, XS[c + 1] - XS[c], 20) +
          put(XS[c] + 5, top + 6 - r * 20, text, r ? 'H' : 'B'),
      ),
    )
    .join('');
const open = (rows = ROWS) =>
  rows
    .flatMap((row, r) => row.map((text, c) => (text ? put(XS[c], 600 - r * 20, text) : '')))
    .join('');
const tableIn = (page: string) =>
  readPage(contents(page)[0]).blocks.find((block): block is Table => block.kind === 'table')!;
const cellsOf = (table: Table) =>
  table.rows.map(row => row.cells.map(cell => cell.rowsOfText.map(textOf).join('|')));
const partsOf = (data: Uint8Array) =>
  Object.fromEntries(
    Object.entries(unzipSync(data)).map(([path, bytes]) => [path, strFromU8(bytes)]),
  );

test('reads a table drawn with lines', () => {
  const table = tableIn(ruled());
  expect(table.bordered).toBe(true);
  expect(cellsOf(table)).toEqual(ROWS);
});

test('reads a table without lines', () => {
  const table = tableIn(open());
  expect(table.bordered).toBe(false);
  expect(cellsOf(table)).toEqual(ROWS);
});

test('joins text that was broken inside a cell, with and without lines', () => {
  const lines = put(50, 540, 'Plate') + put(50, 528, 'white');
  expect(
    cellsOf(tableIn(box(40, 520, 100, 40) + box(140, 520, 90, 40) + lines + put(150, 535, '7'))),
  ).toEqual([['Plate|white', '7']]);
  const wrapped =
    open() +
    put(250, 520, 'box') +
    put(50, 520, 'Tape') +
    put(350, 520, '1.00') +
    put(250, 508, 'of ten');
  expect(cellsOf(tableIn(wrapped)).at(-1)).toEqual(['Tape', 'box|of ten', '1.00']);
});

test('joins a broken first cell of a table without lines', () => {
  const page =
    open([...ROWS, ['Frame', '4', '1.00'], ['Total', '9', '2.00']]) + put(50, 568, 'grey');
  expect(cellsOf(tableIn(page))[1]).toEqual(['Switch A12|grey', '500', '3.20']);
});

test('colours only the cells that have a colour behind them', () => {
  const table = tableIn(`0 1 1 rg 50 700 450 20 re f 0 g ${ruled()}`);
  expect(table.rows.map(row => row.cells.map(cell => cell.fill))).toEqual([
    ['00ffff', '00ffff', '00ffff'],
    ...Array(3).fill([undefined, undefined, undefined]),
  ]);
});

test('puts text above a table in its columns', () => {
  const page = contents(
    put(50, 740, 'To: someone with a long name') + put(360, 740, 'No.: 7') + ruled(),
  );
  const sheet = partsOf(toExcel(page, {single: false, nameOf: String}))['xl/worksheets/sheet1.xml'];
  expect(sheet).toMatch(/<c r="C1"[^>]*><is><t[^>]*>No\.: 7</);
});

test('finds merged cells', () => {
  const page =
    box(50, 700, 300, 20) +
    box(50, 660, 100, 40) +
    box(150, 680, 200, 20) +
    box(150, 660, 200, 20) +
    put(60, 706, 'title') +
    put(60, 676, 'tall') +
    put(160, 686, 'one') +
    put(160, 666, 'two');
  const [first, second] = tableIn(page).rows;
  expect(first.cells[0]).toMatchObject({columns: 2, rows: 1});
  expect(second.cells[0]).toMatchObject({columns: 1, rows: 2});
});

test('splits rows when only the columns have lines', () => {
  const frame = XS.slice(1)
    .map((x, c) => box(XS[c], 530, x - XS[c], 90))
    .join('');
  expect(cellsOf(tableIn(frame + open()))).toEqual(ROWS);
});

test('does not take prose, a frame or a drawing for a table', () => {
  const line = 'The quick brown fox jumps over the lazy dog and runs away from it all';
  const prose = [0, 1, 2, 3].map(i => put(50, 700 - i * 13, line)).join('');
  const drawing = Array.from({length: 9}, (_, i) => box(60 + i * 9, 300 + i * 9, 80, 80)).join('');
  const page = readPage(contents(box(20, 20, 560, 760) + prose + drawing)[0]);
  expect(page.blocks.map(block => block.kind)).toEqual(['text']);
});

test('reads columns of prose one after the other', () => {
  const words = ['left one goes on for a good while', 'left two goes on for a good while'];
  const page = [0, 1, 2, 3]
    .map(i => put(50, 700 - i * 13, words[i % 2]) + put(320, 700 - i * 13, `right ${words[i % 2]}`))
    .join('');
  const {blocks} = readPage(contents(page)[0]);
  expect(blocks.map(block => block.kind)).toEqual(['text', 'text']);
});

test('makes paragraphs of broken lines, and keeps lines that were meant', () => {
  const line = 'The quick brown fox jumps over the lazy dog and runs away from it';
  const page =
    put(50, 700, line) + put(50, 687, line) + put(50, 674, 'all.') + put(50, 661, 'Next one.');
  const [block] = readPage(contents(page)[0]).blocks;
  if (block.kind !== 'text') throw new Error(block.kind);
  const found = paragraphs(block.rows, {left: 50, right: 550});
  expect(found.map(rows => rows.length)).toEqual([3, 1]);
});

test('reads numbers only when nothing is lost', () => {
  const read = (text: string) => {
    const number = readNumber(text);
    return number && [number.value, number.format];
  };
  expect(read('1,200')).toEqual([1200, '#,##0']);
  expect(read('11.00')).toEqual([11, '0.00']);
  expect(read('$1,234.50')).toEqual([1234.5, '"$"#,##0.00']);
  expect(read('-5')).toEqual([-5, '0']);
  expect(read('(1,000.00)')).toEqual([-1000, '#,##0.00;(#,##0.00)']);
  expect(read('12.5%')).toEqual([0.125, '0.0%']);
  expect(read('6901234567890')).toEqual([6901234567890, '0']);
  for (const text of [
    '00123',
    '1.234,56',
    '12,34',
    '2027-01-01',
    'A12',
    '1234567890123456',
    '+86',
    '',
  ])
    expect(read(text)).toBeUndefined();
});

test('writes a sheet for each page, or joins a table that goes on', () => {
  const pages = contents(ruled(), ruled(700, [ROWS[0], ['Frame D4', '7', '9.10']]));
  const nameOf = (n: number) => `P${n}`;
  const apart = partsOf(toExcel(pages, {single: false, nameOf}));
  expect(apart['xl/workbook.xml']).toContain('name="P2"');
  expect(apart['xl/worksheets/sheet1.xml']).toContain('<v>1200</v>');
  const sheet = partsOf(toExcel(pages, {single: true, nameOf}))['xl/worksheets/sheet1.xml'];
  expect(sheet.match(/<row /g)).toHaveLength(5);
  expect(sheet.match(/>Item</g)).toHaveLength(1);
});

test('keeps pictures in their cells', () => {
  const page = ruled() + 'q 15 0 0 15 360 682 cm /I Do Q\n';
  const pages = contents(page);
  const excel = partsOf(toExcel(pages, {single: false, nameOf: String}));
  expect(excel['xl/drawings/drawing1.xml']).toContain('<xdr:col>2</xdr:col>');
  expect(excel['xl/media/image1.png']).toBeDefined();
  const word = partsOf(toWord(pages));
  expect(word['word/media/image1.png']).toBeDefined();
  expect(word['word/document.xml']).toMatch(/<w:tc>(?:(?!<\/w:tc>).)*<w:drawing>/);
});

test('escapes text in both', () => {
  const pages = contents(put(50, 700, 'a < b & "c"') + ruled(600));
  expect(partsOf(toWord(pages))['word/document.xml']).toContain('a &lt; b &amp; &quot;c&quot;');
  const excel = partsOf(toExcel(pages, {single: false, nameOf: () => 'A&B'}));
  expect(excel['xl/workbook.xml']).toContain('name="A&amp;B"');
});
