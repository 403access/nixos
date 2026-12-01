(function () {
  "use strict";
  const E = window.Explorer;
  const $ = function (selector) { return document.querySelector(selector); };

  const state = {
    q: "",
    top: "",
    ext: "",
    embedded: "",
    offset: 0,
    limit: 50,
    total: 0,
  };

  function appendSnippet(cell, text) {
    const parts = String(text || "").split(/(\[[^\]]*\])/);
    parts.forEach(function (part) {
      if (part.startsWith("[") && part.endsWith("]") && part.length > 2) {
        const mark = document.createElement("mark");
        mark.textContent = part.slice(1, -1);
        cell.appendChild(mark);
      } else if (part) {
        cell.appendChild(document.createTextNode(part));
      }
    });
  }

  function renderTable(data) {
    const body = $("#chunk-table tbody");
    body.innerHTML = "";
    data.results.forEach(function (item) {
      const row = document.createElement("tr");
      const path = document.createElement("td");
      path.className = "path-cell";
      path.textContent = item.path;
      const chunk = document.createElement("td");
      chunk.className = "num";
      chunk.textContent = item.chunk;
      const chars = document.createElement("td");
      chars.className = "num";
      chars.textContent = E.fmtInt(item.chars);
      const snippet = document.createElement("td");
      snippet.className = "snippet";
      appendSnippet(snippet, item.snippet);
      row.appendChild(path);
      row.appendChild(chunk);
      row.appendChild(chars);
      row.appendChild(snippet);
      row.addEventListener("click", function () {
        showDocument(item.path, item.chunk);
      });
      body.appendChild(row);
    });
    if (!data.results.length) {
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 4;
      cell.className = "empty";
      cell.textContent = "no chunks match";
      row.appendChild(cell);
      body.appendChild(row);
    }
    state.total = data.total;
    const first = data.total ? data.offset + 1 : 0;
    const last = Math.min(data.offset + data.results.length, data.total);
    $("#page-label").textContent = E.fmtInt(first) + "–" + E.fmtInt(last) +
      " of " + E.fmtInt(data.total);
    $("#prev").disabled = data.offset <= 0;
    $("#next").disabled = data.offset + data.limit >= data.total;
    const pill = $("#chunk-total");
    if (pill) pill.textContent = E.fmtInt(data.total) + " chunks";
  }

  async function load() {
    const params = new URLSearchParams();
    if (state.q) params.set("q", state.q);
    if (state.top) params.set("top", state.top);
    if (state.ext) params.set("ext", state.ext);
    if (state.embedded) params.set("embedded", state.embedded);
    params.set("limit", state.limit);
    params.set("offset", state.offset);
    try {
      const data = await E.fetchJSON("/api/chunks?" + params.toString());
      renderTable(data);
    } catch (error) {
      $("#chunk-total").textContent = "error";
      const body = $("#chunk-table tbody");
      body.innerHTML = "";
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 4;
      cell.className = "empty";
      cell.textContent = error.message;
      row.appendChild(cell);
      body.appendChild(row);
    }
  }

  async function showDocument(path, chunk) {
    const holder = $("#doc");
    holder.innerHTML = '<p class="muted">loading document…</p>';
    try {
      const data = await E.fetchJSON("/api/chunks/document?path=" + encodeURIComponent(path));
      holder.innerHTML = "";
      const eyebrow = document.createElement("p");
      eyebrow.className = "eyebrow";
      eyebrow.textContent = "document";
      const heading = document.createElement("h3");
      heading.className = "path";
      heading.textContent = path;
      const meta = document.createElement("p");
      meta.className = "muted";
      meta.textContent = E.fmtInt(data.total) + " chunks indexed";
      holder.appendChild(eyebrow);
      holder.appendChild(heading);
      holder.appendChild(meta);
      data.chunks.forEach(function (item) {
        const article = document.createElement("article");
        if (Number(item.chunk) === Number(chunk)) {
          article.style.borderColor = "#2e6f5a";
          article.style.background = "#10221d";
          article.style.borderRadius = "8px";
          article.style.padding = "6px";
        }
        const title = document.createElement("h4");
        title.textContent = "chunk " + item.chunk + " · " + E.fmtInt(item.chars) +
          " chars" + (item.embedded ? " · embedded" : "");
        const pre = document.createElement("pre");
        pre.textContent = item.text;
        article.appendChild(title);
        article.appendChild(pre);
        holder.appendChild(article);
        if (Number(item.chunk) === Number(chunk)) {
          setTimeout(function () { article.scrollIntoView({ block: "center" }); }, 30);
        }
      });
    } catch (error) {
      holder.innerHTML = '<p class="badge bad">' + E.escapeHTML(error.message) + "</p>";
    }
  }

  async function loadFilters() {
    try {
      const data = await E.fetchJSON("/api/index/filters");
      fill("#top", data.tops, "all folders");
      fill("#ext", data.exts, "all extensions");
    } catch (error) {
      /* filters are optional; search still works */
    }
  }

  function fill(selector, values, allLabel) {
    const select = $(selector);
    const current = select.value;
    select.innerHTML = '<option value="">' + allLabel + "</option>";
    (values || []).forEach(function (value) {
      const option = document.createElement("option");
      option.value = value.name;
      option.textContent = value.name + " (" + E.fmtInt(value.count) + ")";
      select.appendChild(option);
    });
    select.value = current;
  }

  document.addEventListener("DOMContentLoaded", function () {
    loadFilters();
    load();

    $("#chunk-form").addEventListener("submit", function (event) {
      event.preventDefault();
      state.q = $("#q").value.trim();
      state.top = $("#top").value;
      state.ext = $("#ext").value;
      state.embedded = $("#embedded").value;
      state.offset = 0;
      load();
    });
    $("#q").addEventListener("input", E.debounce(function (event) {
      state.q = event.target.value.trim();
      state.offset = 0;
      load();
    }, 350));
    ["top", "ext", "embedded"].forEach(function (key) {
      $("#" + key).addEventListener("change", function (event) {
        state[key] = event.target.value;
        state.offset = 0;
        load();
      });
    });
    $("#prev").addEventListener("click", function () {
      state.offset = Math.max(0, state.offset - state.limit);
      load();
    });
    $("#next").addEventListener("click", function () {
      if (state.offset + state.limit < state.total) {
        state.offset += state.limit;
        load();
      }
    });
  });
})();
