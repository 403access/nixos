# Build the read-only tank indexer.
#
# The build needs one base image and no package index: the indexer uses only
# the Python standard library.  Pin the base image by digest if you want the
# build to be bit-for-bit reproducible.
FROM docker.io/library/python:3.12-alpine

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    INDEX_ROOT=/tank \
    INDEX_DB=/data/index.db \
    METRICS_PORT=9108

RUN mkdir -p /app /data

WORKDIR /app
COPY app.py /app/app.py

# Run as root inside the container with only CAP_DAC_READ_SEARCH.  The cap is
# what lets the indexer traverse every directory regardless of owner bits;
# the tank bind mount is still read-only and the root filesystem is read-only.
# /data is writable for the SQLite index only.
USER 0:0
EXPOSE 9108

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["python3", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:9108/healthz', timeout=3).read()"]

CMD ["python3", "-u", "/app/app.py"]
