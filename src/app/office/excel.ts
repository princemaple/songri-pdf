import type {PageContent, Picture, RunStyle} from '../pdf/content';
import {type Cell, type Page, type Row, type Table, isCjk, readPage, textOf} from './layout';
import {readNumber} from './numbers';
import {EMU, Links, XML, escape, pack} from './package';

const S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006';
/** About how many points one unit of column width is. */
const POINTS_PER_UNIT = 5.25;

interface Entry {
  column: number;
  columns: number;
  rows: number;
  text: string;
  style?: RunStyle;
  fill?: string;
  bordered: boolean;
  pictures: Picture[];
}
interface SheetRow {
  height?: number;
  entries: Entry[];
}
interface Sheet {
  name: string;
  rows: SheetRow[];
  widths: number[];
}

export interface ExcelOptions {
  /** Puts all pages on one sheet, and joins tables that go on over the page. */
  single: boolean;
  nameOf(page: number): string;
}

export function toExcel(contents: PageContent[], options: ExcelOptions): Uint8Array {
  const pages = contents.map(readPage);
  const sheets = options.single
    ? [toSheet(options.nameOf(0), pages)]
    : pages.map((page, index) => toSheet(options.nameOf(index + 1), [page]));
  return write(sheets);
}

function toSheet(name: string, pages: Page[]): Sheet {
  const sheet: Sheet = {name, rows: [], widths: []};
  let table: Table | undefined;
  for (const page of pages) {
    const places = placesOf(page);
    page.blocks.forEach((block, index) => {
      if (block.kind === 'table') {
        const goesOn = !index && table && table.columns.length === block.columns.length;
        const repeated = goesOn && sameRow(table!.rows[0], block.rows[0]);
        if (!goesOn && sheet.rows.length) sheet.rows.push({entries: []});
        addTable(sheet, block, repeated ? 1 : 0);
        table = goesOn ? table : block;
        return;
      }
      if (table && sheet.rows.length) sheet.rows.push({entries: []});
      table = undefined;
      if (block.kind === 'image')
        sheet.rows.push({
          height: block.picture.height,
          entries: [{...entry(0, []), pictures: [block.picture]}],
        });
      else
        for (const row of block.rows)
          sheet.rows.push({
            entries: addRow(row, places),
          });
    });
  }
  return sheet;
}

/** The columns of the widest table, which the text around it is put into. */
function placesOf(page: Page): number[] {
  const tables = page.blocks.filter(block => block.kind === 'table');
  return tables.reduce<number[]>(
    (most, {columns}) => (columns.length > most.length ? columns : most),
    [],
  );
}

function addRow(row: Row, places: number[]): Entry[] {
  let next = 0;
  return row.pieces.map((piece, index) => {
    const place = places.slice(0, -1).findLastIndex(x => x <= piece.x0 + 3);
    // Text on its own goes in the first column, where there is room for it.
    const column = row.pieces.length > 1 ? Math.max(next, index && place) : 0;
    next = column + 1;
    return entry(column, [{...row, pieces: [piece]}]);
  });
}

const sameRow = (a: Table['rows'][0], b: Table['rows'][0]) =>
  a.cells.map(textIn).join('\t') === b.cells.map(textIn).join('\t');

const textIn = (cell: Cell) => joinLines(cell.rowsOfText);

function entry(column: number, rows: Row[]): Entry {
  const spans = rows.flatMap(row => row.pieces.flatMap(piece => piece.spans));
  return {
    column,
    columns: 1,
    rows: 1,
    text: joinLines(rows),
    style: spans[0]?.style,
    bordered: false,
    pictures: [],
  };
}

/** A number or a word broken over lines keeps its line break: one can see it, and nothing is made up. */
const joinLines = (rows: Row[]) => rows.map(textOf).join('\n');

function addTable(sheet: Sheet, table: Table, skip: number) {
  table.columns.slice(1).forEach((x, i) => {
    sheet.widths[i] = Math.max(sheet.widths[i] ?? 0, x - table.columns[i]);
  });
  // A header that is left out must not be the start of a cell reaching below it.
  const from = skip && table.rows[0].cells.some(cell => cell.rows > 1) ? 0 : skip;
  for (const row of table.rows.slice(from))
    sheet.rows.push({
      height: row.height,
      entries: row.cells.map(cell => ({
        ...entry(cell.column, cell.rowsOfText),
        columns: cell.columns,
        rows: cell.rows,
        fill: cell.fill,
        bordered: table.bordered,
        pictures: cell.pictures,
      })),
    });
}

