(function () {
  "use strict";
  const E = window.Explorer;
  const $ = function (selector) { return document.querySelector(selector); };

  function chip(text, kind) {
    const span = document.createElement("span");
    span.className = "chip" + (kind ? " " + kind : "");
    span.textContent = text;
    return span;
  }

  function renderMeta(data) {
    const meta = $("#meta");
    meta.innerHTML = "";
    const timings = data.timings || {};
    const candidates = data.candidates || {};
    const overlap = data.overlap || {};
    meta.appendChild(chip("text " + E.fmtDuration(timings.text_ms)));
    meta.appendChild(chip("semantic " + E.fmtDuration(timings.semantic_ms)));
    meta.appendChild(chip("total " + E.fmtDuration(timings.total_ms)));
    meta.appendChild(chip("candidates " + (candidates.text || 0) + " / " +
      (candidates.semantic || 0) + " / " + (candidates.hybrid || 0)));
    meta.appendChild(chip("text∩vector " + (overlap.text_semantic || 0) + " of top",
      overlap.text_semantic ? "good" : ""));
    meta.appendChild(chip("hybrid from text " + (overlap.hybrid_from_text || 0)));
    meta.appendChild(chip("hybrid from vector " + (overlap.hybrid_from_semantic || 0)));
    if (data.semantic_available === false) {
      meta.appendChild(chip("semantic unavailable" + (data.semantic_error ? ": " + data.semantic_error : ""), "warn"));
    }
    if (data.fallback) {
      meta.appendChild(chip("old indexer: raw BM25/distance unavailable", "warn"));
    }
    if (data.trace_id) {
      const link = document.createElement("a");
      link.className = "chip";
      link.href = "/traces?id=" + encodeURIComponent(data.trace_id);
      link.textContent = "trace #" + data.trace_id;
      meta.appendChild(link);
    }
  }

  async function run(query) {
    if (!query) return;
    const button = $("#run");
    const columns = $("#columns");
    button.disabled = true;
    columns.innerHTML = '<p class="empty">running three searches…</p>';
    try {
      const limit = $("#limit").value;
      const data = await E.fetchJSON(
        "/api/retrieval?q=" + encodeURIComponent(query) + "&limit=" + encodeURIComponent(limit)
      );
      renderMeta(data);
      E.renderModes(columns, data);
      history.replaceState(null, "", "/retrieval?q=" + encodeURIComponent(query) +
        "&limit=" + encodeURIComponent(limit));
    } catch (error) {
      $("#meta").innerHTML = "";
      columns.innerHTML = '<p class="empty">' + E.escapeHTML(error.message) + "</p>";
    } finally {
      button.disabled = false;
    }
  }

  document.addEventListener("DOMContentLoaded", function () {
    $("#retrieval-form").addEventListener("submit", function (event) {
      event.preventDefault();
      run($("#q").value.trim());
    });
    const params = new URLSearchParams(window.location.search);
    const query = params.get("q") || "";
    if (query) {
      $("#q").value = query;
      run(query);
    }
  });
})();
