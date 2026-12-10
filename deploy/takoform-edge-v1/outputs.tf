output "launch_url" {
  description = "Primary HTTPS URL for launching Vyline."
  value       = edge_worker_endpoint.app.url
}

output "app_url" {
  description = "Normalized Vyline origin without a trailing slash."
  value       = trimsuffix(edge_worker_endpoint.app.url, "/")
}

output "worker_name" {
  description = "Name of the deployed Edge ModuleWorker."
  value       = edge_module_worker.app.name
}

output "background_sync_enabled" {
  description = "Whether the optional periodic background sync Cron trigger is provisioned."
  value       = var.enable_background_sync
}

output "edge_resource_ids" {
  description = "Host-issued Resource UIDs for the Vyline Edge deployment."
  value = {
    worker                = edge_module_worker.app.id
    worker_bundle         = edge_worker_bundle.app.id
    static_assets         = edge_static_asset_bundle.assets.id
    worker_version        = edge_worker_version.app.id
    worker_deployment     = edge_worker_deployment.app.id
    worker_endpoint       = edge_worker_endpoint.app.id
    database              = edge_sqlite_database.database.id
    migration_set         = edge_sqlite_migration_set.schema.id
    migration_application = edge_sqlite_migration_application.schema.id
    media_bucket          = edge_object_bucket.media.id
    kv                    = edge_kv_namespace.kv.id
    cron_trigger          = var.enable_background_sync ? edge_worker_cron_trigger.background_sync[0].id : null
  }
}
