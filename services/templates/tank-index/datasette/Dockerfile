# Generic SQL browser for the Datasette comparison view.
FROM docker.io/library/python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOME=/tmp

# Datasette 0.65 still imports pkg_resources; setuptools >= 81 removed it.
RUN pip install --no-cache-dir datasette==0.65.1 'setuptools<81' sqlite-vec==0.1.9

COPY entrypoint.sh /entrypoint.sh
COPY plugins /app/plugins
RUN chmod 0755 /entrypoint.sh \
 && mkdir -p /data /etc/datasette \
 && chown -R 65534:65534 /data

USER 65534:65534
EXPOSE 3011
CMD ["/entrypoint.sh"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:3011/', timeout=3).read()"
