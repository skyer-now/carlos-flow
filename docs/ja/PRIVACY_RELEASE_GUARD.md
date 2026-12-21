# コミット・push・公開前のプライバシーフィルタ（Privacy Release Guard）

> 言語: [日本語](./PRIVACY_RELEASE_GUARD.md) | [Русский](../ru/PRIVACY_RELEASE_GUARD.md) | [中文](../PRIVACY_RELEASE_GUARD.md)

## なぜ必要か

2026-12-11 のセキュリティ修正記録（コミット `5491f96`）によると、以前のバージョンでは監視ダッシュボードの管理キーを平文で `telemetry/worker/wrangler.toml` / `RELEASE_NOTES.md` に書き込み、Cloudflare アカウント情報を含む `.wrangler/cache/wrangler-account.json`、Worker の公開エンドポイント、内部デプロイ資料を公開リポジトリに含めていました。現在のファイルから削除してローテーションを要求しても、Git 履歴は自動的に消えません。**公開されたキーは漏洩済みとみなし、必ずローテーションしてください**。

根本原因は単発のミスではなく、公開前の機械的な境界の欠如でした。

- ローカルフックはバージョン、成果物、言語のみを検査し、パス、API キー、非公開 URL を検査していなかった。
- パッケージ検査は一部のソースルールのみを対象とし、ドキュメント、設定、リリースノートがすり抜けられた。
- 内部デプロイ資料から公開ドキュメントを整理する際に、「非公開アドレスを既定で拒否する」検査がなかった。

## 必須ルール

1. **コミット・push・公開してはならない内容**（ソース、テストの実値、README、ドキュメント、設定、Release Notes、CHANGELOG の追加分、npm パッケージを含む）：
   - 実際のローカルディレクトリ、ユーザーの Documents / Desktop / Downloads / OneDrive / iCloud、WSL やユーザーディレクトリ、UNC 共有パス、証拠ディレクトリ。
   - 実際の API キー / トークン / パスワード / 秘密鍵 / 接続文字列 / キー付き URL。OpenAI/Anthropic、GitHub/GitLab、npm/PyPI、AWS/阿里雲/騰訊雲、Stripe、Slack/Discord Webhook、SendGrid、Hugging Face、JWT、Basic/Bearer、RSA/EC/OpenSSH/PGP 秘密鍵、`.npmrc` の `_authToken` など。
   - 非公開の公開サイト、監視ダッシュボード、管理画面、Worker/Cloudflare などのクラウド管理画面、トンネル/プレビュードメイン（`workers.dev`、`pages.dev`、`trycloudflare.com`、`ngrok`、`localtunnel` など）、社内/プライベート IP URL、非公開オブジェクトストレージ URI、管理パスやキークエリを含む URL。
   - 個人メールアドレスと電話番号らしい文字列（テスト用プレースホルダーや合成フィクスチャを除く）。
   - 機密ファイル名：`.wrangler/` キャッシュ、`.env*`（テンプレート除く）、`.dev.vars`、`.netrc`、`.pypirc`、`.git-credentials`、秘密鍵/証明書コンテナ（`*.pem` / `*.key` / `*.p12` など）、`credentials.json`、`service-account*.json`。
2. **公開テレメトリの取り込みエンドポイント**など、製品契約で公開済みのアドレスは残してよい。内部管理・ダッシュボード入口を混入させないこと。
3. 検出時：まず内容を撤去し、露出した資格情報・入口をローテーションする。現在のファイルだけを削除して Git 履歴を無視しないこと。
4. 実際の非公開アドレスやキーをリポジトリの設定やスクリプトに書かない。ローカル用の防御設定は `$CARLOS_FLOW_HOME/privacy-guard.json`（リポジトリ外）に置く。

## 拡張された検出対象（`scripts/check-private-data.mjs` と同期）

下表はスキャナーのルールコードと対象を示します。既定で**すべての非バイナリテキストファイル**を走査し（1 ファイル上限 2 MB）、出力にはファイル、行番号、ルールコード、マスク済み概要のみを残し、ヒットした原文は表示しません。

