import { DOCUMENT, Injectable, effect, inject, signal } from '@angular/core';

/** Denenebilen görünümler. id, <html>'e eklenen sınıfın sonudur: style-<id> (src/themes/). */
export const APP_STYLES = [
  { id: 'default', titleKey: 'style_default', dark: false, chartColors: null },
  {
    id: 'acid-blur',
    titleKey: 'style_acid_blur',
    dark: true,
    chartColors: ['#c8ff1a', '#ff2fd0', '#00e5ff', '#7b3bff', '#ffb020', '#5dffa8', '#ff5d8f', '#9aa0ff'],
  },
] as const;

export type AppStyleId = (typeof APP_STYLES)[number]['id'];

const STORAGE_KEY = 'app-style';

/**
 * Projenin farklı tasarımlarla nasıl göründüğünü denemek için (sol menüde "Stiller").
 * Seçim tarayıcıda saklanır; tema CSS'i <html>'deki sınıfa bağlıdır, bileşenler değişmez.
 */
@Injectable({ providedIn: 'root' })
export class AppStyle {
  private readonly root = inject(DOCUMENT).documentElement;

  readonly current = signal<AppStyleId>(readStored());

  constructor() {
    effect(() => {
      const id = this.current();
      for (const style of APP_STYLES) {
        this.root.classList.toggle(`style-${style.id}`, style.id === id && id !== 'default');
      }
      localStorage.setItem(STORAGE_KEY, id);
    });
  }

  /** Grafikler koyu zeminde koyu temayla çizilir. */
  isDark(): boolean {
    return this.definition().dark;
  }

  /** Stilin kendi grafik paleti; yoksa null (CHART_COLORS kullanılır). */
  chartColors(): readonly string[] | null {
    return this.definition().chartColors;
  }

  private definition() {
    return APP_STYLES.find((style) => style.id === this.current()) ?? APP_STYLES[0];
  }
}

function readStored(): AppStyleId {
  const stored = localStorage.getItem(STORAGE_KEY);
  return APP_STYLES.some((style) => style.id === stored) ? (stored as AppStyleId) : 'default';
}
