mock_provider "edge" {
  mock_resource "edge_worker_endpoint" {
    defaults = {
      url = "https://vyline.example.workers.dev"
    }
  }
}

mock_provider "random" {
  mock_resource "random_bytes" {
    defaults = {
      hex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    }
  }
}

run "default_zero_idle_cost_no_cron_trigger" {
  command = plan

  assert {
    condition     = length(edge_worker_cron_trigger.background_sync) == 0
    error_message = "Cron trigger must NOT be provisioned by default (enable_background_sync = false)."
  }

  assert {
    condition     = length(random_bytes.encryption_key) == 1
    error_message = "random_bytes.encryption_key should auto-generate when encryption_key is omitted."
  }

  assert {
    condition     = jsondecode(edge_worker_version.app.spec.vars_json).BACKGROUND_SYNC_CRON_PROVISIONED == "false"
    error_message = "Worker vars must report BACKGROUND_SYNC_CRON_PROVISIONED = false when disabled."
  }

  assert {
    condition     = contains(edge_worker_version.app.spec.required_sensitive_vars, "ENCRYPTION_KEY")
    error_message = "ENCRYPTION_KEY must always be declared in required_sensitive_vars."
  }

  assert {
    condition     = !contains(edge_worker_version.app.spec.required_sensitive_vars, "ACCESS_PASSCODE")
    error_message = "ACCESS_PASSCODE must not be required when access_passcode is empty."
  }

  assert {
    condition     = edge_worker_version.app.spec.assets.run_worker_first == true && edge_worker_version.app.spec.assets.not_found_handling == "single_page_application"
    error_message = "Static asset routing must enable run_worker_first and single_page_application fallback."
  }
}

run "background_sync_enabled_provisions_cron_trigger_and_custom_secrets" {
  command = plan

  variables {
    enable_background_sync = true
    background_sync_cron   = "*/10 * * * *"
    access_passcode        = "secret-passcode-123"
    encryption_key         = "custom-encryption-key-0123456789"
  }

  assert {
    condition     = length(edge_worker_cron_trigger.background_sync) == 1
    error_message = "Cron trigger must be provisioned when enable_background_sync = true."
  }

  assert {
    condition     = edge_worker_cron_trigger.background_sync[0].spec.cron == "*/10 * * * *"
    error_message = "Cron trigger must use the configured background_sync_cron expression."
  }

  assert {
    condition     = length(random_bytes.encryption_key) == 0
    error_message = "random_bytes.encryption_key must not be created when encryption_key is supplied."
  }

  assert {
    condition     = jsondecode(edge_worker_version.app.spec.vars_json).BACKGROUND_SYNC_CRON_PROVISIONED == "true"
    error_message = "Worker vars must report BACKGROUND_SYNC_CRON_PROVISIONED = true when enabled."
  }

  assert {
    condition     = contains(edge_worker_version.app.spec.required_sensitive_vars, "ACCESS_PASSCODE")
    error_message = "ACCESS_PASSCODE must be declared when access_passcode is provided."
  }
}
