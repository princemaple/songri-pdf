import {strToU8, zip} from 'fflate';

import type {OutputFile} from './pdf/model';

const TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  txt: 'text/plain;charset=utf-8',
  zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/** Downloads one file as it is, and several as a ZIP. */
export async function download(name: string, files: OutputFile[]): Promise<void> {
  const file = files.length === 1 ? files[0] : {name: `${name}.zip`, data: await pack(files)};
  const type = TYPES[file.name.split('.').pop()!];
  const url = URL.createObjectURL(new Blob([file.data as Uint8Array<ArrayBuffer>], {type}));
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export const textFile = (name: string, text: string): OutputFile => ({name, data: strToU8(text)});

function pack(files: OutputFile[]): Promise<Uint8Array> {
  const entries = Object.fromEntries(files.map(file => [file.name, file.data]));
  return new Promise((resolve, reject) =>
    // PDFs and pictures are compressed already.
    zip(entries, {level: 0}, (error, data) => (error ? reject(error) : resolve(data))),
  );
}

export interface Picture {
  data: Uint8Array;
  width: number;
  height: number;
}

/** Redraws a picture, which applies the rotation cameras store and turns any format into PNG or JPEG. */
export async function readPicture(file: Blob): Promise<Picture> {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  const {width, height} = bitmap;
  [canvas.width, canvas.height] = [width, height];
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
  bitmap.close();
  const type = file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
  const blob = await new Promise<Blob | null>(done => canvas.toBlob(done, type, 0.92));
  if (!blob) throw new Error('unreadable');
  return {data: new Uint8Array(await blob.arrayBuffer()), width, height};
}
