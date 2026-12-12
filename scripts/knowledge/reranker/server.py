#!/usr/bin/env python3
"""Qwen3 TEI scoring, with bounded transport and killable inference.

The prompt, token truncation and P(yes) recipe match the existing local sidecar.
Importing this module never loads the model; only the spawned worker does.
"""
import os
import signal
import threading

from guarded_server import BoundedHTTPServer, InferenceGuard


class QwenEngine:
    def __init__(self):
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer
        self.torch = torch
        self.device = "mps" if torch.backends.mps.is_available() else "cpu"
        dtype = torch.float16 if self.device == "mps" else torch.float32
        model_dir = os.environ["RERANK_MODEL_DIR"]
        self.batch = int(os.environ.get("RERANK_BATCH", "8"))
        self.max_tokens = int(os.environ.get("RERANK_MAX_TOKENS", "2048"))
        if not 1 <= self.batch <= 8 or not 1 <= self.max_tokens <= 8192:
            raise ValueError("model limits out of range")
        self.tokenizer = AutoTokenizer.from_pretrained(model_dir, padding_side="left", local_files_only=True)
        self.model = AutoModelForCausalLM.from_pretrained(model_dir, torch_dtype=dtype, local_files_only=True)
        self.model = self.model.to(self.device).eval()
        self.yes = self.tokenizer.convert_tokens_to_ids("yes")
        self.no = self.tokenizer.convert_tokens_to_ids("no")

    def prompt(self, query, doc, instruction):
        system = ('Judge whether the Document meets the requirements based on the Query and '
                  'the Instruct provided. Note that the answer can only be "yes" or "no".')
        messages = [{"role": "system", "content": system}, {"role": "user", "content":
                    f"<Instruct>: {instruction}\n<Query>: {query}\n<Document>: {doc}"}]
        if getattr(self.tokenizer, "chat_template", None):
            return self.tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
        return (f"<|im_start|>system\n{system}<|im_end|>\n<|im_start|>user\n"
                f"<Instruct>: {instruction}\n<Query>: {query}\n<Document>: {doc}<|im_end|>\n<|im_start|>assistant\n")

    def __call__(self, request):
        torch = self.torch
        scores = []
        for start in range(0, len(request["texts"]), self.batch):
            prompts = [self.prompt(request["query"], doc, request["instruction"])
                       for doc in request["texts"][start:start + self.batch]]
            enc = self.tokenizer(prompts, padding=True, truncation=True,
                                 max_length=self.max_tokens, return_tensors="pt")
            enc = {key: value.to(self.device) for key, value in enc.items()}
            with torch.inference_mode():
                logits = self.model(**enc, logits_to_keep=1, use_cache=False).logits[:, -1, :].float()
                pair = torch.stack([logits[:, self.no], logits[:, self.yes]], dim=1)
                values = logits[:, self.yes] - logits[:, self.no] if request["raw_scores"] else torch.softmax(pair, dim=1)[:, 1]
                # Synchronize and copy before accepting another batch/request.
                scores.extend(values.tolist())
        return scores


def main():
    guard = InferenceGuard(QwenEngine,
        timeout=float(os.environ.get("RERANK_TIMEOUT_SECONDS", "6")),
        startup_timeout=float(os.environ.get("RERANK_STARTUP_SECONDS", "90")))
    server = BoundedHTTPServer((os.environ.get("RERANK_HOST", "127.0.0.1"),
                               int(os.environ.get("RERANK_PORT", "18082"))), guard)
    def stop(*_):
        threading.Thread(target=server.shutdown, daemon=True).start()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    guard.start()
    try:
        server.serve_forever(poll_interval=0.1)
    finally:
        guard.close()
        server.server_close()


if __name__ == "__main__":
    main()
