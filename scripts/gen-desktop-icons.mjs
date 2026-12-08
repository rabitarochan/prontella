// Mori のアイコン (緑の角丸に木のシルエット。木 1 本 = worktree 1 つ) を生成する。
// 図柄の座標はここ 1 か所 (TREE / RADIUS) に置き、各出力はすべてここから作る:
//   electron/assets/icon.ico      アプリ / インストーラー / タスクバー (16〜256px を同梱)
//   electron/assets/icon.png      ウィンドウ (256px)
//   electron/assets/tray.png      トレイ (16px / 32px。Electron の倍率サフィックス規則で DPI に応じて選ばれる)
//   client/public/favicon.svg     Web 版のタブ
// 左ペインのロゴ (client/src/components/MoriMark.tsx) も同じ座標で木だけを描いている。
// 使い方: node scripts/gen-desktop-icons.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const assets = path.join(root, 'electron', 'assets');
const BG = '#2f7f69'; // アクセント (light)
const FG = '#8cd2bc'; // ミント (dark のアクセント)

// 正規化座標 (0..1)。canopy は頂点と底辺の三角形、trunk は幹の矩形
const RADIUS = 0.2; // 角丸の半径
const TREE = {
  apex: [0.5, 0.16],
  baseY: 0.66,
  halfWidth: 0.3,
  trunk: { x0: 0.435, x1: 0.565, y1: 0.84 },
};

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** 正規化座標の 1 点の色。null は透明 */
function shade(x, y) {
  const cx = Math.min(Math.max(x, RADIUS), 1 - RADIUS);
  const cy = Math.min(Math.max(y, RADIUS), 1 - RADIUS);
  if ((x - cx) ** 2 + (y - cy) ** 2 > RADIUS * RADIUS) return null;
  const [ax, ay] = TREE.apex;
  const canopy =
    y >= ay && y <= TREE.baseY && Math.abs(x - ax) <= ((y - ay) / (TREE.baseY - ay)) * TREE.halfWidth;
  const { x0, x1, y1 } = TREE.trunk;
  const trunk = y > TREE.baseY && y <= y1 && x >= x0 && x <= x1;
  return canopy || trunk ? rgb(FG) : rgb(BG);
}

function png(size) {
  const ss = 4; // 4x4 スーパーサンプリングでアンチエイリアス
  const rows = [];
  for (let py = 0; py < size; py++) {
    const row = Buffer.alloc(1 + size * 4); // 先頭はフィルター種別 0
    for (let px = 0; px < size; px++) {
      let rr = 0, gg = 0, bb = 0, aa = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = shade((px + (sx + 0.5) / ss) / size, (py + (sy + 0.5) / ss) / size);
          if (!c) continue;
          rr += c[0]; gg += c[1]; bb += c[2]; aa++;
        }
      }
      const o = 1 + px * 4;
      if (aa) {
        row[o] = Math.round(rr / aa);
        row[o + 1] = Math.round(gg / aa);
        row[o + 2] = Math.round(bb / aa);
      }
      row[o + 3] = Math.round((aa / (ss * ss)) * 255);
    }
    rows.push(row);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** PNG を詰めた ICO (Windows Vista 以降はどのサイズも PNG のまま読める)。 */
function ico(sizes) {
  const images = sizes.map(png);
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2); // 種別 1 = アイコン
  header.writeUInt16LE(sizes.length, 4);
  let offset = 6 + 16 * sizes.length;
  const entries = sizes.map((size, i) => {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size; // 0 = 256
    e[1] = size >= 256 ? 0 : size;
    e.writeUInt16LE(1, 4); // planes
    e.writeUInt16LE(32, 6); // bpp
    e.writeUInt32LE(images[i].length, 8);
    e.writeUInt32LE(offset, 12);
    offset += images[i].length;
    return e;
  });
  return Buffer.concat([header, ...entries, ...images]);
}

function svg() {
  const p = (v) => +(v * 100).toFixed(2);
  const [ax, ay] = TREE.apex;
  const { x0, x1, y1 } = TREE.trunk;
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">',
    `<rect width="100" height="100" rx="${p(RADIUS)}" fill="${BG}"/>`,
    `<path fill="${FG}" d="M${p(ax)} ${p(ay)}L${p(ax + TREE.halfWidth)} ${p(TREE.baseY)}H${p(x1)}V${p(y1)}H${p(x0)}V${p(TREE.baseY)}H${p(ax - TREE.halfWidth)}Z"/>`,
    '</svg>',
    '',
  ].join('\n');
}

const outputs = [
  [path.join(assets, 'icon.ico'), ico([16, 24, 32, 48, 64, 128, 256])],
  [path.join(assets, 'icon.png'), png(256)],
  [path.join(assets, 'tray.png'), png(16)],
  [path.join(assets, 'tray@2x.png'), png(32)],
  [path.join(root, 'client', 'public', 'favicon.svg'), svg()],
];
for (const [file, data] of outputs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  console.log(`wrote ${path.relative(root, file)}`);
}
