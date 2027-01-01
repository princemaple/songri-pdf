import {beforeEach, expect, test} from 'bun:test';
import * as mupdf from 'mupdf';

import {Engine} from './engine';
import type {Mark, PageSpec} from './model';

/** Uncompressed, so that a test can look for text in the bytes. */
function sample(texts: string[], rotate: 0 | 90 | 180 | 270 = 0): Uint8Array {
  const doc = new mupdf.PDFDocument();
  const fonts = doc.newDictionary();
  fonts.put('F', doc.addSimpleFont(new mupdf.Font('Helvetica')));
  const resources = doc.addObject({Font: fonts});
  for (const text of texts) {
    const content = `BT /F 20 Tf 50 700 Td (${text}) Tj ET`;
    doc.insertPage(-1, doc.addPage([0, 0, 600, 800], rotate, resources, content));
  }
  return doc.saveToBuffer('').asUint8Array().slice();
}

const page = (source: number, index: number, turns = 0, marks: Mark[] = []): PageSpec => ({
  source,
  index,
  turns,
  marks,
});
const reopen = (data: Uint8Array) => mupdf.Document.openDocument(data, 'application/pdf').asPDF()!;
const textOf = (data: Uint8Array) => {
  const doc = reopen(data);
  return Array.from({length: doc.countPages()}, (_, i) =>
    doc.loadPage(i).toStructuredText('').asText().trim(),
  );
};
const everyStream = (data: Uint8Array) => {
  const doc = reopen(data);
  let all = '';
  for (let i = 1; i < doc.countObjects(); i++) {
    const object = doc.newIndirect(i);
    all += object.resolve().toString();
    if (object.isStream()) all += object.readStream().asString();
  }
  return all;
};
/** Where the dark pixels are, in points. */
function inkBox(data: Uint8Array) {
  const pixmap = reopen(data)
    .loadPage(0)
    .toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false);
  const [w, h, stride] = [pixmap.getWidth(), pixmap.getHeight(), pixmap.getStride()];
  const pixels = pixmap.getPixels();
  const box = [w, h, 0, 0];
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (pixels[y * stride + x] < 128) {
        box[0] = Math.min(box[0], x);
        box[1] = Math.min(box[1], y);
        box[2] = Math.max(box[2], x);
        box[3] = Math.max(box[3], y);
      }
  return box;
}

let engine: Engine;
beforeEach(() => {
  engine = new Engine(mupdf);
  engine.open(1, sample(['alpha', 'bravo', 'charlie']), false);
  engine.open(2, sample(['delta']), false);
});

test('reorders, and leaves nothing of the dropped pages in the file', () => {
  const data = engine.pdf([page(1, 2), page(1, 0)]);
  expect(textOf(data)).toEqual(['charlie', 'alpha']);
  expect(everyStream(data)).not.toContain('bravo');
});

test('bookmarks do not keep dropped pages', () => {
  const doc = reopen(sample(['alpha', 'bravo']));
  const outline = doc.outlineIterator();
  outline.insert({title: 'to-alpha', uri: '#page=1', open: true});
  outline.insert({title: 'to-bravo', uri: '#page=2', open: true});
  outline.destroy();
  engine.open(3, doc.saveToBuffer('').asUint8Array().slice(), false);
  const all = everyStream(engine.pdf([page(3, 0)]));
  expect(all).toContain('to-alpha');
  expect(all).not.toContain('bravo');
});

test('merges files in any order', () => {
  expect(textOf(engine.pdf([page(1, 1), page(2, 0), page(1, 0)]))).toEqual([
    'bravo',
    'delta',
    'alpha',
  ]);
});

test('merging keeps comments and web links', () => {
  const doc = reopen(sample(['alpha']));
  const first = doc.loadPage(0);
  const note = first.createAnnotation('FreeText');
  note.setRect([100, 300, 300, 340]);
  note.setContents('reviewed');
  note.update();
  first.createLink([10, 10, 50, 50], 'https://example.com/');
  engine.open(3, doc.saveToBuffer('').asUint8Array().slice(), false);
  const data = engine.pdf([page(3, 0), page(2, 0)]);
  expect(textOf(data)[0]).toContain('reviewed');
  expect(
    reopen(data)
      .loadPage(0)
      .getLinks()
      .map(link => link.getURI()),
  ).toEqual(['https://example.com/']);
});

