FROM docker.io/grafana/grafana-oss:11.3.0

USER root
RUN mkdir -p /usr/share/grafana/plugins \
 && grafana-cli --pluginsDir /usr/share/grafana/plugins \
      plugins install frser-sqlite-datasource 4.0.6
USER 472
