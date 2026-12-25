(function () {
  'use strict';

  var katexMath = function () {
    var maths = document.querySelectorAll('.arithmatex');
    for (var i = 0; i < maths.length; i++) {
      var tex = (maths[i].textContent || maths[i].innerText || '').trim();
      if (tex.startsWith('\\(') && tex.endsWith('\\)')) {
        katex.render(tex.slice(2, -2), maths[i], {
          displayMode: false,
          throwOnError: false
        });
      } else if (tex.startsWith('\\[') && tex.endsWith('\\]')) {
        katex.render(tex.slice(2, -2), maths[i], {
          displayMode: true,
          throwOnError: false
        });
      }
    }

    // Render inline \(...\) math in TOC/navigation labels stripped of .arithmatex by toc extension
    var navLabels = document.querySelectorAll('.md-nav__link .md-ellipsis');
    var inlineMathRe = /\\\(([\s\S]+?)\\\)/g;
    for (var j = 0; j < navLabels.length; j++) {
      var el = navLabels[j];
      var raw = el.textContent || '';
      if (raw.indexOf('\\(') === -1) continue;

      inlineMathRe.lastIndex = 0;
      var frag = document.createDocumentFragment();
      var lastIdx = 0;
      var match;
      var matched = false;
      while ((match = inlineMathRe.exec(raw)) !== null) {
        matched = true;
        if (match.index > lastIdx) {
          frag.appendChild(document.createTextNode(raw.slice(lastIdx, match.index)));
        }
        var span = document.createElement('span');
        span.className = 'arithmatex-toc';
        katex.render(match[1], span, {
          displayMode: false,
          throwOnError: false
        });
        frag.appendChild(span);
        lastIdx = inlineMathRe.lastIndex;
      }
      if (matched) {
        if (lastIdx < raw.length) {
          frag.appendChild(document.createTextNode(raw.slice(lastIdx)));
        }
        el.textContent = '';
        el.appendChild(frag);
      }
    }
  };

  (function () {
    var onReady = function onReady(fn) {
      if (document.addEventListener) {
        document.addEventListener('DOMContentLoaded', fn);
      } else {
        document.attachEvent('onreadystatechange', function () {
          if (document.readyState === 'interactive') {
            fn();
          }
        });
      }
    };

    onReady(function () {
      if (typeof katex !== 'undefined') {
        katexMath();
      }
    });
  })();
}());
