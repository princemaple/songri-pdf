import type * as Mupdf from 'mupdf';

/** How sharp pictures stay, and how good their JPEG is. */
export const LEVELS = {
  normal: {dpi: 150, quality: 75},
  small: {dpi: 100, quality: 55},
};
export type Level = keyof typeof LEVELS;

/** Smaller pictures are mostly logos and icons, which JPEG spoils for little gain. */
const MIN_BYTES = 20_000;

/** Makes the pictures in a file smaller. Text and drawings are left alone. */
export function shrinkImages(mupdf: typeof Mupdf, doc: Mupdf.PDFDocument, level: Level) {
  const {dpi, quality} = LEVELS[level];
  const shown = shownWidths(mupdf, doc);
  for (let number = 1; number < doc.countObjects(); number++) {
    const object = doc.newIndirect(number);
    if (!object.isStream() || !isPhoto(object)) continue;
    const before = object.readRawStream().getLength();
    if (before < MIN_BYTES) continue;
    let image: Mupdf.Image;
    let data: Uint8Array;
    let size: {width: number; height: number; gray: boolean};
    try {
      image = doc.loadImage(object);
      const [w, h] = [image.getWidth(), image.getHeight()];
      const points = shown.get(`${w}x${h}`);
      const scale = points ? Math.min(1, ((points / 72) * dpi) / w) : 1;
      // Redrawing something that is hardly too large only makes it blurry.
      const factor = scale > 0.85 ? 1 : scale;
      size = {
        width: Math.max(1, Math.round(w * factor)),
        height: Math.max(1, Math.round(h * factor)),
        gray: image.getColorSpace()?.isGray() ?? false,
      };
      data = redraw(mupdf, image, size, quality);
      image.destroy();
    } catch (error) {
      // A picture that cannot be read stays as it is.
      console.warn(error);
      continue;
    }
    if (data.length > before * 0.9) continue;
    object.writeRawStream(data);
    object.put('Filter', doc.newName('DCTDecode'));
    object.put('ColorSpace', doc.newName(size.gray ? 'DeviceGray' : 'DeviceRGB'));
    object.put('BitsPerComponent', 8);
    object.put('Width', size.width);
    object.put('Height', size.height);
    object.delete('DecodeParms');
    object.delete('Decode');
  }
}

function isPhoto(object: Mupdf.PDFObject): boolean {
  const is = (key: string, name: string) => {
    const value = object.get(key);
    return value.isName() && value.asName() === name;
  };
  const mask = object.get('ImageMask');
  const bits = object.get('BitsPerComponent');
  return (
    is('Subtype', 'Image') &&
    !(mask.isBoolean() && mask.asBoolean()) &&
    // Black and white scans are smaller as they are, and a colour that stands for
    // "see-through" does not survive JPEG.
    !(bits.isNumber() && bits.asNumber() === 1) &&
    !object.get('Mask').isArray()
  );
}

/** How wide pictures of a size are on paper, at most. */
function shownWidths(mupdf: typeof Mupdf, doc: Mupdf.PDFDocument): Map<string, number> {
  const widths = new Map<string, number>();
  const device = new mupdf.Device({
    fillImage: (image, [a, b, c, d]) => {
      const [w, h] = [image.getWidth(), image.getHeight()];
      const width = Math.max(Math.hypot(a, b), (Math.hypot(c, d) * w) / h);
      const key = `${w}x${h}`;
      widths.set(key, Math.max(widths.get(key) ?? 0, width));
    },
  });
  for (let index = 0; index < doc.countPages(); index++) {
    const page = doc.loadPage(index);
    page.run(device, mupdf.Matrix.identity);
    page.destroy();
  }
  device.close();
  device.destroy();
  return widths;
}

function redraw(
  mupdf: typeof Mupdf,
  image: Mupdf.Image,
  {width, height, gray}: {width: number; height: number; gray: boolean},
  quality: number,
): Uint8Array {
  // By way of its pixels, so that the mask of the picture is not applied: that stays separate.
  const pixels = image.toPixmap();
  const plain = new mupdf.Image(pixels);
  const space = gray ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB;
  const target = new mupdf.Pixmap(space, [0, 0, width, height], false);
  target.clear(255);
  const device = new mupdf.DrawDevice(mupdf.Matrix.identity, target);
  device.fillImage(plain, [width, 0, 0, height, 0, 0], 1);
  device.close();
  const data = target.asJPEG(quality).slice();
  for (const object of [device, target, plain, pixels]) object.destroy();
  return data;
}
