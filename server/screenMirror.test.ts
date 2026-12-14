import { describe, expect, it } from 'vitest';
import { ScreenMirror } from './screenMirror.js';

const ESC = '\x1b';

function snapshot(m: ScreenMirror): Promise<string> {
  return new Promise((resolve) => m.snapshot(resolve));
}

describe('ScreenMirror', () => {
  it('text: 最後の空でない行から n 行を色なしで返し、折り返しは 1 行に戻す', async () => {
    const m = new ScreenMirror(10, 8, 100);
    m.write(`one\r\n${ESC}[31mtwo${ESC}[0m\r\n${'x'.repeat(15)}\r\n`);
    const text = (n: number) => new Promise<string>((resolve) => m.text(n, resolve));
    // 8 行の画面: one / two / x×10 / x×5 (折り返し) / 空 ×4 — 下の空行は数えない
    expect(await text(3)).toBe(`two\n${'x'.repeat(15)}`);
    expect(await text(100)).toBe(`one\ntwo\n${'x'.repeat(15)}`);
    m.dispose();
    expect(await text(5)).toBe('');
  });

  it('serializes written text after the write queue drains', async () => {
    const m = new ScreenMirror(40, 10, 100);
    m.write('hello\r\nworld\r\n');
    const out = await snapshot(m);
    expect(out).toContain('hello');
    expect(out).toContain('world');
    m.dispose();
  });

  it('collapses repeated in-place redraws to what is visible', async () => {
    const m = new ScreenMirror(80, 24, 1000);
    // Ink 風: 5 行のブロックを 200 回描き直す (生出力なら ~200 × 5 × 80 文字)
    let raw = '';
    for (let i = 0; i < 5; i++) raw += `row ${i}`.padEnd(80) + '\r\n';
    m.write(raw);
    for (let t = 1; t <= 200; t++) {
      let frame = `${ESC}[5A`;
      // 可視幅を 80 に揃えてから色を付ける (ESC を含めて pad すると桁溢れで折り返す)
      for (let i = 0; i < 5; i++) frame += `${ESC}[3${i + 1}m${`row ${i} tick ${t}`.padEnd(80)}${ESC}[0m\r\n`;
      raw += frame;
      m.write(frame);
    }
    const out = await snapshot(m);
    expect(out).toContain('tick 200');
    expect(out).not.toContain('tick 199');
    expect(out.length).toBeLessThan(raw.length / 20);
    m.dispose();
  });

  it('keeps tracked DEC modes (bracketed paste) in the snapshot', async () => {
    const m = new ScreenMirror(40, 5, 10);
    m.write(`${ESC}[?2004h`);
    const out = await snapshot(m);
    expect(out).toContain(`${ESC}[?2004h`);
    m.dispose();
  });

  it('follows resize', async () => {
    const m = new ScreenMirror(40, 5, 10);
    m.resize(100, 30);
    expect(m.cols).toBe(100);
    expect(m.rows).toBe(30);
    m.write('x');
    expect((await snapshot(m)).includes('x')).toBe(true);
    m.dispose();
  });

  it('reports OSC 0 / OSC 2 titles', async () => {
    const m = new ScreenMirror(40, 5, 10);
    const seen: string[] = [];
    m.onTitleChange((t) => seen.push(t));
    m.write(`${ESC}]0;shell\x07`);
    m.write(`${ESC}]2;Claude — running tests\x1b\\`);
    await snapshot(m);
    expect(seen).toEqual(['shell', 'Claude — running tests']);
    m.dispose();
  });

  it('ignores writes and snapshots after dispose', async () => {
    const m = new ScreenMirror(40, 5, 10);
    m.dispose();
    expect(() => m.write('a')).not.toThrow();
    let called = false;
    m.snapshot(() => {
      called = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(called).toBe(false);
  });
});
