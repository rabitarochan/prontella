// デスクトップ版の preload (sandbox のため CommonJS)。
// タイトルバー統合のウィンドウボタンの記号色を、アプリのテーマ (html.dark) に追従させる。
// 色は CSS 変数 --fg を canvas に塗って sRGB に落とす (テーマは oklch で定義されており、
// Electron の setTitleBarOverlay は oklch を解釈できないため)。
const { ipcRenderer } = require('electron');

function toRgb(cssColor) {
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = cssColor;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

function sendColors() {
  const fg = getComputedStyle(document.documentElement).getPropertyValue('--fg').trim();
  const symbolColor = fg && toRgb(fg);
  if (symbolColor) ipcRenderer.send('mori:titlebar-colors', { symbolColor });
}

window.addEventListener('DOMContentLoaded', () => {
  sendColors();
  new MutationObserver(sendColors).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
});
