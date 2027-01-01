import type * as Mupdf from 'mupdf';

import {type Level, shrinkImages} from './compress';
import {type PageContent, readContent} from './content';
import {turnMatrix} from './geometry';
import {readLines, isScan} from './lines';
import {
  BASELINE,
  LINE_HEIGHT,
  type Compressed,
  type Line,
  type Mark,
  type OutputFile,
  type PageSize,
  type PageSpec,
  type Removal,
  type TextStyle,
  removals,
} from './model';

type Matrix = Mupdf.Matrix;

interface Source {
  data: Uint8Array;
  password?: string;
  doc: Mupdf.PDFDocument;
  /** A copy with comments and form fields drawn into the pages, since copying a page drops them. */
  baked?: Mupdf.PDFDocument;
}

const CJK = 'zh-Hans';
const A4 = [595, 842] as const;
const SAVE_OPTIONS = 'garbage=compact,compress,encrypt=none';

/** Everything that needs MuPDF. Runs in the worker, and in the tests. */
export class Engine {
  private readonly sources = new Map<number, Source>();
  private readonly fonts = new Map<string, Mupdf.Font>();

  constructor(private readonly mupdf: typeof Mupdf) {}

  open(id: number, data: Uint8Array, image: boolean, password?: string): PageSize[] {
    const bytes = image ? this.imageToPdf(data) : data;
    const doc = this.load(bytes, password);
    this.sources.set(id, {data: bytes, password, doc});
    return Array.from({length: doc.countPages()}, (_, index) => {
      const page = doc.loadPage(index);
      const [x0, y0, x1, y1] = page.getBounds();
      page.destroy();
      return {width: x1 - x0, height: y1 - y0};
    });
  }

  render(
    id: number,
    index: number,
    turns: number,
    scale: number,
    without: Removal[] = [],
  ): Mupdf.Pixmap {
    const copy = without.length
      ? this.merge([{source: id, index, turns: 0, marks: []}])
      : undefined;
    const page = copy ? copy.loadPage(0) : this.sources.get(id)!.doc.loadPage(index);
    this.removeText(page as Mupdf.PDFPage, without);
    const turn = turnMatrix(page.getBounds(), turns);
    const pixmap = page.toPixmap(
      this.mupdf.Matrix.concat(turn, [scale, 0, 0, scale, 0, 0]),
      this.mupdf.ColorSpace.DeviceRGB,
      true,
    );
    page.destroy();
    copy?.destroy();
    return pixmap;
  }

  /** The text of a page that can be edited. Comments and form fields are left out. */
  lines(id: number, index: number): Line[] {
    const page = this.sources.get(id)!.doc.loadPage(index);
    const bounds = page.getBounds();
    const list = page.toDisplayList(false);
    page.destroy();
    const text = list.toStructuredText('preserve-whitespace');
    const lines = isScan(this.mupdf, list) ? [] : readLines(text, bounds);
    text.destroy();
    list.destroy();
    for (const line of lines) {
      const width = this.widthOf(line);
      if (width) line.stretch = Math.min(1.4, Math.max(0.6, line.box.width / width));
    }
    return lines;
  }

  private widthOf(line: Line): number {
    const latin = this.font(latinName(line));
    const cjk = this.font(CJK);
    let width = 0;
    for (const char of line.text) width += glyphOf(char, latin, cjk).advance;
    return width * line.size;
  }

  private font(name: string): Mupdf.Font {
    let font = this.fonts.get(name);
    if (!font) this.fonts.set(name, (font = new this.mupdf.Font(name)));
    return font;
  }

  pdf(pages: PageSpec[]): Uint8Array {
    return this.withPages(pages, doc => doc.saveToBuffer(SAVE_OPTIONS).asUint8Array().slice());
  }

  /** The file with smaller pictures, and how large it was without. */
  compress(pages: PageSpec[], level: Level): Compressed {
    return this.withPages(pages, doc => {
      const before = doc.saveToBuffer(SAVE_OPTIONS).getLength();
      shrinkImages(this.mupdf, doc, level);
      const options = 'garbage=deduplicate,compress,objstms=yes,encrypt=none';
      return {before, data: doc.saveToBuffer(options).asUint8Array().slice()};
    });
  }

  raster(pages: PageSpec[], format: 'png' | 'jpg', dpi: number): OutputFile[] {
    const scale = dpi / 72;
    return this.eachPage(pages, (page, number) => {
      const pixmap = page.toPixmap(
        [scale, 0, 0, scale, 0, 0],
        this.mupdf.ColorSpace.DeviceRGB,
        false,
      );
      pixmap.setResolution(dpi, dpi);
      const data = format === 'png' ? pixmap.asPNG() : pixmap.asJPEG(90);
      pixmap.destroy();
      return [{name: `${number}.${format}`, data: data.slice()}];
    });
  }

