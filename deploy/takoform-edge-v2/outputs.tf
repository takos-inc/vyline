output "launch_url" {
  description = "Canonical HTTPS address assigned by the Edge Worker Resource."
  value       = edge_worker.worker.url
}

output "app_url" {
  description = "Normalized Vyline origin without a trailing slash."
  value       = trimsuffix(edge_worker.worker.url, "/")
}

output "worker_name" {
  description = "Edge Worker Resource name."
  value       = edge_worker.worker.name
}

output "background_sync_enabled" {
  description = "Whether the optional periodic background sync Cron trigger is provisioned."
  value       = var.enable_background_sync
}

output "edge_resource_ids" {
  description = "Host-assigned Edge 2.0.0 Resource UIDs created for this Vyline installation."
  value = {
    worker       = edge_worker.worker.id
    database     = edge_sqlite_database.database.id
    migration    = edge_sqlite_migration.schema.id
    kv           = edge_kv_namespace.kv.id
    media_bucket = edge_object_bucket.media.id
    cron_trigger = var.enable_background_sync ? edge_cron_trigger.background_sync[0].id : null
  }
}
