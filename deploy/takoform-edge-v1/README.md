# Vyline Portable Edge 1.0 Module (`deploy/takoform-edge-v1`)

This OpenTofu module deploys Vyline as a 100% pure portable Edge 1.0 application on `registry.opentofu.org/takos-inc/edge` (`~> 1.0`) with zero Containers:

- `edge_module_worker` + `edge_worker_bundle` + `edge_static_asset_bundle` (`run_worker_first = true`, `not_found_handling = "single_page_application"`)
- `edge_sqlite_database` + `edge_sqlite_migration_set` + `edge_sqlite_migration_application`
- `edge_object_bucket` (`MEDIA` for LINE CDN/OBS caching) and `edge_kv_namespace` (`KV` for ephemeral login handshakes & passcode throttling)
- Optional `edge_worker_cron_trigger` gated by `var.enable_background_sync`

## Background Sync Cost Control (`enable_background_sync`)

- **Default (`enable_background_sync = false`)**: No `edge_worker_cron_trigger` is provisioned ($0 idle cost when the browser tab is closed; messages sync on demand while open).
- **Enabled (`enable_background_sync = true`)**: Provisions a periodic UTC cron trigger (`var.background_sync_cron`, default `*/5 * * * *`). You can also toggle background sync ON/OFF at runtime inside Vyline's Settings screen (`GET/PUT /api/settings/background-sync`), which defaults to OFF in SQLite.

## Encryption Key & OpenTofu State (`encryption_key`)

- `ENCRYPTION_KEY` is always delivered to the Worker via Write-Only `private_inputs_wo` (never in `spec.vars_json`).
- When `var.encryption_key` is omitted (the 1-tap install default), `random_bytes.encryption_key` generates a 32-byte key automatically. Note that `random_bytes` stores its generated value in OpenTofu state.
- **To keep all secret bytes out of OpenTofu state**, explicitly supply `var.encryption_key` (16–512 characters) from your secret manager or runtime inputs so `random_bytes.encryption_key` is not created (`count = 0`).
