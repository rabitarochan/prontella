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
 * 公開済みのリリース (新しい順) を返す GitHub。/releases/latest は prerelease を除いた最新を指し、
 * 各リリースには electron-builder が github 配信で作る yml (版の prerelease 名、無ければ latest) が 1 本だけある
 * @param {string[]} tags
 */
function fakeGitHub(tags) {
  const ymlOf = (/** @type {string} */ tag) => `${semver.prerelease(tag)?.[0] ?? 'latest'}.yml`;
  const entries = tags
    .map((t) => `<entry><link href="https://github.com/o/r/releases/tag/${t}"/><title>${t}</title></entry>`)
    .join('');
  return {
    async request(/** @type {{ path: string }} */ { path }) {
      if (path.endsWith('/releases.atom')) return `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${entries}</feed>`;
      if (path.endsWith('/releases/latest')) return JSON.stringify({ tag_name: tags.find((t) => !semver.prerelease(t)) });
      const m = /\/download\/([^/]+)\/([^/]+)$/.exec(path);
      if (m && tags.includes(m[1]) && ymlOf(m[1]) === m[2]) {
        const v = m[1].slice(1);
        return `version: ${v}\npath: Mori-Setup-${v}.exe\nsha512: x\nfiles:\n  - url: Mori-Setup-${v}.exe\n    sha512: x\n    size: 1\n`;
      }
      throw new HttpError(404);
    },
  };
}

/** installed の版で config.json が configText のアプリが、tags を見てどの版へ更新するか (しなければ null) */
async function updateTo(/** @type {string} */ installed, /** @type {string | null} */ configText, /** @type {string[]} */ tags) {
  const updater = new AppUpdater(null, { version: installed });
  applyUpdateChannel(updater, configText);
  const provider = new GitHubProvider({ provider: 'github', owner: 'o', repo: 'r' }, updater, {
    executor: fakeGitHub(tags),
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
});
