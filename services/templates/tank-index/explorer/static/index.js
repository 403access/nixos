(function () {
  "use strict";
  const E = window.Explorer;
  const $ = function (selector) { return document.querySelector(selector); };

  let lastStatus = null;

  function renderStats(status) {
    const index = status.index || {};
    const atlas = status.atlas || {};
    $("#stat-chunks").textContent = E.fmtInt(index.chunks);
    $("#stat-chunks-sub").textContent = E.fmtBytes(index.bytes) + " · " + E.fmtInt(index.documents) + " documents";
    $("#stat-embedded").textContent = E.fmtInt(index.chunks_embedded);
    const coverage = index.chunks ? (100 * index.chunks_embedded / index.chunks).toFixed(1) + "%" : "–";
    $("#stat-embedded-sub").textContent = coverage + " of chunks";
    $("#stat-sample").textContent = atlas.available ? E.fmtInt(atlas.sample) : "not built";
    $("#stat-sample-sub").textContent = atlas.available
      ? (atlas.methods || []).join(" · ")
      : "use the build panel below";
    $("#stat-clusters").textContent = atlas.available ? E.fmtInt(atlas.clusters) : "–";
    $("#stat-clusters-sub").textContent = atlas.available
      ? E.fmtInt(atlas.noise) + " noise points"
      : "";
    $("#stat-model").textContent = index.model || "–";
    $("#stat-model-sub").textContent = atlas.available
      ? "atlas " + E.fmtAgo(atlas.built_at) + " · " + (atlas.build_seconds || 0) + "s build"
      : "";
  }

  function renderBuild(status) {
    const build = status.build || {};
    const atlas = status.atlas || {};
    const banner = $("#build-banner");
    const progress = $("#build-progress");
    const message = $("#build-message");
    const button = $("#build-button");

    const fraction = Math.max(0, Math.min(1, Number(build.fraction) || 0));
    progress.style.width = (fraction * 100).toFixed(1) + "%";
    button.disabled = !!build.running;
    button.textContent = build.running ? "Building…" : "Rebuild atlas";

    if (build.running) {
      message.textContent = (build.message || "building") + " · " +
        Math.round(fraction * 100) + "%";
      banner.className = "banner";
      banner.textContent = "Atlas build in progress. The current views keep serving the previous sample.";
    } else if (build.status === "error") {
      message.textContent = build.error || "build failed";
      banner.className = "banner error";
      banner.textContent = "Atlas build failed: " + (build.error || "unknown error");
    } else if (!atlas.available) {
      message.textContent = "The atlas is not built yet. The build reads only embedded chunks.";
      banner.className = "banner";
      banner.textContent = "No atlas yet: the pages that need the sample will stay empty until the first build finishes.";
    } else {
      message.textContent = "Last build: " + E.fmtAgo(atlas.built_at) +
        " · " + E.fmtInt(atlas.sample) + " sampled chunks" +
        (atlas.missing_vectors ? " · " + E.fmtInt(atlas.missing_vectors) + " without a vector" : "");
      banner.className = "banner hidden";
      banner.textContent = "";
    }
  }

  function apply(status) {
    if (!status) return;
    lastStatus = status;
    renderStats(status);
    renderBuild(status);
  }

  async function refresh() {
    const status = await E.refreshStatus();
    apply(status);
  }

  document.addEventListener("DOMContentLoaded", function () {
    refresh();
    setInterval(refresh, 5000);
    document.addEventListener("explorer:status", function (event) {
      if (event.detail !== lastStatus) apply(event.detail);
    });

    const form = $("#build-form");
    if (!form) return;
    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      const sample = Number($("#build-sample").value) || 12000;
      const methods = Array.from(form.querySelectorAll('input[name="method"]:checked'))
        .map(function (input) { return input.value; });
      if (!methods.length) {
        $("#build-message").textContent = "choose at least one projection";
        return;
      }
      try {
        await E.fetchJSON(
          "/api/rebuild?sample=" + encodeURIComponent(sample) +
          "&methods=" + encodeURIComponent(methods.join(",")),
          { method: "POST" }
        );
        refresh();
      } catch (error) {
        $("#build-banner").className = "banner error";
        $("#build-banner").textContent = error.message;
      }
    });
  });

  document.addEventListener("explorer:status", function (event) {
    const status = event.detail || {};
    if (status.config && status.config.sample && !$("#build-sample").value) {
      $("#build-sample").value = status.config.sample;
    }
  });

  window.addEventListener("DOMContentLoaded", function () {
    const status = window.__explorerStatus;
    if (status && status.config) $("#build-sample").value = status.config.sample;
  });
})();
