<!-- GENERATED FILE. Edit README.ja.src.md, then run bun run docs:readme. -->
<!-- Language: ja -->

[English](README.md)

<p align="center">
  <img src="logo/assets/color/128.png" alt="Vyline logo" width="88" height="88" />
</p>

<h1 align="center">Vyline</h1>

<p align="center">
  コンテナ不要の純粋 Web 標準 Edge 1.0 と、デスクトップ・CLI・Docker で動作する非公式 LINE クライアント。
</p>

<p align="center">
  <a href="https://github.com/takos-inc/vyline/releases/tag/v2.0.0"><img alt="Edge 2.0.0" src="https://img.shields.io/badge/edge-2.0.0-06c755?style=flat-square&amp;labelColor=181818" /></a>
  <img alt="安定版 1.2.3" src="https://img.shields.io/badge/version-1.2.3-eeeeee?style=flat-square&amp;labelColor=181818" />
  <img alt="license MIT" src="https://img.shields.io/badge/license-MIT-eeeeee?style=flat-square&amp;labelColor=181818" />
  <img alt="runtime Edge 1.0 / Bun" src="https://img.shields.io/badge/runtime-Edge%201.0%20%2F%20Bun-000000?style=flat-square" />
  <img alt="frontend React" src="https://img.shields.io/badge/frontend-React-61DAFB?style=flat-square" />
  <img alt="backend Hono" src="https://img.shields.io/badge/backend-Hono-E36002?style=flat-square" />
  <img alt="language TypeScript" src="https://img.shields.io/badge/language-TypeScript-3178C6?style=flat-square" />
</p>

リポジトリ: <https://github.com/takos-inc/vyline>

> [!CAUTION]
> Vyline は LINE 株式会社および LY Corporation とは関係のない非公式クライアントです。利用規約・アカウント・データに関するリスクを理解したうえで使用してください。[プライバシーとデータ](docs/user-guide/privacy-and-data.md)

## アーキテクチャと Pure-Edge v2.0.0

Vyline `v2.0.0` はコンテナ不要で **Takoform Edge v1**（`registry.opentofu.org/takos-inc/edge` `~> 1.0`、`1.0.1` 固定）上でネイティブ動作し、デスクトップ・CLI・Docker 向けベースライン（`v1.2.3`）も維持しています。

- **ポータブル Edge 1.0 Worker（`Vyline/edge/`）**: 純粋 JS の Thrift / WebCrypto・E2EE シムを備えた ESM Hono Worker と、`edge_static_asset_bundle`（`run_worker_first = true`、SPA フォールバック）で構成。
- **ポータブル Edge データプレーン**: 暗号化認証情報・トーク履歴用の `edge_sqlite_database` / `edge_sqlite_migration_set` / `edge_sqlite_migration_application`、LINE CDN/OBS キャッシュ用の `edge_object_bucket`（`MEDIA`）、QR ログインとパスコード回数制限用の `edge_kv_namespace`（`KV`）。
- **切替可能なバックグラウンド常駐同期（既定 OFF・待機コストゼロ）**:
  - **配備ゲート（`enable_background_sync`）**: 既定値 `false`。`edge_worker_cron_trigger` を作成しないためタブを閉じている間の待機コストはゼロで、画面を開いている間はオンデマンド同期します。
  - **ランタイム切替（`GET/PUT /api/settings/background-sync`）**: SQLite 既定 OFF。配備側で `enable_background_sync = true` を有効化したうえで、**設定 → ログイン・セッション** からいつでも ON/OFF できます。
- **Edge モードの制約**: 音声・ビデオ通話はネイティブ/コンテナ転送が必要なため、純粋 Edge モードでは非対応（明示的な無効応答）となります。

## 導入方法

| 対象 | 入口 | 概要 |
| --- | --- | --- |
| Takosumi v2.6 / Takoform Edge v1 | [`deploy/takoform-edge-v1/`](deploy/takoform-edge-v1/README.md) | 1 タップ純粋 Edge 1.0 配備（`takos-inc/edge` `1.0.1`）、コンテナ不要、`v2.0.0` マニフェスト固定 |
| ローカル開発 | `bun run dev` | Bun バックエンド + Vite React フロントエンド（サブモジュール必須） |
| ローカル MCP サーバ | `bun run mcp` | 読み取り専用 stdio MCP サーバ（`docs/api/mcp.md`） |
| Docker Compose | [`docker-compose.yml`](docker-compose.yml) | コンテナによるセルフホスト（`docs/install/docker.md`） |
| デスクトップ / CLI（`v1.2.3`） | `bun run vyl` | Windows・macOS・Linux および `vyl` CLI（`docs/install/cli.md`） |
| PaaS プリセット | [`docs/deployment/paas.md`](docs/deployment/paas.md) | Fly.io・Render・Railway・旧 Cloudflare Container（`Vyline/cloudflare/README.md`） |

### 1. Takosumi v2.6 1 タップ導入（推奨）

[`.well-known/tcs.json`](.well-known/tcs.json) に一致する正規リポジトリ URL と Edge v1 モジュールパスで Takosumi から導入できます。

```text
https://app.takosumi.com/install?git=https%3A%2F%2Fgithub.com%2Ftakos-inc%2Fvyline.git&path=deploy%2Ftakoform-edge-v1
```

`deploy/takoform-edge-v1/variables.tf` には、不変コミット SHA と SHA-256 ダイジェストで固定された `v2.0.0` Worker・静的アセット・SQLite マイグレーションのマニフェストが組み込まれています。

