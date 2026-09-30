#!/usr/bin/env bash
#
# SPDX-FileCopyrightText: Copyright (c) 2026 SUSE LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# Build NVIDIA NeMo Helix CPU images for linux/arm64 (dev only — NVIDIA
# publishes amd64 only) and package the matching Helm chart.
#
#   ./build.sh [images|chart|load|push|all]   (default: all = images chart load)
#
#   images  bake nhx-api + nhx-tasks for linux/arm64 into the local docker daemon
#   chart   helm package k8s/helm with version/appVersion = $TAG into ./dist
#   load    kind load the images into $KIND_CLUSTER
#   push    push images and the OCI chart to $REGISTRY (needs `docker login ghcr.io`)
#
# Environment overrides:
#   REGISTRY      image/chart prefix   (default ghcr.io/alessandro-festa/nemo-helix-arm64)
#   TAG           image tag + chart version (default 0.7.0-dev.<short pin>)
#   SRC           nemo-helix checkout  (default ~/work/nemo-helix, auto-created)
#   KIND_CLUSTER  kind cluster name    (default sims-nvidia-e0d7)
#   TARGETS       bake targets         (default "nhx-api-docker nhx-tasks-docker")

set -euo pipefail

# Last nemo-helix main commit before nightly 0.7.0-nightly-20260930033829 was
# built. Images and chart must come from the same commit — see BUILDING.md.
HELIX_COMMIT=bbcf1aa611cfbc4ba086f95247f1a4502765ff77

REGISTRY="${REGISTRY:-ghcr.io/alessandro-festa/nemo-helix-arm64}"
TAG="${TAG:-0.7.0-dev.${HELIX_COMMIT:0:8}}"
SRC="${SRC:-${HOME}/work/nemo-helix}"
KIND_CLUSTER="${KIND_CLUSTER:-sims-nvidia-e0d7}"
TARGETS="${TARGETS:-nhx-api-docker nhx-tasks-docker}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIST="${HERE}/dist"

# `docker buildx` may not resolve under Rancher Desktop when the cli-plugins
# symlink points at a removed Docker Desktop; call the binary directly.
BUILDX="$(command -v docker-buildx || echo "${HOME}/.rd/bin/docker-buildx")"

checkout() {
    if [[ ! -d "${SRC}/.git" ]]; then
        git init -q "${SRC}"
        git -C "${SRC}" remote add origin https://github.com/NVIDIA-NeMo/nemo-helix.git
    fi
    if [[ "$(git -C "${SRC}" rev-parse HEAD 2>/dev/null)" != "${HELIX_COMMIT}" ]]; then
        git -C "${SRC}" fetch -q --depth 1 origin "${HELIX_COMMIT}"
        git -C "${SRC}" checkout -q FETCH_HEAD
    fi
}

images() {
    checkout
    # type=docker loads straight into the daemon; upstream's zstd type=image
    # output needs the containerd image store.
    # shellcheck disable=SC2086
    (cd "${SRC}" && BUILD_ARCH=linux/arm64 BAKE_TAG="${TAG}" CI_COMMIT_SHA="${HELIX_COMMIT}" \
        IMAGE_REGISTRY="${REGISTRY}" "${BUILDX}" bake --set '*.output=type=docker' ${TARGETS})
    for t in ${TARGETS}; do
        docker image inspect -f '{{.RepoTags}} {{.Architecture}}' "${REGISTRY}/${t%-docker}:${TAG}"
    done
}

chart() {
    checkout
    mkdir -p "${DIST}"
    helm package "${SRC}/k8s/helm" --version "${TAG}" --app-version "${TAG}" -d "${DIST}"
}

load() {
    for t in ${TARGETS}; do
        kind load docker-image --name "${KIND_CLUSTER}" "${REGISTRY}/${t%-docker}:${TAG}"
    done
}

push() {
    for t in ${TARGETS}; do
        docker push "${REGISTRY}/${t%-docker}:${TAG}"
    done
    helm push "${DIST}/nemo-helix-${TAG}.tgz" "oci://${REGISTRY}"
}

case "${1:-all}" in
    images) images ;;
    chart)  chart ;;
    load)   load ;;
    push)   push ;;
    all)    images; chart; load ;;
    *) sed -n '9,21p' "${BASH_SOURCE[0]}" | sed 's/^#\s\?//'; exit 1 ;;
esac
