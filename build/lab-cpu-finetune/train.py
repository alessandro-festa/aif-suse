"""LAB ONLY: LoRA fine-tuning on CPU, then GGUF into a Helix fileset.

Configured through environment variables; prints `AIF_PROGRESS {json}` lines
the UI follows and one `AIF_RESULT {json}` line at the end.
"""
import json
import os
import random
import subprocess
import sys
import time

import requests
import torch
from peft import LoraConfig, get_peft_model
from transformers import AutoModelForCausalLM, AutoTokenizer

E = os.environ.get
BASE = E("BASE_MODEL", "Qwen/Qwen2.5-0.5B-Instruct")
STEPS = int(E("STEPS", "60"))
LR = float(E("LR", "2e-4"))
RANK = int(E("LORA_R", "8"))
BATCH = int(E("BATCH", "4"))
MAX_LEN = int(E("MAX_LEN", "256"))
NAME = E("OUTPUT_NAME", "finetuned")
HELIX = E("HELIX_URL", "http://nemo-helix-api.nemo-helix.svc.cluster.local:8080").rstrip("/")
WS = E("WORKSPACE", "default")
FILESET = E("FILESET", NAME)
QUANT = E("GGUF_TYPE", "q8_0")


def progress(**kw):
    print("AIF_PROGRESS " + json.dumps(kw), flush=True)


def read_raw_dataset():
    return E("DATASET_JSONL") or open(E("DATASET_FILE", "/data/train.jsonl")).read()


def load_dataset():
    raw = read_raw_dataset()
    rows = [json.loads(line) for line in raw.splitlines() if line.strip()]
    out = []
    for r in rows:
        if "messages" in r:
            out.append(r["messages"])
        elif "prompt" in r and "completion" in r:
            out.append([{"role": "user", "content": r["prompt"]}, {"role": "assistant", "content": r["completion"]}])
    if not out:
        sys.exit("dataset is empty: give JSONL rows with 'messages' or 'prompt'/'completion'")
    return out


def main():
    torch.set_num_threads(int(E("THREADS", str(os.cpu_count() or 4))))
    torch.manual_seed(0)
    random.seed(0)
    data = load_dataset()
    progress(phase="loading", base=BASE, examples=len(data))

    tok = AutoTokenizer.from_pretrained(BASE)
    model = AutoModelForCausalLM.from_pretrained(BASE, torch_dtype=torch.float32)
    model = get_peft_model(model, LoraConfig(r=RANK, lora_alpha=2 * RANK, lora_dropout=0.0,
                                             target_modules=["q_proj", "k_proj", "v_proj", "o_proj"], task_type="CAUSAL_LM"))
    trainable = sum(p.numel() for p in model.parameters() if p.requires_grad)
    progress(phase="training", steps=STEPS, trainable_params=trainable)

    texts = [tok.apply_chat_template(m, tokenize=False) for m in data]
    opt = torch.optim.AdamW([p for p in model.parameters() if p.requires_grad], lr=LR)
    model.train()
    losses, t0 = [], time.time()
    for step in range(1, STEPS + 1):
        batch = random.sample(texts, min(BATCH, len(texts)))
        enc = tok(batch, return_tensors="pt", padding=True, truncation=True, max_length=MAX_LEN)
        labels = enc["input_ids"].clone()
        labels[enc["attention_mask"] == 0] = -100
        loss = model(**enc, labels=labels).loss
        loss.backward()
        opt.step()
        opt.zero_grad()
        losses.append(round(loss.item(), 4))
        if step == 1 or step % 5 == 0 or step == STEPS:
            progress(phase="training", step=step, steps=STEPS, loss=losses[-1], elapsed=round(time.time() - t0, 1))
    train_seconds = round(time.time() - t0, 1)

    progress(phase="merging")
    merged = model.merge_and_unload()
    merged.save_pretrained("/work/merged", safe_serialization=True)
    tok.save_pretrained("/work/merged")

    progress(phase="converting", gguf_type=QUANT)
    subprocess.run([sys.executable, "/opt/llama.cpp/convert_hf_to_gguf.py", "/work/merged",
                    "--outfile", "/work/model.gguf", "--outtype", QUANT], check=True)
    size = os.path.getsize("/work/model.gguf")

    progress(phase="uploading", bytes=size)
    base = f"{HELIX}/apis/files/v2/workspaces/{WS}/filesets"
    r = requests.post(base, json={"name": FILESET, "description": f"LoRA fine-tune of {BASE} ({STEPS} steps, lab)"}, timeout=60)
    if r.status_code not in (200, 201, 409):
        sys.exit(f"create fileset: HTTP {r.status_code} {r.text[:300]}")
    with open("/work/model.gguf", "rb") as f:
        r = requests.put(f"{base}/{FILESET}/-/model.gguf", data=f, headers={"Content-Type": "application/octet-stream"}, timeout=1800)
    if r.status_code >= 300:
        sys.exit(f"upload GGUF: HTTP {r.status_code} {r.text[:300]}")
    meta = {"base_model": BASE, "steps": STEPS, "lr": LR, "lora_r": RANK, "batch": BATCH, "examples": len(data), "losses": losses,
            "gguf_type": QUANT, "gguf_bytes": size, "train_seconds": train_seconds, "trainable_params": trainable,
            "finished_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    requests.put(f"{base}/{FILESET}/-/train.jsonl", data=read_raw_dataset().encode(),
                 headers={"Content-Type": "application/octet-stream"}, timeout=60)
    requests.put(f"{base}/{FILESET}/-/training.json", data=json.dumps(meta, indent=2).encode(),
                 headers={"Content-Type": "application/octet-stream"}, timeout=60)

    url = f"{base}/{FILESET}/-/model.gguf"
    print("AIF_RESULT " + json.dumps({"fileset": FILESET, "file": "model.gguf", "url": url, "bytes": size,
                                       "first_loss": losses[0], "last_loss": losses[-1]}), flush=True)


if __name__ == "__main__":
    main()
