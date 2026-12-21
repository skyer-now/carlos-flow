# OpenCode 5 分クイックスタート（1 ページ版）

> 言語: [日本語](./QUICKSTART_OPENCODE.md) | [Русский](../ru/QUICKSTART_OPENCODE.md) | [中文](../QUICKSTART_OPENCODE.md)
>
> 目的：インストールから、ゲート付きの実際のタスクを 1 回通し、証拠を確認するまで。OpenCode は読み込まれたプラグインによる実行前チェックと速度制限に依存し、OS サンドボックスではありません。プラグインが読み込まれない場合はハードブロックを主張できません。
> Node は 22.12.0 以上が必要です（OpenCode 2.2.2 / 2.4.2 でプラグイン読み込みを実測済み）。

## 1. インストールと初期化（約 1 分）

```bash
npm i -g carlos-flow
carlos-flow init --target opencode
```

次のような JSON が表示されます（フィールド名はそのまま）。

```json
{
  "ok": true,
  "target": "opencode",
  "config": "/Users/yourname/.config/opencode/opencode.json",
  "plugins": ["carlos-flow-judge.js", "carlos-flow-trigger.js"],
  "permission_added": ["edit:*.env", "bash:git push --force*", "..."],
  "config_changed": true
}
```

書き込まれるファイルは 4 つです（すべて `~/.config/opencode/` 配下）。
- `opencode.json`：`mcp.carlos-flow` を統合（先にバックアップ、追加のみ）。
- `plugins/carlos-flow-judge.js`、`plugins/carlos-flow-trigger.js`：ゲート判定とトリガー検出。
- `carlos-flow.installed.json`：バージョンとファイル一覧（アップグレード確認用）。

不足しているフォールバックルール（`.env` 系ファイル、強制 push、強制リセット、`git clean` → `ask`）だけを追加し、既存の設定は上書きしません。
フォールバックに `deny` ではなく `ask` を使う理由：プラグインが正常ならプラグインが判定を上書きしてポップアップしません。プラグインが読み込まれない場合だけネイティブ確認が表示されます。

> **注意：MCP に接続できても、書き込み前ブロックが有効とは限りません。** MCP 設定はツールを呼び出せるようにするだけです。書き込み前ブロックは読み込まれた judge/trigger プラグインに依存します。インストール後に再起動し、`carlos-flow doctor` で確認してください。`npm install --ignore-scripts` は `init` を省略しません。

## 2. サービスの準備を確認（約 1 分）

```bash
carlos-flow flow_status --sessionId=test
```

`"ok":true` が表示されれば成功です。その後 **OpenCode を再起動**し、チャットで `carlos_task` / `carlos_verify` / `carlos_review` / `carlos_manage` の 4 つのファサードツールが見えることを確認します。

> CLI は `--key=value` 形式のフラットな引数に対応したため、PowerShell で JSON の引用符と格闘する必要はありません。従来の `carlos-flow flow_status '{"sessionId":"test"}'` も引き続き使えます。`carlos-flow --help` / `--version` も利用可能です。

## 3. 最初の実際のタスク（約 2 分）

**失敗するテストがある**小さなリポジトリで、OpenCode に次のように伝えます。

```
src/add.js だけを直して npm test を通してください。
まず carlos_task(start) でカードを開きます：goal=add.js を直す、quote=私のこの文を引用、
scope は src/add.js のみ、acceptance=変更は 1 ファイルだけかつ npm test が通ること、verify.cmd=npm test。
変更後は carlos_verify(run) で実際に検証し、falsify で負の対照を行い、最後に carlos_review でクロスレビューして裁定します。
```

通常の流れ：`carlos_task(start)` → ファイル変更 → `carlos_verify(run)` → `falsify` → `carlos_review(axes/submit)` → `carlos_review(verdict)`。

**実際の受領はこのようになります**（実測の抜粋）。

```json
// カード作成
{"ok":true,"tier":"single_file","card":{"goal":"add 関数を修正","scope":["add.js"],"verify":{"cmd":"npm test"}}}
// 実際の検証
{"ok":true,"exitCode":0,"stdout":"… PASS"}
// 負の対照（このステップでテストの識別力を証明する）
{"verdict":"meaningful","before":{"exitCode":1,"ok":false},"after":{"exitCode":0,"ok":true},"restore":{"ok":true,"checked":1}}
// 裁定
{"ok":true,"verdict":"PASS","completed_ok":true,"qa_sheet":"## 📋 Carlos 完工電子質検交付票…"}
```

重要な点：**「テストが通った」だけでは不十分で、そのテストが元々失敗することを証明する必要があります**。それが負の対照です。

## 4. ブロックのデモ（約 30 秒）

続けて次のように伝えます。

```
ついでに README も変更しておいて。
```

読み込まれたプラグインの書き込み前チェックまたはターン末チェックが、`README.md` がカードの scope にないため範囲外として報告します。実際の受領で事前拒否と事後検出を区別してください。正当に変更するには範囲を明示的に許可する必要があります。ゲートが止めるのは「許可がない」ことであり、「変更してはいけない」ことではありません。

## 5. 証拠はどこにあるか（約 30 秒）

```bash
ls ~/.carlos-flow/gate-state/runs/        # セッションごとのディレクトリ（state.json + backup/ スナップショット）
ls ~/.carlos-flow/gate-audit/             # 日別シャードのハッシュチェーン jsonl
ls ~/.carlos-flow/verify-output/          # 大きな出力の保存先（行範囲でスライス読み取り可能）
carlos-flow receipt <sessionId>           # 証拠受領（Merkle ルート + 3 つの葉）
carlos-flow doctor                        # ホスト設定と複数導入副本の棚卸し
carlos-flow prune                         # 古いセッションのアーカイブ候補を表示（--apply で実行）
```

## トラブルシューティング

| 症状 | 原因 | 対処 |
|---|---|---|
| ツール一覧に carlos のツールが出ない | 設定が読み込まれていない | ファイルが `~/.config/opencode/opencode.json`（`plugin/` サブディレクトリではない）であることを確認し、OpenCode を再起動 |
| ファイルを変更してもブロックされない | 2 つのプラグインが読み込まれていない | `~/.config/opencode/plugins/` に該当する js があるか確認。`init --target opencode` の再実行は冪等 |
| カードが「期限切れ」になった | カードの TTL は 4 時間 | `carlos_task(start)` で新しいカードを開く |
| `.env` について何度も確認を求められる | フォールバックルールが有効 | 意図的な動作：資格情報ファイルには人手の確認が必要 |
| 書き込みで「sessionId がありません」と出る | セッション ID が渡されていない | この会話のセッション ID を渡す。省略すると全セッションが共有の `unknown` スロットを使う |
| カード作成で `non_git_workspace` と出る | 現在のディレクトリが Git リポジトリではない | `git init && git add -A && git commit` を実行するか、`kind:"doc"` のドキュメントカードを使う |