  text(pages: PageSpec[]): string {
    return this.eachPage(pages, page => {
      const text = page.toStructuredText('preserve-whitespace');
      const result = text.asText().trim();
      text.destroy();
      return [result];
    }).join('\n\n');
  }

  /** Comments and form fields are part of it, as they are on paper. */
  content(pages: PageSpec[]): PageContent[] {
    return this.eachPage(pages, page => [
      readContent(this.mupdf, page, image => this.imageToPng(image)),
    ]);
  }

  /** The pictures placed on the pages, each once. */
  images(pages: PageSpec[]): OutputFile[] {
    const seen = new Set<string>();
    return this.eachPage(pages, (page, number) => {
      const files: OutputFile[] = [];
      const text = page.toStructuredText('preserve-images');
      text.walk({
        onImageBlock: (_bbox, _transform, image) => {
          const data = this.imageToPng(image);
          const key = fingerprint(data);
          if (seen.has(key)) return;
          seen.add(key);
          files.push({name: `${number}-${files.length + 1}.png`, data});
        },
      });
      text.destroy();
      return files;
    });
  }

  private eachPage<T>(pages: PageSpec[], use: (page: Mupdf.PDFPage, number: string) => T[]): T[] {
    const digits = String(pages.length).length;
    return this.withPages(pages, doc =>
      pages.flatMap((_, index) => {
        const page = doc.loadPage(index);
        const result = use(page, String(index + 1).padStart(digits, '0'));
        page.destroy();
        return result;
      }),
    );
  }

  private withPages<T>(pages: PageSpec[], use: (doc: Mupdf.PDFDocument) => T): T {
    const doc = this.compose(pages);
    try {
      return use(doc);
    } finally {
      doc.destroy();
    }
  }

  private compose(pages: PageSpec[]): Mupdf.PDFDocument {
    const covered = pages.some(page => page.marks.some(mark => mark.kind === 'cover'));
    const single = new Set(pages.map(page => page.source)).size === 1;
    // Pages of one file keep their links, comments, form fields and bookmarks. Covering needs the
    // comments and fields drawn into the page, so that what is under the cover goes too.
    const doc = single && !covered ? this.pick(pages) : this.merge(pages);
    const fonts = new Map<Mupdf.Font, Mupdf.PDFObject>();
    pages.forEach((spec, index) => {
      if (!spec.marks.length && !spec.turns) return;
      const page = doc.loadPage(index);
      if (spec.marks.length) this.draw(doc, page, spec.marks, fonts);
      if (spec.turns) {
        const object = page.getObject();
        const own = object.getInheritable('Rotate');
        const rotate = (own.isNumber() ? own.asNumber() : 0) + spec.turns * 90;
        object.put('Rotate', ((rotate % 360) + 360) % 360);
      }
      page.destroy();
    });
    if (fonts.size) doc.subsetFonts();
    return doc;
  }

  private pick(pages: PageSpec[]): Mupdf.PDFDocument {
    const {data, password} = this.sources.get(pages[0].source)!;
    const doc = this.load(data, password);
    doc.rearrangePages(pages.map(page => page.index));
    return doc;
  }

  private merge(pages: PageSpec[]): Mupdf.PDFDocument {
    const doc = new this.mupdf.PDFDocument();
    const maps = new Map<number, Mupdf.PDFGraftMap>();
    pages.forEach((spec, at) => {
      const source = this.sources.get(spec.source)!;
      if (!source.baked) {
        source.baked = this.load(source.data, source.password);
        source.baked.bake();
      }
      let map = maps.get(spec.source);
      if (!map) maps.set(spec.source, (map = doc.newGraftMap()));
      map.graftPage(at, source.baked, spec.index);
      this.copyWebLinks(source.baked, spec.index, doc, at);
    });
    for (const map of maps.values()) map.destroy();
    return doc;
  }

  private copyWebLinks(from: Mupdf.PDFDocument, index: number, to: Mupdf.PDFDocument, at: number) {
    const page = from.loadPage(index);
    const links = page.getLinks().filter(link => link.isExternal());
    if (links.length) {
      const target = to.loadPage(at);
      for (const link of links) target.createLink(link.getBounds(), link.getURI()).destroy();
      target.destroy();
    }
    page.destroy();
  }

