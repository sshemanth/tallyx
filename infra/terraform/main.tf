terraform {
  required_version = ">= 1.6.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 5.40"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

locals {
  service_name = "cleanroom-accounting"
  apis = toset([
    "run.googleapis.com",
    "sqladmin.googleapis.com",
    "cloudkms.googleapis.com",
    "secretmanager.googleapis.com",
    "storage.googleapis.com",
    "cloudscheduler.googleapis.com",
    "artifactregistry.googleapis.com",
  ])
  image_uri = var.container_image != "" ? var.container_image : "${var.region}-docker.pkg.dev/${var.project_id}/${local.service_name}/app:latest"
}

resource "google_project_service" "enabled" {
  for_each           = local.apis
  service            = each.value
  disable_on_destroy = false
}

resource "random_id" "suffix" {
  byte_length = 4
}

# ── Artifact Registry ────────────────────────────────────────────────────

resource "google_artifact_registry_repository" "repo" {
  location      = var.region
  repository_id = local.service_name
  format        = "DOCKER"
  description   = "Container repository for TallyPrime Gold+ accounting engine"
  depends_on    = [google_project_service.enabled]
}

# ── Cloud SQL PostgreSQL 16 (Ledger + Multi-Tenant RLS) ──────────────────

resource "google_sql_database_instance" "pg" {
  name                = "${local.service_name}-pg-${random_id.suffix.hex}"
  database_version    = "POSTGRES_16"
  region              = var.region
  deletion_protection = true

  settings {
    tier              = var.db_tier
    availability_type = var.enable_ha ? "REGIONAL" : "ZONAL"
    disk_type         = "PD_SSD"
    disk_size         = 20
    disk_autoresize   = true

    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
      transaction_log_retention_days = 7
      start_time                     = "18:30"
    }

    database_flags {
      name  = "log_checkpoints"
      value = "on"
    }
  }

  depends_on = [google_project_service.enabled]
}

resource "google_sql_database" "accounting" {
  name     = "accounting"
  instance = google_sql_database_instance.pg.name
}

resource "random_password" "db_pass" {
  length  = 24
  special = false
}

resource "google_sql_user" "appuser" {
  name     = "appuser"
  instance = google_sql_database_instance.pg.name
  password = random_password.db_pass.result
}

# ── Cloud KMS (Envelope Encryption KeyRing) ──────────────────────────────

resource "google_kms_key_ring" "keyring" {
  name       = "${local.service_name}-keyring-${random_id.suffix.hex}"
  location   = var.region
  depends_on = [google_project_service.enabled]
}

resource "google_kms_crypto_key" "pii_key" {
  name            = "pii-field-envelope-key"
  key_ring        = google_kms_key_ring.keyring.id
  rotation_period = "7776000s" # 90 days automatic rotation
}

# ── GCS WORM Bucket (8-Year Audit Retention per Indian Companies Act) ────

resource "google_storage_bucket" "audit_worm" {
  name                        = "${var.project_id}-audit-worm-${random_id.suffix.hex}"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  retention_policy {
    retention_period = 252288000 # 8 years (365 * 8 * 86400s)
    is_locked        = var.lock_worm_bucket
  }

  versioning {
    enabled = true
  }

  depends_on = [google_project_service.enabled]
}

# ── Service Account & IAM ────────────────────────────────────────────────

resource "google_service_account" "app_sa" {
  account_id   = "${local.service_name}-run"
  display_name = "TallyPrime Gold+ Cloud Run Runtime SA"
}

resource "google_project_iam_member" "sql_client" {
  project = var.project_id
  role    = "roles/cloudsql.client"
  member  = "serviceAccount:${google_service_account.app_sa.email}"
}

resource "google_storage_bucket_iam_member" "worm_writer" {
  bucket = google_storage_bucket.audit_worm.name
  role   = "roles/storage.objectCreator"
  member = "serviceAccount:${google_service_account.app_sa.email}"
}

resource "google_kms_crypto_key_iam_member" "kms_user" {
  crypto_key_id = google_kms_crypto_key.pii_key.id
  role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
  member        = "serviceAccount:${google_service_account.app_sa.email}"
}

# ── Secret Manager Secrets ───────────────────────────────────────────────

resource "google_secret_manager_secret" "auth_secret" {
  secret_id = "${local.service_name}-auth-secret"
  replication {
    auto {}
  }
  depends_on = [google_project_service.enabled]
}

resource "google_secret_manager_secret" "kms_key_hex" {
  secret_id = "${local.service_name}-kms-key-hex"
  replication {
    auto {}
  }
  depends_on = [google_project_service.enabled]
}

