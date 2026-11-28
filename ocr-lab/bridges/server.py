#!/usr/bin/env python3
"""Loopback HTTP bridge for a CPU-only Hugging Face OCR model.

The OCR Lab server speaks JSON over HTTP; this process owns the Python ML
stack. It is deliberately small and dependency-light at the HTTP layer: only
the Python standard library serves requests, while torch/transformers are
loaded lazily at startup.

Endpoints
  GET  /health   model status
  POST /ocr      {"image_base64": "...", "mime": "image/png", "prompt": "...",
                  "max_tokens": 4096}
                 -> {"text": "...", "meta": {...}}

The model API varies between releases. This bridge supports the common
`AutoProcessor` + `AutoModelForVision2Seq` shape and falls back to
`AutoModelForCausalLM` for remote-code models that expose `generate`. Pin the
model revision in production; OCR model APIs are not stable.
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

DEFAULT_PROMPT = (
    "Transcribe this document page into clean GitHub-flavored Markdown. "
    "Preserve reading order, headings, lists, tables and formulas. "
    "Do not add commentary."
)

_state: dict[str, Any] = {
    "model": None,
    "processor": None,
    "tokenizer": None,
    "model_name": os.environ.get("OCRIA_NANO_MODEL", "llamaindex/OCRia-nano-1"),
    "device": "cpu",
    "error": None,
    "load_seconds": None,
}
_lock = threading.Lock()


def load_model(model_name: str, revision: str | None) -> None:
    import torch
    from transformers import AutoProcessor

    started = time.time()
    torch.set_num_threads(int(os.environ.get("OCRIA_NANO_THREADS", "0")) or os.cpu_count() or 1)
    processor = AutoProcessor.from_pretrained(
        model_name,
        revision=revision,
        trust_remote_code=True,
    )
    model = None
    errors: list[str] = []
    for cls_name in ("AutoModelForVision2Seq", "AutoModelForImageTextToText", "AutoModelForCausalLM"):
        try:
            import transformers

            cls = getattr(transformers, cls_name)
            model = cls.from_pretrained(
                model_name,
                revision=revision,
                trust_remote_code=True,
                torch_dtype=torch.float32,
                low_cpu_mem_usage=True,
            )
            break
        except Exception as exc:  # noqa: BLE001 - try the next public base class
            errors.append(f"{cls_name}: {exc}")
    if model is None:
        raise RuntimeError("could not load the model with any known base class: " + " | ".join(errors))
    model.eval()
    _state.update(
        model=model,
        processor=processor,
        tokenizer=getattr(processor, "tokenizer", None),
        model_name=model_name,
        load_seconds=round(time.time() - started, 3),
        error=None,
    )


def generate(image_bytes: bytes, prompt: str, max_tokens: int) -> dict[str, Any]:
    import torch
    from PIL import Image

    processor = _state["processor"]
    model = _state["model"]
    if processor is None or model is None:
        raise RuntimeError(_state["error"] or "model is not loaded")

    image = Image.open(io.BytesIO(image_bytes)).convert("RGB")
    messages = [
        {
            "role": "user",
            "content": [
                {"type": "image"},
                {"type": "text", "text": prompt},
            ],
        }
    ]
    text_prompt = prompt
    if hasattr(processor, "apply_chat_template"):
        try:
            text_prompt = processor.apply_chat_template(
                messages, add_generation_prompt=True
            )
        except Exception:  # noqa: BLE001 - older processors do not support chat templates
            text_prompt = prompt

    inputs = processor(text=text_prompt, images=[image], return_tensors="pt")
    with torch.inference_mode():
        output = model.generate(
            **inputs,
            max_new_tokens=max_tokens,
            do_sample=False,
            num_beams=1,
        )
    prompt_tokens = inputs.get("input_ids")
    prompt_length = int(prompt_tokens.shape[-1]) if prompt_tokens is not None else 0
    trimmed = output[:, prompt_length:] if prompt_length else output
    decoded = processor.batch_decode(trimmed, skip_special_tokens=True)
    text = decoded[0] if decoded else ""
    return {
        "text": text,
        "meta": {
            "model": _state["model_name"],
            "device": "cpu",
            "input_tokens": prompt_length,
            "output_tokens": int(trimmed.shape[-1]) if hasattr(trimmed, "shape") else None,
        },
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "ocr-lab-bridge/1.0"

    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A003
        print(f"[bridge] {fmt % args}", flush=True)

    def _json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if self.path.split("?", 1)[0] == "/health":
            self._json(
                200,
                {
                    "ok": _state["model"] is not None,
                    "model": _state["model_name"],
                    "device": "cpu",
                    "load_seconds": _state["load_seconds"],
                    "error": _state["error"],
                    "detail": "CPU bridge ready" if _state["model"] is not None else "model not loaded",
                },
            )
            return
        self._json(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        if self.path.split("?", 1)[0] != "/ocr":
            self._json(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > 64 * 1024 * 1024:
                self._json(413, {"error": "invalid body size"})
                return
            payload = json.loads(self.rfile.read(length))
            image_b64 = payload.get("image_base64") or ""
            if not image_b64:
                self._json(400, {"error": "image_base64 is required"})
                return
            image_bytes = base64.b64decode(image_b64, validate=True)
            prompt = payload.get("prompt") or DEFAULT_PROMPT
            max_tokens = int(payload.get("max_tokens") or 4096)
            with _lock:
                result = generate(image_bytes, prompt, max_tokens)
            self._json(200, result)
        except Exception as exc:  # noqa: BLE001 - the caller needs the message
            self._json(500, {"error": str(exc)})


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=int(os.environ.get("OCRIA_NANO_PORT", "8081")))
    parser.add_argument("--model", default=os.environ.get("OCRIA_NANO_MODEL", "llamaindex/OCRia-nano-1"))
    parser.add_argument("--revision", default=os.environ.get("OCRIA_NANO_REVISION") or None)
    parser.add_argument("--no-load", action="store_true")
    args = parser.parse_args()

    if not args.no_load:
        try:
            load_model(args.model, args.revision)
        except Exception as exc:  # noqa: BLE001 - report via /health
            _state["error"] = str(exc)
            print(f"[bridge] model load failed: {exc}", flush=True)

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(
        f"[bridge] listening on http://{args.host}:{args.port} "
        f"(model={args.model}, device=cpu)",
        flush=True,
    )
    server.serve_forever()


if __name__ == "__main__":
    main()
