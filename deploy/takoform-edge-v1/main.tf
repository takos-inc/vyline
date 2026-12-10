terraform {
  required_version = ">= 1.11.0"

  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "~> 1.0"
    }
  }
}

locals {
  worker_artifact = {
    url    = var.worker_manifest_url
    sha256 = var.worker_manifest_sha256
  }

  worker_vars  = {}
  has_passcode = nonsensitive(length(trimspace(var.access_passcode)) > 0)

  worker_rev = substr(sha256(jsonencode(local.worker_artifact)), 0, 16)
  version_rev = substr(sha256(jsonencode({
    worker           = local.worker_rev
    container        = "${var.project_name}-app"
    vars             = local.worker_vars
    passcode_enabled = local.has_passcode
    passcode_version = local.has_passcode ? var.access_passcode_version : ""
  })), 0, 16)
}

resource "edge_container" "vyline" {
  name = "${var.project_name}-app"

  spec = {
    image             = var.container_image
    http_port         = 3000
    health_path       = "/healthz"
    workload_revision = var.workload_revision
    outbound_internet = true
    environment = {
      PORT          = "3000"
      VYLINE_HOST   = "0.0.0.0"
      VYLINE_DEVICE = var.vyline_device
    }
  }
}

resource "edge_module_worker" "app" {
  name = var.project_name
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

resource "edge_worker_version" "app" {
  name = "${var.project_name}-v-${local.version_rev}"

  spec = {
    worker = {
      resource_uid = edge_module_worker.app.id
    }
    bundle = {
      resource_uid = edge_worker_bundle.app.id
    }
    handlers                = ["fetch"]
    vars_json               = jsonencode(local.worker_vars)
    required_sensitive_vars = local.has_passcode ? ["ACCESS_PASSCODE"] : []
    container_bindings = [{
      name     = "VYLINE"
      resource = { resource_uid = edge_container.vyline.id }
    }]
  }

  private_inputs_wo         = local.has_passcode ? { ACCESS_PASSCODE = trimspace(var.access_passcode) } : null
  private_inputs_wo_version = local.has_passcode ? var.access_passcode_version : null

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
