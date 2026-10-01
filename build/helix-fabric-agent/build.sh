#!/usr/bin/env bash
#
# SPDX-FileCopyrightText: Copyright (c) 2026 SUSE LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Build the NeMo Fabric agent workload image (see Dockerfile).
#
#   ./build.sh [image|load|push|all]   (default: all = image load)
#
#   image  build for $PLATFORM into the local docker daemon
#   load   kind load the image into $KIND_CLUSTER
#   push   push the image to $REGISTRY (needs `docker login ghcr.io`)
#
# Environment overrides:
#   REGISTRY      image prefix        (default ghcr.io/alessandro-festa)
#   TAG           image tag           (default 0.7.0-dev.<short pin>)
#   SRC           nemo-helix checkout (default ~/work/nemo-helix)
#   PLATFORM      build platform      (default linux/arm64)
#   KIND_CLUSTER  kind cluster name   (default sims-nvidia-e0d7)

set -euo pipefail

# Must match ../nemo-helix-arm64/build.sh: the agent runtime and the nhx-api
# that deploys it come from the same commit.
HELIX_COMMIT=bbcf1aa611cfbc4ba086f95247f1a4502765ff77

REGISTRY="${REGISTRY:-ghcr.io/alessandro-festa}"
TAG="${TAG:-0.7.0-dev.${HELIX_COMMIT:0:8}}"
SRC="${SRC:-${HOME}/work/nemo-helix}"
PLATFORM="${PLATFORM:-linux/arm64}"
KIND_CLUSTER="${KIND_CLUSTER:-sims-nvidia-e0d7}"
IMAGE="${REGISTRY}/helix-fabric-agent:${TAG}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STAGE="${HERE}/dist/helix-src"
BUILDX="$(command -v docker-buildx || echo "${HOME}/.rd/bin/docker-buildx")"

image() {
    # The pinned commit without the Studio web/ tree (the workspace wheels
    # follow symlinks into docs/, openapi/ and skills/, so keep the rest).
    rm -rf "${STAGE}" && mkdir -p "${STAGE}"
    git -C "${SRC}" archive "${HELIX_COMMIT}" -- . ':(exclude)web' \
        | tar -x -C "${STAGE}"
    "${BUILDX}" build --platform "${PLATFORM}" --build-context helix="${STAGE}" \
        -t "${IMAGE}" --load "${HERE}"
    docker image inspect -f '{{.RepoTags}} {{.Architecture}} {{.Size}}' "${IMAGE}"
}

load() { kind load docker-image --name "${KIND_CLUSTER}" "${IMAGE}"; }
push() { docker push "${IMAGE}"; }

case "${1:-all}" in
    image) image ;;
    load)  load ;;
    push)  push ;;
    all)   image; load ;;
    *)     echo "usage: $0 [image|load|push|all]" >&2; exit 2 ;;
esac
