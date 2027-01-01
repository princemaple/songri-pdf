import type * as Mupdf from 'mupdf';

import {turnMatrix} from './geometry';
import {
  BASELINE,
  LINE_HEIGHT,
  type Mark,
  type OutputFile,
  type PageSize,
  type PageSpec,
} from './model';

type Matrix = Mupdf.Matrix;

interface Source {
  data: Uint8Array;
  password?: string;
  doc: Mupdf.PDFDocument;
  /** A copy with comments and form fields drawn into the pages, since copying a page drops them. */
  baked?: Mupdf.PDFDocument;
}

interface Fonts {
  latin: [Mupdf.Font, Mupdf.PDFObject];
  cjk: [Mupdf.Font, Mupdf.PDFObject];
}

const A4 = [595, 842] as const;
const SAVE_OPTIONS = 'garbage=compact,compress,encrypt=none';

/** Everything that needs MuPDF. Runs in the worker, and in the tests. */
export class Engine {
  private readonly sources = new Map<number, Source>();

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

  render(id: number, index: number, turns: number, scale: number): Mupdf.Pixmap {
    const page = this.sources.get(id)!.doc.loadPage(index);
    const turn = turnMatrix(page.getBounds(), turns);
    const pixmap = page.toPixmap(
      this.mupdf.Matrix.concat(turn, [scale, 0, 0, scale, 0, 0]),
      this.mupdf.ColorSpace.DeviceRGB,
      true,
    );
    page.destroy();
    return pixmap;
  }

  pdf(pages: PageSpec[]): Uint8Array {
    return this.withPages(pages, doc => doc.saveToBuffer(SAVE_OPTIONS).asUint8Array().slice());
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
    let fonts: Fonts | undefined;
    pages.forEach((spec, index) => {
      if (!spec.marks.length && !spec.turns) return;
      const page = doc.loadPage(index);
      if (spec.marks.length) this.draw(doc, page, spec.marks, () => (fonts ??= this.fonts(doc)));
      if (spec.turns) {
        const object = page.getObject();
        const own = object.getInheritable('Rotate');
        const rotate = (own.isNumber() ? own.asNumber() : 0) + spec.turns * 90;
        object.put('Rotate', ((rotate % 360) + 360) % 360);
      }
      page.destroy();
    });
    if (fonts) doc.subsetFonts();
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

  private fonts(doc: Mupdf.PDFDocument): Fonts {
    const add = (name: string): [Mupdf.Font, Mupdf.PDFObject] => {
      const font = new this.mupdf.Font(name);
      return [font, doc.addFont(font)];
    };
    return {latin: add('Helvetica'), cjk: add('zh-Hans')};
  }

  private draw(doc: Mupdf.PDFDocument, page: Mupdf.PDFPage, marks: Mark[], fonts: () => Fonts) {
    const {Matrix} = this.mupdf;
    const bounds = page.getBounds();
    const toPage = (mark: Mark) => Matrix.invert(turnMatrix(bounds, mark.turns));

    const covers = marks.filter(mark => mark.kind === 'cover');
    if (covers.length) {
      for (const mark of covers) {
        const box: Mupdf.Rect = [mark.x, mark.y, mark.x + mark.width, mark.y + mark.height];
        page.createAnnotation('Redact').setRect(transformRect(box, toPage(mark)));
      }
      // Takes the text, pixels and lines out of the file, not only out of sight.
      page.applyRedactions(false, 2, 1, 0);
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
        const {latin, cjk} = fonts();
        fontDict.put('FL', latin[1]);
        fontDict.put('FC', cjk[1]);
        content += textOperators(mark, latin[0], cjk[0]);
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

function textOperators(mark: Mark & {kind: 'text'}, latin: Mupdf.Font, cjk: Mupdf.Font): string {
  const [r, g, b] = [1, 3, 5].map(at => parseInt(mark.color.slice(at, at + 2), 16) / 255);
  let content = `BT ${nums(r, g, b)} rg\n`;
  mark.text.split('\n').forEach((line, row) => {
    let x = mark.x;
    const y = mark.y + (row * LINE_HEIGHT + BASELINE) * mark.size;
    for (const char of line) {
      const code = char.codePointAt(0)!;
      let [name, font] = ['FL', latin];
      let glyph = latin.encodeCharacter(code);
      if (!glyph) {
        [name, font] = ['FC', cjk];
        glyph = cjk.encodeCharacter(code);
      }
      const hex = glyph.toString(16).padStart(4, '0');
      content += `/${name} ${nums(mark.size)} Tf ${nums(1, 0, 0, -1, x, y)} Tm <${hex}> Tj\n`;
      x += font.advanceGlyph(glyph) * mark.size;
    }
  });
  return content + 'ET\n';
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
