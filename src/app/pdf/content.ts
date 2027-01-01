import type * as Mupdf from 'mupdf';

import type {Matrix} from './geometry';
import {type Char, readChars} from './lines';
import type {Box, TextStyle} from './model';

/** Letters in one style that follow each other on a line, each with its place. */
export interface Run {
  chars: string[];
  left: number[];
  right: number[];
  top: number;
  bottom: number;
  baseline: number;
  style: RunStyle;
}
export type RunStyle = Omit<TextStyle, 'stretch'> & {font: string};

export interface Rule {
  /** Lies flat, or stands up. */
  flat: boolean;
  /** The y of a flat rule, the x of a standing one. */
  at: number;
  from: number;
  to: number;
}

export interface Picture extends Box {
  data: Uint8Array;
}

/** What is on a page, as seen: points from the top left. */
export interface PageContent {
  width: number;
  height: number;
  runs: Run[];
  /** Text that does not read from left to right, without a usable place on a line. */
  turned: {text: string; x: number; y: number; style: RunStyle}[];
  rules: Rule[];
  fills: (Box & {color: string})[];
  pictures: Picture[];
}

/** Anything thinner is a line, also if it was drawn as a filled box. */
const THIN = 3;

export function readContent(
  mupdf: typeof Mupdf,
  page: Mupdf.PDFPage,
  toPng: (image: Mupdf.Image) => Uint8Array,
): PageContent {
  const [x0, y0, x1, y1] = page.getBounds();
  const content: PageContent = {
    width: x1 - x0,
    height: y1 - y0,
    runs: [],
    turned: [],
    rules: [],
    fills: [],
    pictures: [],
  };
  const list = page.toDisplayList(true);
  const text = list.toStructuredText('preserve-whitespace,preserve-images');
  readChars(text, [x0, y0, x1, y1], (chars, turns) => addRuns(content, chars, turns));
  text.walk({
    onImageBlock: ([left, top, right, bottom], _transform, image) => {
      const [width, height] = [right - left, bottom - top];
      if (width < 4 || height < 4) return;
      content.pictures.push({x: left, y: top, width, height, data: toPng(image)});
    },
  });
  text.destroy();
  readDrawing(mupdf, list, content);
  list.destroy();
  return content;
}

function addRuns(content: PageContent, chars: Char[], turns: number) {
  if (turns !== 0) {
    const text = chars.map(({char}) => char).join('');
    if (!text.trim()) return;
    const xs = chars.flatMap(({quad}) => [quad[0], quad[2], quad[4], quad[6]]);
    const ys = chars.flatMap(({quad}) => [quad[1], quad[3], quad[5], quad[7]]);
    const least = (values: number[]) => values.reduce((a, b) => Math.min(a, b));
    content.turned.push({text: text.trim(), x: least(xs), y: least(ys), style: chars[0].style});
    return;
  }
  let run: Run | undefined;
  for (const {char, origin, quad, style} of chars) {
    if (!run || JSON.stringify(run.style) !== JSON.stringify(style)) {
      run = {
        chars: [],
        left: [],
        right: [],
        top: quad[1],
        bottom: quad[5],
        baseline: origin[1],
        style,
      };
      content.runs.push(run);
    }
    run.chars.push(char);
    run.left.push(quad[0]);
    run.right.push(quad[2]);
  }
}

/** Collects the straight lines that can be the borders of a table, and the coloured boxes behind text. */
function readDrawing(mupdf: typeof Mupdf, list: Mupdf.DisplayList, content: PageContent) {
  const addRule = (x0: number, y0: number, x1: number, y1: number) => {
    const [w, h] = [Math.abs(x1 - x0), Math.abs(y1 - y0)];
    if (h < 0.5 && w > THIN)
      content.rules.push({
        flat: true,
        at: (y0 + y1) / 2,
        from: Math.min(x0, x1),
        to: Math.max(x0, x1),
      });
    else if (w < 0.5 && h > THIN)
      content.rules.push({
        flat: false,
        at: (x0 + x1) / 2,
        from: Math.min(y0, y1),
        to: Math.max(y0, y1),
      });
  };
  const addBox = ([x0, y0, x1, y1]: number[], color: string) => {
    const [w, h] = [x1 - x0, y1 - y0];
    if (h < THIN) addRule(x0, (y0 + y1) / 2, x1, (y0 + y1) / 2);
    else if (w < THIN) addRule((x0 + x1) / 2, y0, (x0 + x1) / 2, y1);
    else content.fills.push({x: x0, y: y0, width: w, height: h, color});
  };
  const device = new mupdf.Device({
    strokePath: (path, _stroke, ctm) => {
      for (const {points} of outlines(path, ctm))
        for (let i = 1; i < points.length; i++) addRule(...points[i - 1], ...points[i]);
    },
    fillPath: (path, _evenOdd, ctm, space, color, alpha) => {
      if (alpha < 0.05) return;
      for (const {points, curved} of outlines(path, ctm)) {
        const xs = points.map(([x]) => x);
        const ys = points.map(([, y]) => y);
        const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
        const square =
          !curved &&
          points.length >= 4 &&
          points.length <= 6 &&
          points.every(
            ([x, y]) =>
              (Math.abs(x - box[0]) < 0.5 || Math.abs(x - box[2]) < 0.5) &&
              (Math.abs(y - box[1]) < 0.5 || Math.abs(y - box[3]) < 0.5),
          );
        if (square) addBox(box, toHex(space, color));
      }
    },
  });
  list.run(device, mupdf.Matrix.identity);
  device.close();
  device.destroy();
}

function outlines(path: Mupdf.Path, [a, b, c, d, e, f]: Matrix) {
  const all: {points: [number, number][]; curved: boolean}[] = [];
  const at = (x: number, y: number): [number, number] => [a * x + c * y + e, b * x + d * y + f];
  path.walk({
    moveTo: (x, y) => void all.push({points: [at(x, y)], curved: false}),
    lineTo: (x, y) => void all.at(-1)?.points.push(at(x, y)),
    curveTo: (_a, _b, _c, _d, x, y) => {
      const last = all.at(-1);
      if (!last) return;
      last.points.push(at(x, y));
      last.curved = true;
    },
    closePath: () => {
      const points = all.at(-1)?.points;
      if (points) points.push(points[0]);
    },
  });
  return all.filter(({points}) => points.length > 1 && points.length < 1000);
}

function toHex(space: Mupdf.ColorSpace, color: number[]): string {
  let rgb: number[];
  if (space.isGray()) rgb = [color[0], color[0], color[0]];
  else if (space.isCMYK()) rgb = color.slice(0, 3).map(part => (1 - part) * (1 - color[3]));
  else if (color.length === 3) rgb = color;
  // A spot colour: how much ink there is says how dark it is.
  else rgb = Array<number>(3).fill(1 - color[0]);
  const part = (value: number) =>
    Math.round(Math.min(1, Math.max(0, value)) * 255)
      .toString(16)
      .padStart(2, '0');
  return rgb.map(part).join('');
}
