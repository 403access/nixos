/* Ten deliberately different views over the same sampled atlas. */
(function () {
  "use strict";

  const E = window.Explorer;
  const $ = function (selector) { return document.querySelector(selector); };

  const PLOT_CONFIG = {
    responsive: true,
    displaylogo: false,
    modeBarButtonsToRemove: ["toImage", "sendDataToCloud", "lasso2d"],
  };

  const VARIANTS = [
    {
      id: "wordcloud",
      title: "Word cloud",
      kicker: "text",
      blurb: "Weighted c-TF-IDF terms; click a word to search.",
      description:
        "Every term that names a cluster, weighted by the cluster size and its rank. " +
        "Colour shows the cluster contributing most to that word. Noise is excluded.",
      draw: drawWordCloud,
    },
    {
      id: "network",
      title: "3D network",
      kicker: "graph",
      blurb: "Clusters as nodes joined to their nearest centroids.",
      description:
        "Clusters become nodes in a three-dimensional graph. Edges connect each " +
        "cluster to its two most similar centroids; node size is chunk count.",
      draw: drawNetwork,
    },
    {
      id: "treemap",
      title: "Treemap",
      kicker: "hierarchy",
      blurb: "Folder → category → cluster nested rectangles.",
      description:
        "Nested rectangles sized by chunk count. The outer box is a top-level " +
        "folder, the next ring a file category, and the leaves are clusters.",
      draw: drawTreemap,
    },
    {
      id: "sunburst",
      title: "Sunburst",
      kicker: "hierarchy",
      blurb: "Folder → category as concentric rings.",
      description:
        "A compact share-of-corpus view. Each inner ring is a top-level folder; " +
        "the outer arc splits it by detected file category.",
      draw: drawSunburst,
    },
    {
      id: "heatmap",
      title: "Heatmap",
      kicker: "matrix",
      blurb: "Cluster × folder co-occurrence.",
      description:
        "Bright cells are cluster/folder combinations that occur often in the " +
        "sample. Useful for spotting a single folder dominating one topic.",
      draw: drawHeatmap,
    },
    {
      id: "sankey",
      title: "Sankey",
      kicker: "flow",
      blurb: "Category → extension → cluster flows.",
      description:
        "Follow a file category through its extensions into the clusters it " +
        "feeds. Ribbon width is the number of sampled chunks.",
      draw: drawSankey,
    },
    {
      id: "radial",
      title: "Radial bars",
      kicker: "ranking",
      blurb: "Cluster sizes around a circle.",
      description:
        "A ranked list bent into a rose chart. Bar length is cluster size; " +
        "the radial shape is easier to scan when there are many topics.",
      draw: drawRadial,
    },
    {
      id: "density",
      title: "Density map",
      kicker: "density",
      blurb: "2D histogram of the projection without overplotting.",
      description:
        "The selected projection binned into a heat map. Shows where chunks " +
        "pile up without drawing twelve thousand overlapping markers.",
      draw: drawDensity,
    },
    {
      id: "bubbles",
      title: "Bubble chart",
      kicker: "multivariate",
      blurb: "Folders by size, chunk length and cluster confidence.",
      description:
        "Top folders as bubbles: x is chunk count, y is average chunk length, " +
        "bubble size is chunk count and colour is average cluster confidence.",
      draw: drawBubbles,
    },
    {
      id: "violin",
      title: "Confidence violins",
      kicker: "distribution",
      blurb: "Per-cluster membership confidence distributions.",
      description:
        "The distribution of HDBSCAN membership probability inside each cluster. " +
        "Tight violins are crisp topics; long tails are fuzzy ones.",
      draw: drawViolin,
    },
  ];

  const state = {
    active: "wordcloud",
    method: "",
    filters: { top: "", category: "", ext: "", q: "" },
    payload: null,
    colorIndex: new Map(),
    topIndex: new Map(),
    seq: 0,
    click: null,
    wordHits: [],
  };

  let plotElement = null;
  let canvasElement = null;
  let tooltipElement = null;
  let plotBound = false;
  let canvasBound = false;

  /* -- small helpers ------------------------------------------------------ */

  function hexToRgb(hex) {
    const value = String(hex || "").replace("#", "");
    if (value.length === 3) {
      return {
        r: parseInt(value[0] + value[0], 16),
        g: parseInt(value[1] + value[1], 16),
        b: parseInt(value[2] + value[2], 16),
      };
    }
    return {
      r: parseInt(value.slice(0, 2), 16) || 0,
      g: parseInt(value.slice(2, 4), 16) || 0,
      b: parseInt(value.slice(4, 6), 16) || 0,
    };
  }

  function hexToRgba(hex, alpha) {
    const color = hexToRgb(hex);
    return "rgba(" + color.r + "," + color.g + "," + color.b + "," + alpha + ")";
  }

  function shade(hex, amount) {
    const color = hexToRgb(hex);
    const target = amount >= 0 ? 255 : 0;
    const ratio = Math.min(1, Math.abs(amount));
    const mix = function (value) {
      return Math.round(value + (target - value) * ratio);
    };
    return "rgb(" + mix(color.r) + "," + mix(color.g) + "," + mix(color.b) + ")";
  }

  function hashString(value) {
    let hash = 0;
    const text = String(value);
    for (let index = 0; index < text.length; index += 1) {
      hash = ((hash << 5) - hash + text.charCodeAt(index)) | 0;
    }
    return Math.abs(hash);
  }

  function clusterLabel(cluster) {
    return cluster === -1 ? "noise (-1)" : "cluster " + cluster;
  }

  function clusterName(item) {
    const terms = (item.terms || []).slice(0, 3).join(" · ");
    return clusterLabel(item.cluster) + (terms ? " · " + terms : "");
  }

  function buildColorIndex(clusters) {
    const ordered = (clusters || []).slice().sort(function (left, right) {
      if (left.cluster === right.cluster) return 0;
      if (left.cluster === -1) return 1;
      if (right.cluster === -1) return -1;
      return left.cluster - right.cluster;
    });
    const index = new Map();
    ordered.forEach(function (item, position) {
      index.set(item.cluster, position);
    });
    state.colorIndex = index;
  }

  function clusterColor(cluster) {
    const index = state.colorIndex.has(cluster) ? state.colorIndex.get(cluster) : 0;
    return E.colorFor(cluster, index);
  }

  function topColor(name, depth) {
    const position = state.topIndex.has(name) ? state.topIndex.get(name) : 0;
    const base = E.PALETTE[Math.abs(position) % E.PALETTE.length];
    return shade(base, Math.min(0.42, 0.12 * (depth || 0)));
  }

  function baseLayout() {
    return {
      margin: { l: 52, r: 18, t: 10, b: 44 },
      paper_bgcolor: "rgba(0,0,0,0)",
      plot_bgcolor: "rgba(0,0,0,0)",
      font: { color: "#e6edf5", size: 11 },
      hoverlabel: {
        bgcolor: "#141c26",
        bordercolor: "#26313f",
        font: { color: "#e6edf5", size: 11 },
      },
    };
  }

  function setNote(text) {
    const note = $("#viz-note");
    if (note) note.textContent = text || "";
  }

  function setPill(text) {
    const pill = $("#viz-pill");
    if (pill) pill.textContent = text || "";
  }

  function usePlot() {
    if (canvasElement) canvasElement.classList.add("hidden");
    if (tooltipElement) tooltipElement.classList.add("hidden");
    if (plotElement) plotElement.classList.remove("hidden");
    state.wordHits = [];
  }

  function useCanvas() {
    if (plotElement) plotElement.classList.add("hidden");
    if (canvasElement) canvasElement.classList.remove("hidden");
    if (tooltipElement) tooltipElement.classList.add("hidden");
  }

  function empty(message) {
    usePlot();
    if (window.Plotly && plotElement) Plotly.purge(plotElement);
    plotBound = false;
    if (plotElement) {
      plotElement.innerHTML = '<p class="empty">' + E.escapeHTML(message) + "</p>";
    }
    setNote("");
    setPill("no data");
  }

  function renderPlot(traces, layout) {
    usePlot();
    if (!window.Plotly || !plotElement) {
      empty("Plotly did not load.");
      return;
    }
    if (plotElement.querySelector(".empty")) plotElement.innerHTML = "";
    const merged = Object.assign(baseLayout(), layout || {});
    Plotly.react(plotElement, traces, merged, PLOT_CONFIG);
    bindPlot();
  }

  /* -- page state --------------------------------------------------------- */

  function fillSelect(selector, values, allLabel) {
    const select = $(selector);
    if (!select) return;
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

  async function loadFilters() {
    try {
      const data = await E.fetchJSON("/api/atlas/filters");
      fillSelect("#top", data.tops, "all folders");
      fillSelect("#category", data.categories, "all categories");
      fillSelect("#ext", data.exts, "all extensions");
    } catch (error) {
      setNote(error.message);
    }
  }

  function updateMethodOptions(methods) {
    const select = $("#method");
    if (!select) return;
    const current = state.method;
    const available = methods && methods.length ? methods : [
      "umap-2d", "umap-3d", "pca-2d", "pca-3d", "tsne-2d",
    ];
    select.innerHTML = "";
    available.forEach(function (method) {
      const option = document.createElement("option");
      option.value = method;
      option.textContent = method.replace("-2d", " · 2D").replace("-3d", " · 3D");
      select.appendChild(option);
    });
    let next = current;
    if (available.indexOf(next) < 0) {
      next = available.indexOf("umap-2d") >= 0 ? "umap-2d" : available[0];
    }
    state.method = next || "";
    select.value = state.method;
  }

  function renderRail() {
    const rail = $("#viz-rail");
    if (!rail) return;
    rail.innerHTML = "";
    const label = document.createElement("p");
    label.className = "viz-rail-title";
    label.textContent = "10 variants";
    rail.appendChild(label);
    VARIANTS.forEach(function (variant, index) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "viz-tab" + (variant.id === state.active ? " active" : "");
      button.dataset.id = variant.id;
      const number = String(index + 1).padStart(2, "0");
      button.innerHTML =
        '<span class="viz-num">' + number + "</span>" +
        '<span class="viz-name">' + E.escapeHTML(variant.title) + "</span>" +
        '<span class="viz-kind">' + E.escapeHTML(variant.kicker) + "</span>" +
        '<span class="viz-blurb">' + E.escapeHTML(variant.blurb) + "</span>";
      button.addEventListener("click", function () { setActive(variant.id); });
      rail.appendChild(button);
    });
  }

  function setActive(id) {
    if (!VARIANTS.some(function (variant) { return variant.id === id; })) return;
    state.active = id;
    if (window.history && window.history.replaceState) {
      window.history.replaceState(null, "", "#" + id);
    }
    renderRail();
    render();
  }

  function render() {
    const variant = VARIANTS.find(function (item) {
      return item.id === state.active;
    }) || VARIANTS[0];
    const kicker = $("#viz-kicker");
    const title = $("#viz-title");
    const description = $("#viz-desc");
    if (kicker) kicker.textContent = variant.kicker;
    if (title) title.textContent = variant.title;
    if (description) description.textContent = variant.description;
    const payload = state.payload;
    if (!payload) return;
    const total = $("#viz-total");
    if (total) total.textContent = E.fmtInt(payload.total) + " chunks in view";
    if (!payload.total) {
      empty("No sampled chunks match these filters.");
      return;
    }
    state.click = null;
    variant.draw(payload);
  }

  async function load() {
    const seq = ++state.seq;
    const params = new URLSearchParams();
    if (state.method) params.set("method", state.method);
    Object.keys(state.filters).forEach(function (key) {
      if (state.filters[key]) params.set(key, state.filters[key]);
    });
    setNote("loading visualisations…");
    try {
      const data = await E.fetchJSON("/api/atlas/visualise?" + params.toString());
      if (seq !== state.seq) return;
      state.payload = data;
      buildColorIndex(data.clusters || []);
      state.topIndex = new Map(
        (data.tops || []).map(function (item, index) { return [item.name, index]; })
      );
      render();
    } catch (error) {
      if (seq !== state.seq) return;
      state.payload = null;
      render();
      empty(error.message);
    }
  }

  function applyFilters(values) {
    let changed = false;
    Object.keys(values || {}).forEach(function (key) {
      const value = values[key];
      if (!value) return;
      const select = document.getElementById(key);
      if (!select) return;
      const exists = Array.prototype.some.call(
        select.options,
        function (option) { return option.value === value; }
      );
      if (!exists) return;
      select.value = value;
      state.filters[key] = value;
      changed = true;
    });
    if (changed) load();
  }

  function applyFilter(key, value) {
    const values = {};
    values[key] = value;
    applyFilters(values);
  }

  /* -- 1. word cloud ------------------------------------------------------- */

  function drawWordCloud(payload) {
    useCanvas();
    const words = (payload.wordcloud || []).slice(0, 80);
    if (!words.length) {
      empty("No cluster terms are available for these filters.");
      return;
    }
    const canvas = canvasElement;
    if (!canvas) return;
    const width = Math.max(320, canvas.clientWidth || 900);
    const height = Math.max(380, canvas.clientHeight || 640);
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const context = canvas.getContext("2d");
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    context.textAlign = "center";
    context.textBaseline = "middle";

    const weights = words.map(function (word) { return Number(word.weight) || 0; });
    const maximum = Math.max.apply(null, weights);
    const minimum = Math.min.apply(null, weights);
    const boxes = [];
    state.wordHits = [];
    const fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

    words.forEach(function (word) {
      const span = maximum - minimum || 1;
      const share = Math.max(0, Math.min(1, (Number(word.weight) - minimum) / span));
      const size = 11 + 38 * Math.pow(share, 0.55);
      const label = word.term.charAt(0).toUpperCase() + word.term.slice(1);
      const font = "700 " + size.toFixed(1) + "px " + fontFamily;
      context.font = font;
      const metrics = context.measureText(label);
      const boxWidth = metrics.width + 14;
      const boxHeight = size * 1.2 + 8;
      const seed = (hashString(word.term) % 360) * (Math.PI / 180);
      let placement = null;
      for (let step = 0; step < 700; step += 1) {
        const radius = 2.0 + step * 1.15;
        const angle = seed + step * 0.33;
        const x = width / 2 + Math.cos(angle) * radius * 1.45;
        const y = height / 2 + Math.sin(angle) * radius;
        if (x - boxWidth / 2 < 6 || x + boxWidth / 2 > width - 6) continue;
        if (y - boxHeight / 2 < 6 || y + boxHeight / 2 > height - 6) continue;
        let collides = false;
        for (let index = 0; index < boxes.length; index += 1) {
          const box = boxes[index];
          if (x - boxWidth / 2 < box.x + box.width + 2 &&
              x + boxWidth / 2 > box.x - 2 &&
              y - boxHeight / 2 < box.y + box.height + 2 &&
              y + boxHeight / 2 > box.y - 2) {
            collides = true;
            break;
          }
        }
        if (collides) continue;
        placement = { x: x, y: y };
        break;
      }
      if (!placement) return;
      boxes.push({
        x: placement.x - boxWidth / 2,
        y: placement.y - boxHeight / 2,
        width: boxWidth,
        height: boxHeight,
      });
      state.wordHits.push({
        x: placement.x - boxWidth / 2,
        y: placement.y - boxHeight / 2,
        width: boxWidth,
        height: boxHeight,
        word: word,
      });
      context.font = font;
      context.fillStyle = clusterColor(word.cluster);
      context.globalAlpha = 0.92;
      context.fillText(label, placement.x, placement.y);
      context.globalAlpha = 1;
    });

    setPill(E.fmtInt(words.length) + " terms");
    setNote(
      E.fmtInt(words.length) + " weighted terms · noise cluster omitted · " +
      "click a word to search the sample"
    );
  }

  function canvasWordAt(event) {
    if (!canvasElement) return null;
    const rect = canvasElement.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    for (let index = state.wordHits.length - 1; index >= 0; index -= 1) {
      const hit = state.wordHits[index];
      if (x >= hit.x && x <= hit.x + hit.width &&
          y >= hit.y && y <= hit.y + hit.height) {
        return hit.word;
      }
    }
    return null;
  }

  function onCanvasMove(event) {
    const word = canvasWordAt(event);
    if (!word || !tooltipElement) {
      if (tooltipElement) tooltipElement.classList.add("hidden");
      if (canvasElement) canvasElement.style.cursor = "default";
      return;
    }
    if (canvasElement) canvasElement.style.cursor = "pointer";
    tooltipElement.innerHTML =
      "<strong>" + E.escapeHTML(word.term) + "</strong><br>" +
      E.escapeHTML(clusterLabel(word.cluster)) + " · weight " +
      E.fmtScore(word.weight) + '<br><span class="muted">click to search</span>';
    tooltipElement.classList.remove("hidden");
    const wrap = canvasElement.parentElement;
    if (!wrap) return;
    const wrapRect = wrap.getBoundingClientRect();
    const left = Math.min(
      Math.max(6, event.clientX - wrapRect.left + 14),
      Math.max(6, wrapRect.width - 230)
    );
    const top = Math.min(
      Math.max(6, event.clientY - wrapRect.top + 14),
      Math.max(6, wrapRect.height - 90)
    );
    tooltipElement.style.left = left + "px";
    tooltipElement.style.top = top + "px";
  }

  function onCanvasClick(event) {
    const word = canvasWordAt(event);
    if (!word) return;
    const input = $("#q");
    if (input) input.value = word.term;
    state.filters.q = word.term;
    setNote('filtering the sample by "' + word.term + '"…');
    load();
  }

  /* -- 2. 3D network ------------------------------------------------------- */

  function drawNetwork(payload) {
    const network = payload.network || {};
    const nodes = network.nodes || [];
    if (!nodes.length) {
      empty("No cluster graph is available for this sample.");
      return;
    }
    const maximum = Math.max.apply(null, nodes.map(function (node) {
      return Math.max(1, node.size);
    }));
    const lineX = [];
    const lineY = [];
    const lineZ = [];
    (network.links || []).forEach(function (link) {
      const source = nodes[link.source];
      const target = nodes[link.target];
      if (!source || !target) return;
      lineX.push(source.x, target.x, null);
      lineY.push(source.y, target.y, null);
      lineZ.push(source.z, target.z, null);
    });
    const traces = [
      {
        type: "scatter3d",
        mode: "lines",
        x: lineX,
        y: lineY,
        z: lineZ,
        hoverinfo: "skip",
        showlegend: false,
        line: { color: "rgba(125,211,252,0.23)", width: 2 },
      },
      {
        type: "scatter3d",
        mode: "markers+text",
        x: nodes.map(function (node) { return node.x; }),
        y: nodes.map(function (node) { return node.y; }),
        z: nodes.map(function (node) { return node.z; }),
        text: nodes.map(function (node) {
          if (node.cluster === -1) return "noise";
          const term = (node.terms || [])[0];
          return term ? term.slice(0, 14) : "c" + node.cluster;
        }),
        textposition: "top center",
        textfont: { size: 10, color: "#c8d3e0" },
        customdata: nodes.map(function (node) {
          return [
            clusterLabel(node.cluster),
            E.fmtInt(node.size),
            (node.terms || []).slice(0, 5).join(" · ") || "(no terms)",
            node.cluster,
          ];
        }),
        marker: {
          size: nodes.map(function (node) {
            return 10 + 30 * Math.sqrt(Math.max(1, node.size) / maximum);
          }),
          color: nodes.map(function (node) { return clusterColor(node.cluster); }),
          opacity: 0.92,
          line: { width: 1, color: "#0b0f14" },
        },
        hovertemplate:
          "<b>%{customdata[0]}</b><br>%{customdata[1]} chunks<br>" +
          "%{customdata[2]}<extra></extra>",
      },
    ];
    renderPlot(traces, {
      margin: { l: 0, r: 0, t: 0, b: 0 },
      showlegend: false,
      dragmode: "orbit",
      scene: {
        xaxis: { visible: false },
        yaxis: { visible: false },
        zaxis: { visible: false },
        aspectmode: "cube",
        bgcolor: "rgba(0,0,0,0)",
        camera: { eye: { x: 1.45, y: 1.35, z: 1.1 } },
      },
    });
    state.click = function (event) {
      const point = event.points && event.points[0];
      if (point && point.customdata) showClusterModal(point.customdata[3]);
    };
    setPill(E.fmtInt(nodes.length) + " clusters");
    setNote(
      E.fmtInt(nodes.length) + " clusters · " + E.fmtInt((network.links || []).length) +
      " edges · " +
      (network.layout === "projection"
        ? "positioned by " + network.method
        : "spectral graph layout") +
      " · edge = top-2 cosine neighbours · click a node for terms"
    );
  }

  function showClusterModal(cluster) {
    const payload = state.payload;
    if (!payload) return;
    const item = (payload.clusters || []).find(function (entry) {
      return entry.cluster === cluster;
    });
    if (!item) return;
    const holder = document.createElement("div");
    const eyebrow = document.createElement("p");
    eyebrow.className = "eyebrow";
    eyebrow.textContent = "sampled cluster";
    const heading = document.createElement("h2");
    heading.textContent = clusterLabel(item.cluster);
    const meta = document.createElement("p");
    meta.className = "muted";
    meta.textContent = E.fmtInt(item.size) + " chunks in the current filter";
    const terms = document.createElement("p");
    terms.className = "viz-modal-terms";
    terms.textContent = (item.terms || []).join(" · ") || "(no c-TF-IDF terms)";
    const pre = document.createElement("pre");
    pre.textContent = item.sample_text || "(no representative chunk)";
    holder.appendChild(eyebrow);
    holder.appendChild(heading);
    holder.appendChild(meta);
    holder.appendChild(terms);
    holder.appendChild(pre);
    if (item.sample_path) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ghost";
      button.textContent = "Read representative document";
      button.addEventListener("click", function () {
        E.openDocument(item.sample_path, 0);
      });
      holder.appendChild(button);
    }
    E.openModal(holder);
  }

  /* -- 3. treemap ---------------------------------------------------------- */

  function drawTreemap(payload) {
    const tree = payload.treemap || {};
    if (!(tree.labels || []).length) {
      empty("No hierarchy is available for these filters.");
      return;
    }
    const colors = tree.groups.map(function (group, index) {
      return topColor(group, tree.depths[index]);
    });
    renderPlot([{
      type: "treemap",
      labels: tree.labels,
      parents: tree.parents,
      values: tree.values,
      ids: tree.ids,
      branchvalues: "total",
      textinfo: "label",
      textfont: { size: 11 },
      customdata: tree.labels.map(function (label, index) {
        return [
          tree.groups[index],
          tree.depths[index],
          label,
          (tree.clusters || [])[index],
        ];
      }),
      marker: {
        colors: colors,
        line: { color: "#0b0f14", width: 1 },
      },
      pathbar: { visible: true, textfont: { color: "#e6edf5", size: 11 } },
      tiling: { pad: 2 },
      hovertemplate: "%{label}<br><b>%{value}</b> chunks<extra></extra>",
    }], {
      margin: { l: 0, r: 0, t: 0, b: 0 },
    });
    state.click = function (event) {
      const point = event.points && event.points[0];
      if (!point || !point.customdata) return;
      const group = point.customdata[0];
      const depth = point.customdata[1];
      const label = point.customdata[2];
      const cluster = point.customdata[3];
      if (depth === 2 && cluster !== null && cluster !== undefined) {
        showClusterModal(cluster);
      } else if (depth === 1 && label !== "other categories") {
        applyFilters({ top: group, category: label });
      } else {
        applyFilter("top", group);
      }
    };
    setPill(E.fmtInt(tree.labels.length) + " rectangles");
    setNote(
      "folder → category → cluster · rectangle area is chunk count · " +
      "click a folder/category to filter, a cluster for terms" +
      (tree.truncated ? " · long tails omitted or grouped as “other”" : "")
    );
  }

  /* -- 4. sunburst --------------------------------------------------------- */

  function drawSunburst(payload) {
    const tree = payload.sunburst || {};
    if (!(tree.labels || []).length) {
      empty("No hierarchy is available for these filters.");
      return;
    }
    const colors = tree.groups.map(function (group, index) {
      return topColor(group, tree.depths[index]);
    });
    renderPlot([{
      type: "sunburst",
      labels: tree.labels,
      parents: tree.parents,
      values: tree.values,
      ids: tree.ids,
      branchvalues: "total",
      textinfo: "label",
      insidetextorientation: "radial",
      customdata: tree.labels.map(function (label, index) {
        return [tree.groups[index], tree.depths[index], label];
      }),
      marker: {
        colors: colors,
        line: { color: "#0b0f14", width: 1 },
      },
      hovertemplate: "%{label}<br><b>%{value}</b> chunks<extra></extra>",
    }], {
      margin: { l: 0, r: 0, t: 0, b: 0 },
      sunburstcolorway: E.PALETTE,
    });
    state.click = function (event) {
      const point = event.points && event.points[0];
      if (!point || !point.customdata) return;
      const group = point.customdata[0];
      const depth = point.customdata[1];
      const label = point.customdata[2];
      if (depth === 1) {
        applyFilters({ top: group, category: label });
      } else {
        applyFilter("top", group);
      }
    };
    setPill(E.fmtInt(tree.labels.length) + " arcs");
    setNote(
      "folder → category · inner ring is the folder, outer arc the category · " +
      "click to filter" +
      (tree.truncated ? " · top folders only" : "")
    );
  }

  /* -- 5. heatmap ---------------------------------------------------------- */

  function drawHeatmap(payload) {
    const heatmap = payload.heatmap || {};
    if (!(heatmap.z || []).length) {
      empty("No cluster/folder matrix is available for these filters.");
      return;
    }
    renderPlot([{
      type: "heatmap",
      x: heatmap.x,
      y: heatmap.y,
      z: heatmap.z,
      xgap: 2,
      ygap: 2,
      zmin: 0,
      zmax: Math.max(1, heatmap.max || 1),
      colorscale: [
        [0, "#0b1118"],
        [0.35, "#17453f"],
        [0.72, "#2dd4bf"],
        [1, "#fbbf24"],
      ],
      colorbar: {
        title: { text: "chunks", side: "right" },
        thickness: 10,
        len: 0.7,
        tickfont: { size: 9 },
      },
      hovertemplate: "%{y}<br>%{x}<br><b>%{z}</b> chunks<extra></extra>",
    }], {
      margin: { l: 10, r: 10, t: 10, b: 90 },
      xaxis: {
        tickangle: -35,
        tickfont: { size: 10 },
        automargin: true,
        gridcolor: "#26313f",
      },
      yaxis: {
        tickfont: { size: 9 },
        automargin: true,
        gridcolor: "#26313f",
      },
    });
    state.click = function (event) {
      const point = event.points && event.points[0];
      if (!point || !point.x || point.x === "(other folders)") return;
      applyFilter("top", point.x);
    };
    setPill(E.fmtInt(heatmap.z.length) + " × " + E.fmtInt(heatmap.x.length));
    setNote(
      "cluster × top folder · cell is sampled chunk count · click a folder " +
      "column to filter" +
      (heatmap.other_tops ? " · smaller folders grouped as “other”" : "") +
      (heatmap.other_clusters ? " · smaller clusters grouped as “other”" : "")
    );
  }

  /* -- 6. Sankey ----------------------------------------------------------- */

  function drawSankey(payload) {
    const sankey = payload.sankey || {};
    if (!(sankey.labels || []).length || !(sankey.links || []).length) {
      empty("No category/extension/cluster flows are available.");
      return;
    }
    const colors = sankey.labels.map(function (_label, index) {
      const stage = sankey.stages[index];
      const cluster = sankey.cluster_ids[index];
      if (stage === 2 && cluster !== null && cluster !== undefined) {
        return clusterColor(cluster);
      }
      const offset = stage === 0 ? 0 : stage === 1 ? 6 : 12;
      return E.PALETTE[(index + offset) % E.PALETTE.length];
    });
    renderPlot([{
      type: "sankey",
      orientation: "h",
      arrangement: "snap",
      node: {
        label: sankey.labels,
        color: colors,
        pad: 14,
        thickness: 14,
        line: { color: "#0b0f14", width: 0.6 },
        hovertemplate: "%{label}<extra></extra>",
      },
      link: {
        source: sankey.links.map(function (link) { return link.source; }),
        target: sankey.links.map(function (link) { return link.target; }),
        value: sankey.links.map(function (link) { return link.value; }),
        color: sankey.links.map(function (link) {
          return hexToRgba(colors[link.source] || "#7dd3fc", 0.22);
        }),
      },
      textfont: { size: 10, color: "#e6edf5" },
    }], {
      margin: { l: 10, r: 10, t: 10, b: 10 },
    });
    state.click = function (event) {
      const point = event.points && event.points[0];
      if (!point) return;
      let index = point.index;
      if (index === undefined || index === null) {
        index = sankey.labels.indexOf(point.label);
      }
      if (index < 0 || index === undefined || index === null) return;
      const stage = sankey.stages[index];
      const cluster = sankey.cluster_ids[index];
      const label = sankey.labels[index] || "";
      if (stage === 2 && cluster !== null && cluster !== undefined) {
        showClusterModal(cluster);
      } else if (stage === 0) {
        applyFilter("category", label.replace(/^category · /, ""));
      } else if (stage === 1) {
        applyFilter("ext", label.replace(/^ext · /, ""));
      }
    };
    setPill(E.fmtInt(sankey.links.length) + " flows");
    setNote(
      "category → extension → cluster · ribbon width is chunk count · " +
      "click a category/extension to filter, a cluster for terms" +
      (sankey.other_categories || sankey.other_extensions || sankey.other_clusters
        ? " · long tails grouped as “other”"
        : "")
    );
  }

  /* -- 7. radial bars ------------------------------------------------------ */

  function drawRadial(payload) {
    const clusters = (payload.clusters || []).slice(0, 28);
    if (!clusters.length) {
      empty("No clusters are available for these filters.");
      return;
    }
    renderPlot([{
      type: "barpolar",
      r: clusters.map(function (item) { return item.size; }),
      theta: clusters.map(function (item) {
        return item.cluster === -1 ? "noise" : "c" + item.cluster;
      }),
      customdata: clusters.map(function (item) {
        return [clusterName(item), item.cluster];
      }),
      marker: {
        color: clusters.map(function (item) { return clusterColor(item.cluster); }),
        line: { width: 0 },
      },
      hovertemplate:
        "<b>%{customdata[0]}</b><br>%{r} chunks<extra></extra>",
    }], {
      margin: { l: 20, r: 20, t: 20, b: 20 },
      showlegend: false,
      polar: {
        bgcolor: "rgba(0,0,0,0)",
        bargap: 0.14,
        radialaxis: { visible: false },
        angularaxis: {
          color: "#8b9aad",
          gridcolor: "#26313f",
          tickfont: { size: 9 },
        },
      },
    });
    state.click = function (event) {
      const point = event.points && event.points[0];
      if (point && point.customdata) showClusterModal(point.customdata[1]);
    };
    setPill(E.fmtInt(clusters.length) + " bars");
    setNote(
      "cluster sizes around a circle" +
      ((payload.clusters || []).length > clusters.length
        ? " · showing the largest " + clusters.length + " of " +
          (payload.clusters || []).length
        : "") +
      " · click a bar for terms"
    );
  }

  /* -- 8. density map ------------------------------------------------------ */

  function drawDensity(payload) {
    const density = payload.density || {};
    if (!(density.z || []).length) {
      empty("No projection coordinates are available for this view.");
      return;
    }
    renderPlot([{
      type: "heatmap",
      x: density.x,
      y: density.y,
      z: density.z,
      zmin: 0,
      zmax: Math.max(1, density.zmax || 1),
      zsmooth: "best",
      colorscale: [
        [0, "#0b1118"],
        [0.2, "#123a4a"],
        [0.5, "#1d6f7a"],
        [0.76, "#f59e0b"],
        [1, "#fde68a"],
      ],
      colorbar: {
        title: { text: "chunks", side: "right" },
        thickness: 10,
        len: 0.75,
        tickfont: { size: 9 },
      },
      hovertemplate: "<b>%{z}</b> chunks<extra></extra>",
    }], {
      margin: { l: 0, r: 0, t: 0, b: 0 },
      xaxis: { visible: false },
      yaxis: { visible: false },
    });
    setPill(E.fmtInt(density.shown) + " points");
    setNote(
      E.fmtInt(density.shown) + " chunks · " + density.method + " · " +
      density.bins + " × " + density.bins + " bins · brighter = denser"
    );
  }

  /* -- 9. bubbles ---------------------------------------------------------- */

  function drawBubbles(payload) {
    const bubbles = payload.bubbles || {};
    const folders = bubbles.folders || [];
    if (!folders.length) {
      empty("No folders are available for these filters.");
      return;
    }
    const maximum = Math.max.apply(null, folders.map(function (item) {
      return Math.max(1, item.count);
    }));
    renderPlot([{
      type: "scatter",
      mode: "markers+text",
      x: folders.map(function (item) { return item.count; }),
      y: folders.map(function (item) { return item.avg_chars; }),
      text: folders.map(function (item) { return item.top; }),
      textposition: "top center",
      textfont: { size: 9, color: "#a9b7c9" },
      customdata: folders.map(function (item) {
        return [item.category, item.count, item.avg_chars, item.avg_prob, item.top];
      }),
      marker: {
        size: folders.map(function (item) {
          return 10 + 38 * Math.sqrt(Math.max(1, item.count) / maximum);
        }),
        color: folders.map(function (item) { return item.avg_prob; }),
        cmin: 0,
        cmax: 1,
        colorscale: "Tealgrn",
        showscale: true,
        colorbar: {
          title: { text: "avg prob", side: "right" },
          thickness: 10,
          len: 0.7,
          tickfont: { size: 9 },
        },
        opacity: 0.82,
        line: { color: "#0b0f14", width: 1 },
      },
      hovertemplate:
        "<b>%{text}</b><br>%{customdata[0]}<br>%{customdata[1]} chunks<br>" +
        "avg %{customdata[2]:.0f} chars<br>" +
        "avg cluster prob %{customdata[3]:.2f}<extra></extra>",
    }], {
      margin: { l: 58, r: 70, t: 20, b: 70 },
      hovermode: "closest",
      xaxis: {
        title: { text: "chunks in the sample (log scale)" },
        type: "log",
        gridcolor: "#26313f",
      },
      yaxis: {
        title: { text: "average chunk characters" },
        gridcolor: "#26313f",
      },
      showlegend: false,
    });
    state.click = function (event) {
      const point = event.points && event.points[0];
      if (!point || !point.customdata) return;
      applyFilter("top", point.customdata[4]);
    };
    setPill(E.fmtInt(folders.length) + " folders");
    setNote(
      "top folders by chunk count · bubble size = chunks · colour = average " +
      "cluster confidence · click a bubble to filter" +
      (bubbles.truncated ? " · long tail hidden" : "")
    );
  }

  /* -- 10. violins --------------------------------------------------------- */

  function drawViolin(payload) {
    const series = ((payload.violin || {}).series || []).slice(0, 20);
    if (!series.length) {
      empty("No cluster confidence data is available.");
      return;
    }
    const traces = series.map(function (item) {
      const color = clusterColor(item.cluster);
      return {
        type: "violin",
        y: item.values,
        name: item.cluster === -1 ? "noise" : "c" + item.cluster,
        line: { color: color, width: 1 },
        fillcolor: hexToRgba(color, 0.24),
        box: { visible: true, width: 0.5, line: { color: color } },
        meanline: { visible: true, color: "#e6edf5", width: 1 },
        points: false,
        spanmode: "hard",
        hovertemplate:
          "<b>" + E.escapeHTML(clusterName(item)) +
          "</b><br>%{y:.3f}<extra></extra>",
      };
    });
    renderPlot(traces, {
      margin: { l: 58, r: 18, t: 10, b: 100 },
      showlegend: false,
      violinmode: "group",
      xaxis: {
        tickangle: -40,
        tickfont: { size: 9 },
        automargin: true,
      },
      yaxis: {
        title: { text: "cluster membership probability" },
        gridcolor: "#26313f",
        range: [0, 1],
      },
    });
    state.click = function (event) {
      const point = event.points && event.points[0];
      if (!point) return;
      const item = series[point.curveNumber];
      if (item) showClusterModal(item.cluster);
    };
    setPill(E.fmtInt(series.length) + " clusters");
    setNote(
      "HDBSCAN membership probability per cluster · box and mean line shown · " +
      "click a violin for terms · showing the largest " + series.length +
      (((payload.violin || {}).series || []).length > series.length
        ? " of " + ((payload.violin || {}).series || []).length
        : "")
    );
  }

  /* -- controls and wiring ------------------------------------------------- */

  function bindControls() {
    $("#method").addEventListener("change", function (event) {
      state.method = event.target.value;
      load();
    });
    ["top", "category", "ext"].forEach(function (key) {
      $("#" + key).addEventListener("change", function (event) {
        state.filters[key] = event.target.value;
        load();
      });
    });
    $("#q").addEventListener("input", E.debounce(function (event) {
      state.filters.q = event.target.value.trim();
      load();
    }, 350));
    $("#reset").addEventListener("click", function () {
      state.filters = { top: "", category: "", ext: "", q: "" };
      $("#top").value = "";
      $("#category").value = "";
      $("#ext").value = "";
      $("#q").value = "";
      load();
    });
  }

  function bindCanvas() {
    if (canvasBound || !canvasElement) return;
    canvasBound = true;
    canvasElement.addEventListener("mousemove", onCanvasMove);
    canvasElement.addEventListener("mouseleave", function () {
      if (tooltipElement) tooltipElement.classList.add("hidden");
      canvasElement.style.cursor = "default";
    });
    canvasElement.addEventListener("click", onCanvasClick);
  }

  function bindPlot() {
    if (plotBound || !plotElement) return;
    if (typeof plotElement.on !== "function") return;
    plotBound = true;
    plotElement.on("plotly_click", function (event) {
      if (state.click) state.click(event);
    });
  }

  document.addEventListener("DOMContentLoaded", async function () {
    plotElement = document.getElementById("viz-plot");
    canvasElement = document.getElementById("viz-canvas");
    tooltipElement = document.getElementById("viz-tooltip");
    renderRail();
    bindControls();
    bindCanvas();
    bindPlot();

    const requested = (window.location.hash || "").replace("#", "");
    if (VARIANTS.some(function (variant) { return variant.id === requested; })) {
      state.active = requested;
      renderRail();
    }

    const status = window.__explorerStatus || await E.refreshStatus();
    const atlas = (status && status.atlas) || {};
    updateMethodOptions(atlas.methods);
    if (!atlas.available) {
      render();
      empty("The atlas is not built yet. Build it from the overview page.");
      return;
    }
    await loadFilters();
    await load();
    window.__vizBuiltAt = atlas.built_at;

    document.addEventListener("explorer:status", function (event) {
      const next = event.detail || {};
      if (next.atlas && next.atlas.available &&
          next.atlas.built_at !== (window.__vizBuiltAt || 0)) {
        window.__vizBuiltAt = next.atlas.built_at;
        updateMethodOptions(next.atlas.methods);
        loadFilters();
        load();
      }
    });
    window.addEventListener("resize", E.debounce(function () {
      if (state.active === "wordcloud" && state.payload) {
        drawWordCloud(state.payload);
      }
    }, 200));
  });
})();
