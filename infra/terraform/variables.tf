variable "project_id" {
  type        = string
  description = "GCP Project ID"
}

variable "region" {
  type        = string
  description = "GCP deployment region (Mumbai: asia-south1 or Singapore: asia-southeast1)"
  default     = "asia-south1"
}

variable "billing_account" {
  type        = string
  description = "Optional GCP Billing Account ID (012345-ABCDEF-678901) to attach the $100/mo budget alert"
  default     = ""
}

variable "monthly_budget_usd" {
  type        = string
  description = "Hard budget alert cap in USD"
  default     = "100"
}

variable "container_image" {
  type        = string
  description = "Artifact Registry container image URI built from Dockerfile"
  default     = ""
}

variable "db_tier" {
  type        = string
  description = "Cloud SQL PostgreSQL 16 tier (~$35-55/mo zonal)"
  default     = "db-custom-1-3840"
}

variable "enable_ha" {
  type        = bool
  description = "Enable REGIONAL High Availability (~2x Cloud SQL cost). Keep false for <=$100/mo budget"
  default     = false
}

variable "min_instances" {
  type        = number
  description = "Cloud Run minimum instances. Keep at 1 while SQLite + Litestream is the datastore: an instance that scales to zero cannot replicate."
  default     = 1
}

variable "max_instances" {
  type        = number
  description = "Cloud Run maximum autoscaling instances. MUST stay 1 while SQLite + Litestream is the datastore: two instances writing one replica corrupt it."
  default     = 1
}

variable "lock_worm_bucket" {
  type        = bool
  description = "IRREVERSIBLE once true: permanently locks the 8-year GCS audit retention policy"
  default     = false
}

variable "allow_unauthenticated" {
  type        = bool
  description = "Expose Cloud Run public HTTPS endpoint (app still enforces JWT RBAC when REQUIRE_AUTH=true)"
  default     = true
}
