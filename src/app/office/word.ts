import type {PageContent, Picture} from '../pdf/content';
import {fontsOf} from './fonts';
import {
  type Cell,
  type Page,
  type Piece,
  type Row,
  type Span,
  type Table,
  isCjk,
  readPage,
  textOf,
} from './layout';
import {EMU, Links, XML, escape, pack} from './package';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006';
/** Word measures in twentieths of a point. */
const twips = (points: number) => Math.round(points * 20);

interface Area {
  left: number;
  right: number;
}

export function toWord(contents: PageContent[]): Uint8Array {
  const writer = new Writer();
  const body = writer.pages(contents.map(readPage));
  return pack(
    'word/document.xml',
    {
      'word/document.xml': 'wordprocessingml.document.main',
      'word/styles.xml': 'wordprocessingml.styles',
    },
    {
      'word/document.xml': `${XML}<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:wp="${DRAWING}/wordprocessingDrawing" xmlns:a="${DRAWING}/main" xmlns:pic="${DRAWING}/picture"><w:body>${body}</w:body></w:document>`,
      'word/styles.xml': STYLES,
      'word/_rels/document.xml.rels': `${writer.links}`,
      ...writer.media,
    },
  );
}

class Writer {
  readonly links = new Links();
  readonly media: Record<string, Uint8Array> = {};
  private pictures = 0;

  constructor() {
    this.links.add('styles', 'styles.xml');
  }

  pages(pages: Page[]): string {
    let body = '';
    pages.forEach((page, index) => {
      const area = areaOf(page);
      const next = pages[index + 1];
      const section = sectionOf(page, area);
      const sameNext = next && section === sectionOf(next, areaOf(next));
      body += this.page(page, area);
      if (!next) body += section;
      else if (sameNext) body += small('', '<w:r><w:br w:type="page"/></w:r>');
      else body += small(section, '');
    });
    return body;
  }

  private page(page: Page, area: Area): string {
    let body = '';
    let bottom = Math.min(...page.blocks.map(block => block.top));
    page.blocks.forEach((block, index) => {
      const gap = Math.max(0, block.top - bottom);
      if (block.kind === 'table') {
        // Word joins tables that follow each other, and has no space above a table.
        if (page.blocks[index - 1]?.kind === 'table' || gap > 3) body += spacer(gap);
        body += this.table(block, area);
      } else if (block.kind === 'image') {
        const indent = Math.max(0, block.picture.x - area.left);
        const room = area.right - area.left - indent;
        body += paragraph(
          `<w:spacing w:before="${twips(Math.min(gap, 200))}"/><w:ind w:left="${twips(indent)}"/>`,
          this.picture(block.picture, room),
        );
      } else body += this.text(block.rows, area, gap);
      bottom = block.bottom;
    });
    return body;
  }

  private text(rows: Row[], area: Area, gap: number): string {
    return paragraphs(rows, area)
      .map((lines, index, all) => {
        const before = index ? lines[0].top - all[index - 1].at(-1)!.bottom : gap;
        return writeParagraph(lines, area, before);
      })
      .join('');
  }

  private table(table: Table, area: Area): string {
    const {columns, rows, bordered} = table;
    const widths = columns.slice(1).map((x, i) => twips(x - columns[i]));
    const line = (side: string) =>
      `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="808080"/>`;
    const borders = bordered
      ? `<w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(line).join('')}</w:tblBorders>`
      : '';
    // Cells that reach down have to be named again in every row below.
    const covered = new Map<number, {cell: Cell; left: number}>();
    const body = rows.map(row => {
      const cells: {cell: Cell; merge: string; first: boolean}[] = [];
      for (const [column, above] of covered) {
        cells.push({cell: above.cell, merge: '<w:vMerge/>', first: false});
        if (!--above.left) covered.delete(column);
      }
      for (const cell of row.cells) {
        const tall = cell.rows > 1;
        if (tall) covered.set(cell.column, {cell, left: cell.rows - 1});
        cells.push({cell, merge: tall ? '<w:vMerge w:val="restart"/>' : '', first: true});
      }
      cells.sort((a, b) => a.cell.column - b.cell.column);
      const written = cells.map(({cell, merge, first}) => {
        const end = cell.column + cell.columns;
        const width = widths.slice(cell.column, end).reduce((a, b) => a + b, 0);
        const span = cell.columns > 1 ? `<w:gridSpan w:val="${cell.columns}"/>` : '';
        const fill = cell.fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${cell.fill}"/>` : '';
        const inner = {left: columns[cell.column], right: columns[end]};
        const content = first ? this.cell(cell, inner) : paragraph('', '');
        return `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${span}${merge}${fill}<w:vAlign w:val="center"/></w:tcPr>${content}</w:tc>`;
      });
      return `<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="${twips(row.height)}" w:hRule="atLeast"/></w:trPr>${written.join('')}</w:tr>`;
    });
    const indent = twips(columns[0] - area.left);
    const margins = ['left', 'right'].map(side => `<w:${side} w:w="40" w:type="dxa"/>`).join('');
    return `<w:tbl><w:tblPr><w:tblW w:w="${widths.reduce((a, b) => a + b, 0)}" w:type="dxa"/><w:tblInd w:w="${indent}" w:type="dxa"/>${borders}<w:tblLayout w:type="fixed"/><w:tblCellMar>${margins}</w:tblCellMar></w:tblPr><w:tblGrid>${widths.map(width => `<w:gridCol w:w="${width}"/>`).join('')}</w:tblGrid>${body.join('')}</w:tbl>`;
  }

