# ════════════════════════════════════════════════════════════════════════════
# ECR repositories for the BuildKit layer caches of the CI image builds.
#
# WHY: every image build read and wrote its layer cache as a Docker Hub tag
# (kortix/kortix-<image>:dev-buildcache, :staging-buildcache-<arch>), with the
# shared CI Docker Hub account. A mode=max export sends one request per cached
# layer (143 layers for the API image). On 2026-12-13 dev deploy run
# 49052930230 failed in its API, gateway and frontend builds on
# `429 Too Many Requests` from registry-1.docker.io. The caches now live here.
# Staging and prod images stay on Docker Hub: ECS, self-host and the release
# flow read them there. Dev images live in ECR too (ecr-dev-images.tf).
#
# WHO USES IT: .github/actions/docker-hub-cache logs Docker in to this registry
# and exports BUILD_CACHE=<registry>/kortix-buildcache. The build jobs of
# deploy-dev.yml and build-staging.yml read and write
# `${BUILD_CACHE}/<image>:<tag>`; ci.yml `self-host-schema-non-pr` reads the
# dev API cache. The role they assume gets push and pull on these repositories
# through `build-cache-push-pull` (iam-gha-ecs-deploy.tf). Without the login,
# BUILD_CACHE is empty and the build runs without a cache.
#
# TAGS: `dev` (deploy-dev.yml) and `staging-amd64`, `staging-arm64`
# (build-staging.yml, one per arch). Every build overwrites its tag, so tags
# are MUTABLE, and the cache image the tag held before becomes untagged. The
# lifecycle policy keeps the image of each tag in build_cache_tags and expires
# every other image 7 days after its push. A cache tag that is not listed
# expires 7 days after its last push, and its next build is cold:
# tests/unit/image-build-speed-workflow.test.ts fails on a workflow cache ref
# whose image or tag is not listed here.
#
# REGION: eu-central-1, with the Docker Hub pull-through cache
# (ecr-docker-hub-cache.tf): one ECR login serves both.
# ════════════════════════════════════════════════════════════════════════════

locals {
  build_cache_prefix = "kortix-buildcache"
  build_cache_images = ["api", "frontend", "gateway"]
  build_cache_tags   = ["dev", "staging-amd64", "staging-arm64"]
}

resource "aws_ecr_repository" "build_cache" {
  # checkov:skip=CKV_AWS_51: a cache tag is overwritten by every build of its
  # image; an immutable tag refuses the second export.
  # checkov:skip=CKV_AWS_136: AES256 (ECR's default) encryption is enough for
  # build layers; a KMS key adds cost and a key policy and protects nothing more.
  # checkov:skip=CKV_AWS_163: a cache image is BuildKit cache metadata plus
  # layers, not a runnable image.
  for_each = toset(local.build_cache_images)
  provider = aws.euc1

  name                 = "${local.build_cache_prefix}/${each.key}"
  image_tag_mutability = "MUTABLE"
  # The repository holds only cache images that the next build writes again.
  force_delete = true

  encryption_configuration {
    encryption_type = "AES256"
  }

  image_scanning_configuration {
    scan_on_push = false
  }

  tags = {
    ManagedBy = "terraform"
    Name      = "${local.build_cache_prefix}/${each.key}"
    Stack     = "security-baseline"
  }
}

# Rules 1..n keep the image of each cache tag in use: an image that matches a
# rule's tag filter cannot be expired by a rule with a lower priority. A tag
# names one image, so `imageCountMoreThan 1` never expires it. The last rule
# expires every other image 7 days after its push: the untagged images that a
# newer export replaced, and tags no build writes any more.
resource "aws_ecr_lifecycle_policy" "build_cache" {
  for_each = aws_ecr_repository.build_cache
  provider = aws.euc1

  repository = each.value.name
  policy = jsonencode({
    rules = concat(
      [
        for i, tag in local.build_cache_tags : {
          rulePriority = i + 1
          description  = "Keep the ${tag} cache"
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
          rulePriority = length(local.build_cache_tags) + 1
          description  = "Expire every other image 7 days after its push"
          selection = {
            tagStatus   = "any"
            countType   = "sinceImagePushed"
            countUnit   = "days"
            countNumber = 7
          }
          action = {
            type = "expire"
          }
        },
      ],
    )
  })
}