/** Cell looks, each written once. */
class Styles {
  private readonly fonts = new Index();
  private readonly fills = new Index();
  private readonly formats = new Index();
  private readonly looks = new Index();

  constructor() {
    this.fonts.of(this.font());
    // Excel keeps the first two fills for itself.
    this.fills.of('<patternFill patternType="none"/>');
    this.fills.of('<patternFill patternType="gray125"/>');
    this.looks.of('<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>');
  }

  of(cell: Entry, format: string | undefined): number {
    const font = this.fonts.of(this.font(cell.style));
    const fill = cell.fill
      ? this.fills.of(
          `<patternFill patternType="solid"><fgColor rgb="FF${cell.fill}"/><bgColor indexed="64"/></patternFill>`,
        )
      : 0;
    const number = format ? 164 + this.formats.of(format) : 0;
    const wrap = cell.bordered || cell.text.includes('\n') ? ' wrapText="1"' : '';
    const align = `<alignment vertical="center"${wrap}/>`;
    return this.looks.of(
      `<xf numFmtId="${number}" fontId="${font}" fillId="${fill}" borderId="${cell.bordered ? 1 : 0}" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">${align}</xf>`,
    );
  }

  private font(style?: RunStyle): string {
    const color =
      style && style.color !== '#000000' ? `<color rgb="FF${style.color.slice(1)}"/>` : '';
    const size = style ? Math.round(style.size * 2) / 2 : 11;
    return `${style?.bold ? '<b/>' : ''}${style?.italic ? '<i/>' : ''}<sz val="${size}"/>${color}<name val="Arial"/>`;
  }

