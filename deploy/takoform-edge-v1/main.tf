terraform {
  required_version = ">= 1.11.0"

  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "~> 1.0"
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

  worker_handlers = ["fetch", "scheduled"]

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

  bindings = {
    sqlite = { DB = "${var.project_name}-db" }
    kv     = { KV = "${var.project_name}-kv" }
    bucket = { MEDIA = "${var.project_name}-media" }
  }

  worker_rev = substr(sha256(jsonencode(local.worker_artifact)), 0, 16)
  assets_rev = substr(sha256(jsonencode(local.assets_artifact)), 0, 16)
  schema_rev = substr(sha256(jsonencode(local.schema_artifact)), 0, 16)

  version_rev = substr(sha256(jsonencode({
    worker                 = local.worker_rev
    assets                 = local.assets_rev
    schema                 = local.schema_rev
    handlers               = local.worker_handlers
    vars                   = local.worker_vars
    private_names          = local.worker_private_names
    private_inputs_version = var.private_inputs_version
    bindings               = local.bindings
  })), 0, 16)
}

# Only created when encryption_key is not supplied externally. Supply
# encryption_key to keep all secret bytes out of OpenTofu state.
resource "random_bytes" "encryption_key" {
  count  = local.has_encryption_key_var ? 0 : 1
  length = 32
}

resource "edge_module_worker" "app" {
  name = var.project_name
}

resource "edge_sqlite_database" "database" {
  name = local.bindings.sqlite.DB
}

resource "edge_sqlite_migration_set" "schema" {
  name = "${var.project_name}-s-${local.schema_rev}"
  spec = {
    artifact = local.schema_artifact
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_sqlite_migration_application" "schema" {
  name = "${var.project_name}-m-${local.schema_rev}"
  spec = {
    database = {
      resource_uid = edge_sqlite_database.database.id
    }
    migration_set = {
      resource_uid = edge_sqlite_migration_set.schema.id
    }
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_kv_namespace" "kv" {
  name = local.bindings.kv.KV
}

resource "edge_object_bucket" "media" {
  name = local.bindings.bucket.MEDIA
}

resource "edge_worker_bundle" "app" {
  name = "${var.project_name}-w-${local.worker_rev}"
  spec = {
    artifact = local.worker_artifact
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_static_asset_bundle" "assets" {
  name = "${var.project_name}-a-${local.assets_rev}"
  spec = {
    artifact = local.assets_artifact
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_worker_version" "app" {
  name                      = "${var.project_name}-v-${local.version_rev}"
  private_inputs_wo         = local.worker_private_inputs
  private_inputs_wo_version = var.private_inputs_version

  spec = {
    worker = {
      resource_uid = edge_module_worker.app.id
    }
    bundle = {
      resource_uid = edge_worker_bundle.app.id
    }
    handlers                = local.worker_handlers
    vars_json               = jsonencode(local.worker_vars)
    required_sensitive_vars = local.worker_private_names
    sqlite_bindings = [{
      name     = "DB"
      resource = { resource_uid = edge_sqlite_database.database.id }
    }]
    kv_bindings = [{
      name     = "KV"
      resource = { resource_uid = edge_kv_namespace.kv.id }
    }]
    bucket_bindings = [{
      name     = "MEDIA"
      resource = { resource_uid = edge_object_bucket.media.id }
    }]
    assets = {
      bundle             = { resource_uid = edge_static_asset_bundle.assets.id }
      run_worker_first   = true
      not_found_handling = "single_page_application"
    }
  }

  depends_on = [edge_sqlite_migration_application.schema]

  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_worker_deployment" "app" {
  name = "${var.project_name}-deploy"
  spec = {
    worker = {
      resource_uid = edge_module_worker.app.id
    }
    versions = [{
      worker_version = {
        resource_uid = edge_worker_version.app.id
      }
      weight = 10000
    }]
  }
}

resource "edge_worker_endpoint" "app" {
  name = "${var.project_name}-endpoint"
  spec = {
    worker = {
      resource_uid = edge_module_worker.app.id
    }
  }

  depends_on = [edge_worker_deployment.app]
}

# Optional resident background sync trigger.
# Default is OFF (enable_background_sync = false) so NO cron trigger is provisioned
# and idle cost is $0 when the browser tab is closed.
resource "edge_worker_cron_trigger" "background_sync" {
  count = var.enable_background_sync ? 1 : 0
  name  = "${var.project_name}-bg-sync"
  spec = {
    worker = {
      resource_uid = edge_module_worker.app.id
    }
    cron = var.background_sync_cron
  }

  depends_on = [edge_worker_deployment.app]
}
