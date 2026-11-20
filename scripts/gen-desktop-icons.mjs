// デスクトップ版の仮アイコン (緑の角丸に木のシルエット) を PNG で生成する。
// 正式なアイコンができたら electron/assets/ の PNG を差し替え、このスクリプトは消してよい。
// 使い方: node scripts/gen-desktop-icons.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'electron', 'assets');
const BG = [0x2f, 0x7f, 0x69]; // アクセント (light)
const FG = [0x8c, 0xd2, 0xbc]; // ミント (dark のアクセント)

/** 正規化座標 (0..1) の 1 点の色。null は透明 */
function shade(x, y) {
  const r = 0.2; // 角丸の半径
  const cx = Math.min(Math.max(x, r), 1 - r);
  const cy = Math.min(Math.max(y, r), 1 - r);
  if ((x - cx) ** 2 + (y - cy) ** 2 > r * r) return null;
  const canopy = y >= 0.16 && y <= 0.66 && Math.abs(x - 0.5) <= ((y - 0.16) / 0.5) * 0.3;
  const trunk = y > 0.66 && y <= 0.84 && Math.abs(x - 0.5) <= 0.065;
  return canopy || trunk ? FG : BG;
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

fs.mkdirSync(outDir, { recursive: true });
// tray.png / tray@2x.png は Electron の倍率サフィックス規則で DPI に応じて選ばれる
for (const [name, size] of [['icon.png', 256], ['tray.png', 16], ['tray@2x.png', 32]]) {
  fs.writeFileSync(path.join(outDir, name), png(size));
  console.log(`wrote ${name} (${size}x${size})`);
}
