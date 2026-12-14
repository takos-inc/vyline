<!-- GENERATED FILE. Edit README.src.md, then run bun run docs:readme. -->
<!-- Language: en -->

[日本語](README.ja.md)

<p align="center">
  <img src="logo/assets/color/128.png" alt="Vyline logo" width="88" height="88" />
</p>

<h1 align="center">Vyline</h1>

<p align="center">
  An unofficial LINE client running natively on pure Web-Standard Edge 1.0 (zero containers) as well as Desktop, CLI, and Docker.
</p>

<p align="center">
  <a href="https://github.com/takos-inc/vyline/releases/tag/v2.0.0"><img alt="Edge 2.0.0" src="https://img.shields.io/badge/edge-2.0.0-06c755?style=flat-square&amp;labelColor=181818" /></a>
  <img alt="Stable 1.2.3" src="https://img.shields.io/badge/version-1.2.3-eeeeee?style=flat-square&amp;labelColor=181818" />
  <img alt="license MIT" src="https://img.shields.io/badge/license-MIT-eeeeee?style=flat-square&amp;labelColor=181818" />
  <img alt="runtime Edge 1.0 / Bun" src="https://img.shields.io/badge/runtime-Edge%201.0%20%2F%20Bun-000000?style=flat-square" />
  <img alt="frontend React" src="https://img.shields.io/badge/frontend-React-61DAFB?style=flat-square" />
  <img alt="backend Hono" src="https://img.shields.io/badge/backend-Hono-E36002?style=flat-square" />
  <img alt="language TypeScript" src="https://img.shields.io/badge/language-TypeScript-3178C6?style=flat-square" />
</p>

Repository: <https://github.com/takos-inc/vyline>

> [!CAUTION]
> Vyline is an unofficial client and is not affiliated with LINE Corporation or LY Corporation. Understand the risks to your account, data, and LINE's terms before use. See [Privacy and Data](docs/user-guide/privacy-and-data.en.md).

## Architecture & Pure-Edge v2.0.0

Vyline `v2.0.0` runs 100% natively on **Takoform Edge v1** (`registry.opentofu.org/takos-inc/edge` `~> 1.0`, locked at `1.0.1`) with zero containers, alongside the Desktop / CLI / Docker self-hosted baseline (`v1.2.3`):

- **Portable Edge 1.0 Worker (`Vyline/edge/`)**: Pure-ESM Web-Standard Hono Worker with pure-JS Thrift and WebCrypto/E2EE shims, paired with `edge_static_asset_bundle` (`run_worker_first = true`, SPA fallback).
- **Portable Edge Data Plane**: `edge_sqlite_database` + `edge_sqlite_migration_set` + `edge_sqlite_migration_application` for encrypted credentials and chat history, `edge_object_bucket` (`MEDIA`) for LINE CDN/OBS caching, and `edge_kv_namespace` (`KV`) for ephemeral QR login handshakes and passcode rate limiting.
- **Toggleable Background Sync (`$0` idle cost by default)**:
  - **Deployment gate (`enable_background_sync`)**: Defaults to `false`, provisioning no `edge_worker_cron_trigger` so idle instances incur zero scheduled execution cost while syncing on demand whenever the browser tab is open.
  - **Runtime switch (`GET/PUT /api/settings/background-sync`)**: Defaults to OFF in SQLite and can be toggled ON/OFF anytime under **Settings → Session** once `enable_background_sync = true` is provisioned.
- **Edge Limitations**: Voice and video calls require native/container transport and return explicit disabled responses in pure Edge mode.

## Launch Options

| Target | Entry Point | Notes |
| --- | --- | --- |
| Takosumi v2.6 / Takoform Edge v1 | [`deploy/takoform-edge-v1/`](deploy/takoform-edge-v1/README.md) | 1-tap pure Edge 1.0 install (`takos-inc/edge` `1.0.1`), zero containers, pinned `v2.0.0` manifests |
| Local development | `bun run dev` | Bun backend + Vite React frontend (requires submodules) |
| Local MCP server | `bun run mcp` | Read-only stdio MCP server (`docs/api/mcp.md`) |
| Docker Compose | [`docker-compose.yml`](docker-compose.yml) | Containerized self-host (`docs/install/docker.md`) |
| Desktop / CLI (`v1.2.3`) | `bun run vyl` | Windows, macOS, Linux, and `vyl` CLI (`docs/install/cli.md`) |
| PaaS presets | [`docs/deployment/paas.md`](docs/deployment/paas.md) | Fly.io, Render, Railway, and legacy Cloudflare Container (`Vyline/cloudflare/README.md`) |

### 1. Takosumi v2.6 1-Tap Install (Recommended)

Install directly into Takosumi using the canonical repository URL and Edge v1 module path (matching [`.well-known/tcs.json`](.well-known/tcs.json)):

```text
https://app.takosumi.com/install?git=https%3A%2F%2Fgithub.com%2Ftakos-inc%2Fvyline.git&path=deploy%2Ftakoform-edge-v1
```

