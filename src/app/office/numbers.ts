export interface CellNumber {
  value: number;
  /** An Excel number format that shows it as it was. */
  format: string;
}

const PATTERN =
  /^(\()?([-−+])?(US\$|HK\$|RMB|CNY|USD|EUR|[$¥￥€£])?\s*([-−])?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(%)?(\))?$/;

/** Reads text as a number if nothing gets lost by it. */
export function readNumber(text: string): CellNumber | undefined {
  const match = PATTERN.exec(text.trim());
  if (!match) return undefined;
  const [, open, sign, currency, innerSign, whole, decimals = '', percent, close] = match;
  if (!!open !== !!close) return undefined;
  const digits = whole.replaceAll(',', '');
  // Codes such as 00123, and numbers longer than Excel can hold.
  if (/^0\d/.test(digits) || digits.length + decimals.length > 15 || sign === '+') return undefined;
  const negative = open || sign === '-' || sign === '−' || innerSign;
  let value = Number(digits + decimals);
  if (percent) value = Number((value / 100).toPrecision(15));
  let format = whole.includes(',') ? '#,##0' : '0';
  if (decimals) format += `.${'0'.repeat(decimals.length - 1)}`;
  if (percent) format += '%';
  if (currency) format = `"${currency}"${format}`;
  if (open) format = `${format};(${format})`;
  return {value: negative ? -value : value, format};
}
