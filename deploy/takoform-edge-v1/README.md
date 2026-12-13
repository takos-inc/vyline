# Vyline Portable Edge 1.0 Module (`deploy/takoform-edge-v1`)

This OpenTofu module deploys Vyline as a 100% pure portable Edge 1.0 application on `registry.opentofu.org/takos-inc/edge` (`~> 1.0`, locked at `1.0.1`) with zero containers.

## Provisioned Resources

- `edge_module_worker` + `edge_worker_bundle` + `edge_static_asset_bundle` (`run_worker_first = true`, `not_found_handling = "single_page_application"`)
- `edge_worker_version` (write-only `private_inputs_wo` + `private_inputs_wo_version`), `edge_worker_deployment`, and `edge_worker_endpoint`
- `edge_sqlite_database` + `edge_sqlite_migration_set` + `edge_sqlite_migration_application`
- `edge_object_bucket` (`MEDIA` for LINE CDN/OBS caching) and `edge_kv_namespace` (`KV` for ephemeral login handshakes & passcode throttling)
- Optional `edge_worker_cron_trigger` gated by `var.enable_background_sync`

## Pinned Artifacts & Takosumi v2.6 1-Tap Install

`variables.tf` pins immutable `v2.0.0` Worker, static assets, and SQLite migration manifests (direct HTTP 200, zero redirects, `identity` encoding) by commit SHA and SHA-256 digest. Install directly via Takosumi:

```text
https://app.takosumi.com/install?git=https%3A%2F%2Fgithub.com%2Ftakos-inc%2Fvyline.git&path=deploy%2Ftakoform-edge-v1
```

Override `worker_manifest_url`/`worker_manifest_sha256`, `assets_manifest_url`/`assets_manifest_sha256`, or `schema_manifest_url`/`schema_manifest_sha256` only when deploying a custom build.

## Background Sync Cost Control (`enable_background_sync`)

- **Default (`enable_background_sync = false`)**: No `edge_worker_cron_trigger` is provisioned ($0 idle cost when the browser tab is closed; messages sync on demand while open).
- **Enabled (`enable_background_sync = true`)**: Provisions a periodic UTC cron trigger (`var.background_sync_cron`, default `*/5 * * * *`). You can also toggle background sync ON/OFF at runtime inside Vyline's **Settings → Session** screen (`GET/PUT /api/settings/background-sync`), which defaults to OFF in SQLite.

## Encryption Key, Passcode & OpenTofu State

- `ENCRYPTION_KEY` (and optional `ACCESS_PASSCODE`) are always delivered to the Worker via write-only `private_inputs_wo` (never in `spec.vars_json`).
- When `var.encryption_key` is omitted (the 1-tap install default), `random_bytes.encryption_key` generates a 32-byte key automatically. Note that `random_bytes` stores its generated value in OpenTofu state.
- **To keep all secret bytes out of OpenTofu state**, explicitly supply `var.encryption_key` (16–512 characters) from your secret manager or `TF_VAR_encryption_key` so `random_bytes.encryption_key` is not created (`count = 0`).
- Increment `private_inputs_version` whenever rotating `encryption_key` or `access_passcode`.

## CLI Quickstart

```bash
export TAKOFORM_ENDPOINT="https://api.takoserver.com"
export TAKOFORM_TOKEN="<host-bearer-token>"
export TAKOFORM_ALLOWANCE_ID="<allowance-id>"
export TF_VAR_encryption_key="$(openssl rand -hex 32)"
export TF_VAR_access_passcode="<optional-passcode>"

tofu -chdir=deploy/takoform-edge-v1 init
tofu -chdir=deploy/takoform-edge-v1 apply
```

## Validation

```bash
tofu -chdir=deploy/takoform-edge-v1 init -backend=false -lockfile=readonly
tofu -chdir=deploy/takoform-edge-v1 validate
tofu -chdir=deploy/takoform-edge-v1 test
```
