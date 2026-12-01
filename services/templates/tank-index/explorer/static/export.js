/* The export page is static; common.js keeps the status pill current. */
(function () {
  "use strict";
  document.addEventListener("DOMContentLoaded", function () {
    const links = document.querySelectorAll('a[href^="/export/"]');
    links.forEach(function (link) {
      link.addEventListener("click", function () {
        link.style.opacity = "0.6";
        setTimeout(function () { link.style.opacity = ""; }, 1200);
      });
    });
  });
})();