| ルールコード | 対象内容 / 判定対象 |
|---|---|
| `personal_path` / `document_path` / `private_path` / `unc_path` | 実行時に推論されるホーム、ツールチェーン、リポジトリと上位ディレクトリ、証拠ディレクトリ。`Documents` / `Desktop` / `Downloads` / `OneDrive` / `iCloud Drive` / 中国語のドキュメントディレクトリ。Windows ユーザーディレクトリ、WSL `/mnt/<drive>/Users/...`、UNC 共有パス。ローカル `privacy-guard.json` の `deny_paths` |
| `openai_key` / `anthropic_key` | `sk-...`、`sk-ant-...` などのモデル API キー |
| `github_token` / `gitlab_token` / `npm_token` / `pypi_token` / `huggingface_token` | GitHub/GitLab PAT、npm、PyPI、Hugging Face などのトークン |
| `aws_access_key` / `aliyun_access_key` / `tencent_secret_id` / `google_api_key` / `twilio_key` / `stripe_key` / `sendgrid_key` | AWS `AKIA...`、阿里雲 `LTAI...`、騰訊雲 `AKID...`、Google API key、Twilio、Stripe、SendGrid などの資格情報 |
| `slack_token` / `slack_webhook` / `discord_webhook` | Slack トークンと Webhook、Discord Webhook URL |
| `private_key_block` / `jwt_token` / `bearer_token` / `basic_auth` | RSA/EC/OpenSSH/PGP 秘密鍵ブロック、JWT、Bearer/Basic 認証リテラル |
| `secret_assignment` | 引用符内のキー/トークン/パスワード/秘密鍵/接続文字列/DSN の代入（`api_key`、`client_secret`、`webhook_secret`、`dashboard_key`、`ingest_key`、`connection_string`、`dsn`、`passphrase` など）。`.npmrc` の引用符なし `_authToken` / `_auth` / `_password` |
| `email_address` / `phone_number` | 実在の個人メール、電話番号らしい文字列。テスト用（`example`/`.invalid`/`.test`）と合成フィクスチャは誤検出しない |
| `private_url` | 非公開の公開サイト/監視/管理入口 URL、URL に埋め込まれた `user:pass@`、`key/token/secret/password/auth/signature/jwt/session` などのクエリ、`/dashboard`、`/admin`、`/stats`、`/metrics`、`/monitor`、`/console`、`/manage`、`/internal`、`/debug`、`/actuator`、`/grafana`、`/prometheus`、`/kibana` などの管理パス、`workers.dev`、`pages.dev`、`trycloudflare.com`、`ngrok`、`loca.lt`、`serveo.net`、`localhost.run` などのトンネル/プレビュードメイン、`.internal` / `.local` / `.lan` / `.home.arpa` / `.intranet` / `.corp` / `.localdomain`、RFC1918 プライベート IP URL、`s3`/`gs`/`az`/`r2` オブジェクトストレージ URI、クラウド管理ホスト |
| `private_host` | プロトコルなしのプライベートホスト名。既知の漏洩アドレスハッシュ（平文は保存しない）、`privacy-guard.json` の `deny_hosts` |
| `sensitive_path` | `.wrangler/`、`wrangler-account.json`、`.env*`（`.env.example` / `.env.sample` / `.env.template` を除く）、`.dev.vars`、`.netrc`、`.pypirc`、`.git-credentials`、`.htpasswd`、`.npmrc.local` / `.npmrc.private`、`credentials.json`、`service-account*.json`、`id_rsa*` / `id_ed25519*`、`*.pem` / `*.key` / `*.p12` / `*.pfx` / `*.jks` / `*.keystore` |
| `private_regex` | `privacy-guard.json` のユーザー定義 `deny_regex` |

注記：
- 管理/社内/トンネル判定は完全な URL にのみ適用されます。ベアホストは既知のハッシュとローカルの `deny_hosts` のみ対象で、`.local` ファイル名などを誤ってドメインと判定しません。
- `allow_url_prefixes` で公開済みテレメトリ取り込みエンドポイントを明示的に許可できます。内部管理/監視入口を許可リストに加えないでください。
- テストに合成のダミーキーを含む場合は、テストファイル先頭で `privacy-guard: synthetic-fixtures` と明示します。このマーカーはテストファイルの合成資格情報ルールのみをスキップし、実パスやプライベートホストの検査はスキップしません。

## 自動トリガー

