(function () {
  "use strict";
  const E = window.Explorer;
  const $ = function (selector) { return document.querySelector(selector); };

  const state = {
    method: "umap-2d",
    clusters: [],
    active: null,
    data: null,
    colorIndex: new Map(),
    seq: 0,
  };

  let plotElement = null;
  let clickBound = false;

  function buildColorIndex(clusters) {
    const ordered = clusters.slice().sort(function (a, b) {
      if (a.cluster === b.cluster) return 0;
      if (a.cluster === -1) return 1;
      if (b.cluster === -1) return -1;
      return a.cluster - b.cluster;
    });
    state.colorIndex = new Map();
    ordered.forEach(function (item, index) { state.colorIndex.set(item.cluster, index); });
    return ordered;
  }

  function clusterLabel(cluster) {
    return cluster === -1 ? "noise (-1)" : "cluster " + cluster;
  }

  function draw() {
    if (!plotElement || !state.data) return;
    const data = state.data;
    const groups = new Map();
    for (let index = 0; index < data.ids.length; index += 1) {
      const cluster = data.clusters[index];
      if (!groups.has(cluster)) groups.set(cluster, []);
      groups.get(cluster).push(index);
    }
    const ordered = Array.from(groups.keys()).sort(function (a, b) {
      if (state.colorIndex.has(a) && state.colorIndex.has(b)) {
        return state.colorIndex.get(a) - state.colorIndex.get(b);
      }
      return a - b;
    });
    const traces = ordered.map(function (cluster) {
      const indexes = groups.get(cluster);
      const x = indexes.map(function (index) { return data.x[index]; });
      const y = indexes.map(function (index) { return data.y[index]; });
      const z = indexes.map(function (index) { return data.z[index]; });
      const text = indexes.map(function (index) {
        return data.paths[index] + " · chunk " + data.chunks[index];
      });
      return {
        type: "scattergl",
        mode: "markers",
        name: clusterLabel(cluster),
        x: x,
        y: y,
        text: text,
        customdata: indexes.map(function (index) { return data.ids[index]; }),
        marker: {
          size: state.active === null || state.active === cluster ? 4 : 2,
          opacity: state.active === null || state.active === cluster ? 0.78 : 0.18,
          color: E.colorFor(cluster, state.colorIndex.get(cluster) || 0),
        },
        hovertemplate: "%{text}<extra></extra>",
      };
    });
    Plotly.react(plotElement, traces, {
      margin: { l: 0, r: 0, t: 0, b: 0 },
      paper_bgcolor: "rgba(0,0,0,0)",
      plot_bgcolor: "rgba(0,0,0,0)",
      font: { color: "#e6edf5", size: 11 },
      hovermode: "closest",
      showlegend: false,
      xaxis: { visible: false },
      yaxis: { visible: false },
      dragmode: "zoom",
    }, { responsive: true, displaylogo: false, modeBarButtonsToRemove: ["toImage"] });
    if (!clickBound) {
      clickBound = true;
      plotElement.on("plotly_click", function (event) {
        const point = event.points && event.points[0];
        if (point && point.customdata !== undefined) showChunk(point.customdata);
      });
    }

    $("#plot-note").textContent = E.fmtInt(data.shown) + " of " +
      E.fmtInt(data.matched) + " sampled points" +
      (state.active === null ? "" : " · filtered to " + clusterLabel(state.active));
  }

  function renderList(clusters) {
    const list = $("#cluster-list");
    list.innerHTML = "";
    const all = document.createElement("button");
    all.type = "button";
    all.className = "list-item" + (state.active === null ? " active" : "");
    all.innerHTML = '<div class="meta"><span>all points</span><span>' +
      E.fmtInt(state.data ? state.data.matched : 0) + "</span></div>" +
      '<div class="terms">the whole sampled space</div>';
    all.addEventListener("click", function () {
      state.active = null;
      renderList(state.clusters);
      loadPoints();
    });
    list.appendChild(all);

    buildColorIndex(clusters).forEach(function (item) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "list-item" + (state.active === item.cluster ? " active" : "");
      const meta = document.createElement("div");
      meta.className = "meta";
      const name = document.createElement("span");
      name.textContent = clusterLabel(item.cluster);
      const size = document.createElement("span");
      size.textContent = E.fmtInt(item.size) + " pts";
      meta.appendChild(name);
      meta.appendChild(size);
      const terms = document.createElement("div");
      terms.className = "terms";
      terms.textContent = (item.terms || []).slice(0, 6).join(" · ") || "(no terms)";
      const sample = document.createElement("div");
      sample.className = "sample";
      sample.textContent = (item.sample_text || "").slice(0, 220);
      button.appendChild(meta);
      button.appendChild(terms);
      button.appendChild(sample);
      button.addEventListener("click", function () {
        state.active = item.cluster;
        renderList(state.clusters);
        loadPoints();
        renderCluster(item);
      });
      list.appendChild(button);
    });
    const pill = $("#cluster-count");
    if (pill) pill.textContent = E.fmtInt(clusters.length) + " groups";
  }

  function renderCluster(item) {
    const holder = $("#cluster-detail");
    holder.innerHTML = "";
    const panel = document.createElement("section");
    panel.className = "panel";
    const eyebrow = document.createElement("p");
    eyebrow.className = "eyebrow";
    eyebrow.textContent = clusterLabel(item.cluster);
    const heading = document.createElement("h2");
    heading.textContent = (item.terms || []).join(" · ") || "unnamed cluster";
    const meta = document.createElement("p");
    meta.className = "muted";
    meta.textContent = E.fmtInt(item.size) + " sampled chunks · representative chunk " +
      (item.sample_id === null ? "n/a" : item.sample_id);
    const pre = document.createElement("pre");
    pre.textContent = item.sample_text || "(no sample text)";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ghost";
    button.textContent = "Read representative document";
    button.addEventListener("click", function () {
      if (item.sample_path) E.openDocument(item.sample_path, 0);
    });
    panel.appendChild(eyebrow);
    panel.appendChild(heading);
    panel.appendChild(meta);
    panel.appendChild(pre);
    panel.appendChild(button);
    holder.appendChild(panel);
  }

  async function showChunk(chunkId) {
    const holder = $("#cluster-detail");
    holder.innerHTML = '<p class="muted">loading chunk…</p>';
    try {
      const chunk = await E.fetchJSON("/api/atlas/chunk?id=" + encodeURIComponent(chunkId));
      holder.innerHTML = "";
      const panel = document.createElement("section");
      panel.className = "panel";
      panel.innerHTML =
        '<p class="eyebrow">cluster ' + chunk.cluster + "</p>" +
        '<h2 class="path">' + E.escapeHTML(chunk.path) + " · chunk " +
        chunk.chunk_index + "</h2>" +
        '<p class="muted">' + E.escapeHTML(chunk.top) + " · " +
        E.escapeHTML(chunk.category) + " · " + chunk.chars + " chars</p>";
      const pre = document.createElement("pre");
      pre.textContent = chunk.text || "";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ghost";
      button.textContent = "Read full document";
      button.addEventListener("click", function () {
        E.openDocument(chunk.path, chunk.chunk_index);
      });
      panel.appendChild(pre);
      panel.appendChild(button);
      holder.appendChild(panel);
    } catch (error) {
      holder.innerHTML = '<p class="badge bad">' + E.escapeHTML(error.message) + "</p>";
    }
  }

  async function loadPoints() {
    const seq = ++state.seq;
    const params = new URLSearchParams({ method: state.method });
    if (state.active !== null) params.set("cluster", state.active);
    try {
      const data = await E.fetchJSON("/api/atlas/points?" + params.toString());
      if (seq !== state.seq) return;
      state.data = data;
      draw();
    } catch (error) {
      if (seq !== state.seq) return;
      $("#plot-note").textContent = error.message;
    }
  }

  document.addEventListener("DOMContentLoaded", async function () {
    plotElement = document.getElementById("plot");
    const status = window.__explorerStatus || await E.refreshStatus();
    const atlas = (status && status.atlas) || {};
    if (!atlas.available) {
      $("#plot-note").textContent = "The atlas is not built yet. Build it from the overview page.";
      return;
    }
    const methods = atlas.methods || [];
    if (methods.indexOf("umap-2d") >= 0) {
      state.method = "umap-2d";
    } else if (methods.length) {
      state.method = methods[0];
    }
    try {
      const payload = await E.fetchJSON("/api/clusters");
      state.clusters = payload.clusters || [];
      buildColorIndex(state.clusters);
      await loadPoints();
      renderList(state.clusters);
      const first = state.clusters.find(function (item) { return item.cluster !== -1; });
      if (first) renderCluster(first);
    } catch (error) {
      $("#plot-note").textContent = error.message;
    }
  });
})();
