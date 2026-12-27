# ECS must not replace an API task that is still starting. Mock provider: no
# AWS call, no credentials. Run:
#   terraform -chdir=infra/terraform/modules/ecs-api init -backend=false
#   terraform -chdir=infra/terraform/modules/ecs-api test

mock_provider "aws" {
  override_during = plan

  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
  mock_resource "aws_security_group" {
    defaults = { id = "sg-0000000000000mock" }
  }
  mock_resource "aws_ecs_cluster" {
    defaults = {
      id   = "arn:aws:ecs:eu-central-1:123456789012:cluster/kortix-test"
      name = "kortix-test"
    }
  }
}

variables {
  name               = "kortix-test"
  aws_region         = "eu-central-1"
  vpc_id             = "vpc-0000000000000mock"
  public_subnet_ids  = ["subnet-public-a", "subnet-public-b"]
  private_subnet_ids = ["subnet-private-a", "subnet-private-b"]
  image              = "kortix/kortix-api:test"
  container_port     = 8000
  certificate_arn    = "arn:aws:acm:eu-central-1:123456789012:certificate/test"
  secrets_blob_arn   = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:kortix-test-env-AbCdEf"
  environment        = { KORTIX_PROCESS_ROLE = "web" }
  tags               = { Environment = "test", Service = "kortix-api" }
}

run "api_service_waits_for_a_starting_task" {
  command = plan

  # The target group checks every 15 s and needs 2 passes in a row. The API is
  # ready up to ~40 s after its registration; the grace period must cover that
  # start plus the two passes, with room for a slow database.
  assert {
    condition     = aws_ecs_service.this.health_check_grace_period_seconds >= 90
    error_message = "The API service needs a health check grace period of at least 90 s, or ECS replaces tasks that are still starting."
  }
  assert {
    condition     = aws_lb_target_group.this.health_check[0].interval == 15 && aws_lb_target_group.this.health_check[0].healthy_threshold == 2
    error_message = "The grace period was sized for a 15 s check interval and 2 passes; re-size it when the target group changes."
  }
}