  toString(): string {
    const side = (name: string) => `<${name} style="thin"><color rgb="FF808080"/></${name}>`;
    const formats = this.formats.all.map(
      (format, i) => `<numFmt numFmtId="${164 + i}" formatCode="${escape(format)}"/>`,
    );
    const list = (name: string, item: string, all: string[]) =>
      `<${name} count="${all.length}">${all.map(one => (item ? `<${item}>${one}</${item}>` : one)).join('')}</${name}>`;
    return `${XML}<styleSheet xmlns="${S}">${formats.length ? list('numFmts', '', formats) : ''}${list('fonts', 'font', this.fonts.all)}${list('fills', 'fill', this.fills.all)}<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border>${['left', 'right', 'top', 'bottom'].map(side).join('')}<diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>${list('cellXfs', '', this.looks.all)}<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  }
}

class Index {
  readonly all: string[] = [];
  private readonly places = new Map<string, number>();

  of(value: string): number {
    let place = this.places.get(value);
    if (place === undefined) {
      place = this.all.push(value) - 1;
      this.places.set(value, place);
    }
    return place;
  }
}

function write(sheets: Sheet[]): Uint8Array {
  const styles = new Styles();
  const links = new Links();
  const types: Record<string, string> = {
    'xl/workbook.xml': 'spreadsheetml.sheet.main',
    'xl/styles.xml': 'spreadsheetml.styles',
  };
  const files: Record<string, string | Uint8Array> = {};
  let pictures = 0;
  const list = sheets.map((sheet, index) => {
    const number = index + 1;
    const path = `xl/worksheets/sheet${number}.xml`;
    const placed = sheet.rows.flatMap((row, r) =>
      row.entries.flatMap(cell =>
        cell.pictures.map((picture, i) => ({picture, row: r, column: cell.column, shift: i * 4})),
      ),
    );
    types[path] = 'spreadsheetml.worksheet';
    files[path] = sheetXml(sheet, styles, placed.length > 0);
    if (placed.length) {
      const drawing = `xl/drawings/drawing${number}.xml`;
      const sheetLinks = new Links();
      sheetLinks.add('drawing', `../drawings/drawing${number}.xml`);
      files[`xl/worksheets/_rels/sheet${number}.xml.rels`] = `${sheetLinks}`;
      const images = new Links();
      const anchors = placed.map(({picture, row, column, shift}) => {
        const name = `image${++pictures}.png`;
        files[`xl/media/${name}`] = picture.data;
        const id = images.add('image', `../media/${name}`);
        const [cx, cy] = [picture.width, picture.height].map(side => Math.round(side * EMU));
        const offset = (2 + shift) * EMU;
        return `<xdr:oneCellAnchor><xdr:from><xdr:col>${column}</xdr:col><xdr:colOff>${offset}</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>${offset}</xdr:rowOff></xdr:from><xdr:ext cx="${cx}" cy="${cy}"/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${pictures + 1}" name="${name}"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="${id}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:oneCellAnchor>`;
      });
      types[drawing] = 'drawing';
      files[drawing] =
        `${XML}<xdr:wsDr xmlns:xdr="${DRAWING}/spreadsheetDrawing" xmlns:a="${DRAWING}/main" xmlns:r="${R}">${anchors.join('')}</xdr:wsDr>`;
      files[`xl/drawings/_rels/drawing${number}.xml.rels`] = `${images}`;
    }
    const id = links.add('worksheet', `worksheets/sheet${number}.xml`);
    return `<sheet name="${escape(sheet.name)}" sheetId="${number}" r:id="${id}"/>`;
  });
  links.add('styles', 'styles.xml');
  files['xl/workbook.xml'] =
    `${XML}<workbook xmlns="${S}" xmlns:r="${R}"><sheets>${list.join('')}</sheets></workbook>`;
  files['xl/_rels/workbook.xml.rels'] = `${links}`;
  files['xl/styles.xml'] = `${styles}`;
  return pack('xl/workbook.xml', types, files);
}

function sheetXml({rows, widths}: Sheet, styles: Styles, drawing: boolean): string {
  const merges: string[] = [];
  // Every part of a merged cell needs its border.
  const below = new Map<number, Map<number, number>>();
  const body = rows.map(({height, entries}, r) => {
    const cells = new Map<number, string>();
    for (const [column, style] of below.get(r) ?? [])
      cells.set(column, `<c r="${letters(column)}${r + 1}" s="${style}"/>`);
    for (const cell of entries) {
      const number = readNumber(cell.text);
      const style = styles.of(cell, number?.format);
      const at = `${letters(cell.column)}${r + 1}`;
      if (number) cells.set(cell.column, `<c r="${at}" s="${style}"><v>${number.value}</v></c>`);
      else if (cell.text)
        cells.set(
          cell.column,
          `<c r="${at}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escape(cell.text)}</t></is></c>`,
        );
      else cells.set(cell.column, `<c r="${at}" s="${style}"/>`);
      if (cell.columns > 1 || cell.rows > 1)
        merges.push(`${at}:${letters(cell.column + cell.columns - 1)}${r + cell.rows}`);
      for (let down = 1; down < cell.rows; down++)
        for (let column = cell.column; column < cell.column + cell.columns; column++) {
          if (!below.has(r + down)) below.set(r + down, new Map());
          below.get(r + down)!.set(column, style);
        }
      for (let column = 1; column < cell.columns; column++)
        cells.set(
          cell.column + column,
          `<c r="${letters(cell.column + column)}${r + 1}" s="${style}"/>`,
        );
    }
    const size = height
      ? ` ht="${Math.min(409, Math.max(15, height)).toFixed(1)}" customHeight="1"`
      : '';
    const sorted = [...cells].sort(([a], [b]) => a - b).map(([, cell]) => cell);
    return `<row r="${r + 1}"${size}>${sorted.join('')}</row>`;
  });
  const columns = (widths.length ? widths : widthsOf(rows)).map(
    (width, i) =>
      `<col min="${i + 1}" max="${i + 1}" width="${Math.min(100, Math.max(6, width / POINTS_PER_UNIT + 1)).toFixed(1)}" customWidth="1"/>`,
  );
  const merged = merges.length
    ? `<mergeCells count="${merges.length}">${merges.map(range => `<mergeCell ref="${range}"/>`).join('')}</mergeCells>`
    : '';
  return `${XML}<worksheet xmlns="${S}" xmlns:r="${R}"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>${columns.length ? `<cols>${columns.join('')}</cols>` : ''}<sheetData>${body.join('')}</sheetData>${merged}<pageSetup paperSize="9" fitToWidth="1" fitToHeight="0"/>${drawing ? '<drawing r:id="rId1"/>' : ''}</worksheet>`;
}

/** For a page without tables. */
function widthsOf(rows: SheetRow[]): number[] {
  const widths: number[] = [];
  for (const {entries} of rows)
    for (const {column, text} of entries) {
      const units = [...text].reduce((sum, char) => sum + (isCjk(char) ? 2 : 1), 0);
      widths[column] = Math.max(widths[column] ?? 0, units * POINTS_PER_UNIT);
    }
  return Array.from(widths, width => width ?? 0);
}

function letters(column: number): string {
  const rest = Math.floor(column / 26);
  return (rest ? letters(rest - 1) : '') + String.fromCharCode(65 + (column % 26));
}
