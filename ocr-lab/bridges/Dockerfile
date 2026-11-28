# Optional CPU bridge image for OCRia-nano-1 (and similar HF OCR models).
# Build only if you need a Hugging Face model without a GGUF/Ollama release.
FROM docker.io/library/python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HF_HOME=/models/hf \
    HF_HUB_DISABLE_TELEMETRY=1 \
    OCRIA_NANO_PORT=8081

RUN apt-get update \
 && apt-get install -y --no-install-recommends libgomp1 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir \
      --index-url https://download.pytorch.org/whl/cpu \
      --extra-index-url https://pypi.org/simple \
      -r /app/requirements.txt

COPY server.py /app/server.py

RUN useradd --system --uid 10001 --create-home bridge \
 && mkdir -p /models/hf \
 && chown -R bridge:bridge /models
USER 10001:10001
EXPOSE 8081
CMD ["python3", "-u", "/app/server.py"]
