# Dev API listener TLS qualification

Scope: the API HTTPS listener in this root only. No apply is part of this
qualification. Merge is not proof of a changed listener.

## Candidate and rollback

The API selects `ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09` through
`api_listener_ssl_policy`. All other module consumers, including this root's
gateway, retain `ELBSecurityPolicy-TLS13-1-2-2021-06` by default.

[AWS policy specifications](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/describe-ssl-policies.html)
recommend the candidate for hybrid clients, classical TLS 1.3 and TLS 1.2.
AWS lists X25519MLKEM768, SecP256r1MLKEM768 and SecP384r1MLKEM1024;
hybrid exchange is TLS 1.3 only. TLS 1.2 remains classical. The restricted
cipher profile is not identical to the prior policy: clients requiring removed
ciphers need separate qualification before deployment.

Rollback: set `api_listener_ssl_policy` to
`ELBSecurityPolicy-TLS13-1-2-2021-06` in this root's variable default and use the
same reviewed Terraform release path. The mock rollback run proves that selection
reaches the listener. It does not roll back AWS. Do not blanket-update consumers.

## Reproducible isolated checks

Use the Terraform version pinned by `.github/workflows/terraform-ci.yml`:

```sh
terraform -chdir=infra/terraform/modules/ecs-api init -backend=false
terraform -chdir=infra/terraform/modules/ecs-api validate
terraform -chdir=infra/terraform/modules/ecs-api test
terraform -chdir=infra/terraform/environments/dev-eu-central-1 init -backend=false
terraform -chdir=infra/terraform/environments/dev-eu-central-1 validate
terraform -chdir=infra/terraform/environments/dev-eu-central-1 test -filter=tests/tls_policy.tftest.hcl
OPENSSL=/path/to/openssl-3.5/bin/openssl uv run --python 3.12 infra/terraform/modules/ecs-api/tests/tls_compatibility.py
```

The Python check uses a temporary localhost certificate, verifies its name and
trust, and starts loopback-only OpenSSL servers. It proves hybrid TLS 1.3,
classical TLS 1.3, legacy TLS 1.2 and deterministic hybrid-only failure with a
classical rollback group list. It models these protocol/group intersections,
not AWS's full cipher profile, AWS preference ordering or an actual ALB.
OpenSSL 3.0 cannot run the hybrid check; use OpenSSL 3.5 or newer.
A custom OpenSSL install may need `OPENSSL_CONF=/etc/ssl/openssl.cnf`.

## Live evidence required before a remediation claim

No live listener mapping or direct ALB handshake was established during local
qualification: the AWS CLI returned `NoCredentials`. Production and vendors
remain unverified. Do not infer listener support from a public edge handshake.

With authorized read-only access, record the dev root's ALB output and resolve
its ARN via `aws elbv2 describe-load-balancers --region eu-central-1`.
Then use `describe-listeners --load-balancer-arn <dev-alb-arn>` and
`describe-ssl-policies --names ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09`.
Keep real infrastructure identifiers in private evidence, not tracked text.
Confirm the mapping is the API listener, not the gateway, CDN or another root.

For direct listener evidence, use its DNS name as the connection destination,
but the certificate's API hostname as both SNI and the verified hostname:

```sh
openssl s_client -connect <dev-alb-dns>:443 -servername <dev-api-cert-host> \
  -verify_hostname <dev-api-cert-host> -verify_return_error \
  -CAfile <system-ca-bundle> -tls1_3 -groups X25519MLKEM768 -brief </dev/null
```

Require successful trust/name verification and the negotiated group in the
ServerHello. Repeat with `-tls1_3 -groups X25519` and
`-tls1_2 -groups P-256`. A timeout under the CDN-only ingress allowlist is not
proof of incompatibility: do not widen ingress; use an authorized network path.
Record time, client version, selected policy and results separately.

Hop boundaries:

- Client to CDN: a public API handshake measures only the CDN edge.
- CDN to ALB: requires the direct-listener evidence above; a client-edge hybrid
  group does not prove that the CDN's origin connection is hybrid.
- ALB to target: `aws_lb_target_group.this.protocol` is `HTTP`, unchanged.
  This change supplies no confidentiality on that downstream leg.

Use the existing Terraform review/release workflow for any later deployment.
Do not apply Terraform, dispatch a deploy or modify vendors during qualification.
