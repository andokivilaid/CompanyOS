mock_provider "aws" {
  override_during = plan
  mock_data "aws_iam_policy_document" { defaults = { json = "{}" } }
}

variables {
  name               = "tls-test"
  vpc_id             = "vpc-test"
  public_subnet_ids  = ["subnet-a", "subnet-b"]
  private_subnet_ids = ["subnet-c", "subnet-d"]
  image              = "example/api:test"
  container_port     = 8008
  certificate_arn    = "arn:aws:acm:eu-central-1:123456789012:certificate/test"
}

run "unchanged_default" {
  command = plan
  assert {
    condition     = aws_lb_listener.https.ssl_policy == "ELBSecurityPolicy-TLS13-1-2-2021-06"
    error_message = "Existing consumers must keep the classical policy."
  }
}

run "hybrid_candidate" {
  command = plan
  variables {
    listener_ssl_policy = "ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09"
  }
  assert {
    condition     = aws_lb_listener.https.ssl_policy == "ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09"
    error_message = "The listener must use the requested hybrid policy."
  }
  assert {
    condition     = aws_lb_target_group.this.protocol == "HTTP"
    error_message = "Listener qualification does not encrypt the target hop."
  }
}

run "rollback" {
  command = plan
  variables {
    listener_ssl_policy = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  }
  assert {
    condition     = aws_lb_listener.https.ssl_policy == "ELBSecurityPolicy-TLS13-1-2-2021-06"
    error_message = "Explicit rollback must restore the prior listener policy."
  }
}
