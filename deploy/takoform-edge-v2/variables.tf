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
  description = "Provision an optional periodic CronTrigger for background LINE message sync while the browser is closed. Off by default. Enabling periodic sync can incur usage charges."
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
  description = "Required private access passcode for this single-user public Edge installation. Use a unique, randomly generated secret of at least 16 characters."
  type        = string
  sensitive   = true
  ephemeral   = true
  nullable    = false

  validation {
    condition     = length(trimspace(var.access_passcode)) >= 16 && length(var.access_passcode) <= 256
    error_message = "access_passcode must be at least 16 characters after trimming surrounding whitespace and at most 256 characters overall."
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
  description = "Opaque version string bound to edge_worker.private_inputs_wo_version. Bump whenever rotating any write-only secret."
  type        = string
  default     = "2"
  nullable    = false

  validation {
    condition     = trimspace(var.private_inputs_version) != "" && length(var.private_inputs_version) <= 128
    error_message = "private_inputs_version must be a non-empty string of at most 128 characters."
  }
}

# ---------------------------------------------------------------------------
# Immutable Worker/2.0.0 and SQLiteMigration/2.0.0 artifact manifests
# ---------------------------------------------------------------------------

variable "worker_manifest_url" {
  description = "Public HTTPS URL of the Worker/2.0.0 code JSON manifest (direct HTTP 200, zero redirects, identity encoding)."
  type        = string
  default     = "https://raw.githubusercontent.com/takos-inc/vyline/a39bbe617563260cde11f29df2053add07272200/deploy/takoform-edge-v2/artifacts/worker-manifest.json"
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
  description = "Lowercase 64-hex SHA-256 digest of the Worker/2.0.0 code JSON manifest bytes."
  type        = string
  default     = "a928e3228b9d3a2463cede16fa86994293cd6f93916d8432667690ea20a7aabf"
  nullable    = false

  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.worker_manifest_sha256))
    error_message = "worker_manifest_sha256 must be a 64-character lowercase hexadecimal SHA-256 digest."
  }
}

variable "assets_manifest_url" {
  description = "Public HTTPS URL of the Worker/2.0.0 static assets JSON manifest (direct HTTP 200, zero redirects, identity encoding)."
  type        = string
  default     = "https://raw.githubusercontent.com/takos-inc/vyline/b0b05b8cdba1f55b86b970688c0fce81f3bfd147/deploy/takoform-edge-v1/artifacts/assets-manifest.json"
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
  description = "Lowercase 64-hex SHA-256 digest of the Worker/2.0.0 static assets JSON manifest bytes."
  type        = string
  default     = "b6d3fe75ae4cbd5a1ef13ac3ff89d28dbf42811479cc379ba010e7b03b3c2277"
  nullable    = false

  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.assets_manifest_sha256))
    error_message = "assets_manifest_sha256 must be a 64-character lowercase hexadecimal SHA-256 digest."
  }
}

variable "schema_manifest_url" {
  description = "Public HTTPS URL of the SQLiteMigration/2.0.0 JSON manifest (direct HTTP 200, zero redirects, identity encoding)."
  type        = string
  default     = "https://raw.githubusercontent.com/takos-inc/vyline/b0b05b8cdba1f55b86b970688c0fce81f3bfd147/deploy/takoform-edge-v1/artifacts/schema-manifest.json"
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
  description = "Lowercase 64-hex SHA-256 digest of the SQLiteMigration/2.0.0 JSON manifest bytes."
  type        = string
  default     = "337a422dd4318a27e9fdf55c60e28afb17e74264d68680f110c5dba904ded797"
  nullable    = false

  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.schema_manifest_sha256))
    error_message = "schema_manifest_sha256 must be a 64-character lowercase hexadecimal SHA-256 digest."
  }
}
