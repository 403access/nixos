(function () {
  "use strict";
  const E = window.Explorer;
  const $ = function (selector) { return document.querySelector(selector); };

  async function loadTraces(filter) {
    const body = $("#trace-table tbody");
    body.innerHTML = '<tr><td colspan="4" class="empty">loading…</td></tr>';
    try {
      const data = await E.fetchJSON(
        "/api/traces?limit=200&q=" + encodeURIComponent(filter || "")
      );
      body.innerHTML = "";
      (data.traces || []).forEach(function (trace) {
        const row = document.createElement("tr");
        const when = document.createElement("td");
        when.className = "num";
        when.textContent = new Date(trace.created_at * 1000).toLocaleString();
        const query = document.createElement("td");
        query.className = "path-cell";
        query.textContent = trace.query;
        const latency = document.createElement("td");
        latency.className = "num";
        latency.textContent = E.fmtDuration(trace.latency_ms);
        const counts = document.createElement("td");
        counts.className = "num";
        counts.textContent = trace.text_count + " / " + trace.semantic_count +
          " / " + trace.hybrid_count;
        row.appendChild(when);
        row.appendChild(query);
        row.appendChild(latency);
        row.appendChild(counts);
        row.addEventListener("click", function () { showTrace(trace.id); });
        body.appendChild(row);
      });
      if (!data.traces.length) {
        body.innerHTML = '<tr><td colspan="4" class="empty">no traces yet; run a query in the retrieval lab</td></tr>';
      }
      $("#trace-count").textContent = E.fmtInt(data.traces.length) + " shown";
    } catch (error) {
      body.innerHTML = '<tr><td colspan="4" class="empty">' +
        E.escapeHTML(error.message) + "</td></tr>";
    }
  }

  async function showTrace(traceId) {
    const detail = $("#trace-detail");
    detail.innerHTML = '<p class="muted">loading trace…</p>';
    try {
      const trace = await E.fetchJSON("/api/traces/" + encodeURIComponent(traceId));
      detail.innerHTML = "";
      const header = document.createElement("div");
      header.innerHTML =
        '<p class="eyebrow">trace #' + trace.id + " · " +
        E.escapeHTML(new Date(trace.created_at * 1000).toLocaleString()) + "</p>" +
        '<h3 class="path">' + E.escapeHTML(trace.query) + "</h3>" +
        '<p class="muted">' + E.fmtDuration(trace.latency_ms) +
        " end-to-end · limit " + trace.limit_n + "</p>";
      const replay = document.createElement("a");
      replay.className = "pill";
      replay.href = "/retrieval?q=" + encodeURIComponent(trace.query);
      replay.textContent = "replay →";
      header.appendChild(replay);
      detail.appendChild(header);
      const columns = document.createElement("div");
      columns.className = "columns";
      detail.appendChild(columns);
      E.renderModes(columns, trace.payload || {});
    } catch (error) {
      detail.innerHTML = '<p class="badge bad">' + E.escapeHTML(error.message) + "</p>";
    }
  }

  document.addEventListener("DOMContentLoaded", function () {
    $("#trace-form").addEventListener("submit", function (event) {
      event.preventDefault();
      loadTraces($("#q").value.trim());
    });
    loadTraces();
    const params = new URLSearchParams(window.location.search);
    if (params.get("id")) showTrace(params.get("id"));
  });
})();