  private load(data: Uint8Array, password?: string): Mupdf.PDFDocument {
    const doc = this.mupdf.Document.openDocument(data, 'application/pdf');
    if (doc.needsPassword() && !(password && doc.authenticatePassword(password))) {
      doc.destroy();
      throw new Error(password ? 'wrong-password' : 'password');
    }
    const pdf = doc.asPDF();
    if (!pdf || !pdf.countPages()) throw new Error('unreadable');
    return pdf;
  }

  /** An A4 page, upright or on its side, with the picture as large as fits. */
  private imageToPdf(data: Uint8Array): Uint8Array {
    const image = new this.mupdf.Image(data);
    const [w, h] = [image.getWidth(), image.getHeight()];
    const [width, height] = w > h ? [A4[1], A4[0]] : A4;
    const scale = Math.min(width / w, height / h);
    const [iw, ih] = [w * scale, h * scale];
    const doc = new this.mupdf.PDFDocument();
    const resources = doc.newDictionary();
    const xobjects = doc.newDictionary();
    xobjects.put('Im', doc.addImage(image));
    resources.put('XObject', xobjects);
    const contents = `q ${nums(iw, 0, 0, ih, (width - iw) / 2, (height - ih) / 2)} cm /Im Do Q`;
    doc.insertPage(-1, doc.addPage([0, 0, width, height], 0, resources, contents));
    const bytes = doc.saveToBuffer('compress').asUint8Array().slice();
    doc.destroy();
    image.destroy();
    return bytes;
  }

  private imageToPng(image: Mupdf.Image): Uint8Array {
    let pixmap = image.toPixmap();
    const space = pixmap.getColorSpace();
    if (space && !space.isRGB() && !space.isGray()) {
      const rgb = pixmap.convertToColorSpace(this.mupdf.ColorSpace.DeviceRGB);
      pixmap.destroy();
      pixmap = rgb;
    }
    const data = pixmap.asPNG().slice();
    pixmap.destroy();
    return data;
  }

  /** Takes text out of the file and leaves what is behind it, such as colours and table lines. */
  private removeText(page: Mupdf.PDFPage, removals: Removal[]) {
    for (const {turns, box} of removals) {
      // Everything the box touches goes, and the lines above and below often reach into it.
      const x = Math.min(box.width / 4, box.height / 10);
      const middle = box.y + box.height / 2;
      const strip: Mupdf.Rect = [
        box.x + x,
        middle - box.height * 0.1,
        box.x + box.width - x,
        middle + box.height * 0.1,
      ];
      this.redact(page, strip, turns, [0, 0, 0]);
    }
  }

  /** Applies only its own redaction: the file may have some that its author has not applied yet. */
  private redact(
    page: Mupdf.PDFPage,
    box: Mupdf.Rect,
    turns: number,
    [images, lines, text]: [number, number, number],
  ) {
    const annotation = page.createAnnotation('Redact');
    const toPage = this.mupdf.Matrix.invert(turnMatrix(page.getBounds(), turns));
    annotation.setRect(transformRect(box, toPage));
    annotation.applyRedaction(0, images, lines, text);
  }

  private draw(
    doc: Mupdf.PDFDocument,
    page: Mupdf.PDFPage,
    marks: Mark[],
    fonts: Map<Mupdf.Font, Mupdf.PDFObject>,
  ) {
    const {Matrix} = this.mupdf;
    const bounds = page.getBounds();
    const toPage = (mark: Mark) => Matrix.invert(turnMatrix(bounds, mark.turns));

    this.removeText(page, removals(marks));
    const covers = marks.filter(mark => mark.kind === 'cover');
    for (const {x, y, width, height, turns} of covers) {
      // Takes the text, pixels and lines out of the file, not only out of sight.
      this.redact(page, [x, y, x + width, y + height], turns, [2, 1, 0]);
    }

    const resources = doc.newDictionary();
    const fontDict = doc.newDictionary();
    const images = doc.newDictionary();
    const fromDevice = Matrix.invert(page.getTransform());
    let content = '';
    // Covers go below the rest, whatever order they were added in.
    for (const mark of [...covers, ...marks.filter(mark => mark.kind !== 'cover')]) {
      content += `q ${nums(...Matrix.concat(toPage(mark), fromDevice))} cm\n`;
      if (mark.kind === 'cover') {
        content += `1 g ${nums(mark.x, mark.y, mark.width, mark.height)} re f\n`;
      } else if (mark.kind === 'image') {
        const image = new this.mupdf.Image(mark.data);
        images.put(`Im${mark.id}`, doc.addImage(image));
        image.destroy();
        content += `${nums(mark.width, 0, 0, -mark.height, mark.x, mark.y + mark.height)} cm /Im${mark.id} Do\n`;
      } else {
        content += textOperators(mark, this.font(latinName(mark)), this.font(CJK), font => {
          let object = fonts.get(font);
          if (!object) fonts.set(font, (object = doc.addFont(font)));
          const name = `F${font.pointer}`;
          fontDict.put(name, object);
          return name;
        });
      }
      content += 'Q\n';
    }
    resources.put('Font', fontDict);
    resources.put('XObject', images);

    const form = doc.newDictionary();
    form.put('Type', doc.newName('XObject'));
    form.put('Subtype', doc.newName('Form'));
    const media = page.getObject().getInheritable('MediaBox');
    form.put('BBox', media);
    form.put('Resources', resources);
    this.addForm(doc, page.getObject(), doc.addStream(content, form));
  }