resource "google_secret_manager_secret" "db_password" {
  secret_id = "${local.service_name}-db-password"
  replication {
    auto {}
  }
  depends_on = [google_project_service.enabled]
}

resource "google_secret_manager_secret_version" "db_password_v1" {
  secret      = google_secret_manager_secret.db_password.id
  secret_data = random_password.db_pass.result
}

resource "google_secret_manager_secret" "gemini_api_key" {
  secret_id = "${local.service_name}-gemini-key"
  replication {
    auto {}
  }
  depends_on = [google_project_service.enabled]
}

resource "google_secret_manager_secret_iam_member" "app_secret_access" {
  for_each = toset([
    google_secret_manager_secret.auth_secret.id,
    google_secret_manager_secret.kms_key_hex.id,
    google_secret_manager_secret.db_password.id,
    google_secret_manager_secret.gemini_api_key.id,
  ])
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.app_sa.email}"
}

# ── Cloud Run v2 ($0 idle / min_instance_count = 0) ──────────────────────

resource "google_cloud_run_v2_service" "app" {
  name     = local.service_name
  location = var.region
  ingress  = "INGRESS_TRAFFIC_ALL"

  template {
    service_account = google_service_account.app_sa.email

    scaling {
      min_instance_count = var.min_instances
      max_instance_count = var.max_instances
    }

    volumes {
      name = "cloudsql"
      cloud_sql_instance {
        instances = [google_sql_database_instance.pg.connection_name]
      }
    }

    containers {
      image = local.image_uri

      resources {
        limits = {
          cpu    = "1"
          memory = "1Gi"
        }
        # Always-allocated CPU: Litestream must keep replicating while the
        # instance is idle. With cpu_idle = true replication stalls.
        cpu_idle = false
      }

      volume_mounts {
        name       = "cloudsql"
        mount_path = "/cloudsql"
      }

      env {
        name  = "REQUIRE_AUTH"
        value = "true"
      }
      env {
        name  = "CLOUD_SQL_CONNECTION_NAME"
        value = google_sql_database_instance.pg.connection_name
      }
      env {
        name  = "DB_NAME"
        value = google_sql_database.accounting.name
      }
      env {
        name  = "DB_USER"
        value = google_sql_user.appuser.name
      }
      env {
        name  = "GCS_AUDIT_BUCKET"
        value = google_storage_bucket.audit_worm.name
      }
      env {
        name = "DB_PASSWORD"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.db_password.secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "APP_AUTH_SECRET"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.auth_secret.secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "APP_KMS_KEY_HEX"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.kms_key_hex.secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "GEMINI_API_KEY"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.gemini_api_key.secret_id
            version = "latest"
          }
        }
      }
    }
  }

  depends_on = [
    google_secret_manager_secret_iam_member.app_secret_access,
    google_secret_manager_secret_version.db_password_v1,
  ]
}

resource "google_cloud_run_v2_service_iam_member" "public_invoker" {
  count    = var.allow_unauthenticated ? 1 : 0
  location = google_cloud_run_v2_service.app.location
  name     = google_cloud_run_v2_service.app.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# ── Daily Nightly WORM Audit Anchoring (Cloud Scheduler) ─────────────────

resource "google_cloud_scheduler_job" "nightly_anchor" {
  name             = "${local.service_name}-nightly-worm-anchor"
  description      = "Checkpoints tamper-evident SHA-256 head hash into WORM GCS daily"
  schedule         = "0 23 * * *"
  time_zone        = "Asia/Kolkata"
  attempt_deadline = "120s"

  http_target {
    http_method = "POST"
    uri         = "${google_cloud_run_v2_service.app.uri}/api/audit-log/anchor"

    oidc_token {
      service_account_email = google_service_account.app_sa.email
      audience              = google_cloud_run_v2_service.app.uri
    }
  }

  depends_on = [google_project_service.enabled]
}

# ── $100/Month Billing Budget Guardrail ──────────────────────────────────

resource "google_billing_budget" "monthly_cap" {
  count           = var.billing_account != "" ? 1 : 0
  billing_account = var.billing_account
  display_name    = "Cleanroom Accounting $100/mo Guardrail"

  budget_filter {
    projects = ["projects/${var.project_id}"]
  }

  amount {
    specified_amount {
      currency_code = "USD"
      units         = var.monthly_budget_usd
    }
  }

  threshold_rules {
    threshold_percent = 0.5
  }
  threshold_rules {
    threshold_percent = 0.8
  }
  threshold_rules {
    threshold_percent = 1.0
  }
}
