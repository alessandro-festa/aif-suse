# OpenShell CLI on SLE BCI 16.0, for in-cluster configuration Jobs (the
# openshell-runtime-config chart). NVIDIA publishes no CLI image, only static
# musl release binaries; this verifies one against the release checksums.
ARG BCI=registry.suse.com/bci/bci-base:16.0
FROM ${BCI} AS fetch
ARG OPENSHELL_VERSION=0.0.116
ARG TARGETARCH
RUN set -eu; \
    case "${TARGETARCH}" in arm64) a=aarch64 ;; amd64) a=x86_64 ;; *) echo "unsupported ${TARGETARCH}"; exit 1 ;; esac; \
    f="openshell-${a}-unknown-linux-musl.tar.gz"; \
    base="https://github.com/NVIDIA/OpenShell/releases/download/v${OPENSHELL_VERSION}"; \
    curl -fsSLo "/tmp/${f}" "${base}/${f}"; \
    curl -fsSLo /tmp/sums "${base}/openshell-checksums-sha256.txt"; \
    (cd /tmp && grep " ${f}\$" sums | sha256sum -c -); \
    tar -xzf "/tmp/${f}" -C /tmp openshell; \
    install -m 0755 /tmp/openshell /usr/local/bin/openshell; \
    /usr/local/bin/openshell --version

FROM ${BCI}
COPY --from=fetch /usr/local/bin/openshell /usr/local/bin/openshell
RUN useradd -u 1000 -m openshell
USER 1000
ENTRYPOINT ["/usr/local/bin/openshell"]
