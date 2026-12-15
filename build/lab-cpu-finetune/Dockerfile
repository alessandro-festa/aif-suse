# LAB ONLY: CPU LoRA fine-tuning for the kind lab (no GPU). Not a product image.
FROM python:3.12-slim
ARG LLAMA_CPP_TAG=b11417
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/* \
 && pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch \
 && pip install --no-cache-dir "transformers>=4.45,<5" peft datasets accelerate sentencepiece safetensors numpy requests \
 && git clone --depth 1 --branch ${LLAMA_CPP_TAG} https://github.com/ggml-org/llama.cpp /opt/llama.cpp \
 && pip install --no-cache-dir /opt/llama.cpp/gguf-py
COPY train.py /app/train.py
WORKDIR /work
ENTRYPOINT ["python", "/app/train.py"]