- **pre-commit**：`node scripts/check-private-data.mjs` を実行し、ヒットでコミットをブロック。
- **pre-push（全ブランチ・タグ）**：push 対象コミット範囲を `--range` で検査し、現在のツリーも走査。失敗で push をブロック。
- **CI / リリース検証**：`node scripts/test-plan.mjs --checks` に `check:privacy` を含む。
- **Release の publish job**：npm 公開前に `node scripts/check-private-data.mjs` を再実行。
- **npm ライフサイクル**：`prepublishOnly` が `check:readme` と `check:privacy` を実行。
- **check-all.sh**：Gatekeeper のスモーク前にプライバシーフィルタを実行。
- **CLI 手動確認**：`npm run check:privacy`（または `node scripts/check-private-data.mjs --range <base>..<head>`）。

## ローカル用の非公開設定

既定の設定が壊れている、またはパスが存在しない場合は fail-closed です。`$CARLOS_FLOW_HOME/privacy-guard.json` への配置を推奨します。環境変数 `CARLOS_FLOW_PRIVACY_GUARD_JSON`（インライン JSON）または `CARLOS_FLOW_PRIVACY_GUARD`（ファイルパス）も使えます。例（プレースホルダーであり実在のアドレスではありません）：

```json
{
  "version": 1,
  "deny_hosts": ["your-private-release-host.example", "your-admin-host.example"],
  "deny_url_prefixes": ["https://<your-release-site>/<private-admin-path>"],
  "deny_paths": ["<your-docs-or-evidence-dir>"],
  "deny_regex": [],
  "allow_url_prefixes": ["https://<public-ingest-endpoint>/e"]
}
```

- `deny_hosts` はホストとサブドメインを拒否し、`deny_url_prefixes` は完全なプレフィックスを拒否し、`deny_paths` は実行時推論以外の個人ディレクトリを追加し、`deny_regex` はカスタム正規表現を許可します。`allow_url_prefixes` は明示的に公開された URL プレフィックスのみ許可します。
- 出力はファイル、行番号、ルール、マスク済み概要のみを表示し、ヒットした原文は表示しません。
- 実設定をリポジトリにコミットしないでください。`.carlos-flow-privacy.json` は無視対象です。

## 自動トリガーマトリクス（接続済み）

| 操作 | 自動トリガー | 実行内容 | 回避について |
|---|---|---|---|
| `git commit` | `.git/hooks/pre-commit`（`scripts/install-hooks.mjs` が導入） | `node scripts/check-private-data.mjs` | `--no-verify` でローカルフックは飛ばせるが CI とリリースで再検査 |
| `git push`（任意ブランチ/タグ） | `.git/hooks/pre-push` | 対象コミット範囲に `check-private-data --range` を実行し、現在のツリーも走査 | `--no-verify` は使用しないこと。CI でも push 内容を検査 |
| `npm publish` | `package.json` の `prepublishOnly` | `npm run check:readme && npm run check:privacy` | 明示的な `--ignore-scripts` はスキップするが、公開パイプラインに独立したプライバシー手順がある |
| GitHub Actions CI / Release | `test-plan.mjs --checks` の `check:privacy` | 3 システムの検証すべてで `check-private-data` を実行 | `continue-on-error` なし。失敗は即失敗 |
| Release の publish job | `.github/workflows/release.yml` の公開前プライバシーフィルタ | npm 公開前に `node scripts/check-private-data.mjs` を実行 | 公開パイプラインではスキップ不可 |
| Gatekeeper スモーク | `check-all.sh` | 構文と RPC スモーク前にプライバシーフィルタを実行 | — |

- Release の publish job は `latest` / `next`、`token` / `oidc` のいずれのモードでも、公開前に `node scripts/check-private-data.mjs` を実行し、ヒットでブロックします。
- **ローカルフックの導入**：Git フックはクローン時に自動では入りません。開発者が一度 `node scripts/install-hooks.mjs`（または通常の `npm install` 時の `prepare`）を実行すると、`git commit` と `git push` で自動実行されます。`npm run check:hooks` で導入済みかつ最新かを確認できます。CI とリリースはローカルフックに依存せず同じプライバシースキャンを常に実行します。
- **漏洩を発見した場合**：内容を撤去し、露出したキー/入口をローテーションし、Cloudflare/サービスのアクセスログを確認します。Git 履歴は通常の削除では消えないため、必要なら履歴書き換えを別途検討しますが、「現在のファイルを消す」ことでローテーションを省略しないでください。
