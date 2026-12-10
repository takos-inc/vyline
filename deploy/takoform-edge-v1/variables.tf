variable "project_name" {
  description = "Unique resource-name prefix for this Vyline installation in the target Edge Space."
  type        = string
  default     = "vyline"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,50}[a-z0-9]$", var.project_name))
    error_message = "project_name must be 3-52 lowercase letters, numbers, or hyphens, starting with a letter and ending with a letter or number."
  }
}

variable "container_image" {
  description = "Digest-pinned OCI container image for Vyline (requires a Takoform host with Container support)."
  type        = string
  default     = "ghcr.io/nezumi0627/vyline:latest@sha256:f174b62c6242f1629af836ab68400f106fb5030431f3137a6afdbd35d61ac56a"
  nullable    = false

  validation {
    condition = (
      length(var.container_image) <= 512 &&
      can(regex("^[A-Za-z0-9.-]+(:[0-9]+)?/[^@[:space:]]+@sha256:[0-9a-f]{64}$", var.container_image))
    )
    error_message = "container_image must be a digest-pinned OCI image reference with an explicit registry and @sha256:<64-lowercase-hex>."
  }
}

variable "workload_revision" {
  description = "Caller-assigned Container workload revision identifier."
  type        = string
  default     = "v1"
  nullable    = false

  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", var.workload_revision))
    error_message = "workload_revision must start with an ASCII letter or digit and contain 1-128 characters from [A-Za-z0-9._-]."
  }
}

variable "vyline_device" {
  description = "LINE device profile passed to Vyline via VYLINE_DEVICE."
  type        = string
  default     = "IOSIPAD"
  nullable    = false

  validation {
    condition     = can(regex("^[A-Z0-9_]{1,64}$", var.vyline_device))
    error_message = "vyline_device must be 1-64 uppercase ASCII letters, digits, or underscores."
  }
}

variable "access_passcode" {
  description = "Optional access passcode to gate non-/healthz requests on the front Worker behind a login page. Leave empty to disable."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false

  validation {
    condition     = length(var.access_passcode) <= 256
    error_message = "access_passcode must be at most 256 characters."
  }
}

variable "access_passcode_version" {
  description = "Non-empty rotation version tag for ACCESS_PASSCODE Write-Only secret delivery when access_passcode is set."
  type        = string
  default     = "1"
  nullable    = false

  validation {
    condition     = trimspace(var.access_passcode_version) != "" && length(var.access_passcode_version) <= 128
    error_message = "access_passcode_version must be a non-empty string of at most 128 characters."
  }
}

variable "worker_manifest_url" {
  description = "Public HTTPS URL of the immutable WorkerBundle/1.0.0 JSON manifest (direct HTTP 200, zero redirects, identity encoding)."
  type        = string
  default     = "https://raw.githubusercontent.com/takos-inc/vyline/19e0f684f3599cfc323f4e378b118104a7eddc45/deploy/takoform-edge-v1/artifacts/worker-manifest.json"
  nullable    = false

  validation {
    condition = (
      length(var.worker_manifest_url) <= 8192 &&
      can(regex("^https://[A-Za-z0-9][A-Za-z0-9.-]*\\.[A-Za-z0-9-]+(/[^?#[:space:]]*)?$", var.worker_manifest_url)) &&
      !can(regex("^https://[0-9]+(\\.[0-9]+){3}(/|$)", var.worker_manifest_url)) &&
      !can(regex("^https://[^/:?#]+\\.(localhost|local|internal|lan|home\\.arpa|test|invalid|example)(/|$)", lower(var.worker_manifest_url)))
    )
    error_message = "worker_manifest_url must be a public-DNS https URL with no port, credentials, query, or fragment."
  }
}

variable "worker_manifest_sha256" {
  description = "Lowercase 64-hex SHA-256 digest of the WorkerBundle/1.0.0 JSON manifest bytes."
  type        = string
  default     = "aad0b86a95fe4a3918d576f809ef1dd5cb2fc1ac8cf4089597ce28d350b49c5a"
  nullable    = false

  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.worker_manifest_sha256))
    error_message = "worker_manifest_sha256 must be a 64-character lowercase hexadecimal SHA-256 digest."
  }
}