  private cell(cell: Cell, area: Area): string {
    const inner = {left: area.left + 2, right: area.right - 2};
    const pictures = cell.pictures.map(picture =>
      paragraph('<w:jc w:val="center"/>', this.picture(picture, inner.right - inner.left)),
    );
    const text = paragraphs(cell.rowsOfText, inner, inner.right).map(lines =>
      writeParagraph(lines, inner, 0),
    );
    // A cell without a paragraph is an error.
    return [...pictures, ...text].join('') || paragraph('', '');
  }

  private picture({data, width, height}: Picture, room: number): string {
    const id = ++this.pictures;
    const name = `image${id}.png`;
    this.media[`word/media/${name}`] = data;
    const link = this.links.add('image', `media/${name}`);
    const scale = Math.min(1, room / width);
    const [cx, cy] = [width, height].map(side => Math.max(1, Math.round(side * scale * EMU)));
    return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="${name}"/><a:graphic><a:graphicData uri="${DRAWING}/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="${name}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${link}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
  }
}

const paragraph = (properties: string, content: string) =>
  `<w:p>${properties && `<w:pPr>${properties}</w:pPr>`}${content}</w:p>`;
const spacer = (height: number) =>
  paragraph(
    `<w:spacing w:before="0" w:after="0" w:line="${Math.max(20, twips(Math.min(height, 400)))}" w:lineRule="exact"/>`,
    '',
  );
const small = (section: string, content: string) =>
  paragraph(
    `<w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>${section}`,
    content,
  );

/** Where the text of a page begins and ends. */
function areaOf(page: Page): Area {
  let [left, right] = [Infinity, -Infinity];
  const add = (x0: number, x1: number) => {
    left = Math.min(left, x0);
    right = Math.max(right, x1);
  };
  for (const block of page.blocks)
    if (block.kind === 'table') add(block.columns[0], block.columns.at(-1)!);
    else if (block.kind === 'image') add(block.picture.x, block.picture.x + block.picture.width);
    else for (const {pieces} of block.rows) add(pieces[0].x0, pieces.at(-1)!.x1);
  if (left > right) return {left: 72, right: page.width - 72};
  // Most pages have the same margin on both sides, also if no line is that long.
  left = Math.round(Math.max(18, left));
  return {left, right: Math.round(Math.min(page.width - 18, Math.max(right, page.width - left)))};
}

function sectionOf(page: Page, {left, right}: Area): string {
  const {width, height, blocks} = page;
  const top = Math.max(18, Math.min(108, ...blocks.map(block => block.top)));
  const landscape = width > height ? ' w:orient="landscape"' : '';
  // Room below, because other fonts can make the text a little longer.
  return `<w:sectPr><w:pgSz w:w="${twips(width)}" w:h="${twips(height)}"${landscape}/><w:pgMar w:top="${twips(Math.round(top))}" w:right="${twips(width - right)}" w:bottom="360" w:left="${twips(left)}" w:header="0" w:footer="0" w:gutter="0"/></w:sectPr>`;
}

const BULLET =
  /^([•●○■□◆▪‣·–*-]|\(?\d{1,3}[.)、]|[（(]?[一二三四五六七八九十\d]{1,3}[）)、])\s*\S?/;

/** Lines that were broken only because the page ended there belong to one paragraph. */
export function paragraphs(rows: Row[], area: Area, end?: number): Row[][] {
  const result: Row[][] = [];
  const ends = rows.map(row => row.pieces.at(-1)!.x1);
  const right = end ?? Math.max(...ends);
  for (const row of rows) {
    const lines = result.at(-1);
    const last = lines?.at(-1);
    if (!lines || !last || !continues(lines, last, row, right, area)) result.push([row]);
    else lines.push(row);
  }
  return result;
}

