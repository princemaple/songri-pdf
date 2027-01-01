export type Matrix = [number, number, number, number, number, number];

/** From the page as it is to the page turned clockwise, with its top left back at the origin. */
export function turnMatrix(
  [x0, y0, x1, y1]: [number, number, number, number],
  turns: number,
): Matrix {
  const matrices: Matrix[] = [
    [1, 0, 0, 1, -x0, -y0],
    [0, 1, -1, 0, y1, -x0],
    [-1, 0, 0, -1, x1, y1],
    [0, -1, 1, 0, -y0, x1],
  ];
  return matrices[turns];
}
