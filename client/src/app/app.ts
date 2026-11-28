import { Component, inject } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { AppStyle } from './core/layout/app-style';

@Component({
  imports: [RouterOutlet],
  selector: 'app-root',
  template: '<router-outlet />',
})
export class App {
  constructor() {
    // Seçili stil login dahil her sayfada geçerli olsun diye en üstte başlatılır.
    inject(AppStyle);
  }
}
