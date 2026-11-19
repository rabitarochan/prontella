# Harvest Log — pj-product-rename

## 001: 改名は分類してから置換し、利用者データには移行コードを書く

- date: 2026-11-19
- context: 製品名を Prontella → Mori へ改名した (npm の `mori` が取られているため package 名は
  `mori-ade`)。この種の改名は 3 回目 (2026-09-01 の Claude Deck 3 → Prontella、2026-11-11 の
  分報 → Timeline)。毎回、出現箇所の洗い出しと移行の要否の判断を一からやり直していた。
- change: Why = 名前の一部は設定ディレクトリー・localStorage キー・環境変数・package 名との照合を
  兼ねていて、単純置換では「設定が消えたように見える」「メトリクスの version が黙って null になる」が
  起きる。How = 出現箇所を表で分類し (利用者データ / package 名照合 / 内部プロトコル / 表示 / 履歴)、
  決定事項 5 点を先にユーザーへ聞く。そのうえで BOM を保って一括置換し、package 名との照合箇所と
  移行リストを手で直す。最後に隔離ホームで本番ビルドを起動して移行を確かめ、localStorage は
  node の vm で確かめる。**代替案「旧環境変数 PRONTELLA_* を読み続ける」は退けた** (ユーザーの選択) —
  実機に設定が無く、互換コードを残す価値が無いため。**履歴は `harvest.md` だけ残す** (ユーザーの選択。
  Timeline への改名時と同じ扱い)。
- supersedes: —
- result: typecheck・単体テスト 1615 件・e2e 8 件が green。移行テストの mutation (移行元から
  `.prontella` を外す) で想定どおり 2 件が落ちた。隔離ホームでは、移行・タイトル・`MORI_TERM`・
  meta の version 0.2.0 まで確認できた。
