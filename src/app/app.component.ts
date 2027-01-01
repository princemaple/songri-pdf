import {CdkDrag, type CdkDragDrop, CdkDropList} from '@angular/cdk/drag-drop';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import {download, readPicture, textFile} from './files';
import {type MarkChange, PageView, turned} from './page-view';
import {Client} from './pdf/client';
import type {Level} from './pdf/compress';
import type {PageContent} from './pdf/content';
import type {Box, Line, Mark, OutputFile, PageSize, PageSpec, TextStyle} from './pdf/model';
import {STRINGS, readLanguage, saveLanguage} from './strings';

/** The AGPL asks a public site to offer its source. */
const SOURCE_URL = 'https://github.com/princemaple/songri-pdf';

interface Item extends PageSpec {
  id: number;
}
type Tool = 'select' | 'edit' | 'text' | 'cover';

@Component({
  selector: 'app-root',
  imports: [CdkDrag, CdkDropList, PageView],
  templateUrl: './app.component.html',
  styles: `
    :host {
      display: block;
      height: 100%;
    }
    .cdk-drag-placeholder {
      opacity: 0.3;
    }
  `,
  host: {
    '(window:keydown)': 'key($event)',
    '(window:beforeunload)': 'pages().length && $event.preventDefault()',
    '(window:resize)': 'measure()',
  },
})
export class AppComponent {
  readonly client = new Client();
  readonly sourceUrl = SOURCE_URL;
  readonly language = signal(readLanguage());
  readonly t = computed(() => STRINGS[this.language()]);

  readonly pages = signal<Item[]>([]);
  readonly selected = signal<ReadonlySet<number>>(new Set());
  readonly canUndo = signal(false);
  readonly busy = signal(0);
  readonly notice = signal('');
  readonly splitEvery = signal(1);
  readonly format = signal<'png' | 'jpg'>('jpg');
  readonly dpi = signal(150);
  readonly level = signal<Level>('normal');
  readonly oneSheet = signal(false);

  readonly editing = signal<number | undefined>(undefined);
  readonly tool = signal<Tool>('select');
  readonly active = signal<number | undefined>(undefined);
  readonly families = ['sans', 'serif', 'mono'] as const;
  /** The text of the page being edited, once it is read. */
  private readonly text = signal<{source: number; index: number; lines: Line[]} | undefined>(
    undefined,
  );
  /** What is left to edit: text that was replaced is a mark now. */
  readonly lines = computed<Line[] | undefined>(() => {
    const page = this.edited();
    const text = this.text();
    if (!page || text?.source !== page.source || text.index !== page.index) return undefined;
    const replaced = new Set(
      page.marks.map(mark => (mark.kind === 'text' ? mark.replaces : undefined)),
    );
    return text.lines.filter(line => !replaced.has(line.box));
  });
  readonly drawn = signal<Box | undefined>(undefined);
  private readonly stageSize = signal({width: 0, height: 0});
  private readonly stage = viewChild<ElementRef<HTMLElement>>('stage');

  /** What the buttons work on: the selected pages, or all of them. */
  readonly scope = computed(() => {
    const selected = this.pages().filter(page => this.selected().has(page.id));
    return selected.length ? selected : this.pages();
  });
  readonly editedIndex = computed(() => this.pages().findIndex(page => page.id === this.editing()));
  readonly edited = computed<Item | undefined>(() => this.pages()[this.editedIndex()]);
  readonly activeMark = computed(() =>
    this.edited()?.marks.find(mark => mark.id === this.active()),
  );
  readonly editWidth = computed(() => {
    const page = this.edited();
    if (!page) return 0;
    const {width, height} = this.viewOf(page);
    const room = this.stageSize();
    return Math.max(200, Math.min(room.width - 48, ((room.height - 48) * width) / height));
  });

