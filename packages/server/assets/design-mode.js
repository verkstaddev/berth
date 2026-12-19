(function () {
  "use strict";
  var enabled = false;
  var token = "";
  try {
    token = (document.currentScript && document.currentScript.getAttribute("data-berth-token")) || "";
  } catch {
    token = "";
  }
  var highlighted = null;
  var previousOutline = "";
  var previousOutlineOffset = "";

  function selectorFor(element) {
    if (!(element instanceof Element)) return "";
    if (element.id) {
      try {
        if (document.querySelectorAll("#" + CSS.escape(element.id)).length === 1) return "#" + CSS.escape(element.id);
      } catch {
        // Fall through to the structural selector.
      }
    }
    var parts = [];
    var node = element;
    while (node && node.nodeType === 1 && node !== document.documentElement && parts.length < 6) {
      var tag = node.tagName.toLowerCase();
      var part = tag;
      var parent = node.parentElement;
      if (parent) {
        var siblings = Array.prototype.filter.call(parent.children, function (child) {
          return child.tagName === node.tagName;
        });
        if (siblings.length > 1) part += ":nth-of-type(" + (siblings.indexOf(node) + 1) + ")";
      }
      parts.unshift(part);
      if (node === document.body) break;
      node = parent;
    }
    return parts.join(" > ");
  }

  function computedStyleMap(element) {
    var keys = [
      "display", "position", "color", "background-color", "font-family", "font-size", "font-weight", "line-height",
      "padding", "margin", "border", "border-radius", "width", "height", "gap", "flex-direction", "justify-content",
      "align-items", "grid-template-columns", "box-shadow", "text-align", "opacity"
    ];
    var styles = getComputedStyle(element);
    var output = {};
    keys.forEach(function (key) {
      output[key] = styles.getPropertyValue(key);
    });
    return output;
  }

  function clearHighlight() {
    if (highlighted) {
      highlighted.style.outline = previousOutline;
      highlighted.style.outlineOffset = previousOutlineOffset;
      highlighted = null;
    }
  }

  function setEnabled(next) {
    enabled = Boolean(next);
    document.documentElement.style.cursor = enabled ? "crosshair" : "";
    if (!enabled) clearHighlight();
  }

  window.addEventListener("message", function (event) {
    var data = event.data || {};
    // Only the embedding Berth window may toggle design mode, and only for this page load.
    if (!token || event.source !== window.parent) return;
    if (data.type !== "berth:design-mode" || data.token !== token) return;
    setEnabled(data.enabled);
  });

  document.addEventListener(
    "mouseover",
    function (event) {
      if (!enabled || !(event.target instanceof Element)) return;
      if (highlighted !== event.target) {
        clearHighlight();
        highlighted = event.target;
        previousOutline = highlighted.style.outline;
        previousOutlineOffset = highlighted.style.outlineOffset;
        highlighted.style.outline = "2px solid #ff7a59";
        highlighted.style.outlineOffset = "2px";
      }
    },
    true
  );

  document.addEventListener(
    "mouseout",
    function (event) {
      if (enabled && highlighted === event.target) clearHighlight();
    },
    true
  );

  document.addEventListener(
    "click",
    function (event) {
      if (!enabled || !event.isTrusted || !(event.target instanceof Element)) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      var element = event.target;
      window.parent.postMessage(
        {
          type: "berth:design-pick",
          token: token,
          payload: {
            selector: selectorFor(element),
            html: element.outerHTML.slice(0, 4000),
            styles: computedStyleMap(element)
          }
        },
        "*"
      );
    },
    true
  );

  // Swallow link navigation while design mode is on.
  document.addEventListener(
    "submit",
    function (event) {
      if (enabled) event.preventDefault();
    },
    true
  );
})();
