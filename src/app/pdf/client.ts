import type {Level} from './compress';
import type {PageContent} from './content';
import type {Compressed, Line, OutputFile, PageSize, PageSpec, Removal, Request} from './model';

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** Talks to the worker that runs MuPDF. */
export class Client {
  private readonly worker = new Worker(new URL('./pdf.worker', import.meta.url), {type: 'module'});
  private readonly pending = new Map<number, Pending>();
  private lastId = 0;

  constructor() {
    this.worker.onmessage = ({data}) => {
      const request = this.pending.get(data.id);
      this.pending.delete(data.id);
      if (data.error !== undefined) request?.reject(new Error(data.error));
      else request?.resolve(data.result);
    };
    this.worker.onerror = event => {
      for (const {reject} of this.pending.values()) reject(new Error(event.message));
      this.pending.clear();
    };
  }

  open(source: number, data: Uint8Array, image: boolean, password?: string): Promise<PageSize[]> {
    return this.send({type: 'open', source, data, image, password});
  }

  lines(source: number, index: number): Promise<Line[]> {
    return this.send({type: 'lines', source, index});
  }

  render(
    source: number,
    index: number,
    turns: number,
    scale: number,
    without: Removal[],
  ): Promise<ImageBitmap> {
    return this.send({type: 'render', source, index, turns, scale, without});
  }

  pdf(groups: PageSpec[][]): Promise<OutputFile[]> {
    return this.send({type: 'pdf', groups});
  }

  raster(pages: PageSpec[], format: 'png' | 'jpg', dpi: number): Promise<OutputFile[]> {
    return this.send({type: 'raster', pages, format, dpi});
  }

  text(pages: PageSpec[]): Promise<string> {
    return this.send({type: 'text', pages});
  }

  images(pages: PageSpec[]): Promise<OutputFile[]> {
    return this.send({type: 'images', pages});
  }

  compress(pages: PageSpec[], level: Level): Promise<Compressed> {
    return this.send({type: 'compress', pages, level});
  }

  content(pages: PageSpec[]): Promise<PageContent[]> {
    return this.send({type: 'content', pages});
  }

  private send<T>(request: Request): Promise<T> {
    const id = ++this.lastId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {resolve: resolve as Pending['resolve'], reject});
      this.worker.postMessage({id, request});
    });
  }
}
