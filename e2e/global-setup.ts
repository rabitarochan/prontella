// サーバーが立ち上がったあと (Playwright は webServer を先に起動する)、テスト用の
// リポジトリーを登録する。

import { APP, REPOS, repoDir } from './env';

export default async function globalSetup(): Promise<void> {
  for (const name of REPOS) {
    const res = await fetch(`${APP}/api/repos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: repoDir(name) }),
    });
    if (!res.ok) throw new Error(`repo ${name} を登録できません: ${res.status} ${await res.text()}`);
  }
}
