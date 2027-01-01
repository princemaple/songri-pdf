import {strToU8, zipSync} from 'fflate';

export const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
/** Office measures pictures in these. */
export const EMU = 12_700;

export function escape(text: string): string {
  return (
    text
      // XML cannot hold these, and Office calls the file damaged.
      // oxlint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
      .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
  );
}

/** Links to other parts, by id. */
export class Links {
  private readonly items: string[] = [];

  add(type: string, target: string): string {
    const id = `rId${this.items.length + 1}`;
    this.items.push(
      `<Relationship Id="${id}" Type="${OFFICE}/${type}" Target="${escape(target)}"/>`,
    );
    return id;
  }

  get size() {
    return this.items.length;
  }

  toString() {
    return `${XML}<Relationships xmlns="${PACKAGE}/relationships">${this.items.join('')}</Relationships>`;
  }
}

/** Word and Excel files are ZIP files with a list of what is in them. */
export function pack(
  main: string,
  types: Record<string, string>,
  files: Record<string, string | Uint8Array>,
): Uint8Array {
  const overrides = Object.entries(types).map(
    ([path, type]) =>
      `<Override PartName="/${path}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`,
  );
  const links = new Links();
  links.add('officeDocument', main);
  const all: Record<string, string | Uint8Array> = {
    '[Content_Types].xml': `${XML}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>${overrides.join('')}</Types>`,
    '_rels/.rels': `${links}`,
    ...files,
  };
  return zipSync(
    Object.fromEntries(
      Object.entries(all).map(([path, data]) => [
        path,
        typeof data === 'string' ? strToU8(data) : ([data, {level: 0}] as const),
      ]),
    ) as Parameters<typeof zipSync>[0],
  );
}
