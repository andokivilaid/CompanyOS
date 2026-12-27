# ════════════════════════════════════════════════════════════════════════════
# ECR repositories for the dev images: the API (and worker), gateway and
# frontend images that Deploy Dev builds and rolls onto dev ECS.
#
# WHY: Deploy Dev pushed every dev image to Docker Hub
# (kortix/kortix-<image>:dev-<sha8>, :dev-latest) with the shared CI Docker
# Hub account. On 2026-12-13, 5 of 6 failed dev deploys failed in that push on
# `429 Too Many Requests` from registry-1.docker.io, after the base images
# (ecr-docker-hub-cache.tf) and the layer caches (ecr-build-cache.tf) had
# already left Docker Hub. The dev images now live here, and dev ECS runs them
# from here. Staging, prod and self-host release images stay on Docker Hub.
#
# WHO USES IT:
#   - deploy-dev.yml build-api / build-gateway / build-frontend push
#     `${DEV_IMAGES}/<image>:dev-<sha8>` and `:dev-latest` (DEV_IMAGES is the
#     workflow env: <registry>/kortix-dev). The deploy jobs roll `dev-<sha8>`.
#     The promote-dev-channel-* jobs move `:dev` after the deploy is verified.
#     The role they assume (kortix-gha-ecs-deploy) gets push and pull through
#     `dev-images-push-pull` (iam-gha-ecs-deploy.tf).
#   - dev ECS pulls with the task execution roles kortix-dev-euc1-exec (API
#     and worker), kortix-dev-euc1-gateway-exec and kortix-dev-use2-web-exec.
#     The ecs-api module attaches AmazonECSTaskExecutionRolePolicy to each
#     (modules/ecs-api/main.tf). That policy allows ecr:GetAuthorizationToken,
#     ecr:BatchCheckLayerAvailability, ecr:GetDownloadUrlForLayer and
#     ecr:BatchGetImage on "*", so they need no grant here. The web service
#     runs in us-east-2 and pulls across regions through its NAT.
#   - Self-hosters keep reading Docker Hub: the docker-hub-copy-* jobs copy each
#     dev image to kortix/kortix-<image>:dev-<sha8> and :dev-latest, and the
#     promote jobs move kortix/kortix-<image>:dev. A Docker Hub failure there
#     is a warning, never a failed deploy.
#
# TAGS: `dev-<sha8>` names one build. `dev-latest` (the last build) and `dev`
# (the last build verified on dev) move with every deploy, so tags are
# MUTABLE. IMMUTABLE_WITH_EXCLUSION for the two moving tags does not fit
# either: a `surface=all` dispatch or a rerun of a build job for the same
# commit pushes `dev-<sha8>` again with a new digest (a rebuild is not
# byte-identical), and an immutable tag refuses that push and fails the
# deploy. cosign also rewrites its `sha256-<digest>.sig` / `.att` tags when it
# signs again.
#
# LIFECYCLE: keep `dev` and `dev-latest`, the newest 50 `dev-*` builds (the
# rollback window; 6 to 60 dev deploys ran per day in the week to 2026-12-13)
# and the newest 150 cosign signature/attestation tags; expire untagged images
# 1 day after their push.
# Untagged OCI referrers (attestations attached to an image) are not expired
# while their image exists: ECR removes them within 24 h after their image.
# tests/unit/image-build-speed-workflow.test.ts fails on a repository or a
# moving tag that the workflow names and this file does not.
#
# REGION: eu-central-1, with dev's API, worker and gateway, and with the ECR
# caches: one ECR login serves base images, layer caches and dev images.
# ════════════════════════════════════════════════════════════════════════════

locals {
  dev_image_prefix       = "kortix-dev"
  dev_image_repositories = ["api", "frontend", "gateway"]
  dev_image_moving_tags  = ["dev", "dev-latest"]
  dev_image_keep_builds  = 50
}

resource "aws_ecr_repository" "dev_images" {
  # checkov:skip=CKV_AWS_51: `dev` and `dev-latest` move on every deploy, and
  # a rebuild of the same commit pushes `dev-<sha8>` again (see TAGS above).
  # checkov:skip=CKV_AWS_136: AES256 (ECR's default) encryption is enough for
  # dev images; a KMS key adds cost and a key policy for every ECS execution
  # role and protects nothing more.
  for_each = toset(local.dev_image_repositories)
  provider = aws.euc1

  name                 = "${local.dev_image_prefix}/${each.key}"
  image_tag_mutability = "MUTABLE"
  # Dev ECS runs these images: a destroy must fail while the repository holds
  # one, not delete what a running service pulls on its next task start.
  force_delete = false

  encryption_configuration {
    encryption_type = "AES256"
  }

  # These images run: basic scanning on push (the registry scan type is BASIC).
  image_scanning_configuration {
    scan_on_push = true
  }

  tags = {
    ManagedBy = "terraform"
    Name      = "${local.dev_image_prefix}/${each.key}"
    Stack     = "security-baseline"
  }
}

# Rule 1 and 2 keep the image of each moving tag: an image that matches a
# rule's tag filter cannot be expired by a rule with a lower priority. Rule 3
# keeps the newest `dev-*` builds, rule 4 the newest cosign tags (cosign writes
# `sha256-<digest>.sig` / `.att` tags when the registry gets no OCI referrer
# from it). Rule 5 expires untagged images: the image a moving tag held before,
# and the manifests a failed or repeated push left behind.
resource "aws_ecr_lifecycle_policy" "dev_images" {
  for_each = aws_ecr_repository.dev_images
  provider = aws.euc1

  repository = each.value.name
  policy = jsonencode({
    rules = concat(
      [
        for i, tag in local.dev_image_moving_tags : {
          rulePriority = i + 1
          description  = "Keep the ${tag} image"
          selection = {
            tagStatus      = "tagged"
            tagPatternList = [tag]
            countType      = "imageCountMoreThan"
            countNumber    = 1
          }
          action = {
            type = "expire"
          }
        }
      ],
      [
        {
          rulePriority = length(local.dev_image_moving_tags) + 1
          description  = "Keep the newest ${local.dev_image_keep_builds} dev builds"
          selection = {
            tagStatus     = "tagged"
            tagPrefixList = ["dev-"]
            countType     = "imageCountMoreThan"
            countNumber   = local.dev_image_keep_builds
          }
          action = {
            type = "expire"
          }
        },
        {
          rulePriority = length(local.dev_image_moving_tags) + 2
          description  = "Keep the newest cosign signature and attestation tags"
          selection = {
            tagStatus     = "tagged"
            tagPrefixList = ["sha256-"]
            countType     = "imageCountMoreThan"
            countNumber   = 3 * local.dev_image_keep_builds
          }
          action = {
            type = "expire"
          }
        },
        {
          rulePriority = length(local.dev_image_moving_tags) + 3
          description  = "Expire untagged images 1 day after their push"
          selection = {
            tagStatus   = "untagged"
            countType   = "sinceImagePushed"
            countUnit   = "days"
            countNumber = 1
          }
          action = {
            type = "expire"
          }
        },
      ],
    )
  })
}