`deploy/takoform-edge-v1/variables.tf` pins the immutable `v2.0.0` Worker, static assets, and SQLite migration manifests by commit SHA and SHA-256 digest.

### 2. Takoform Edge v1 CLI (Takoserver / Any Edge Forms 1.0.0 Host)

```bash
export TAKOFORM_ENDPOINT="https://api.takoserver.com"
export TAKOFORM_TOKEN="<host-bearer-token>"
export TAKOFORM_ALLOWANCE_ID="<allowance-id>"
# Optional: pass explicit encryption_key (16–512 chars) for zero-secret OpenTofu state
export TF_VAR_encryption_key="$(openssl rand -hex 32)"
# Optional: protect the web UI and API with a passcode gate
export TF_VAR_access_passcode="<your-passcode>"
# Optional: enable periodic cron sync while tabs are closed (default: false)
# export TF_VAR_enable_background_sync=true

tofu -chdir=deploy/takoform-edge-v1 init
tofu -chdir=deploy/takoform-edge-v1 apply
```

See [`deploy/takoform-edge-v1/README.md`](deploy/takoform-edge-v1/README.md) for background sync cost controls and secret handling details.

### 3. Local Development

Clone with submodules (required for `@vyline/protocol`, `@vyline/themes`, and `tools`):

```bash
git clone --recurse-submodules https://github.com/takos-inc/vyline.git
cd vyline
bun install --frozen-lockfile
bun run dev
```

## Main Features

- **Chats**: Direct messages and groups, messaging, read receipts, search, mentions, and URL previews
- **Media & Rendering**: Images, video, audio, files, stickers, emoji, Flex/Rich messages, and reactions
- **Profiles & Groups**: Profiles, friend and block management, group creation and settings
- **Personalization**: VyTheme, typography, notification and privacy controls, streamer mode
- **Data & Operations**: VylineBackup, snapshots, history import, diagnostic logs, multiple accounts, subdevices, public OpenAPI, and CLI

See the [Feature Guide](docs/features.en.md) and [Capability Matrix](docs/feature-capabilities.md) for per-feature verification status.

## Local MCP Server

Vyline includes a local stdio Model Context Protocol (MCP) server for desktop/CLI installations (`bun run mcp`). It binds no network port, reads saved accounts from the local token store without exposing credentials or raw encryption metadata, and exposes read-only tools (`list_accounts`, `get_profile`, `get_contact_profile`, `list_chats`, `get_chat_history`, `get_read_receipts`). See [`docs/api/mcp.md`](docs/api/mcp.md) for configuration and security boundaries.

## Verification & Checks

Run the complete portable repository gate before opening a PR:

```bash
bun run check
```

This runs README generation verification (`docs:readme:check`), version consistency (`version:check`), workspace TypeScript checks (`typecheck`), Biome lint/format checks (`lint`), backend/desktop/protocol unit tests (`test`), Edge 1.0 Worker & WebCrypto shim tests (`bun test Vyline/edge`), and the frontend production build (`build`).

Additional deployment checks:

```bash
tofu -chdir=deploy/takoform-edge-v1 init -backend=false -lockfile=readonly
tofu -chdir=deploy/takoform-edge-v1 validate
tofu -chdir=deploy/takoform-edge-v1 test
```

## Documentation

| Topic | Document |
| --- | --- |
| Edge v1 deployment & cost control | [`deploy/takoform-edge-v1/README.md`](deploy/takoform-edge-v1/README.md) |
| Features & limitations | [Feature Guide](docs/features.en.md) · [Capability Matrix](docs/feature-capabilities.md) |
| Setup & FAQ | [Getting Started](docs/start-here.md) |
| API & MCP | [OpenAPI](docs/api/openapi.md) · [Local MCP Server](docs/api/mcp.md) |
| Privacy & threat model | [Privacy and Data](docs/user-guide/privacy-and-data.en.md) · [Threat Model](docs/security/threat-model.md) |
| Full documentation index | [Documentation Index](docs/README.md) |

## Security

- **Never expose the standalone backend directly on a public URL without authentication.** In Edge v1 deployments, configure `ACCESS_PASSCODE` (`TF_VAR_access_passcode`) for private instances; `/_vyline/unlock` uses HMAC-SHA-256 `HttpOnly` `SameSite=Lax` cookies, strict open-redirect sanitization, and KV-backed brute-force throttling.
- **`ENCRYPTION_KEY`** is delivered exclusively through OpenTofu write-only `private_inputs_wo` (never in `spec.vars_json`). Supply `TF_VAR_encryption_key` explicitly to keep all secret bytes out of OpenTofu state.
- Media/CDN proxies enforce allowlisted LINE hosts, size caps, and `Content-Disposition: attachment` / `X-Content-Type-Options: nosniff` headers.

## Acknowledgements & License

Thank you to [@yuz-mc](https://github.com/yuz-mc) for creating Vyline's logo and app icon.

- **Software**: MIT License ([`LICENSE`](LICENSE))
- **Logo and icon assets**: CC BY 4.0 ([`logo/LICENCE`](logo/LICENCE))