function continues(lines: Row[], last: Row, row: Row, right: number, area: Area): boolean {
  if (last.pieces.length > 1 || row.pieces.length > 1) return false;
  const [before, piece] = [last.pieces[0], row.pieces[0]];
  const pitch = row.baseline - last.baseline;
  if (pitch <= 0 || pitch > row.size * 2.2 || Math.abs(row.size - last.size) > 0.6) return false;
  if (lines.length > 1 && pitch > (last.baseline - lines.at(-2)!.baseline) * 1.25) return false;
  const [ended, begins] = [before.spans.at(-1)!, piece.spans[0]];
  if (ended.style.bold !== begins.style.bold && before.spans.length + piece.spans.length === 2)
    return false;
  if (BULLET.test(textOf(row))) return false;
  const start = lines.length > 1 ? before.x0 : Math.min(before.x0, piece.x0);
  // The first line may be indented, or hang out because of its number.
  if (lines.length > 1 && Math.abs(piece.x0 - start) > row.size) return false;
  if (Math.abs(piece.x0 - before.x0) > row.size * 3) return false;
  // If the next word had fitted on the line above, the break was meant.
  const word = isCjk(begins.text[0]) ? 1 : (/^\S+/.exec(begins.text)?.[0].length ?? 1) * 0.5;
  const limit = Math.max(right, Math.min(area.right, right + row.size));
  return before.x1 + (word + 0.6) * row.size > limit - row.size;
}

function writeParagraph(lines: Row[], area: Area, gap: number): string {
  const [first] = lines;
  const left = Math.min(...lines.map(row => row.pieces[0].x0));
  const right = Math.max(...lines.map(row => row.pieces.at(-1)!.x1));
  const [before, after] = [left - area.left, area.right - right];
  const single = first.pieces.length === 1;
  const slack = first.size * 1.5;
  let place = 'left';
  if (single && before > slack && Math.abs(before - after) < slack) place = 'center';
  else if (single && before > slack * 2 && after < slack / 2) place = 'right';

  let properties = '';
  if (first.pieces.length > 1) {
    const tabs = first.pieces
      .slice(1)
      .map(piece => `<w:tab w:val="left" w:pos="${twips(piece.x0 - area.left)}"/>`);
    properties += `<w:tabs>${tabs.join('')}</w:tabs>`;
  }
  const pitch =
    lines.length > 1 ? (lines.at(-1)!.baseline - first.baseline) / (lines.length - 1) : 0;
  const spacing = pitch ? ` w:line="${twips(pitch)}" w:lineRule="atLeast"` : '';
  properties += `<w:spacing w:before="${twips(Math.min(200, Math.max(0, gap)))}" w:after="0"${spacing}/>`;
  if (place === 'left') {
    const rest = lines.length > 1 ? lines[1].pieces[0].x0 : first.pieces[0].x0;
    const indent = first.pieces[0].x0 - rest;
    const shift =
      Math.abs(indent) < 2
        ? ''
        : ` w:${indent > 0 ? 'firstLine' : 'hanging'}="${twips(Math.abs(indent))}"`;
    properties += `<w:ind w:left="${twips(Math.max(0, rest - area.left))}"${shift}/>`;
  } else properties += `<w:jc w:val="${place}"/>`;
  return paragraph(properties, lines.map((row, i) => writeRow(row, lines[i - 1])).join(''));
}

function writeRow(row: Row, above: Row | undefined): string {
  const [end, start] = [above && textOf(above).at(-1), textOf(row)[0]];
  const joined = !above || (isCjk(end) && isCjk(start)) || end === '-';
  return row.pieces
    .map((piece: Piece, i) => {
      const tab = i ? '<w:r><w:tab/></w:r>' : '';
      const [first, ...rest] = piece.spans;
      const spans = i || joined ? piece.spans : [{...first, text: ` ${first.text}`}, ...rest];
      return tab + spans.map(writeSpan).join('');
    })
    .join('');
}

function writeSpan({text, style}: Span): string {
  const {latin, cjk} = fontsOf(style);
  const size = Math.round(style.size * 2);
  const properties = [
    `<w:rFonts w:ascii="${latin}" w:hAnsi="${latin}" w:eastAsia="${cjk}" w:cs="${latin}"/>`,
    style.bold ? '<w:b/>' : '',
    style.italic ? '<w:i/>' : '',
    style.color === '#000000' ? '' : `<w:color w:val="${style.color.slice(1)}"/>`,
    `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`,
  ];
  return `<w:r><w:rPr>${properties.join('')}</w:rPr><w:t xml:space="preserve">${escape(text)}</w:t></w:r>`;
}

const STYLES = `${XML}<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="DengXian" w:cs="Arial"/><w:sz w:val="21"/><w:szCs w:val="21"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`;
