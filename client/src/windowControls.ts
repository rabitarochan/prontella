// OS のタイトルバーが無い窓 (デスクトップ版の Electron titleBarOverlay、Window Controls Overlay の PWA) では
// 右上にウィンドウボタンが重なる。そのあいだ <html> に .wco を付け、styles.css の「タイトルバー統合」節で
// 最上段をドラッグ領域にし、ボタンの下に物を置かないようにする。ブラウザーのタブでは何もしない。

// TS の lib.dom に Window Controls Overlay API が無いので、使う部分だけ型を付ける
interface WindowControlsOverlay extends EventTarget {
  readonly visible: boolean;
}

export function watchWindowControlsOverlay(): void {
  const wco = (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlay }).windowControlsOverlay;
  if (!wco) return;
  const apply = () => document.documentElement.classList.toggle('wco', wco.visible);
  apply();
  wco.addEventListener('geometrychange', apply);
}