### 2. Takoform Edge v1 CLI（Takoserver / Edge Forms 1.0.0 Host）

```bash
export TAKOFORM_ENDPOINT="https://api.takoserver.com"
export TAKOFORM_TOKEN="<host-bearer-token>"
export TAKOFORM_ALLOWANCE_ID="<allowance-id>"
# 任意: OpenTofu state に秘密鍵を残さない場合は encryption_key（16〜512文字）を明示指定
export TF_VAR_encryption_key="$(openssl rand -hex 32)"
# 任意: Web UI と API をパスコードで保護
export TF_VAR_access_passcode="<your-passcode>"
# 任意: タブを閉じている間の定期 Cron 同期を有効化（既定: false）
# export TF_VAR_enable_background_sync=true

tofu -chdir=deploy/takoform-edge-v1 init
tofu -chdir=deploy/takoform-edge-v1 apply
```

コスト制御やシークレット管理の詳細は [`deploy/takoform-edge-v1/README.md`](deploy/takoform-edge-v1/README.md) を参照してください。

### 3. ローカル開発

`@vyline/protocol`・`@vyline/themes`・`tools` を取得するためサブモジュール付きで clone します。

```bash
git clone --recurse-submodules https://github.com/takos-inc/vyline.git
cd vyline
bun install --frozen-lockfile
bun run dev
```

## 主な機能

- **トーク**: DM・グループ、メッセージ、既読管理、検索、メンション、URL プレビュー
- **メディアと表示**: 画像・動画・音声・ファイル、スタンプ・絵文字、Flex/Rich、リアクション
- **プロフィールとグループ**: プロフィール、友だち・ブロック管理、グループ作成・設定
- **自分向けの調整**: VyTheme、文字サイズ、通知・プライバシー設定、ストリーマーモード
- **データと運用**: VylineBackup、Snapshot、履歴取り込み、診断ログ、複数アカウント、サブデバイス、公開 OpenAPI、CLI

詳細と検証状況は [機能ガイド](docs/features.md) および [機能検証表](docs/feature-capabilities.md) を参照してください。

## ローカル MCP サーバ

デスクトップ・CLI 構成では、ローカル stdio ベースの MCP サーバ（`bun run mcp`）を利用できます。ネットワークポートを開かず、認証情報や生の暗号化メタデータを露出せずに読み取り専用ツール（`list_accounts`・`get_profile`・`get_contact_profile`・`list_chats`・`get_chat_history`・`get_read_receipts`）を提供します。詳細は [`docs/api/mcp.md`](docs/api/mcp.md) を参照してください。

## 検証・チェック

PR 作成前にリポジトリのポータブル検証ゲートを実行してください。

```bash
bun run check
```

README 生成検査（`docs:readme:check`）、バージョン整合性検査（`version:check`）、型検査（`typecheck`）、Biome リント/フォーマット検査（`lint`）、ユニットテスト（`test`）、Edge 1.0 Worker / WebCrypto シムテスト（`bun test Vyline/edge`）、およびフロントエンド本番ビルド（`build`）を実行します。

配備モジュールの検証:

```bash
tofu -chdir=deploy/takoform-edge-v1 init -backend=false -lockfile=readonly
tofu -chdir=deploy/takoform-edge-v1 validate
tofu -chdir=deploy/takoform-edge-v1 test
```

## ドキュメント

| 知りたいこと | ドキュメント |
| --- | --- |
| Edge v1 配備とコスト制御 | [`deploy/takoform-edge-v1/README.md`](deploy/takoform-edge-v1/README.md) |
| 機能と制限 | [機能ガイド](docs/features.md) · [機能検証表](docs/feature-capabilities.md) |
| セットアップと FAQ | [使い始める](docs/start-here.md) |
| API・MCP | [OpenAPI](docs/api/openapi.md) · [ローカル MCP サーバ](docs/api/mcp.md) |
| プライバシーと脅威モデル | [プライバシーとデータ](docs/user-guide/privacy-and-data.md) · [脅威モデル](docs/security/threat-model.md) |
| すべてのドキュメント | [ドキュメント索引](docs/README.md) |

## セキュリティ

- **認証なしでバックエンドを公開 URL に直接晒さないでください。** Edge v1 構成でプライベート利用する場合は `ACCESS_PASSCODE`（`TF_VAR_access_passcode`）を設定します。`/_vyline/unlock` は HMAC-SHA-256 署名付き `HttpOnly` `SameSite=Lax` Cookie、厳格なオープンリダイレクト防止、KV ベースのブルートフォース回数制限を適用します。
- **`ENCRYPTION_KEY`** は OpenTofu の write-only `private_inputs_wo` 経由でのみ渡されます（`spec.vars_json` には含まれません）。OpenTofu state に秘密バイトを一切残さない場合は `TF_VAR_encryption_key` を明示指定してください。
- メディア・CDN プロキシは許可リストされた LINE ホスト、サイズ上限、`Content-Disposition: attachment` / `X-Content-Type-Options: nosniff` ヘッダを強制します。

## 謝辞とライセンス

ロゴ・アイコンを制作してくださった [@yuz-mc](https://github.com/yuz-mc) さんに感謝します。

- **ソフトウェア本体**: MIT ライセンス（[`LICENSE`](LICENSE)）
- **ロゴ・アイコン素材**: CC BY 4.0（[`logo/LICENCE`](logo/LICENCE)）
