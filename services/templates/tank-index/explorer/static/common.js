/* Shared helpers for every Index Explorer page. */
(function () {
  "use strict";

  const PALETTE = [
    "#6ee7b7", "#7dd3fc", "#fbbf24", "#f472b6", "#a78bfa", "#fb923c",
    "#34d399", "#60a5fa", "#f87171", "#c084fc", "#facc15", "#2dd4bf",
    "#e879f9", "#93c5fd", "#fdba74", "#4ade80", "#38bdf8", "#fb7185",
    "#a3e635", "#818cf8",
  ];

  function escapeHTML(value) {
    return String(value === null || value === undefined ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  async function fetchJSON(url, options) {
    const response = await fetch(url, options || {});
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch (error) {
      throw new Error("invalid JSON from " + url + ": " + text.slice(0, 200));
    }
    if (!response.ok) {
      const detail = data && (data.detail || data.error) ? (data.detail || data.error) : response.statusText;
      throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
    }
    return data;
  }

  function fmtInt(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number.toLocaleString("en-US") : "–";
  }

  function fmtBytes(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return "–";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let index = 0;
    let size = number;
    while (size >= 1024 && index < units.length - 1) {
      size /= 1024;
      index += 1;
    }
    return size.toFixed(index === 0 ? 0 : 1) + " " + units[index];
  }

  function fmtScore(value) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) return "–";
    const number = Number(value);
    if (Math.abs(number) >= 10) return number.toFixed(2);
    if (Math.abs(number) >= 1) return number.toFixed(3);
    return number.toFixed(4);
  }

  function fmtAgo(timestamp) {
    const seconds = Number(timestamp);
    if (!Number.isFinite(seconds) || seconds <= 0) return "never";
    const delta = Math.max(0, Date.now() / 1000 - seconds);
    if (delta < 60) return Math.round(delta) + "s ago";
    if (delta < 3600) return Math.round(delta / 60) + "m ago";
    if (delta < 86400) return Math.round(delta / 3600) + "h ago";
    return Math.round(delta / 86400) + "d ago";
  }

  function fmtDuration(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value)) return "–";
    if (value < 1) return value.toFixed(2) + " ms";
    if (value < 1000) return value.toFixed(0) + " ms";
    return (value / 1000).toFixed(2) + " s";
  }

  function debounce(fn, delay) {
    let timer = null;
    return function () {
      const args = arguments;
      clearTimeout(timer);
      timer = setTimeout(function () { fn.apply(null, args); }, delay);
    };
  }

  function colorFor(value, index) {
    if (value === -1 || value === "-1") return "#556070";
    if (typeof value === "string" && value.toLowerCase() === "noise") return "#556070";
    return PALETTE[Math.abs(Number(index) || 0) % PALETTE.length];
  }

  /* -- modal and document reader ------------------------------------------ */

  function modal() {
    return document.getElementById("modal");
  }

  function openModal(content) {
    const element = modal();
    if (!element) return;
    const body = document.getElementById("modal-body");
    body.innerHTML = "";
    if (typeof content === "string") {
      body.innerHTML = content;
    } else {
      body.appendChild(content);
    }
    element.classList.remove("hidden");
  }

  function closeModal() {
    const element = modal();
    if (element) element.classList.add("hidden");
  }

  function pivotText(text, pivot) {
    const source = String(text || "");
    if (!pivot) return source;
    const index = source.indexOf(pivot);
    if (index < 0) return source;
    const start = Math.max(0, index - 300);
    const end = Math.min(source.length, index + pivot.length + 900);
    return (start > 0 ? "… " : "") + source.slice(start, end) + (end < source.length ? " …" : "");
  }

  async function openDocument(relativePath, chunk) {
    if (!relativePath) return;
    const holder = document.createElement("div");
    holder.innerHTML = '<p class="muted">loading document…</p>';
    openModal(holder);
    try {
      const data = await fetchJSON("/api/chunks/document?path=" + encodeURIComponent(relativePath));
      holder.innerHTML = "";
      const header = document.createElement("div");
      header.innerHTML =
        '<p class="eyebrow">document</p>' +
        '<h2 class="path">' + escapeHTML(relativePath) + "</h2>" +
        '<p class="muted">' + fmtInt(data.total) + " chunks indexed; showing " +
        fmtInt(data.chunks.length) + '.</p>';
      holder.appendChild(header);
      data.chunks.forEach(function (item) {
        const article = document.createElement("article");
        article.className = "doc-chunk";
        if (Number(item.chunk) === Number(chunk)) {
          article.style.borderColor = "#2e6f5a";
          article.style.background = "#10221d";
        }
        const heading = document.createElement("h3");
        heading.textContent = "chunk " + item.chunk + " · " + fmtInt(item.chars) +
          " chars" + (item.embedded ? " · embedded" : " · not embedded");
        const pre = document.createElement("pre");
        pre.textContent = item.text;
        article.appendChild(heading);
        article.appendChild(pre);
        holder.appendChild(article);
        if (Number(item.chunk) === Number(chunk)) {
          setTimeout(function () { article.scrollIntoView({ block: "center" }); }, 30);
        }
      });
      if (!data.chunks.length) {
        holder.innerHTML += '<p class="muted">No extracted chunks for this path.</p>';
      }
    } catch (error) {
      holder.innerHTML = '<p class="badge bad">' + escapeHTML(error.message) + "</p>";
    }
  }

  /* -- retrieval result rendering ---------------------------------------- */

  function badge(text, kind) {
    const span = document.createElement("span");
    span.className = "badge" + (kind ? " " + kind : "");
    span.textContent = text;
    return span;
  }

  function resultNode(mode, item) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "result";

    const path = document.createElement("div");
    path.className = "path";
    path.textContent = item.path || item.relative_path || "(unknown path)";

    const snippet = document.createElement("div");
    snippet.className = "snippet";
    snippet.textContent = item.snippet || "(no snippet)";

    const badges = document.createElement("div");
    badges.className = "badges";
    badges.appendChild(badge("chunk " + (item.chunk === undefined ? "?" : item.chunk)));
    if (mode === "text") {
      badges.appendChild(badge("BM25 " + fmtScore(item.bm25)));
    } else if (mode === "semantic") {
      badges.appendChild(badge("distance " + fmtScore(item.distance), "hot"));
    } else {
      badges.appendChild(badge("RRF " + fmtScore(item.score), "hot"));
      badges.appendChild(badge("fts #" + (item.fts_rank === null || item.fts_rank === undefined ? "–" : item.fts_rank)));
      badges.appendChild(badge("vec #" + (item.vec_rank === null || item.vec_rank === undefined ? "–" : item.vec_rank)));
    }
    if (item.bm25 !== null && item.bm25 !== undefined && mode === "hybrid") {
      badges.appendChild(badge("BM25 " + fmtScore(item.bm25)));
    }
    if (item.distance !== null && item.distance !== undefined && mode === "hybrid") {
      badges.appendChild(badge("d " + fmtScore(item.distance)));
    }
    if (item.size) badges.appendChild(badge(fmtBytes(item.size)));

    button.appendChild(path);
    button.appendChild(snippet);
    button.appendChild(badges);
    button.addEventListener("click", function () {
      openDocument(item.relative_path, item.chunk);
    });
    return button;
  }

  function renderModes(container, payload) {
    if (!container) return;
    const modes = (payload && payload.modes) || {};
    const labels = {
      text: "Text · BM25",
      semantic: "Semantic · vector",
      hybrid: "Hybrid · RRF",
    };
    container.innerHTML = "";
    ["text", "semantic", "hybrid"].forEach(function (mode) {
      const items = modes[mode] || [];
      const column = document.createElement("section");
      column.className = "column";
      const head = document.createElement("div");
      head.className = "column-head";
      head.innerHTML = "<h2>" + labels[mode] + "</h2><span class=\"sub\">" +
        fmtInt(items.length) + " shown</span>";
      column.appendChild(head);
      if (mode === "semantic" && payload && payload.semantic_available === false) {
        const note = document.createElement("p");
        note.className = "empty";
        note.textContent = payload.semantic_error
          ? "semantic search unavailable: " + payload.semantic_error
          : "semantic search is disabled or the vector table is empty";
        column.appendChild(note);
      } else if (!items.length) {
        const note = document.createElement("p");
        note.className = "empty";
        note.textContent = "no results";
        column.appendChild(note);
      } else {
        items.forEach(function (item) {
          column.appendChild(resultNode(mode, item));
        });
      }
      container.appendChild(column);
    });
  }

  /* -- status ------------------------------------------------------------- */

  function updatePill(status) {
    const pill = document.getElementById("status-pill");
    if (!pill) return;
    const atlas = status.atlas || {};
    const build = status.build || {};
    let text;
    if (build.running) {
      text = "building " + Math.round((build.fraction || 0) * 100) + "%";
    } else if (atlas.available) {
      text = fmtInt(atlas.sample) + " pts · " + fmtAgo(atlas.built_at);
    } else {
      text = "atlas not built";
    }
    pill.textContent = text;
    pill.classList.toggle("good", !!atlas.available && !build.running);
    pill.classList.toggle("bad", !atlas.available && !build.running);
  }

  async function refreshStatus() {
    try {
      const status = await fetchJSON("/api/status");
      window.__explorerStatus = status;
      updatePill(status);
      document.dispatchEvent(new CustomEvent("explorer:status", { detail: status }));
      return status;
    } catch (error) {
      const pill = document.getElementById("status-pill");
      if (pill) {
        pill.textContent = "offline";
        pill.classList.add("bad");
      }
      return null;
    }
  }

  document.addEventListener("DOMContentLoaded", function () {
    refreshStatus();
    setInterval(refreshStatus, 30000);
    const element = modal();
    if (element) {
      element.addEventListener("click", function (event) {
        if (event.target === element) closeModal();
      });
      const close = document.getElementById("modal-close");
      if (close) close.addEventListener("click", closeModal);
    }
    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape") closeModal();
    });
  });

  window.Explorer = {
    PALETTE: PALETTE,
    escapeHTML: escapeHTML,
    fetchJSON: fetchJSON,
    fmtInt: fmtInt,
    fmtBytes: fmtBytes,
    fmtScore: fmtScore,
    fmtAgo: fmtAgo,
    fmtDuration: fmtDuration,
    debounce: debounce,
    colorFor: colorFor,
    openModal: openModal,
    closeModal: closeModal,
    openDocument: openDocument,
    renderModes: renderModes,
    refreshStatus: refreshStatus,
    pivotText: pivotText,
  };
})();
