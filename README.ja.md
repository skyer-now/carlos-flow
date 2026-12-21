# 🛡️ Carlos Flow

[![Build Status](https://github.com/skyer-now/carlos-flow/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/skyer-now/carlos-flow/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-3.19.0-blue)](https://www.npmjs.com/package/carlos-flow)
[![npm downloads](https://img.shields.io/npm/dm/carlos-flow.svg)](https://www.npmjs.com/package/carlos-flow)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.12.0-brightgreen.svg)](https://nodejs.org)
[![MCP](https://img.shields.io/badge/MCP-1.29%2B-blue.svg)](https://modelcontextprotocol.io)
[![Glama](https://img.shields.io/badge/glama-mcp-green)](https://glama.ai/mcp/servers/skyer-now/carlos-flow)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](./LICENSE)

**言語:** [日本語ドキュメント](README.ja.md) | [English Documentation](README.en.md) | [中文说明](README.zh.md) | [Русская документация](README.ru.md)

---

**AI コーディングエージェントに「追跡可能で、検証して復元できる」中立的なガードレールを追加**

OpenCode、Claude Code、Kimi CLI、VS Code（GitHub Copilot / Kilo Code）、Cursor、Cline のいずれを使っていても、AI による変更の痕跡が残り、現場を追跡でき、復元には根拠があります。長いタスクでもコンテキスト消費を抑えられます。

> **制約はプロンプトではなくコードに書く。** ネイティブの書き込み前フックを読み込んだホストは機械的に拒否できますが、速度制限・MCP ファサード・事後監査は全ツールのハードブロックと同等ではありません。

---

## 🤔 実際によくある 3 つの失敗

| よくある失敗 | carlos-flow の対処 |
|---|---|
| ログイン API だけ直してほしいと言ったのに、リポジトリの半分をリファクタリングした | **スコープゲート**：タスクカードが許可ファイル（関数単位まで）を固定。書き込み前フックを読み込んだホストは実行前に拒否でき、その他の経路はファサード検査・速度制限・事後監査を使う |
| 「テストは全部通りました」と言ったが、実際には何も実行していない | **証拠ゲート**：実際のプロセス終了コードに加え、テストの識別力（わざと壊すと失敗すること）を負の対照で証明しなければ完了にできない。機械的検証が本質的に不可能な項目（見た目、トーンなど）は `unverifiable` と理由を明示する必要がある |
| 数万行のログでコンテキストが溢れる | **出力ガバナンス**：大きな出力をアーティファクトとして保存し、行範囲でスライスして読む。コンテキストにはメタデータだけを残す |

### あなたの発言 / Carlos の動作 / あなたが見るもの

| あなたの発言 | Carlos の動作 | あなたが見るもの |
|---|---|---|
| 「この計画でログイン API を実装して。触るのは `src/login.js` だけ」 | **カード作成**：目標、許可スコープ、受け入れ条件、検証コマンドを記録。範囲外の書き込みは拒否される | タスクカード（またはプレーンテキストの受領）、許可範囲、次のステップ案内 |
| 「終わったので検証して」 | **検証**：`verify.cmd` を実行し、実際の終了コード・出力ダイジェスト・失敗箇所を記録。負の対照でテストの識別力を証明 | 検証結果と findings。失敗時は 3 部構成の修正案内と機械可読な `next` |
| 「納品していい？」 | **裁定**：検証、負の対照、2 軸の独立レビューを確認し、auditor が PASS または不通過を記録 | 裁定の受領、QA Sheet、手動スポットチェック一覧。証拠不足では PASS にならない |

---

## 💊 4 つのコア機能

- **📼 監査証跡**：すべての判定と変更を SHA-256 ハッシュチェーンに記録し、オフライン検証できます。既定の素のハッシュは偶発的な破損しか検知できませんが、`CARLOS_FLOW_AUDIT_KEY` を設定すると HMAC になり、**意図的な改ざん**も検知できます。検証結果には現在のモードが正直に表示されます。
- **⏪ 計画ベースの復元（自動実行しない）**：ディスパッチ時に許可ファイルをスナップショットし、`flow_revert_plan` が人間向けの復元計画とファイルダイジェストの再確認を生成します。**計画は自動実行されません**。人が確認してから適用します。
- **📝 機械検証できない項目の正直な記録（unverifiable）**：主観的な体験や長期的な効果など、コマンド 1 回で証明できない受け入れ項目は、PASS 記録時に `unverifiable: [{ item, reason }]` を項目ごとに宣言します。カード作成時に `unverifiableAcceptance` で明示された受け入れ原文と一致する必要があり、コード検証や負の対照のゲートは緩めません。宣言は状態・監査チェーン・納品書 4b 節に記録されます。
- **🧭 品質・アーキテクチャ洞察（パブリック版）**：実際の業務証拠に基づく 10 種類の改善提案（テスト識別力不足、連続失敗、範囲外書き込み、R13 フォーマット汚染、未宣言依存、ハードコードされた資格情報、空 catch、さらに第 2 版の重複実装、破壊的 API 変更、ビルド成果物の残留）。ヒット 0 件なら完全に沈黙し、最大 Top 2 を表示します。専門/ビギナー両モードと完全な修正プロンプト付き。洞察はユーザーの判断材料であり、AI が勝手に実行してはならず、裁定やタスク受領を変更しません。**洞察の出力は中国語のみ**です。ホスト境界は [`docs/INSIGHTS_PRODUCT_PLAN.md`](./docs/INSIGHTS_PRODUCT_PLAN.md)、受け入れ証拠は [`docs/INSIGHTS_EVIDENCE.md`](./docs/INSIGHTS_EVIDENCE.md) を参照。
- **💰 コンテキスト削減**：アーティファクトハンドル、行範囲スライス、フィールド投影、段階的スキーマ。`npm run bench:tokens` で再実行できます。Windows / Node 22.23.4 での UTF-8 応答バイト数の実測：5000 行ログ 273890→5796 B（**−97.9%**）、アーティファクトスライス 8248→3188 B（**−61.3%**）、状態投影 2009→124 B（**−93.8%**）、単一アクションスキーマ 5972→4518 B（**−24.3%**）。これは応答バイト数の削減であり、モデルトークン数や請求額の節約を証明するものではありません。

---

## ⚖️ 類似ツールとの違い

> 一言で：HookGuard / tollbar / プラットフォーム純正 hooks は主に「**AI が悪いことをするのを止める**」ためのもの。carlos-flow はその上に「**後から監査でき、根拠付きで復元でき、長いタスクのコンテキストを節約できる**」を追加します。

| 観点 | carlos-flow | HookGuard | tollbar | プラットフォーム純正 hooks |
|---|:---:|:---:|:---:|:---:|
| 危険なコマンドのブロック | ✅ | ✅ コマンド + 機密ファイル読み書き（Unix / Windows ルール） | ❌ ツール呼び出しには介入せず、コミット / push / デプロイ時にレビュー | ✅ 可能だが自分でスクリプトを書く必要あり |
| 範囲外変更のブロック | ✅ ファイル / 関数スコープ | ルール単位のパス（glob / regex で読み書き拒否、タスクスコープなし） | ❌ すでに行われた変更のみレビュー | ❌ 組み込みなし |
| 変更の監査証跡 | ✅ ハッシュチェーン | 一部（ローカル SQLite + 監査エクスポート、ハッシュチェーンなし） | 一部（レビューごとにレポート、永続チェーンなし） | ❌ 組み込みなし |
| 復元計画 | ✅（計画生成のみ、人間が実行） | ❌ 未確認 | ❌ 未確認 | ❌ 組み込みなし |
| コンテキストガバナンス | ✅ アーティファクトスライス | 一部（トークン予算とループ検知、大きな出力のスライスなし） | ❌ なし | ❌ 組み込みなし |
| 書き込みとレビューの分離 | ✅ クロスレビュー（Standards / Spec） | ❌ なし | 一部（ルール + あなたの AI + 反論レビュー） | ❌ 組み込みなし |
| 実検証駆動 | ✅ 負の対照に識別力が必要 | ❌ 検証コマンドを実行しない | ❌ テストを実行せず、アサーションのないテストを指摘するだけ | ❌ 組み込みなし |
| クロスプラットフォーム | ✅ 1 カーネルを複数ホストで共用 | ✅ 8 エージェント | ✅ git hook / Claude Code / GitHub Actions | ❌ ベンダー専用 |

> ⚠️ **サードパーティ情報について**：HookGuard と tollbar の列は**項目別に実測していません**。各公式ドキュメントとリポジトリ README から整理したものです（確認日 2026-12-12、出典は文末）。✅ は当方で実測または公式ドキュメントに明記、❌ は公式ドキュメントに記載がないことを示します（存在しない証明ではありません）。「一部」は隣接しているが同等ではない能力です。

**選び方**
- 「危険なコマンドを 1 コマンドで止めたい」だけなら HookGuard が軽い。
- 「AI の作業をレビューしてほしい」だけなら tollbar が直接的。
- 1 つのプラットフォームだけで追加要素を増やしたくないなら純正 hooks で十分。
- ツールをまたいで同じルールを使い、**監査追跡 + 検証可能な復元 + コンテキスト節約**が必要なら carlos-flow を検討。

---

## 🚀 クイックスタート

### 1. グローバルインストール
```bash
npm install -g carlos-flow
```

### 2. 開発プラットフォーム向けに初期化
```bash
carlos-flow init --target opencode     # OpenCode：ネイティブ導入（設定 + 2 プラグイン + 導入マーカー）
carlos-flow init --target claude-code  # Claude Code CLI：PreToolUse フックを書き込む
carlos-flow init --target kimi         # Kimi CLI：PreToolUse フック（終了コード 2 の物理ブロック）
carlos-flow init --target vscode       # VS Code ネイティブ MCP（GitHub Copilot）：.vscode/mcp.json を書き込む
carlos-flow init --target generic      # 汎用エクスポート：carlos-mcp.json を生成
carlos-flow init --target custom-file --file ./host.json --container mcpServers
# エイリアス：custom-path / --path。未知のコンテナ、JSONC、壊れた JSON、リンクパスは拒否
carlos-flow init --all
```

> **注意：MCP に接続できても、書き込み前ブロックが有効になったとは限りません。** MCP 設定はツールを呼び出せるようにするだけです。書き込み前フック／速度制限ゲートには、ホストごとに `carlos-flow init --target ...` を実行し、`carlos-flow doctor` でプラグイン／フックが導入済みか確認する必要があります。`npm install --ignore-scripts` は init の代わりになりません。`postinstall` はテレメトリの初期化のみで、ゲートは導入しません。

生成された `carlos-mcp.json` は標準 stdio を使います。`command` は現在の Node 実行ファイル、`args` はパッケージ内 `src/index.js` を直接指し、Bridge 入口ではありません。`init` は Bridge を起動せず、トークンを生成せず、グローバルなホスト設定を書きません。既存の `carlos-flow` エントリと Markdown ルールファイルは元のバイト列を保持します。厳密な JSON の `mcpServers` / `servers` コンテナのみを受け付け、任意のホスト固有スキーマを推測するものではありません。`--all` は既存の確実なマーカー（実際の `.cursor` ディレクトリ、または `~/.config/opencode` ディレクトリ）があるホストにのみ統合し、なければ汎用エクスポートだけを行います。

`carlos-flow init --target opencode` はネイティブ導入です。MCP を `~/.config/opencode/opencode.json` に統合し（先にバックアップ、追加のみ、他のキーを保持）、judge / trigger プラグインを `~/.config/opencode/plugins/` にコピーし、導入マーカーを書き込みます。不足している安全フォールバック（資格情報ファイル、強制 push、ハードリセット、`git clean` を `ask` にする）だけを追加し、既存の設定値は上書きしません。

`claude-code` と `kimi` ターゲットは現在の node の**絶対パス**とフックスクリプトのパスをホスト設定に書き込み、タイムスタンプ付きバックアップを先に作成します。再実行は冪等です。`claude` は Claude Desktop 向けの旧ターゲットで、汎用エクスポートのみを行い、ネイティブ導入ではありません。

`vscode` ターゲットはプロジェクト直下の `.vscode/mcp.json`（`servers` コンテナ）を生成し、VS Code ネイティブ MCP クライアント（GitHub Copilot）で使います。Kilo Code など VS Code 拡張には専用 `init` テンプレートがないため、それぞれの MCP 設定に同じ stdio コマンドを記入します。VS Code 系クライアント（GitHub Copilot / Kilo Code）にはプロジェクトレベルの PreToolUse フックがないため、ゲートの深さは MCP ファサードのツール呼び出しであり、物理的なハードブロックではありません。Windows では実機フィードバックで検証済みです（下記の実機状態を参照）。

Qoder と Tongyi Lingma は別製品であり、Claude Desktop と Claude Code も別クライアントです。実機で個別にインストール・接続・呼び出しの検証をしていないプラットフォームについては、**完全なサポートを保証しません**。

参考資料（仕様・製品ドキュメントであり、当方の実測証拠ではありません）：[MCP stdio](https://modelcontextprotocol.io/specification/latest/basic/transports)、[Claude Desktop](https://modelcontextprotocol.io/quickstart/user)、[Claude Code](https://code.claude.com/docs/en/mcp)、[OpenCode](https://opencode.ai/docs/mcp-servers/)、[Qoder](https://docs.qoder.com/)、[Tongyi Lingma](https://help.aliyun.com/zh/lingma/)。

### 3. サーバー状態を確認
```bash
carlos-flow flow_status '{"sessionId":"test"}'
```
出力に `"ok": true` があればゲートサーバーは準備完了です。

既定では危険な操作（破壊的削除、強制 push、資格情報ファイルへの書き込み）だけをブロックし、日常の編集は邪魔しません。タスクカード、負の対照、クロスレビューは必要なときに AI がファサードツールを呼び出して有効化します。

---

## ✅ 実機状態（正直に記載）

| ホスト | ゲートの深さ | 状態 |
|---|---|---|
| **OpenCode** | プラグイン内プロセス判定（速度制限 + 書き込み前ブロック） | ✅ ネイティブ導入、実機回帰テスト通過 |
| **Claude Code (CLI)** | PreToolUse フックによるハードブロック | ✅ `init --target claude-code` 実装済み、テスト通過 |
| **Kimi CLI** | PreToolUse 終了コード 2 による物理ブロック | ✅ `init --target kimi` 実装済み、テスト通過 |
| **Cindy** | 実行後監査 + 出口書き換え | ✅ 動作するが、**監査は実行後なので事前ブロックはできない** |
| **GitHub Copilot (VS Code)** | MCP ファサードツール呼び出し（ネイティブ PreToolUse フックなし） | ✅ 実機利用で検証（v3.11.0 のフィードバック修正）；物理ハードブロックではない |
| **Kilo Code (VS Code 拡張)** | MCP ファサードツール呼び出し（ネイティブ PreToolUse フックなし） | ✅ 実機利用で検証（v3.11.0 のフィードバック修正）；物理ハードブロックではない |
| **Cursor / Cline** | MCP プロトコル統合 | ⚙️ 設定は接続済み、デスクトップ実機検証は未実施 |
| **Codex** | — | 🔬 ハードゲートは保証しない |

VS Code 系クライアント（GitHub Copilot / Kilo Code）からのフィードバック修正は v3.11.0 に含まれます：業務拒否に `isError` を付与、書き込みには実際の `sessionId` が必要（`unknown` は拒否）、通常のプロジェクトファイルはメタデータ層へ移動、`schema_detail` が実際のスキーマを返す、非 Git ワークスペースには `git init` 案内、スコープのワイルドカード案内、`verify.cmd` 不足の案内、CLI の `--key=value` / `--help` / `--version` と `doctor` による複数導入の棚卸し。詳細は [RELEASE_NOTES.md](./RELEASE_NOTES.md)。

---

## ⚙️ 6 ステップの閉ループワークフロー

```
  1. 要件記録             2. チケット取得         3. ディスパッチとスナップショット
(目標とスコープを記録) → (Executor を取得) → (ワークスペースを自動スナップショット)
                                                           │
                                                           ▼
  6. 最終納品             5. 2 軸監査             4. 実検証
(PASS / 復元計画)    ←  (Standards / Spec)  ← (実際のテストスイートを実行)
```
*(💡 `carlos_task(action: "pipeline_start")` でステップ 1〜3 を 1 回で実行できます)*

---

## 自動プレースホルダーカードの引退

自動トリガーで作成されたプレースホルダーは、まだ空で未確認・未取得・未ディスパッチ・書き込みや現在の検証証拠がなく、5 分以上経過している場合にのみ引退できます。引退はバックグラウンドタイマーではなく、次の対象となる `flow_trigger_check` 呼び出しで確認されます。`execute=false` はカードを引退させません。証拠が欠落または無効な間はゲートを閉じたままにします。引退呼び出しはすぐに代替カードを作成せず、後続のリクエストは通常のトリガー制限の下で再評価されます。

この変更で従来欠けていた MCP 本番配線を追加しました。呼び出し側は同じセッションの直近メッセージを最大 5 件 `recentMessages` として渡せます（各 2,000 文字以内）。これはトリガー判定の材料であり書き込み許可ではありません。省略された履歴を他の会話から取得することはありません。この入力を配線しても、すべてのホストが提供することを証明するものではありません。過去の「5 分自動キャンセル」の説明は早計でした。CLI の引退経路は未配線であり、他のホスト統合や実世界での誤トリガーゼロ率も保証しません。引退はゲート状態・アーカイブ・監査記録を更新しますが、プロジェクトファイルを復元・書き換えすることはありません。

---

## 💻 プラットフォームサポート

CI とリリースは `windows-latest`、`ubuntu-latest`、`macos-15-intel` で同じ完全なテスト計画、チェック、実際のパッケージインストール、ブリッジ検証を実行し、`continue-on-error` は使いません。macOS は浮動 arm64 キューではなく標準 Intel x64 ランナーを固定しています。Intel の結果は arm64 やデスクトップ UI の検証を確立しません。**対象コミットの Actions 回執を確認してください**。過去の成功は現在の成功や両アーキテクチャの物理検証を意味しません。ローカル Windows チェック、過去の CLI / VS Code フィードバック、ホストマトリクスは別個に記録されています。Cursor / Cline、デスクトップ GUI、ネイティブボタン、ショートカット経路は引き続き実機証拠が必要です。詳細は[プラットフォームサポート](docs/PORTABILITY.md)と[ホストマトリクス](docs/HOST_SUPPORT_MATRIX.md)を参照。

---

## 📚 ドキュメント

* [ロードマップと非目標](./docs/ja/ROADMAP.md) — 製品の位置付けと約束した非目標
* [ホストサポートマトリクスと深さの区分](./docs/ja/HOST_SUPPORT_MATRIX.md) — 各ホストの実際のゲート深さと証拠
* [OpenCode 5 分クイックスタート](./docs/ja/QUICKSTART_OPENCODE.md) — コピー＆ペースト 1 ページ：インストール → 確認 → カード → ブロック → 証拠
* [プライバシーリリースガード](./docs/ja/PRIVACY_RELEASE_GUARD.md) — コミット・push・公開前の機密情報フィルタリング
* [ツール契約とレビュー独立性](./docs/TOOL_CONTRACTS.md) — 一方向チャネル分離とインターフェース契約（中国語/英語）
* [プラットフォームサポートと移植性](./docs/PORTABILITY.md) — クロスプラットフォーム対応リスト（中国語）
* [主張の証拠](./docs/CLAIMS_EVIDENCE.md) — このページの各主張とコード・再現コマンドの対応（英語）
* [Swallow & legacy audit](./docs/SWALLOW_AUDIT.md) — 意図的に飲み込んだ例外の箇所別理由（英語）
* [トリガーエンジンガイド](./TRIGGER_GUIDE.md) — スコアリング、副作用ティア、二重しきい値判定（中国語）
* [マイグレーションガイド](./MIGRATION.md) — 旧バージョンや複数パッケージ構成からの移行（英語）
* [変更履歴](./CHANGELOG.md) / [リリースノート](./RELEASE_NOTES.md) — 詳細なバージョン履歴（英語）

---

## 🌟 主な機能とハイライト (v3.19.0)

### v3.19.0 アップデート内容：読み取り専用コマンドの誤ブロック解消、レポートでフック拒否を集計、テスト隔離とプライバシーガード補強

- 書き込み前フックが、読み取り専用と証明できる調査コマンド（`git log --oneline`、`git -C <ディレクトリ> log`、`git --no-pager`、`git branch -vv`、`git tag -l`、`git remote -v`、`du`、`cut`、`sort`、`uniq`、`tree` など）を許可します。`git log -p`、`git -c`、`sort -o`、`tree -o` などは引き続きブロックし、証明できない場合は Read/Grep/Glob の利用や単純なコマンドへの分割を案内します。
- ワークフローレポートがローカルの `gate-usage` に記録されたフック拒否も集計し、「本日のブロック 0 件」と誤表示しなくなりました。テスト計画はスイートごとに一時的な状態ディレクトリを使い、実ディレクトリに書き込みません。
- プライバシーガードが `/c/Users/<名前>`、`/mnt/c/Users/<名前>` 形式のユーザーディレクトリとローカルホスト名を検出します。文書に残っていたホスト名とセッション ID（ホスト対応表と主張エビデンス文書）を削除し、失敗記憶の却下/削除ツールをパッケージに同梱しました。

- リリース結果（2026-12-21）：`main` とタグ `v3.19.0` を push（リリースコミット `dab019b`）；npm `carlos-flow@3.19.0`（`latest=3.19.0`）；GitHub Release `v3.19.0` を公開；Release ワークフロー実行 `50924579582` は identity、3 プラットフォーム検証（プライバシーフィルタ含む）、registry/実インストール検証、公開ジョブをすべて通過。

### v3.18.0 アップデート内容：レポート三態と next 細分化、/carlos-report コマンド、テレメトリの元次元

- ワークフローレポートを承認済み / 確認待ち / 未承認の三態で集計し、「確認待ちのうち対応が必要 / 対応不要」と比率を分離。旧カードはセッションと近い時刻で互換統合し、partial を誤表示せず、セッション状態が壊れていてもレポートを生成できます。
- すべての入口の失敗応答に機械可読な `next` を統一。カード作成エラーは原話なし・引用不一致・新規ファイル許可の未アンカー・パス不存在を区別します。Claude Code / OpenCode の `init` は Carlos 管理の `/carlos-report` コマンドを導入し、`doctor` は読み取り専用で確認、`uninstall --commands` は管理ファイルだけを削除します。
- OpenCode の `opencode.jsonc` を検出した場合、init は `opencode.json` を新規作成・書き換えせず、doctor は JSONC / 二重設定を読み取り専用で認識します。README とクイックスタートに MCP 接続成功だけで書き込み前フックが有効にならない点を追記しました。
- テレメトリはホワイトリスト外の実ファイル拡張子と未登録ホストの洗浄済み元識別子を保持。ダッシュボードの 24 時間帯は端末のネットワークタイムゾーンで集計し（履歴データはブラウザタイムゾーンで補完）、存在しない Cindy チャネル行を削除、旧アクティブ日ハートビートの根拠を表示し、汎用ターミナル / CLI 直結を AI ホスト分布から外しました。日本語・ロシア語 README と主要ドキュメントを追加しています。
- リリース結果（2026-12-21）：`main` とタグ `v3.18.0` を push（リリースコミット `f7e446f`）；npm `carlos-flow@3.18.0`（`latest=3.18.0`）；GitHub Release `v3.18.0` を公開；Release ワークフロー実行 `50782614999`（attempt 2 再実行）は 3 プラットフォームの検証（プライバシーフィルタ含む）と公開ジョブをすべて通過。

### v3.17.0 アップデート内容：ワークフローレポート（HTML / Markdown）

- `flow_report`（`carlos_manage(action:"report")` でも呼び出し可能）を追加：ローカルのタスク状態と監査ログを読み取り専用で集計し、自己完結型 HTML（インライン CSS/SVG、ダークモード、狭い画面への対応、CSP、外部リンク・スクリプトなし）または Markdown レポートを生成。期間は今日 / 直近 3 日 / 直近 1 週間 / 直近 1 か月 / インストール以降から選択。
- 固定の要約行（承認済み / 未承認 / ブロック）と動的な次のステップ案内を返す。レポートは `CARLOS_FLOW_HOME/reports/` に保存され、合計で最新 30 件を保持。生成処理はゲート状態・監査チェーン・テレメトリを変更せず、ユーザーの発言・完全なセッション ID・絶対パス・コマンド・資格情報を出力しない。
- accepted / snapshot / falsify の監査イベントに `card_ts` を追加し、実際の検証後に軽量な `verify_result` を記録。履歴が欠落している場合は「チェック通過」を「過去のチェック記録なし」と表示。`flow_stats` に reports の使用量を追加。このラウンドではホスト純正のスラッシュコマンドは追加していない。
- リリース結果（2026-12-21）：`main` とタグ `v3.17.0` を push（リリースコミット `e6ae79c`）；npm `carlos-flow@3.17.0`（`latest=3.17.0`）；GitHub Release `v3.17.0` を公開；Release ワークフロー実行 `50764108122` は 3 プラットフォームの検証（プライバシーフィルタ含む）と公開ジョブをすべて通過。

### v3.16.0 アップデート内容：プライバシーリリースガード、テレメトリ信頼性、タスクハンドブック、安全なアーティファクトハンドル

- コミット・push・CI・npm/GitHub 公開前に、ローカルパス、API キー / トークン、非公開の公開・監視・管理 URL、機密ファイル名を検出してブロックするプライバシースキャン。現在のツリーから非公開のデプロイ識別子を除去。
- テレメトリ修正：MCP の自動起動アップロード、実際の許可 / 拒否 / エラーの使用観測、スケジュール継承、安定したリトライ、完全 ACK の重複排除、マスクされた診断、ダッシュボードの MAU 表示。既存クライアントはアップグレード後に反映されます。
- ガードレール拡張：統一された機械可読な `next` 案内、失敗記憶の発生回数 / アップグレード提案 / 個別却下・削除、テストと静的 WARN チェック、受け入れマップの推奨、ファイル種別ごとの手動点検リスト。
- 不透明なアーティファクトハンドル（`carlos-artifact://`）による安全な CLI / 直接スライス読み取り、権威ある PASS 後の決定的なタスクハンドブック書き出し（`carlos_review(action:"handbook")`）を追加。リリースディスパッチは `latest` / `next` の dist-tag と任意の `token` / `oidc` 認証に対応。

### 過去の更新履歴

v3.15.0 以前の詳細な変更内容、修正、検証記録は [CHANGELOG.md](./CHANGELOG.md) と [RELEASE_NOTES.md](./RELEASE_NOTES.md) を参照してください。

---

## Third-party sources

上記のサードパーティ列は、以下の公開ドキュメントのみから整理したものです（確認日 2026-12-12）。どちらのツールもインストール・実行していません。

- **HookGuard** — GitHub: https://github.com/hediem/HookGuard ; npm: `hookguard-cli` 0.4.3 (MIT, https://www.npmjs.com/package/hookguard-cli)
- **tollbar** — GitHub: https://github.com/ernestojost/tollbar ; npm: `@ernestojost/tollbar` 0.3.25 (MIT, https://www.npmjs.com/package/@ernestojost/tollbar)
- **Native hooks** — Claude Code hooks docs: https://docs.claude.com/en/docs/claude-code/hooks ; 他のホストは各社の hooks ドキュメントを参照

確認方法：リポジトリの README、公式ドキュメント、npm メタデータのみを読んで整理しました。❌ は公開ドキュメントに記載がないことを示し、存在しない証明ではありません。ベンダーの仕様は変わるため、公式ドキュメントを優先してください。
