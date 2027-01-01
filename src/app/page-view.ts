import {
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';

import type {Client} from './pdf/client';
import {turnMatrix} from './pdf/geometry';
import {LINE_HEIGHT, type Mark, type PageSize, type PageSpec} from './pdf/model';

export interface MarkChange {
  id: number;
  /** The same for all changes of one drag. */
  gesture: number;
  patch: {x?: number; y?: number; width?: number; height?: number};
}

let gestures = 0;

/** A page with the marks on it, as wide as asked. Only drawn while near the screen. */
@Component({
  selector: 'app-page-view',
  host: {
    class: 'relative block overflow-hidden bg-white shadow ring-1 ring-slate-300',
    '[style.width.px]': 'width()',
    '[style.height.px]': 'view().height * scale()',
  },
  template: `
    <canvas #canvas class="absolute inset-0 h-full w-full"></canvas>
    <div
      class="absolute top-0 left-0 h-0 w-0 origin-top-left"
      [style.transform]="'scale(' + scale() + ')'"
    >
      @for (mark of ordered(); track mark.id) {
        <div class="absolute top-0 left-0 h-0 w-0 origin-top-left" [style.transform]="turn(mark)">
          <div
            class="absolute box-border select-none"
            [class.touch-none]="editable()"
            [class.cursor-move]="editable()"
            [class.outline-dashed]="editable()"
            [class.pointer-events-none]="!editable()"
            [style.outline-width.px]="(active() === mark.id ? 2 : 1) / scale()"
            [style.outline-color]="active() === mark.id ? '#2563eb' : '#94a3b8'"
            [style.left.px]="mark.x"
            [style.top.px]="mark.y"
            [style.width.px]="mark.kind === 'text' ? null : mark.width"
            [style.height.px]="mark.kind === 'text' ? null : mark.height"
            [attr.data-mark]="mark.kind"
            (pointerdown)="grab($event, mark, false)"
          >
            @switch (mark.kind) {
              @case ('text') {
                <div
                  class="whitespace-pre"
                  style="font-family: Helvetica, Arial, 'Liberation Sans', sans-serif"
                  [style.font-size.px]="mark.size"
                  [style.line-height]="lineHeight"
                  [style.min-height.px]="mark.size * lineHeight"
                  [style.min-width.px]="mark.size / 2"
                  [style.color]="mark.color"
                >
                  {{ mark.text }}
                </div>
              }
              @case ('image') {
                <img class="block h-full w-full" draggable="false" [src]="mark.url" alt="" />
              }
              @case ('cover') {
                <div class="h-full w-full bg-white"></div>
              }
            }
            @if (editable() && active() === mark.id && mark.kind !== 'text') {
              <div
                class="absolute -right-1.5 -bottom-1.5 h-3 w-3 cursor-nwse-resize touch-none rounded-full bg-blue-600"
                [style.transform]="'scale(' + 1 / scale() + ')'"
                (pointerdown)="grab($event, mark, true)"
              ></div>
            }
          </div>
        </div>
      }
    </div>
  `,
})
export class PageView {
  readonly client = input.required<Client>();
  readonly page = input.required<PageSpec>();
  /** The page before any turning here. */
  readonly size = input.required<PageSize>();
  readonly width = input.required<number>();
  readonly editable = input(false);
  readonly active = input<number>();
  readonly picked = output<number>();
  readonly changed = output<MarkChange>();

  readonly lineHeight = LINE_HEIGHT;
  readonly view = computed(() => turned(this.size(), this.page().turns));
  readonly scale = computed(() => this.width() / this.view().width);
  /** Covers go below the rest, as in the exported file. */
  readonly ordered = computed(() => {
    const isCover = (mark: Mark) => Number(mark.kind === 'cover');
    return this.page().marks.toSorted((a, b) => isCover(b) - isCover(a));
  });

  private readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('canvas');
  private readonly visible = signal(false);
  private readonly picture = computed(
    () => {
      const {source, index, turns} = this.page();
      const scale = this.scale() * Math.min(devicePixelRatio, 2);
      return {source, index, turns, scale};
    },
    {equal: (a, b) => JSON.stringify(a) === JSON.stringify(b)},
  );

  constructor() {
    const observer = new IntersectionObserver(
      entries => this.visible.set(entries.at(-1)!.isIntersecting),
      {rootMargin: '400px'},
    );
    observer.observe(inject<ElementRef<HTMLElement>>(ElementRef).nativeElement);
    inject(DestroyRef).onDestroy(() => observer.disconnect());

    effect(onCleanup => {
      if (!this.visible()) return;
      const {source, index, turns, scale} = this.picture();
      const canvas = this.canvas().nativeElement;
      let stale = false;
      onCleanup(() => (stale = true));
      this.client()
        .render(source, index, turns, scale)
        .then(
          bitmap => {
            if (stale) return bitmap.close();
            [canvas.width, canvas.height] = [bitmap.width, bitmap.height];
            canvas.getContext('bitmaprenderer')!.transferFromImageBitmap(bitmap);
          },
          error => console.error(error),
        );
    });
  }

  turn(mark: Mark): string {
    return `matrix(${this.matrix(mark).join()})`;
  }

  grab(event: PointerEvent, mark: Mark, resize: boolean) {
    if (!this.editable() || event.button !== 0) return;
    event.stopPropagation();
    this.picked.emit(mark.id);
    const target = event.currentTarget as HTMLElement;
    target.setPointerCapture(event.pointerId);
    const gesture = ++gestures;
    const [a, b, c, d] = this.matrix(mark);
    const move = ({clientX, clientY}: PointerEvent) => {
      const dx = (clientX - event.clientX) / this.scale();
      const dy = (clientY - event.clientY) / this.scale();
      // The matrix only turns, so its transpose turns back.
      const [x, y] = [a * dx + b * dy, c * dx + d * dy];
      this.changed.emit({id: mark.id, gesture, patch: patchOf(mark, x, y, resize)});
    };
    const stop = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', stop);
      target.removeEventListener('pointercancel', stop);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', stop);
    target.addEventListener('pointercancel', stop);
  }

  private matrix(mark: Mark) {
    const {width, height} = turned(this.size(), mark.turns);
    return turnMatrix([0, 0, width, height], (this.page().turns - mark.turns + 4) % 4);
  }
}

function patchOf(mark: Mark, dx: number, dy: number, resize: boolean): MarkChange['patch'] {
  if (!resize || mark.kind === 'text') return {x: mark.x + dx, y: mark.y + dy};
  const width = Math.max(8, mark.width + dx);
  // Pictures keep their shape.
  const height =
    mark.kind === 'image' ? (width * mark.height) / mark.width : Math.max(8, mark.height + dy);
  return {width, height};
}

export function turned({width, height}: PageSize, turns: number): PageSize {
  return turns % 2 ? {width: height, height: width} : {width, height};
}
