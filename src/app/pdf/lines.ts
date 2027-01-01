import type * as Mupdf from 'mupdf';

import {type Matrix, turnMatrix} from './geometry';
import {BASELINE, type Line, type TextStyle} from './model';

export interface Char {
  char: string;
  origin: Mupdf.Point;
  quad: Mupdf.Quad;
  style: Omit<TextStyle, 'stretch'> & {font: string};
}

const LIGATURES: Record<string, string> = {ﬀ: 'ff', ﬁ: 'fi', ﬂ: 'fl', ﬃ: 'ffi', ﬄ: 'ffl'};

/** Scans made searchable have text, but it is invisible: what one sees is the picture. */
export function isScan(mupdf: typeof Mupdf, list: Mupdf.DisplayList): boolean {
  let [shown, hidden] = [0, 0];
  const device = new mupdf.Device({
    fillText: () => void shown++,
    strokeText: () => void shown++,
    clipText: () => void shown++,
    ignoreText: () => void hidden++,
  });
  list.run(device, mupdf.Matrix.identity);
  device.close();
  device.destroy();
  return hidden > 0 && !shown;
}

/** Goes through the lines of a page, with the quarter turns that make each upright, or -1. */
export function readChars(
  text: Mupdf.StructuredText,
  bounds: Mupdf.Rect,
  use: (chars: Char[], turns: number) => void,
) {
  let turns = -1;
  let chars: Char[] = [];
  text.walk({
    beginLine: (_bbox, wmode, [dx, dy]) => {
      chars = [];
      turns = wmode
        ? -1
        : [0, 1, 2, 3].findIndex(turn => {
            const [a, b, c, d] = turnMatrix(bounds, turn);
            return a * dx + c * dy > 0.999 && Math.abs(b * dx + d * dy) < 0.02;
          });
    },
    onChar: (char, origin, font, size, quad, color) => {
      chars.push({char: LIGATURES[char] ?? char, origin, quad, style: styleOf(font, size, color)});
    },
    endLine: () => {
      if (chars.length) use(chars, turns);
    },
  });
}

/** Pieces of text in one style. Table cells and labels on one line come apart. */
export function readLines(text: Mupdf.StructuredText, bounds: Mupdf.Rect): Line[] {
  const lines: Line[] = [];
  readChars(text, bounds, (all, turns) => {
    if (turns < 0) return;
    let chars: Char[] = [];
    const flush = () => {
      lines.push(...toLine(chars, turns, turnMatrix(bounds, turns)));
      chars = [];
    };
    for (const next of all) {
      const last = chars.at(-1);
      if (last) {
        const {origin, style, char} = next;
        const gap = Math.hypot(origin[0] - last.quad[2], origin[1] - last.origin[1]);
        const same =
          style.bold === last.style.bold &&
          style.color === last.style.color &&
          Math.abs(style.size - last.style.size) < 0.1;
        if (gap > style.size * 1.2 && turns === 0) flush();
        else if (!same && char.trim()) flush();
      }
      chars.push(next);
    }
    flush();
  });
  return lines;
}

function toLine(chars: Char[], turns: number, matrix: Matrix): Line[] {
  const first = chars.findIndex(({char}) => char.trim());
  if (first < 0) return [];
  const used = chars.slice(first, chars.findLastIndex(({char}) => char.trim()) + 1);
  const turn = (x: number, y: number) => [
    matrix[0] * x + matrix[2] * y + matrix[4],
    matrix[1] * x + matrix[3] * y + matrix[5],
  ];
  const corners = used.flatMap(({quad}) => [0, 2, 4, 6].map(at => turn(quad[at], quad[at + 1])));
  const [xs, ys] = [corners.map(([x]) => x), corners.map(([, y]) => y)];
  // Long lines are fine here, but spreading very many arguments is not.
  const [x0, x1] = [xs.reduce((a, b) => Math.min(a, b)), xs.reduce((a, b) => Math.max(a, b))];
  const [y0, y1] = [ys.reduce((a, b) => Math.min(a, b)), ys.reduce((a, b) => Math.max(a, b))];
  // Chinese text often has its digits in another font; the family comes from the letters and digits.
  const {font: _font, ...style} = (used.find(({char}) => /[\w]/.test(char)) ?? used[0]).style;
  const [x, baseline] = turn(...used[0].origin);
  return [
    {
      ...style,
      stretch: 1,
      turns,
      x,
      y: baseline - BASELINE * style.size,
      text: used.map(({char}) => char).join(''),
      box: {x: x0, y: y0, width: x1 - x0, height: y1 - y0},
    },
  ];
}

function styleOf(font: Mupdf.Font, size: number, color: Mupdf.Color): Char['style'] {
  const name = font.getName();
  const [r, g, b] = color.length === 3 ? color : [0, 0, 0];
  const serif = font.isSerif() || /times|roman|serif|song|simsun|georgia|garamond/i.test(name);
  const sans = /arial|helvetica|sans|hei|calibri|verdana|tahoma/i.test(name);
  return {
    font: name.replace(/^[A-Z]{6}\+/, ''),
    size: Math.round(size * 100) / 100,
    color: `#${[r, g, b]
      .map(part =>
        Math.round(part * 255)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')}`,
    family:
      font.isMono() && !/hei|song|sun/i.test(name) ? 'mono' : serif && !sans ? 'serif' : 'sans',
    bold: font.isBold() || /bold|black|heavy/i.test(name),
    italic: font.isItalic() || /italic|oblique/i.test(name),
  };
}
