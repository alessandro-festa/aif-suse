# openshell-cli image

The OpenShell CLI on SLE BCI 16.0, for in-cluster configuration Jobs
(`examples/nemo-helix/openshell-runtime-config`). NVIDIA publishes no CLI image,
only static musl release binaries; the Dockerfile downloads one and checks it
against the release's `openshell-checksums-sha256.txt`. Keep `OPENSHELL_VERSION`
equal to the gateway chart's version.

```bash
cd build/openshell-cli
docker build -t ghcr.io/alessandro-festa/openshell-cli:0.0.116 --build-arg TARGETARCH=arm64 .
# multi-arch: docker buildx build --platform linux/amd64,linux/arm64 -t <ref> --push .
kind load docker-image ghcr.io/alessandro-festa/openshell-cli:0.0.116 --name <cluster>
```

BCI base has no `find`; the tarball holds a single `openshell` file.
