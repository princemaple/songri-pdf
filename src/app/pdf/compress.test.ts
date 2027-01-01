import {expect, test} from 'bun:test';
import * as mupdf from 'mupdf';

import {Engine} from './engine';
import type {PageSpec} from './model';

/** Something like a photo: smooth, with some noise. */
function photo(width: number, height: number, alpha = false): mupdf.Image {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], alpha);
  const pixels = pixmap.getPixels();
  const parts = alpha ? 4 : 3;
  let seed = 1;
  for (let i = 0; i < pixels.length; i += parts) {
    seed = (seed * 16807) % 2147483647;
    const x = (i / parts) % width;
    pixels[i] = (x / width) * 200 + (seed % 20);
    pixels[i + 1] = 90 + (seed % 15);
    pixels[i + 2] = 160;
    if (alpha) pixels[i + 3] = 255;
  }
  return new mupdf.Image(pixmap);
}

function withPicture(width: number, shown: number, mask = false): Uint8Array {
  const doc = new mupdf.PDFDocument();
  const image = doc.addImage(photo(width, width));
  if (mask) {
    const gray = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, 8, 8], false);
    gray.clear(0);
    image.put('SMask', doc.addImage(new mupdf.Image(gray)));
  }
  const resources = doc.addObject({
    XObject: {I: image},
    Font: {F: doc.addSimpleFont(new mupdf.Font('Helvetica'))},
  });
  const content = `q ${shown} 0 0 ${shown} 50 50 cm /I Do Q BT /F 20 Tf 50 750 Td (caption) Tj ET`;
  doc.insertPage(-1, doc.addPage([0, 0, 600, 800], 0, resources, content));
  return doc.saveToBuffer('compress').asUint8Array().slice();
}

const first: PageSpec[] = [{source: 1, index: 0, turns: 0, marks: []}];
const open = (data: Uint8Array) => {
  const engine = new Engine(mupdf);
  engine.open(1, data, false);
  return engine;
};
const widthIn = (data: Uint8Array) => new mupdf.Image(open(data).images(first)[0].data).getWidth();

test('makes large pictures as sharp as needed, and keeps the text', () => {
  const engine = open(withPicture(1500, 360));
  const normal = engine.compress(first, 'normal');
  const small = engine.compress(first, 'small');
  expect(normal.data.length).toBeLessThan(normal.before / 5);
  expect(small.data.length).toBeLessThan(normal.data.length);
  expect([widthIn(normal.data), widthIn(small.data)]).toEqual([750, 500]);
  expect(open(normal.data).text(first)).toBe('caption');
  const colour = (data: Uint8Array) => {
    const pixmap = open(data).render(1, 0, 0, 1);
    const at = 600 * pixmap.getStride() + 230 * 4;
    return Array.from(pixmap.getPixels().subarray(at, at + 3));
  };
  const [before, after] = [colour(withPicture(1500, 360)), colour(normal.data)];
  before.forEach((value, i) => expect(Math.abs(value - after[i])).toBeLessThan(12));
});

test('keeps see-through parts see-through', () => {
  const {data} = open(withPicture(900, 300, true)).compress(first, 'small');
  const pixmap = open(data).render(1, 0, 0, 1);
  const at = 600 * pixmap.getStride() + 200 * 4;
  expect(Array.from(pixmap.getPixels().subarray(at, at + 4))).toEqual([0, 0, 0, 0]);
});

test('leaves a file without large pictures about as it was', () => {
  const {before, data} = open(withPicture(40, 40)).compress(first, 'small');
  expect(data.length).toBeGreaterThan(before * 0.5);
  expect(widthIn(data)).toBe(40);
});
