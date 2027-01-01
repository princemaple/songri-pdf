import type {Level} from './compress';

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TextStyle {
  size: number;
  color: string;
  family: 'sans' | 'serif' | 'mono';
  bold: boolean;
  italic: boolean;
  /** How much wider than normal the letters are, to match a font we do not have. */
  stretch: number;
}

/** A piece of text that is in the file, all in one style. Placed like a mark, turned so that it reads upright. */
export interface Line extends TextStyle {
  turns: number;
  x: number;
  y: number;
  text: string;
  box: Box;
}

/** Something the user put on a page. Positions are in points from the top left of the page as it was turned then. */
export type Mark = {
  id: number;
  /** Quarter turns the page had, on top of its own rotation, when the mark was made. */
  turns: number;
  x: number;
  y: number;
} & (
  | ({
      kind: 'text';
      text: string;
      /** The text in the file that this takes the place of. */ replaces?: Box;
    } & TextStyle)
  | {kind: 'image'; width: number; height: number; data: Uint8Array; url: string}
  | {kind: 'cover'; width: number; height: number}
);

export interface PageSpec {
  source: number;
  index: number;
  /** Clockwise quarter turns on top of the page's own rotation. */
  turns: number;
  marks: Mark[];
}

export interface Removal {
  turns: number;
  box: Box;
}

export interface PageSize {
  width: number;
  height: number;
}

export interface Compressed {
  before: number;
  data: Uint8Array;
}

export interface OutputFile {
  name: string;
  data: Uint8Array;
}

export type Request =
  | {type: 'open'; source: number; data: Uint8Array; image: boolean; password?: string}
  | {type: 'lines'; source: number; index: number}
  | {
      type: 'render';
      source: number;
      index: number;
      turns: number;
      scale: number;
      /** Text to leave out, because something else takes its place. */
      without: Removal[];
    }
  | {type: 'pdf'; groups: PageSpec[][]}
  | {type: 'raster'; pages: PageSpec[]; format: 'png' | 'jpg'; dpi: number}
  | {type: 'text'; pages: PageSpec[]}
  | {type: 'images'; pages: PageSpec[]}
  | {type: 'content'; pages: PageSpec[]}
  | {type: 'compress'; pages: PageSpec[]; level: Level};

/** Line height of text marks, and where the baseline sits in a line, both in font sizes. */
export const LINE_HEIGHT = 1.2;
export const BASELINE = 0.95;

export const removals = (marks: Mark[]): Removal[] =>
  marks.flatMap(mark =>
    mark.kind === 'text' && mark.replaces ? [{turns: mark.turns, box: mark.replaces}] : [],
  );
