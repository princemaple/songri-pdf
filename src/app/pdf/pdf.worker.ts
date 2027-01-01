import type * as Mupdf from 'mupdf';

import {Engine} from './engine';
import type {OutputFile, Request} from './model';

// MuPDF is served as is, next to its .wasm file, because it finds that file by its own URL.
const ready: Promise<Engine> = import(
  /* @vite-ignore */ new URL('/mupdf/mupdf.js', self.location.href).href
).then((module: typeof Mupdf) => new Engine(module));

// Requests are answered in the order they came, also while MuPDF is still loading.
let queue: Promise<unknown> = ready.catch(() => undefined);
self.onmessage = ({data: {id, request}}: MessageEvent<{id: number; request: Request}>) => {
  queue = queue.then(async () => {
    try {
      const {result, transfer} = await handle(await ready, request);
      self.postMessage({id, result}, transfer ?? []);
    } catch (error) {
      self.postMessage({id, error: error instanceof Error ? error.message : String(error)});
    }
  });
};

async function handle(
  engine: Engine,
  request: Request,
): Promise<{result: unknown; transfer?: Transferable[]}> {
  switch (request.type) {
    case 'open':
      return {result: engine.open(request.source, request.data, request.image, request.password)};
    case 'lines':
      return {result: engine.lines(request.source, request.index)};
    case 'render': {
      const {source, index, turns, scale, without} = request;
      const pixmap = engine.render(source, index, turns, scale, without);
      const pixels = new Uint8ClampedArray(pixmap.getPixels());
      const [width, height] = [pixmap.getWidth(), pixmap.getHeight()];
      pixmap.destroy();
      const bitmap = await createImageBitmap(new ImageData(pixels, width, height));
      return {result: bitmap, transfer: [bitmap]};
    }
    case 'pdf':
      return files(
        request.groups.map((pages, index) => ({name: `${index + 1}`, data: engine.pdf(pages)})),
      );
    case 'raster':
      return files(engine.raster(request.pages, request.format, request.dpi));
    case 'images':
      return files(engine.images(request.pages));
    case 'compress': {
      const result = engine.compress(request.pages, request.level);
      return {result, transfer: [result.data.buffer as ArrayBuffer]};
    }
    case 'content':
      return {result: engine.content(request.pages)};
    case 'text':
      return {result: engine.text(request.pages)};
  }
}

function files(result: OutputFile[]) {
  return {result, transfer: result.map(file => file.data.buffer as ArrayBuffer)};
}