  private readonly injector = inject(Injector);
  private readonly sources = new Map<number, {name: string; sizes: PageSize[]}>();
  private readonly history: Item[][] = [];
  private lastKey?: string;
  private lastId = 0;
  private lastClicked?: number;
  private noticeTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    effect(() => {
      document.documentElement.lang = this.language() === 'zh' ? 'zh-CN' : 'en';
      document.title = this.t().title;
    });
    effect(() => this.stage() && this.measure());
    effect(() => {
      const page = this.edited();
      if (!page || this.tool() !== 'edit' || untracked(this.lines)) return;
      const {source, index} = page;
      void this.work(async () => {
        this.text.set({source, index, lines: await this.client.lines(source, index)});
      });
    });
  }

  measure() {
    const stage = this.stage()?.nativeElement;
    if (stage) this.stageSize.set({width: stage.clientWidth, height: stage.clientHeight});
  }

  toggleLanguage() {
    this.language.update(language => (language === 'zh' ? 'en' : 'zh'));
    saveLanguage(this.language());
  }

  sizeOf(page: PageSpec): PageSize {
    return this.sources.get(page.source)!.sizes[page.index];
  }

  viewOf(page: PageSpec): PageSize {
    return turned(this.sizeOf(page), page.turns);
  }

  /** Pages fit in a square, whichever way they lie. */
  thumbWidth(page: PageSpec): number {
    const {width, height} = this.viewOf(page);
    return Math.round(Math.min(150, (150 * width) / height));
  }

  nameOf(page: PageSpec): string {
    return `${this.sources.get(page.source)!.name} · ${page.index + 1}`;
  }

  pick(input: HTMLInputElement) {
    const files = [...(input.files ?? [])];
    input.value = '';
    void this.openFiles(files);
  }

  drop(event: DragEvent) {
    event.preventDefault();
    void this.openFiles([...(event.dataTransfer?.files ?? [])]);
  }

  async openFiles(files: File[]) {
    for (const file of files) {
      await this.work(async () => {
        const source = ++this.lastId;
        const sizes = await this.openFile(source, file).catch(error => {
          console.error(error);
          this.say(`${this.t().unreadable}: ${file.name}`);
        });
        if (!sizes) return;
        this.sources.set(source, {name: file.name.replace(/\.[^.]+$/, ''), sizes});
        const added = sizes.map((_, index) => ({
          id: ++this.lastId,
          source,
          index,
          turns: 0,
          marks: [],
        }));
        this.change(pages => [...pages, ...added]);
      });
    }
  }

  private async openFile(source: number, file: File): Promise<PageSize[] | undefined> {
    if (file.type.startsWith('image/')) {
      return this.client.open(source, (await readPicture(file)).data, true);
    }
    const data = new Uint8Array(await file.arrayBuffer());
    let password: string | undefined;
    for (;;) {
      try {
        return await this.client.open(source, data, false, password);
      } catch (error) {
        const {message} = error as Error;
        if (message !== 'password' && message !== 'wrong-password') throw error;
        const ask = message === 'password' ? this.t().password : this.t().wrongPassword;
        const answer = prompt(`${file.name}\n${ask}`);
        if (answer === null) return undefined;
        password = answer;
      }
    }
  }

  click(event: MouseEvent, page: Item) {
    const pages = this.pages();
    const from = pages.findIndex(other => other.id === this.lastClicked);
    const to = pages.indexOf(page);
    this.selected.update(selected => {
      const next = new Set(selected);
      if (event.shiftKey && from >= 0) {
        for (const other of pages.slice(Math.min(from, to), Math.max(from, to) + 1))
          next.add(other.id);
      } else if (!next.delete(page.id)) next.add(page.id);
      return next;
    });
    this.lastClicked = page.id;
  }

  selectAll() {
    this.selected.set(new Set(this.pages().map(page => page.id)));
  }

  selectNone() {
    this.selected.set(new Set());
  }

  /** Dragging a selected page takes the other selected pages along. */
  reorder({previousIndex, currentIndex}: CdkDragDrop<unknown>) {
    if (previousIndex === currentIndex) return;
    const pages = this.pages();
    const dragged = pages[previousIndex];
    const selected = this.selected();
    const moves = (page: Item) =>
      page === dragged || (selected.has(dragged.id) && selected.has(page.id));
    const rest = pages.filter(page => page !== dragged);
    const before = rest.slice(0, currentIndex).filter(page => !moves(page));
    const after = rest.slice(currentIndex).filter(page => !moves(page));
    this.change(() => [...before, ...pages.filter(moves), ...after]);
  }

  rotate(by: 1 | 3, targets = this.scope()) {
    const ids = new Set(targets.map(page => page.id));
    this.change(pages =>
      pages.map(page => (ids.has(page.id) ? {...page, turns: (page.turns + by) % 4} : page)),
    );
  }

  removeSelected() {
    const selected = this.selected();
    if (!selected.size) return;
    this.change(pages => pages.filter(page => !selected.has(page.id)));
    this.selectNone();
  }

  clear() {
    if (!confirm(this.t().clearConfirm)) return;
    this.change(() => []);
    this.selectNone();
  }

  undo() {
    const pages = this.history.pop();
    if (pages) this.pages.set(pages);
    this.lastKey = undefined;
    this.canUndo.set(this.history.length > 0);
    const ids = new Set(this.pages().map(page => page.id));
    this.selected.update(selected => new Set([...selected].filter(id => ids.has(id))));
  }

  downloadPdf() {
    void this.save(this.t().failed, async pages => {
      const [file] = await this.client.pdf([pages]);
      return [{...file, name: `${this.baseName(pages)}.pdf`}];
    });
  }

  setSplit(value: number) {
    this.splitEvery.set(value >= 1 ? Math.floor(value) : 1);
  }

  split() {
    void this.save(this.t().failed, async pages => {
      const size = this.splitEvery();
      const groups = Array.from({length: Math.ceil(pages.length / size)}, (_, index) =>
        pages.slice(index * size, (index + 1) * size),
      );
      const digits = String(groups.length).length;
      const files = await this.client.pdf(groups);
      return files.map(({name, data}) => ({
        name: `${this.baseName(pages)}-${name.padStart(digits, '0')}.pdf`,
        data,
      }));
    });
  }

  exportPictures() {
    void this.save(this.t().failed, async pages =>
      this.prefix(pages, await this.client.raster(pages, this.format(), this.dpi())),
    );
  }

  compress() {
    return this.work(async () => {
      const pages = this.scope();
      const {before, data} = await this.client.compress(pages, this.level());
      if (data.length > before * 0.95) return this.say(this.t().compact(sizeText(before)));
      await download('', [{name: `${this.baseName(pages)}-${this.t().compressed}.pdf`, data}]);
      this.say(`${sizeText(before)} → ${sizeText(data.length)}`);
    });
  }

  toWord() {
    void this.toOffice('docx', async contents => {
      const {toWord} = await import('./office/word');
      return toWord(contents);
    });
  }

  toExcel() {
    void this.toOffice('xlsx', async contents => {
      const {toExcel} = await import('./office/excel');
      return toExcel(contents, {single: this.oneSheet(), nameOf: this.t().sheet});
    });
  }

  private toOffice(type: string, write: (contents: PageContent[]) => Promise<Uint8Array>) {
    return this.save(this.t().noText, async pages => {
      const contents = await this.client.content(pages);
      const scans = contents.filter(
        ({runs, turned}) =>
          !turned.length && !runs.some(run => run.chars.some(char => char.trim())),
      ).length;
      if (scans === contents.length) return [];
      if (scans) this.say(this.t().someScans(scans));
      return [{name: `${this.baseName(pages)}.${type}`, data: await write(contents)}];
    });
  }

  extractText() {
    void this.save(this.t().noText, async pages => {
      const text = (await this.client.text(pages)).trim();
      return text ? [textFile(`${this.baseName(pages)}.txt`, text)] : [];
    });
  }

  extractImages() {
    void this.save(this.t().noImages, async pages =>
      this.prefix(pages, await this.client.images(pages)),
    );
  }

  private prefix(pages: PageSpec[], files: OutputFile[]): OutputFile[] {
    return files.map(({name, data}) => ({name: `${this.baseName(pages)}-${name}`, data}));
  }

  private baseName(pages: PageSpec[]): string {
    return this.sources.get(pages[0].source)!.name;
  }

  private save(empty: string, make: (pages: PageSpec[]) => Promise<OutputFile[]>) {
    return this.work(async () => {
      const pages = this.scope();
      const files = await make(pages);
      if (files.length) await download(this.baseName(pages), files);
      else this.say(empty);
    });
  }

  private async work(task: () => Promise<void>) {
    this.busy.update(count => count + 1);
    try {
      await task();
    } catch (error) {
      console.error(error);
      this.say(this.t().failed);
    } finally {
      this.busy.update(count => count - 1);
    }
  }

  private say(message: string) {
    this.notice.set(message);
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => this.notice.set(''), 5000);
  }

  /** Changes with the same key, such as the steps of one drag, are undone together. */
  private change(update: (pages: Item[]) => Item[], key?: string) {
    if (!key || key !== this.lastKey) this.history.push(this.pages());
    this.lastKey = key;
    this.canUndo.set(true);
    this.pages.update(update);
  }

  edit(page: Item | undefined) {
    this.editing.set(page?.id);
    this.tool.set('select');
    this.active.set(undefined);
  }

  setTool(tool: Tool) {
    this.tool.set(tool);
    this.active.set(undefined);
  }

  /** Starts where the pointer goes down on the page: places text, or draws a cover. */
  press(event: PointerEvent) {
    const page = this.edited();
    if (!page || event.button !== 0) return;
    const target = event.currentTarget as HTMLElement;
    const scale = this.editWidth() / this.viewOf(page).width;
    const at = ({clientX, clientY}: PointerEvent) => {
      const {left, top} = target.getBoundingClientRect();
      return {x: (clientX - left) / scale, y: (clientY - top) / scale};
    };
    const start = at(event);
    if (this.tool() === 'edit') return;
    if (this.tool() === 'select') {
      this.active.set(undefined);
    } else if (this.tool() === 'text') {
      // Otherwise the browser takes the focus away from the text box that opens.
      event.preventDefault();
      const size = 14;
      this.addMark({
        kind: 'text',
        x: start.x,
        y: start.y - size / 2,
        text: this.t().sample,
        size,
        color: '#000000',
        family: 'sans',
        bold: false,
        italic: false,
        stretch: 1,
      });
      this.focusText();
    } else {
      target.setPointerCapture(event.pointerId);
      const move = (moved: PointerEvent) => {
        const end = at(moved);
        this.drawn.set({
          x: Math.min(start.x, end.x) * scale,
          y: Math.min(start.y, end.y) * scale,
          width: Math.abs(end.x - start.x) * scale,
          height: Math.abs(end.y - start.y) * scale,
        });
      };
      const stop = () => {
        target.removeEventListener('pointermove', move);
        target.removeEventListener('pointerup', stop);
        target.removeEventListener('pointercancel', stop);
        const box = this.drawn();
        this.drawn.set(undefined);
        if (!box || box.width < 4 || box.height < 4) return;
        this.addMark({
          kind: 'cover',
          x: box.x / scale,
          y: box.y / scale,
          width: box.width / scale,
          height: box.height / scale,
        });
      };
      target.addEventListener('pointermove', move);
      target.addEventListener('pointerup', stop);
      target.addEventListener('pointercancel', stop);
    }
  }

  async addPicture(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = '';
    const page = this.edited();
    if (!file || !page) return;
    const picture = await readPicture(file).catch(() => undefined);
    if (!picture) return this.say(`${this.t().unreadable}: ${file.name}`);
    const view = this.viewOf(page);
    const scale = Math.min(
      (view.width * 0.3) / picture.width,
      (view.height * 0.3) / picture.height,
    );
    const [width, height] = [picture.width * scale, picture.height * scale];
    this.addMark({
      kind: 'image',
      x: (view.width - width) / 2,
      y: (view.height - height) / 2,
      width,
      height,
      data: picture.data,
      url: URL.createObjectURL(new Blob([picture.data as Uint8Array<ArrayBuffer>])),
    });
  }

  replaceLine({box, ...line}: Line) {
    this.addMark({kind: 'text', ...line, replaces: box}, line.turns);
    this.focusText();
  }

  private focusText() {
    afterNextRender(() => document.querySelector<HTMLTextAreaElement>('#mark-text')?.select(), {
      injector: this.injector,
    });
  }

  private addMark(mark: DistributiveOmit<Mark, 'id' | 'turns'>, turns = this.edited()!.turns) {
    const id = ++this.lastId;
    this.changeMarks(marks => [...marks, {...mark, id, turns} as Mark]);
    this.tool.set('select');
    this.active.set(id);
  }

  moveMark({id, gesture, patch}: MarkChange) {
    this.patchMark(id, patch, `gesture-${gesture}`);
  }

  setText(patch: Partial<TextStyle> & {text?: string}) {
    const id = this.active()!;
    this.patchMark(id, patch, `${Object.keys(patch)}-${id}`);
  }

  setSize(value: number) {
    if (value >= 1 && value <= 500) this.setText({size: value});
  }

  private patchMark(id: number, patch: object, key: string) {
    this.changeMarks(
      marks => marks.map(mark => (mark.id === id ? ({...mark, ...patch} as Mark) : mark)),
      key,
    );
  }

  removeMark() {
    const id = this.active();
    this.changeMarks(marks => marks.filter(mark => mark.id !== id));
    this.active.set(undefined);
  }

  private changeMarks(update: (marks: Mark[]) => Mark[], key?: string) {
    const id = this.editing();
    this.change(
      pages => pages.map(page => (page.id === id ? {...page, marks: update(page.marks)} : page)),
      key,
    );
  }

  key(event: KeyboardEvent) {
    const typing = (event.target as HTMLElement).matches?.('input, textarea, select');
    if (event.key === 'Escape' && this.editing() !== undefined) {
      if (this.tool() !== 'select' || this.active() !== undefined) this.setTool('select');
      else this.edit(undefined);
    } else if (typing) {
      return;
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      if (this.editing() === undefined) this.removeSelected();
      else if (this.activeMark()) this.removeMark();
    } else if ((event.ctrlKey || event.metaKey) && event.key === 'z') {
      event.preventDefault();
      this.undo();
    } else if ((event.ctrlKey || event.metaKey) && event.key === 'a' && !this.edited()) {
      event.preventDefault();
      this.selectAll();
    }
  }
}

const sizeText = (bytes: number) =>
  bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} KB` : `${(bytes / 1e6).toFixed(1)} MB`;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