  /** Draw a form on top of the page, without touching what the page shares with other pages. */
  private addForm(doc: Mupdf.PDFDocument, page: Mupdf.PDFObject, form: Mupdf.PDFObject) {
    const copy = (from: Mupdf.PDFObject) => {
      const dict = doc.newDictionary();
      if (from.isDictionary()) from.forEach((value, key) => dict.put(key, value));
      return dict;
    };
    const resources = copy(page.getInheritable('Resources'));
    const xobjects = copy(resources.get('XObject'));
    xobjects.put('SongriMarks', form);
    resources.put('XObject', xobjects);
    page.put('Resources', resources);

    const contents = doc.newArray();
    const old = page.get('Contents');
    contents.push(doc.addStream('q\n', {}));
    if (old.isArray()) old.forEach(value => contents.push(value));
    else if (!old.isNull()) contents.push(old);
    contents.push(doc.addStream('\nQ\nq /SongriMarks Do Q\n', {}));
    page.put('Contents', contents);
  }
}

function textOperators(
  mark: Mark & {kind: 'text'},
  latin: Mupdf.Font,
  cjk: Mupdf.Font,
  use: (font: Mupdf.Font) => string,
): string {
  const color = nums(...[1, 3, 5].map(at => parseInt(mark.color.slice(at, at + 2), 16) / 255));
  let content = `BT ${color} rg ${color} RG ${nums(mark.size * 0.03)} w\n`;
  mark.text.split('\n').forEach((line, row) => {
    let x = mark.x;
    const y = mark.y + (row * LINE_HEIGHT + BASELINE) * mark.size;
    for (const char of line) {
      const {font, glyph, advance} = glyphOf(char, latin, cjk);
      const hex = glyph.toString(16).padStart(4, '0');
      // There is no bold Chinese font here, so its outline is drawn too.
      const mode = mark.bold && font === cjk ? 2 : 0;
      const matrix = nums(mark.stretch, 0, mark.italic && font === cjk ? 0.2 : 0, -1, x, y);
      content += `/${use(font)} ${nums(mark.size)} Tf ${mode} Tr ${matrix} Tm <${hex}> Tj\n`;
      x += advance * mark.size * mark.stretch;
    }
  });
  return content + 'ET\n';
}

function glyphOf(char: string, latin: Mupdf.Font, cjk: Mupdf.Font) {
  const code = char.codePointAt(0)!;
  const own = latin.encodeCharacter(code);
  const font = own ? latin : cjk;
  const glyph = own || cjk.encodeCharacter(code);
  return {font, glyph, advance: font.advanceGlyph(glyph)};
}

function latinName({family, bold, italic}: TextStyle): string {
  const [name, plain, slanted] = {
    sans: ['Helvetica', '', 'Oblique'],
    serif: ['Times', 'Roman', 'Italic'],
    mono: ['Courier', '', 'Oblique'],
  }[family];
  const style = (bold ? 'Bold' : '') + (italic ? slanted : '') || plain;
  return style ? `${name}-${style}` : name;
}

function transformRect([x0, y0, x1, y1]: Mupdf.Rect, [a, b, c, d, e, f]: Matrix): Mupdf.Rect {
  const xs = [a * x0 + c * y0 + e, a * x1 + c * y1 + e];
  const ys = [b * x0 + d * y0 + f, b * x1 + d * y1 + f];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** PDF has no exponent notation for numbers. */
function nums(...values: number[]): string {
  return values
    .map(value => +value.toFixed(5))
    .map(value => (Math.abs(value) < 1e-5 ? 0 : value))
    .join(' ');
}

function fingerprint(data: Uint8Array): string {
  let hash = 2166136261;
  for (const byte of data) hash = Math.imul(hash ^ byte, 16777619);
  return `${data.length}-${hash}`;
}
