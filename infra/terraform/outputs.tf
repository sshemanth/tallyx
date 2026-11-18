output "cloud_run_url" {
  value       = google_cloud_run_v2_service.app.uri
  description = "HTTPS endpoint for TallyPrime Gold+ web UI and API"
}

output "artifact_registry_repo" {
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.repo.repository_id}"
  description = "Docker image push target"
}

output "cloud_sql_connection_name" {
  value       = google_sql_database_instance.pg.connection_name
  description = "Cloud SQL Unix socket connection string"
}

output "audit_worm_bucket" {
  value       = google_storage_bucket.audit_worm.name
  description = "GCS WORM audit anchor bucket name"
}

output "kms_crypto_key_id" {
  value       = google_kms_crypto_key.pii_key.id
  description = "Cloud KMS crypto key resource path"
}
