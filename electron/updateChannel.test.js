// applyUpdateChannel を本物の electron-updater (AppUpdater + GitHubProvider) と偽の GitHub で確かめる。
// electron-updater を上げてチャンネルの扱いが変わったら、ここで落ちる
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { applyUpdateChannel } from './updateChannel.js';

const req = createRequire(createRequire(import.meta.url).resolve('electron-updater/package.json'));
const { AppUpdater } = req('./out/AppUpdater.js');
const { GitHubProvider } = req('./out/providers/GitHubProvider.js');
const { HttpError } = req('builder-util-runtime');
const semver = req('semver');

/**
 * 本物の GitHub と同じ形 (v0.3.0-beta.3 の公開で実測、2026-12-15) で答える偽物。
 * - releases.atom は新しい順で、下書きのままのリリースのタグも並ぶ
 * - /releases/latest はプレリリースと下書きを除いた最新
 * - electron-builder は github 配信では版から channel を引き継がないので、beta のリリースにも
 *   latest.yml しか無い (beta のアプリは beta.yml の 404 から latest.yml に落ちて読む)
 * - 下書きのファイルは公開されていない
 * @param {string[]} tags
 * @param {string[]} [drafts]
 */
function fakeGitHub(tags, drafts = []) {
  const entries = tags
    .map((t) => `<entry><link href="https://github.com/o/r/releases/tag/${t}"/><title>${t}</title></entry>`)
    .join('');
  return {
    async request(/** @type {{ path: string }} */ { path }) {
      if (path.endsWith('/releases.atom')) return `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${entries}</feed>`;
      if (path.endsWith('/releases/latest')) {
        return JSON.stringify({ tag_name: tags.find((t) => !semver.prerelease(t) && !drafts.includes(t)) });
      }
      const m = /\/download\/([^/]+)\/([^/]+)$/.exec(path);
      if (m && tags.includes(m[1]) && !drafts.includes(m[1]) && m[2] === 'latest.yml') {
        const v = m[1].slice(1);
        return `version: ${v}\npath: Mori-Setup-${v}.exe\nsha512: x\nfiles:\n  - url: Mori-Setup-${v}.exe\n    sha512: x\n    size: 1\n`;
      }
      throw new HttpError(404);
    },
  };
}

/** installed の版で config.json が configText のアプリが、tags を見てどの版へ更新するか (しなければ null) */
async function updateTo(
  /** @type {string} */ installed,
  /** @type {string | null} */ configText,
  /** @type {string[]} */ tags,
  /** @type {string[]} */ drafts = [],
) {
  const updater = new AppUpdater(null, { version: installed });
  applyUpdateChannel(updater, configText);
  const provider = new GitHubProvider({ provider: 'github', owner: 'o', repo: 'r' }, updater, {
    executor: fakeGitHub(tags, drafts),
    platform: 'win32',
  });
  const info = await provider.getLatestVersion();
  return (await updater.isUpdateAvailable(info)) ? info.version : null;
}

const BETA = '{"updateChannel":"beta"}';

describe('applyUpdateChannel', () => {
  it.each([
    // [入っている版, config.json, 公開済み (新しい順), 更新先]
    ['0.3.0', null, ['v0.4.0-beta.2', 'v0.3.0'], null], // 安定版に開発版は届かない
    ['0.3.0', '{}', ['v0.4.0', 'v0.4.0-beta.2', 'v0.3.0'], '0.4.0'],
    ['0.3.0', 'not json', ['v0.4.0-beta.2', 'v0.3.0'], null], // 壊れた config.json は安定版
    ['0.3.0', BETA, ['v0.4.0-beta.2', 'v0.3.0'], '0.4.0-beta.2'], // 安定版から開発版に入れる
    ['0.4.0-beta.1', BETA, ['v0.4.0-beta.2', 'v0.3.0'], '0.4.0-beta.2'],
    ['0.4.0-beta.2', BETA, ['v0.4.0', 'v0.4.0-beta.2', 'v0.3.0'], '0.4.0'], // 開発版にも安定版は届く
    ['0.4.0-beta.2', BETA, ['v0.3.1', 'v0.4.0-beta.2', 'v0.3.0'], null], // 安定版の緊急修正へ戻されない
    ['0.4.0-beta.2', null, ['v0.4.0-beta.3', 'v0.3.0'], null], // 開発版をやめたら、次の開発版は来ない
    ['0.4.0-beta.2', null, ['v0.4.0', 'v0.4.0-beta.3', 'v0.3.0'], '0.4.0'], // 次の安定版で安定版に戻る
  ])('%s with config %s sees %j → %s', async (installed, configText, tags, expected) => {
    expect(await updateTo(installed, configText, tags)).toBe(expected);
  });

  it('安定版のタグを push して下書きのあいだ、beta のアプリは確認に失敗するだけで何も入れない', async () => {
    const tags = ['v0.4.0', 'v0.4.0-beta.2', 'v0.3.0'];
    await expect(updateTo('0.4.0-beta.2', BETA, tags, ['v0.4.0'])).rejects.toThrow(/latest\.yml/);
    expect(await updateTo('0.3.0', null, tags, ['v0.4.0'])).toBe(null); // 安定版のアプリは下書きを見ない
  });
});
