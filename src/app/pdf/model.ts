/** Something the user put on a page. Positions are in points from the top left of the page as it was turned then. */
export type Mark = {
  id: number;
  /** Quarter turns the page had, on top of its own rotation, when the mark was made. */
  turns: number;
  x: number;
  y: number;
} & (
  | {kind: 'text'; text: string; size: number; color: string}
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

export interface PageSize {
  width: number;
  height: number;
}

export interface OutputFile {
  name: string;
  data: Uint8Array;
}

export type Request =
  | {type: 'open'; source: number; data: Uint8Array; image: boolean; password?: string}
  | {type: 'render'; source: number; index: number; turns: number; scale: number}
  | {type: 'pdf'; groups: PageSpec[][]}
  | {type: 'raster'; pages: PageSpec[]; format: 'png' | 'jpg'; dpi: number}
  | {type: 'text'; pages: PageSpec[]}
  | {type: 'images'; pages: PageSpec[]};

/** Line height of text marks, and where the baseline sits in a line, both in font sizes. */
export const LINE_HEIGHT = 1.2;
export const BASELINE = 0.95;
