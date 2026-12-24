terraform {
  required_version = ">= 1.11.0"

  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "~> 2.0"
    }
    random = {
      source  = "registry.opentofu.org/hashicorp/random"
      version = "= 3.9.0"
    }
  }
}

locals {
  worker_artifact = {
    url    = var.worker_manifest_url
    sha256 = var.worker_manifest_sha256
  }
  assets_artifact = {
    url    = var.assets_manifest_url
    sha256 = var.assets_manifest_sha256
  }
  schema_artifact = {
    url    = var.schema_manifest_url
    sha256 = var.schema_manifest_sha256
  }

  has_encryption_key_var = nonsensitive(length(trimspace(var.encryption_key)) > 0)
  has_passcode           = nonsensitive(length(trimspace(var.access_passcode)) > 0)

  encryption_key = local.has_encryption_key_var ? trimspace(var.encryption_key) : random_bytes.encryption_key[0].hex

  worker_vars = {
    VYLINE_DEVICE                    = var.vyline_device
    BACKGROUND_SYNC_CRON_PROVISIONED = var.enable_background_sync ? "true" : "false"
    BACKGROUND_SYNC_CRON             = var.background_sync_cron
  }

  worker_private_names = sort(concat(
    ["ENCRYPTION_KEY"],
    local.has_passcode ? ["ACCESS_PASSCODE"] : [],
  ))

  worker_private_inputs = merge(
    {
      ENCRYPTION_KEY = local.encryption_key
    },
    local.has_passcode ? {
      ACCESS_PASSCODE = trimspace(var.access_passcode)
    } : {},
  )
}

# Only created when encryption_key is not supplied externally. Supply
# encryption_key to keep all secret bytes out of OpenTofu state.
resource "random_bytes" "encryption_key" {
  count  = local.has_encryption_key_var ? 0 : 1
  length = 32
}

resource "edge_sqlite_database" "database" {
  name = "${var.project_name}-db"
  spec = {}
}

resource "edge_sqlite_migration" "schema" {
  name = "${var.project_name}-schema"
  spec = {
    database = {
      resource_uid = edge_sqlite_database.database.id
    }
    manifest = local.schema_artifact
  }
}

resource "edge_kv_namespace" "kv" {
  name = "${var.project_name}-kv"
}

resource "edge_object_bucket" "media" {
  name = "${var.project_name}-media"
  spec = {}
}

resource "edge_worker" "worker" {
  name                      = var.project_name
  private_inputs_wo         = local.worker_private_inputs
  private_inputs_wo_version = var.private_inputs_version

  spec = {
    compatibility_date = "2026-07-16"
    code = {
      manifest = local.worker_artifact
    }
    assets = {
      manifest           = local.assets_artifact
      binding            = "ASSETS"
      run_worker_first   = true
      html_handling      = "auto-trailing-slash"
      not_found_handling = "single_page_application"
    }
    vars             = local.worker_vars
    required_secrets = local.worker_private_names
    bindings = {
      sqlite = {
        DB = { resource_uid = edge_sqlite_database.database.id }
      }
      kv = {
        KV = { resource_uid = edge_kv_namespace.kv.id }
      }
      buckets = {
        MEDIA = { resource_uid = edge_object_bucket.media.id }
      }
    }
  }

  depends_on = [edge_sqlite_migration.schema]
}

# Optional resident background sync trigger.
# Default is OFF (enable_background_sync = false) so NO cron trigger is provisioned
# and idle cost is $0 when the browser tab is closed.
resource "edge_cron_trigger" "background_sync" {
  count = var.enable_background_sync ? 1 : 0
  name  = "${var.project_name}-bg-sync"
  spec = {
    worker = {
      resource_uid = edge_worker.worker.id
    }
    cron = var.background_sync_cron
  }
}
