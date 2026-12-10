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

variable "enable_background_sync" {
  description = "Provision an optional periodic WorkerCronTrigger for background LINE message sync while the browser is closed. Defaults to false ($0 idle cost)."
  type        = bool
  default     = false
  nullable    = false
}

variable "background_sync_cron" {
  description = "Five-field UTC cron schedule used when enable_background_sync is true."
  type        = string
  default     = "*/5 * * * *"
  nullable    = false

  validation {
    condition     = length(var.background_sync_cron) >= 9 && length(var.background_sync_cron) <= 64 && can(regex("^[^[:space:]]+ [^[:space:]]+ [^[:space:]]+ [^[:space:]]+ [^[:space:]]+$", var.background_sync_cron))
    error_message = "background_sync_cron must be a valid five-field UTC cron expression (9-64 ASCII characters)."
  }
}

variable "vyline_device" {
  description = "LINE device profile used by the Vyline Edge Worker (default: IOSIPAD)."
  type        = string
  default     = "IOSIPAD"
  nullable    = false

  validation {
    condition     = contains(["IOSIPAD", "IOS", "ANDROIDSECONDARY", "DESKTOPWIN", "DESKTOPMAC"], var.vyline_device)
    error_message = "vyline_device must be one of IOSIPAD, IOS, ANDROIDSECONDARY, DESKTOPWIN, or DESKTOPMAC."
  }
}

variable "access_passcode" {
  description = "Optional access passcode to gate Vyline behind a login screen. Leave empty to disable."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false

  validation {
    condition     = length(var.access_passcode) <= 256
    error_message = "access_passcode must be at most 256 characters."
  }
}

variable "encryption_key" {
  description = "Optional symmetric encryption key (at least 16 chars) for encrypting stored LINE tokens and E2EE keys in SQLite. Auto-generated when omitted."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false

  validation {
    condition     = length(trimspace(var.encryption_key)) == 0 || (length(trimspace(var.encryption_key)) >= 16 && length(var.encryption_key) <= 512)
    error_message = "encryption_key must be empty (auto-generated) or 16-512 characters."
  }
}

variable "private_inputs_version" {
  description = "Non-empty rotation version tag for Write-Only Worker secrets (ENCRYPTION_KEY and optional ACCESS_PASSCODE)."
  type        = string
  default     = "1"
  nullable    = false

  validation {
    condition     = trimspace(var.private_inputs_version) != "" && length(var.private_inputs_version) <= 128
    error_message = "private_inputs_version must be a non-empty string of at most 128 characters."
  }
}

variable "worker_manifest_url" {
  description = "Public HTTPS URL of the immutable WorkerBundle/1.0.0 JSON manifest (direct HTTP 200, zero redirects, identity encoding)."
  type        = string
  default     = "https://raw.githubusercontent.com/takos-inc/vyline/0000000000000000000000000000000000000000/deploy/takoform-edge-v1/artifacts/worker-manifest.json"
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
  default     = "7a1bbaa1fd42bcf3134616143e35d2f9a4dbf8fab804080428b3991ba5a75373"
  nullable    = false

  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.worker_manifest_sha256))
    error_message = "worker_manifest_sha256 must be a 64-character lowercase hexadecimal SHA-256 digest."
  }
}

variable "assets_manifest_url" {
  description = "Public HTTPS URL of the immutable StaticAssetBundle/1.0.0 JSON manifest (direct HTTP 200, zero redirects, identity encoding)."
  type        = string
  default     = "https://raw.githubusercontent.com/takos-inc/vyline/0000000000000000000000000000000000000000/deploy/takoform-edge-v1/artifacts/assets-manifest.json"
  nullable    = false

  validation {
    condition = (
      length(var.assets_manifest_url) <= 8192 &&
      can(regex("^https://[A-Za-z0-9][A-Za-z0-9.-]*\\.[A-Za-z0-9-]+(/[^?#[:space:]]*)?$", var.assets_manifest_url)) &&
      !can(regex("^https://[0-9]+(\\.[0-9]+){3}(/|$)", var.assets_manifest_url)) &&
      !can(regex("^https://[^/:?#]+\\.(localhost|local|internal|lan|home\\.arpa|test|invalid|example)(/|$)", lower(var.assets_manifest_url)))
    )
    error_message = "assets_manifest_url must be a public-DNS https URL with no port, credentials, query, or fragment."
  }
}

variable "assets_manifest_sha256" {
  description = "Lowercase 64-hex SHA-256 digest of the StaticAssetBundle/1.0.0 JSON manifest bytes."
  type        = string
  default     = "9955e2ff6320d1b0ef6d01d0508b0330214a8a558c42fdca10559b37bf956b02"
  nullable    = false

  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.assets_manifest_sha256))
    error_message = "assets_manifest_sha256 must be a 64-character lowercase hexadecimal SHA-256 digest."
  }
}

variable "schema_manifest_url" {
  description = "Public HTTPS URL of the immutable SQLiteMigrationSet/1.0.0 JSON manifest (direct HTTP 200, zero redirects, identity encoding)."
  type        = string
  default     = "https://raw.githubusercontent.com/takos-inc/vyline/0000000000000000000000000000000000000000/deploy/takoform-edge-v1/artifacts/schema-manifest.json"
  nullable    = false

  validation {
    condition = (
      length(var.schema_manifest_url) <= 8192 &&
      can(regex("^https://[A-Za-z0-9][A-Za-z0-9.-]*\\.[A-Za-z0-9-]+(/[^?#[:space:]]*)?$", var.schema_manifest_url)) &&
      !can(regex("^https://[0-9]+(\\.[0-9]+){3}(/|$)", var.schema_manifest_url)) &&
      !can(regex("^https://[^/:?#]+\\.(localhost|local|internal|lan|home\\.arpa|test|invalid|example)(/|$)", lower(var.schema_manifest_url)))
    )
    error_message = "schema_manifest_url must be a public-DNS https URL with no port, credentials, query, or fragment."
  }
}

variable "schema_manifest_sha256" {
  description = "Lowercase 64-hex SHA-256 digest of the SQLiteMigrationSet/1.0.0 JSON manifest bytes."
  type        = string
  default     = "8260bbf4cffe00f37b8ec70da5c19b81a78aee8518363cfc7177755606de5031"
  nullable    = false

  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.schema_manifest_sha256))
    error_message = "schema_manifest_sha256 must be a 64-character lowercase hexadecimal SHA-256 digest."
  }
}
