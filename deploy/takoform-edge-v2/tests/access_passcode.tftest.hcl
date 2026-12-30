mock_provider "edge" {}
mock_provider "random" {}

run "reject_blank_passcode_before_provisioning" {
  command = plan

  variables {
    access_passcode = "   "
  }

  expect_failures = [var.access_passcode]
}

run "reject_short_passcode_before_provisioning" {
  command = plan

  variables {
    access_passcode = "short"
  }

  expect_failures = [var.access_passcode]
}

run "reject_overlong_passcode_before_provisioning" {
  command = plan

  variables {
    access_passcode = join("", [for _ in range(257) : "x"])
  }

  expect_failures = [var.access_passcode]
}

run "require_write_only_passcode_for_public_worker" {
  command = plan

  variables {
    access_passcode = "test-only-not-a-real-secret-12345"
  }

  assert {
    condition     = contains(edge_worker.worker.spec.required_secrets, "ACCESS_PASSCODE")
    error_message = "Public Worker must require ACCESS_PASSCODE."
  }

  assert {
    condition     = !contains(keys(edge_worker.worker.spec.vars), "ACCESS_PASSCODE")
    error_message = "ACCESS_PASSCODE must not be sent as a public Worker variable."
  }

  assert {
    condition     = edge_worker.worker.private_inputs_wo_version == "2"
    error_message = "Default secret version must advance for existing installations using version 1."
  }
}
