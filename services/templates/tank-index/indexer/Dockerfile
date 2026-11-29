# Read-only tank indexer with local content extraction and embeddings.
#
# Debian slim (not Alpine) because onnxruntime, sqlite-vec and the document
# extractors ship manylinux wheels.  The model is downloaded at build time into
# /models, so the runtime container needs no egress.
FROM docker.io/library/python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    INDEX_ROOT=/tank \
    INDEX_DB=/data/index.db \
    METRICS_PORT=9108 \
    AI_TMP_DIR=/data/tmp \
    FASTEMBED_CACHE_PATH=/models/fastembed \
    HF_HOME=/models/hf \
    HF_HUB_DISABLE_TELEMETRY=1

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tesseract-ocr \
      tesseract-ocr-deu \
      tesseract-ocr-eng \
      poppler-utils \
      ffmpeg \
      libgomp1 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

# Bake the multilingual embedding model into the image.  The runtime network is
# internal, so a runtime download would fail by design.
RUN python -c "from fastembed import TextEmbedding; TextEmbedding(model_name='sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2', cache_dir='/models/fastembed')"

COPY ai_config.py ai_extract.py ai_search.py app.py file_categories.py mcp_server.py /app/

RUN mkdir -p /app /data /data/tmp /models

# The indexer needs root only to traverse directories with CAP_DAC_READ_SEARCH;
# /tank is a read-only bind mount and the root filesystem is read-only.
USER 0:0
EXPOSE 9108 9109

CMD ["python3", "-u", "/app/app.py"]
