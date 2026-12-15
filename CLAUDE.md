## Project Rules (mori)

> Added by `/fable-team:grow`. Outside the fable markers so `init` does not overwrite it.

### Verify the discriminator, not just the conclusion

判別器・ランキング・分類の提案は、**誰のものでも(レビュアー・subagent・過去の自分の記録も含めて)
全分岐の実データに当てて真理値表を自分で作ってから**採用する。推奨の結論だけでなく、
**根拠として添えられた事実主張ごと測る**。自分が発注した検証がまだ返っていないうちは、
承認ゲート(ExitPlanMode 等)を開けない。

代表例: レビュアー提案の `%(push)` 空判定は、根拠の「三角ワークフローでは非空」が誤りで、
そのまま実装すれば正常動作中のブランチを別リモートへ誤送信していた(他 4 事例は changelog 2026-07-29)。

### Commits are the release notes' only source

リリースノートはコミットログだけから書く(docs/adr/0002)。コミットの本文には、仕組みだけでなく
**利用者から見て何が変わるか**も書く。既存の利用者に作業が要る変更(設定の追加・形式の変更・
要件の引き上げ・振る舞いの変更で手を打つ必要があるもの)は、件名に `!`、本文の末尾に
`BREAKING CHANGE: <利用者がすること>` を書く。
**`main` への push は開発版(beta)の配信になる**(CI がビルドして即公開する)。
リリースの手順は `.claude/skills/pj-release-cut`。

@AGENTS.md
