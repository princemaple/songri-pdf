import type {RunStyle} from '../pdf/content';

const KNOWN: [RegExp, string][] = [
  [/arialnarrow/, 'Arial Narrow'],
  [/arial/, 'Arial'],
  [/calibri/, 'Calibri'],
  [/cambria/, 'Cambria'],
  [/verdana/, 'Verdana'],
  [/tahoma/, 'Tahoma'],
  [/georgia/, 'Georgia'],
  [/segoe/, 'Segoe UI'],
  [/couriernew|courier/, 'Courier New'],
  [/times/, 'Times New Roman'],
];
const KNOWN_CJK: [RegExp, string][] = [
  [/yahei|msyh/, 'Microsoft YaHei'],
  [/simhei/, 'SimHei'],
  [/dengxian/, 'DengXian'],
  [/kaiti|simkai/, 'KaiTi'],
  [/fangsong|simfang/, 'FangSong'],
  [/song|simsun/, 'SimSun'],
];
const LATIN = {sans: 'Arial', serif: 'Times New Roman', mono: 'Courier New'};
const CJK = {sans: 'DengXian', serif: 'SimSun', mono: 'SimSun'};

/** The font of the PDF if most computers have it, or one like it. */
export function fontsOf({font, family}: RunStyle): {latin: string; cjk: string} {
  const name = font.toLowerCase().replace(/[^a-z]/g, '');
  const find = (known: [RegExp, string][]) => known.find(([pattern]) => pattern.test(name))?.[1];
  return {latin: find(KNOWN) ?? LATIN[family], cjk: find(KNOWN_CJK) ?? CJK[family]};
}