test('adds the turn to the rotation the page has', () => {
  engine.open(3, sample(['alpha'], 90), false);
  const turned = reopen(engine.pdf([page(3, 0, 3)])).loadPage(0);
  expect(turned.getBounds()).toEqual([0, 0, 600, 800]);
});

for (const rotate of [0, 90, 180, 270] as const)
  for (const turns of [0, 1, 2, 3])
    test(`puts marks where they were placed: page rotated ${rotate}, turned ${turns}`, () => {
      engine.open(3, sample([''], rotate), false);
      const mark: Mark = {
        id: 1,
        kind: 'text',
        turns,
        x: 100,
        y: 50,
        text: 'H',
        size: 100,
        color: '#000000',
      };
      const [x0, y0, x1, y1] = inkBox(engine.pdf([page(3, 0, turns, [mark])]));
      expect(x0).toBeWithin(100, 115);
      expect(x1).toBeWithin(150, 173);
      expect(y0).toBeWithin(65, 80);
      expect(y1).toBeWithin(138, 148);
    });

test('writes Chinese text that can be read back', () => {
  const mark: Mark = {
    id: 1,
    kind: 'text',
    turns: 0,
    x: 50,
    y: 300,
    text: '单价 12.50 元\nOK',
    size: 14,
    color: '#cc0000',
  };
  const data = engine.pdf([page(2, 0, 0, [mark])]);
  const text = textOf(data)[0].replace(/\s+/g, '');
  expect(text).toContain('delta');
  expect(text).toContain('单价12.50元OK');
  expect(data.length).toBeLessThan(60_000);
});

test('covering removes what is under it, on that page only', () => {
  const cover: Mark = {id: 1, kind: 'cover', turns: 0, x: 40, y: 70, width: 300, height: 50};
  const alone = engine.pdf([page(1, 0, 0, [cover])]);
  expect(textOf(alone)).toEqual(['']);
  expect(everyStream(alone)).not.toContain('alpha');
  expect(textOf(engine.pdf([page(1, 0, 0, [cover]), page(1, 0), page(1, 1)]))).toEqual([
    '',
    'alpha',
    'bravo',
  ]);
});

test('opens a file with a password, and saves it without', () => {
  const locked = reopen(sample(['secret']))
    .saveToBuffer('encrypt=aes-256,user-password=abc,owner-password=abc')
    .asUint8Array()
    .slice();
  expect(() => engine.open(3, locked, false)).toThrow('password');
  expect(() => engine.open(3, locked, false, 'x')).toThrow('wrong-password');
  engine.open(3, locked, false, 'abc');
  expect(textOf(engine.pdf([page(3, 0)]))).toEqual(['secret']);
  expect(textOf(engine.pdf([page(3, 0), page(2, 0)]))).toEqual(['secret', 'delta']);
});

test('turns a picture into a page, and gets it back out', () => {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 200, 100], false);
  pixmap.clear(40);
  expect(engine.open(3, pixmap.asPNG(), true)).toEqual([{width: 842, height: 595}]);
  const files = engine.images([page(3, 0), page(2, 0), page(3, 0)]);
  expect(files.map(file => file.name)).toEqual(['1-1.png']);
  expect(new mupdf.Image(files[0].data).getWidth()).toBe(200);
});

test('exports pictures and text of the pages', () => {
  const [file] = engine.raster([page(2, 0, 1)], 'png', 144);
  const image = new mupdf.Image(file.data);
  expect([image.getWidth(), image.getHeight()]).toEqual([1600, 1200]);
  expect(engine.text([page(1, 1), page(2, 0)])).toBe('bravo\n\ndelta');
});
