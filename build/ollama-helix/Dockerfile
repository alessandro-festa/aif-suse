# The SUSE Application Collection Ollama image plus an entrypoint that loads one
# model before serving. See entrypoint.sh and README.md.
ARG BASE=dp.apps.rancher.io/containers/ollama:0.21.2-11.48
FROM ${BASE}
COPY --chmod=0755 entrypoint.sh /usr/local/bin/aif-ollama-entrypoint
ENV OLLAMA_HOST=0.0.0.0:8000
EXPOSE 8000
ENTRYPOINT ["/usr/local/bin/aif-ollama-entrypoint"]
CMD []
