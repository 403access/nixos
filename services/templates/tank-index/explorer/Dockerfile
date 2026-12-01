# Index Explorer: sampled projections, chunks, retrieval comparison and traces.
#
# Build context is the tank-index directory so the image can reuse the
# indexer's category table instead of keeping a second copy in sync.
FROM docker.io/library/python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOST=0.0.0.0 \
    HOME=/tmp

RUN apt-get update \
 && apt-get install -y --no-install-recommends libgomp1 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY explorer/requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY indexer/file_categories.py /app/file_categories.py
COPY explorer/server.py explorer/atlas.py explorer/retrieval.py explorer/store.py /app/
COPY explorer/static /app/static

# Vendor plotly.js so the browser never needs an outbound request.  The image
# runs on an internal Docker network with no egress.
RUN python3 -c "import plotly.offline as o; open('/app/static/plotly.min.js', 'w', encoding='utf-8').write(o.get_plotlyjs())" \
 && mkdir -p /data \
 && chown -R 65534:65534 /app /data

USER 65534:65534
EXPOSE 3010

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:3010/healthz', timeout=3).read()"

CMD ["python3", "-u", "/app/server.py"]
