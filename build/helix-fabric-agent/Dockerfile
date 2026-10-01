# syntax=docker/dockerfile:1.4
# SPDX-FileCopyrightText: Copyright (c) 2026 SUSE LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
#
# NeMo Fabric agent workload for NeMo Helix on OpenShell, on SLE BCI 16.0.
#
# One generic image that runs any agent Helix compiles to a Fabric config
# (harnesses deepagents, claude, codex). Helix sets it as
# agents.deployments.default_image; at deploy time it writes the config to
# /tmp/nemo/agent.yaml and execs
#   python -m nemo_agents_plugin.fabric.server --agent-config … --port …
# with PATH and VIRTUAL_ENV pointing at /workspace/.venv (OpenShell executor
# defaults serve_path / serve_virtual_env).
#
# Built by ./build.sh, which passes the pinned nemo-helix checkout as the
# named build context `helix`. Hermes is not included yet (needs its own
# Python 3.12 venv + ADAPTER_PYTHON).

ARG BASE_IMAGE=ghcr.io/alessandro-festa/openshell-bci/sandbox:17171cd9337a2181d4bb5a9e711e1f2ad5f69388
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.10.10-python3.13-trixie-slim

# -----------------------------------------------------------------------------
# Stage 1 — the locked dependency set + wheels of the Helix workspace members
# -----------------------------------------------------------------------------
FROM ${UV_IMAGE} AS wheels
WORKDIR /src
COPY --from=helix . .
# The export pins every third-party package exactly as uv.lock (the same lock
# our nhx-api image is built from). Workspace members come out as ./paths;
# they are not on PyPI, so build them into wheels here.
RUN set -eux; \
    mkdir -p /out/wheels; \
    uv export --frozen --no-dev --no-hashes --no-header --no-annotate --no-editable \
        --package nemo-agents-plugin --extra claude --extra codex --extra deepagents \
        -o /tmp/all.txt; \
    grep -v '^\./' /tmp/all.txt > /out/requirements.txt; \
    for member in $(grep '^\./' /tmp/all.txt | cut -d' ' -f1); do \
        uv build --wheel --no-build-logs -o /out/wheels "${member}"; \
    done; \
    ls /out/wheels

# -----------------------------------------------------------------------------
# Stage 2 — runtime
# -----------------------------------------------------------------------------
FROM ${BASE_IMAGE}
LABEL org.opencontainers.image.title="NeMo Fabric agent for NeMo Helix on OpenShell (SLE BCI 16.0)" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.vendor="SUSE LLC"

USER root
COPY --from=wheels /usr/local/bin/uv /usr/local/bin/uv
# --no-deps: the export is already the full, resolved closure.
RUN --mount=type=bind,from=wheels,source=/out,target=/tmp/fabric \
    set -eux; \
    uv venv --python /usr/bin/python3.13 /workspace/.venv; \
    uv pip install --no-cache --no-deps --python /workspace/.venv/bin/python \
        -r /tmp/fabric/requirements.txt /tmp/fabric/wheels/*.whl; \
    /workspace/.venv/bin/python -c 'import nemo_agents_plugin.fabric.server, nemo_fabric'; \
    rm /usr/local/bin/uv; \
    chmod -R a+rX /workspace/.venv

ENV PATH="/workspace/.venv/bin:${PATH}" \
    VIRTUAL_ENV=/workspace/.venv \
    AGENT_CONFIG_PATH=/tmp/nemo/agent.yaml \
    PORT=8000
EXPOSE 8000

USER sandbox
# Used only when the deployment sets use_image_entrypoint.
ENTRYPOINT ["sh", "-c", "exec python -m nemo_agents_plugin.fabric.server --agent-config \"$AGENT_CONFIG_PATH\" --host 0.0.0.0 --port \"$PORT\""]
