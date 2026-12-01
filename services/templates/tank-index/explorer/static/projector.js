(function () {
  "use strict";
  const E = window.Explorer;
  const $ = function (selector) { return document.querySelector(selector); };

  const state = {
    method: "umap-2d",
    color: "cluster",
    filters: { top: "", category: "", ext: "", q: "" },
    data: null,
    seq: 0,
  };

  const COLOR_KEYS = {
    cluster: "clusters",
    top: "tops",
    category: "categories",
    ext: "exts",
  };

  let plotElement = null;
  let clickBound = false;

  function methodIs3D(method) {
    return /-3d$/.test(method);
  }

  function updateMethodOptions(methods) {
    const select = $("#method");
    const current = state.method;
    const available = methods && methods.length ? methods : [
      "pca-2d", "pca-3d", "umap-2d", "umap-3d", "tsne-2d",
    ];
    select.innerHTML = "";
    available.forEach(function (method) {
      const option = document.createElement("option");
      option.value = method;
      option.textContent = method.replace("-2d", " · 2D").replace("-3d", " · 3D");
      select.appendChild(option);
    });
    if (available.indexOf(current) >= 0) {
      select.value = current;
    } else {
      state.method = available[0];
      select.value = state.method;
    }
  }

  async function loadFilters() {
    try {
      const data = await E.fetchJSON("/api/atlas/filters");
      fillSelect("#top", data.tops, "all folders");
      fillSelect("#category", data.categories, "all categories");
      fillSelect("#ext", data.exts, "all extensions");
    } catch (error) {
      $("#plot-note").textContent = error.message;
    }
  }

  function fillSelect(selector, values, allLabel) {
    const select = $(selector);
    const current = select.value;
    select.innerHTML = '<option value="">' + allLabel + "</option>";
    (values || []).forEach(function (value) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = value;
      select.appendChild(option);
    });
    if (values && values.indexOf(current) >= 0) select.value = current;
  }

  function groupPoints(data) {
    const key = COLOR_KEYS[state.color] || "clusters";
    const groups = new Map();
    for (let index = 0; index < data.ids.length; index += 1) {
      let value = data[key][index];
      if (value === "" || value === null || value === undefined) value = "(none)";
      if (!groups.has(value)) groups.set(value, []);
      groups.get(value).push(index);
    }
    const entries = Array.from(groups.entries());
    entries.sort(function (a, b) {
      if (state.color === "cluster") {
        const left = Number(a[0]);
        const right = Number(b[0]);
        if (left === right) return 0;
        if (left === -1) return 1;
        if (right === -1) return -1;
        return left - right;
      }
      return b[1].length - a[1].length;
    });
    return entries;
  }

  function traceFor(name, indexes, data, is3D, position) {
    const x = [];
    const y = [];
    const z = [];
    const text = [];
    const customdata = [];
    indexes.forEach(function (index) {
      x.push(data.x[index]);
      y.push(data.y[index]);
      z.push(data.z[index]);
      text.push(data.paths[index] + " · chunk " + data.chunks[index]);
      customdata.push(data.ids[index]);
    });
    const label = String(name) === "-1" || String(name) === "noise"
      ? "noise (-1)"
      : String(name);
    const trace = {
      type: is3D ? "scatter3d" : "scattergl",
      mode: "markers",
      name: label,
      x: x,
      y: y,
      z: is3D ? z : undefined,
      text: text,
      customdata: customdata,
      marker: {
        size: is3D ? 2.5 : 4,
        opacity: 0.72,
        color: E.colorFor(name, position),
        line: { width: 0 },
      },
      hovertemplate: "%{text}<extra></extra>",
    };
    if (!is3D) delete trace.z;
    return trace;
  }

  function draw() {
    const data = state.data;
    if (!data || !plotElement) return;
    const is3D = methodIs3D(state.method);
    const groups = groupPoints(data);
    const traces = groups.map(function (entry, index) {
      return traceFor(entry[0], entry[1], data, is3D, index);
    });
    const layout = {
      margin: { l: 0, r: 0, t: 0, b: 0 },
      paper_bgcolor: "rgba(0,0,0,0)",
      plot_bgcolor: "rgba(0,0,0,0)",
      font: { color: "#e6edf5", size: 11 },
      hovermode: "closest",
      showlegend: groups.length <= 30,
      legend: {
        orientation: "v",
        x: 0.01,
        y: 0.99,
        bgcolor: "rgba(17,24,32,0.75)",
        bordercolor: "#26313f",
        borderwidth: 1,
        font: { size: 10 },
      },
      dragmode: is3D ? "orbit" : "zoom",
    };
    if (is3D) {
      layout.scene = {
        xaxis: { visible: false },
        yaxis: { visible: false },
        zaxis: { visible: false },
        bgcolor: "rgba(0,0,0,0)",
        camera: { eye: { x: 1.5, y: 1.35, z: 1.1 } },
      };
    } else {
      layout.xaxis = { visible: false, fixedrange: false };
      layout.yaxis = { visible: false, fixedrange: false };
    }
    Plotly.react(plotElement, traces, layout, {
      responsive: true,
      displaylogo: false,
      modeBarButtonsToRemove: ["toImage", "sendDataToCloud"],
    });
    if (!clickBound) {
      clickBound = true;
      plotElement.on("plotly_click", function (event) {
        const point = event.points && event.points[0];
        if (point && point.customdata !== undefined) showChunk(point.customdata);
      });
    }

    const note = $("#plot-note");
    const count = E.fmtInt(data.shown) + " of " + E.fmtInt(data.matched) + " sampled points";
    let extra = "";
    const atlasSample = (window.__explorerStatus && window.__explorerStatus.atlas)
      ? window.__explorerStatus.atlas.sample
      : Infinity;
    if (state.method.indexOf("tsne") === 0 && data.shown < atlasSample) {
      extra = " · t-SNE is computed on a capped subset; use PCA or UMAP for every point";
    }
    if (groups.length > 30) {
      extra += " · legend hidden above 30 groups; use the filters or choose fewer colours";
    }
    note.textContent = count + extra;
    const pill = $("#point-count");
    if (pill) pill.textContent = count;
  }

  async function loadPoints() {
    if (!state.data && !window.__explorerStatus) {
      return;
    }
    const seq = ++state.seq;
    const params = new URLSearchParams({ method: state.method });
    Object.keys(state.filters).forEach(function (key) {
      if (state.filters[key]) params.set(key, state.filters[key]);
    });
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

  async function showChunk(chunkId) {
    const detail = $("#detail");
    detail.innerHTML = '<p class="muted">loading chunk…</p>';
    try {
      const chunk = await E.fetchJSON("/api/atlas/chunk?id=" + encodeURIComponent(chunkId));
      detail.innerHTML = "";
      const eyebrow = document.createElement("p");
      eyebrow.className = "eyebrow";
      eyebrow.textContent = "sampled chunk";
      const heading = document.createElement("h3");
      heading.textContent = chunk.path + " · chunk " + chunk.chunk_index;
      const badges = document.createElement("div");
      badges.className = "badges";
      [chunk.top, chunk.category, chunk.ext || "(no ext)", "cluster " + chunk.cluster,
        chunk.chars + " chars"].forEach(function (value) {
        const badge = document.createElement("span");
        badge.className = "badge";
        badge.textContent = value;
        badges.appendChild(badge);
      });
      const pre = document.createElement("pre");
      pre.textContent = chunk.text || "(no text)";
      const actions = document.createElement("div");
      actions.className = "badges";
      const neighbours = document.createElement("button");
      neighbours.type = "button";
      neighbours.className = "ghost";
      neighbours.textContent = "Find nearest neighbours";
      const documentButton = document.createElement("button");
      documentButton.type = "button";
      documentButton.className = "ghost";
      documentButton.textContent = "Read full document";
      documentButton.addEventListener("click", function () {
        E.openDocument(chunk.path, chunk.chunk_index);
      });
      actions.appendChild(neighbours);
      actions.appendChild(documentButton);
      const neighbourList = document.createElement("div");
      neighbours.addEventListener("click", async function () {
        neighbours.disabled = true;
        neighbourList.innerHTML = '<p class="muted">computing cosine neighbours…</p>';
        try {
          const data = await E.fetchJSON(
            "/api/atlas/neighbors?id=" + encodeURIComponent(chunk.id) + "&limit=12"
          );
          neighbourList.innerHTML = "";
          const title = document.createElement("p");
          title.className = "eyebrow";
          title.textContent = "nearest in the sample";
          neighbourList.appendChild(title);
          (data.neighbors || []).forEach(function (neighbour) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "list-item";
            button.innerHTML =
              '<div class="meta"><span>' + E.escapeHTML(neighbour.path) +
              "</span><span>" + Number(neighbour.similarity).toFixed(3) + "</span></div>" +
              '<div class="terms">chunk ' + neighbour.chunk + " · cluster " +
              neighbour.cluster + "</div>";
            button.addEventListener("click", function () { showChunk(neighbour.id); });
            neighbourList.appendChild(button);
          });
        } catch (error) {
          neighbourList.innerHTML = '<p class="badge bad">' + E.escapeHTML(error.message) + "</p>";
        } finally {
          neighbours.disabled = false;
        }
      });
      detail.appendChild(eyebrow);
      detail.appendChild(heading);
      detail.appendChild(badges);
      detail.appendChild(pre);
      detail.appendChild(actions);
      detail.appendChild(neighbourList);
    } catch (error) {
      detail.innerHTML = '<p class="badge bad">' + E.escapeHTML(error.message) + "</p>";
    }
  }

  function bindControls() {
    $("#method").addEventListener("change", function (event) {
      state.method = event.target.value;
      loadPoints();
    });
    $("#color").addEventListener("change", function (event) {
      state.color = event.target.value;
      if (state.data) draw();
    });
    ["top", "category", "ext"].forEach(function (key) {
      $("#" + key).addEventListener("change", function (event) {
        state.filters[key] = event.target.value;
        loadPoints();
      });
    });
    $("#q").addEventListener("input", E.debounce(function (event) {
      state.filters.q = event.target.value.trim();
      loadPoints();
    }, 350));
    $("#reset").addEventListener("click", function () {
      state.filters = { top: "", category: "", ext: "", q: "" };
      $("#top").value = "";
      $("#category").value = "";
      $("#ext").value = "";
      $("#q").value = "";
      loadPoints();
    });
  }

  document.addEventListener("DOMContentLoaded", async function () {
    plotElement = document.getElementById("plot");
    bindControls();
    const status = window.__explorerStatus || await E.refreshStatus();
    const atlas = (status && status.atlas) || {};
    updateMethodOptions(atlas.methods);
    $("#method").value = state.method;
    if (!atlas.available) {
      $("#plot-note").textContent = "The atlas is not built yet. Build it from the overview page.";
      return;
    }
    await loadFilters();
    await loadPoints();
    document.addEventListener("explorer:status", function (event) {
      const next = event.detail || {};
      if (next.atlas && next.atlas.available &&
          next.atlas.built_at !== (window.__atlasBuiltAt || 0)) {
        window.__atlasBuiltAt = next.atlas.built_at;
        updateMethodOptions(next.atlas.methods);
        loadFilters();
        loadPoints();
      }
    });
    window.__atlasBuiltAt = atlas.built_at;
  });
})();
