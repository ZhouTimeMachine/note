/**
 * Search worker wrapper for Material for MkDocs.
 *
 * Strategy:
 *   1. Exact full-phrase match first (case-insensitive; ignores jieba \u200b & HTML tags;
 *      uses word-start boundary preference for pure ASCII queries like "ODE" / "KL").
 *   2. For space-separated multi-term queries with no literal phrase match,
 *      require ALL terms (AND match) in the same section.
 *   3. Only when neither (1) nor (2) yields any result (or when explicit Lunr syntax
 *      like quotes / + / - / : / * / ~ / ^ is used), fall back to Material's built-in
 *      segmented Lunr search worker.
 */
(function () {
  "use strict";

  var origUrl = null;
  try {
    origUrl = new URL(self.location.href).searchParams.get("orig");
  } catch (err) {
    origUrl = null;
  }

  // Intercept addEventListener & importScripts before loading Material's original worker.
  // Keep the importScripts proxy active so async SETUP-time relative loads (e.g. ../lunr/*
  // if non-en languages are ever enabled) still resolve against origUrl.
  var origMessageHandler = null;
  var nativeAddEventListener = self.addEventListener.bind(self);
  var nativePostMessage = self.postMessage.bind(self);
  var nativeImportScripts = self.importScripts.bind(self);

  if (origUrl) {
    self.importScripts = function () {
      var resolved = [];
      for (var i = 0; i < arguments.length; i++) {
        resolved.push(new URL(arguments[i], origUrl).href);
      }
      return nativeImportScripts.apply(self, resolved);
    };

    self.addEventListener = function (type, listener, options) {
      if (type === "message" && !origMessageHandler) {
        origMessageHandler = listener;
        return;
      }
      return nativeAddEventListener(type, listener, options);
    };

    try {
      nativeImportScripts(origUrl);
    } catch (err) {
      origMessageHandler = null;
    } finally {
      // Restore addEventListener after original worker registers its handler
      self.addEventListener = nativeAddEventListener;
    }
  }

  // ---------------------------------------------------------------------------
  // Text normalization & exact-match helpers
  // ---------------------------------------------------------------------------

  var LUNR_OPERATOR_RE = /["*+:~^]|(?:^|\s)-\S/;
  var PURE_ASCII_WORD_RE = /^[a-z0-9_]+$/i;
  var ENTITY_MAP = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&#39;": "'",
    "&#x27;": "'",
    "&nbsp;": " "
  };

  function decodeEntities(str) {
    return str.replace(/&(?:amp|lt|gt|quot|#39|#x27|nbsp);/g, function (m) {
      return ENTITY_MAP[m] || m;
    });
  }

  function escapeHtml(str) {
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function cleanText(html) {
    if (!html) return "";
    return decodeEntities(
      html
        .replace(/\u200b/g, "")
        .replace(/<\/?(?:p|div|li|br|tr|td|th|h[1-6]|blockquote|pre)[^>]*>/gi, " ")
        .replace(/<[^>]+>/g, "")
    )
      .replace(/\s+/g, " ")
      .trim();
  }

  function cleanTitle(title) {
    if (!title) return "";
    return decodeEntities(title.replace(/\u200b/g, "").replace(/<[^>]+>/g, ""))
      .replace(/\s+/g, " ")
      .trim();
  }

  function isWordChar(ch) {
    return !!ch && /[a-z0-9_]/i.test(ch);
  }

  /**
   * Find match positions of `needleLower` inside `haystackLower`.
   * If `wordStartOnly` is true (for pure ASCII queries), require non-word char before match
   * so searching "ODE" matches "ODE" / "ODEs" instead of "code" / "model".
   */
  function findOccurrences(haystackLower, needleLower, wordStartOnly, limit) {
    var positions = [];
    if (!needleLower || !haystackLower) return positions;
    var start = 0;
    var len = needleLower.length;
    while (positions.length < limit) {
      var idx = haystackLower.indexOf(needleLower, start);
      if (idx === -1) break;
      if (!wordStartOnly || idx === 0 || !isWordChar(haystackLower.charAt(idx - 1))) {
        positions.push(idx);
      }
      start = idx + Math.max(1, len);
    }
    return positions;
  }

  function highlightString(plainText, termsLower, wordStartFlags) {
    if (!plainText) return "";
    var lower = plainText.toLowerCase();
    var ranges = [];

    for (var i = 0; i < termsLower.length; i++) {
      var term = termsLower[i];
      var boundary = wordStartFlags[i];
      var posList = findOccurrences(lower, term, boundary, 20);
      for (var j = 0; j < posList.length; j++) {
        ranges.push([posList[j], posList[j] + term.length]);
      }
    }

    if (!ranges.length) return escapeHtml(plainText);

    // Sort & merge overlapping ranges
    ranges.sort(function (a, b) {
      return a[0] - b[0] || b[1] - a[1];
    });
    var merged = [ranges[0]];
    for (var k = 1; k < ranges.length; k++) {
      var prev = merged[merged.length - 1];
      if (ranges[k][0] <= prev[1]) {
        if (ranges[k][1] > prev[1]) prev[1] = ranges[k][1];
      } else {
        merged.push(ranges[k]);
      }
    }

    var out = "";
    var cursor = 0;
    for (var m = 0; m < merged.length; m++) {
      out += escapeHtml(plainText.slice(cursor, merged[m][0]));
      out += "<mark>" + escapeHtml(plainText.slice(merged[m][0], merged[m][1])) + "</mark>";
      cursor = merged[m][1];
    }
    out += escapeHtml(plainText.slice(cursor));
    return out;
  }

  function buildSnippet(plainText, termsLower, wordStartFlags) {
    if (!plainText) return "";
    var lower = plainText.toLowerCase();
    var firstIdx = -1;

    for (var i = 0; i < termsLower.length; i++) {
      var hits = findOccurrences(lower, termsLower[i], wordStartFlags[i], 1);
      if (hits.length && (firstIdx === -1 || hits[0] < firstIdx)) {
        firstIdx = hits[0];
      }
    }

    if (firstIdx === -1) {
      var fallback = plainText.slice(0, 160);
      return "<p>" + escapeHtml(fallback) + (plainText.length > 160 ? "…" : "") + "</p>";
    }

    var windowBefore = 55;
    var windowAfter = 145;
    var start = Math.max(0, firstIdx - windowBefore);
    var end = Math.min(plainText.length, firstIdx + windowAfter);

    // Avoid cutting ASCII words in half at snippet boundaries
    if (start > 0) {
      var spaceBefore = plainText.indexOf(" ", start);
      if (spaceBefore !== -1 && spaceBefore < firstIdx - 10) {
        start = spaceBefore + 1;
      }
    }
    if (end < plainText.length) {
      var spaceAfter = plainText.lastIndexOf(" ", end);
      if (spaceAfter > firstIdx + 30) {
        end = spaceAfter;
      }
    }

    var slice = plainText.slice(start, end);
    var highlighted = highlightString(slice, termsLower, wordStartFlags);
    return "<p>" + (start > 0 ? "…" : "") + highlighted + (end < plainText.length ? "…" : "") + "</p>";
  }

  // ---------------------------------------------------------------------------
  // In-memory exact-search index built from Material's SETUP payload
  // ---------------------------------------------------------------------------

  var indexedDocs = [];
  var parentDocMap = new Map();
  var searchOptions = { suggest: false };

  function buildExactIndex(docs, options) {
    indexedDocs = [];
    parentDocMap = new Map();
    searchOptions = options || { suggest: false };

    for (var i = 0; i < docs.length; i++) {
      var doc = docs[i];
      var hashIdx = doc.location.indexOf("#");
      var parentLoc = hashIdx === -1 ? doc.location : doc.location.slice(0, hashIdx);
      var titlePlain = cleanTitle(doc.title);
      var textPlain = cleanText(doc.text);
      var tagsPlain = Array.isArray(doc.tags) ? doc.tags.map(String) : null;

      var entry = {
        location: doc.location,
        parentLoc: parentLoc,
        isParent: hashIdx === -1,
        title: titlePlain,
        titleLower: titlePlain.toLowerCase(),
        text: textPlain,
        textLower: textPlain.toLowerCase(),
        tags: tagsPlain,
        tagsLower: tagsPlain ? tagsPlain.map(function (t) { return t.toLowerCase(); }) : null,
        boost: typeof doc.boost === "number" ? doc.boost : 1
      };

      indexedDocs.push(entry);
      if (entry.isParent) {
        parentDocMap.set(parentLoc, entry);
      }
    }
  }

  function buildSuggest(rawTrimmed) {
    if (!searchOptions.suggest || !rawTrimmed) return undefined;
    var qLower = rawTrimmed.toLowerCase();
    var parts = rawTrimmed.split(/[\s-]+/);
    var lastPart = parts[parts.length - 1];
    if (!lastPart) return undefined;

    // Prefer parent page titles first, then section titles
    var matchTitle = null;
    for (var pass = 0; pass < 2 && !matchTitle; pass++) {
      var wantParent = pass === 0;
      for (var p = 0; p < indexedDocs.length; p++) {
        var d = indexedDocs[p];
        if (d.isParent !== wantParent) continue;
        if (d.titleLower.startsWith(qLower) && d.title.length > rawTrimmed.length) {
          matchTitle = d.title;
          break;
        }
      }
    }
    if (!matchTitle) return undefined;

    // Material's UI renders suggestions via innerHTML; escape special chars in the suffix
    // while keeping the exact prefix token so `suggestion.startsWith(lastInputToken)` matches.
    return [lastPart + escapeHtml(matchTitle.slice(rawTrimmed.length))];
  }

  function runExactPass(terms, wordStartFlags, rawTrimmed) {
    var termsLower = terms.map(function (t) { return t.toLowerCase(); });
    var matchedByPage = new Map();

    for (var i = 0; i < indexedDocs.length; i++) {
      var doc = indexedDocs[i];
      var allMatched = true;
      var score = 0;

      for (var t = 0; t < termsLower.length; t++) {
        var term = termsLower[t];
        var ws = wordStartFlags[t];

        var titleHits = findOccurrences(doc.titleLower, term, ws, 5);
        var textHits = findOccurrences(doc.textLower, term, ws, 10);
        var tagHit = false;
        if (doc.tagsLower) {
          for (var g = 0; g < doc.tagsLower.length; g++) {
            if (findOccurrences(doc.tagsLower[g], term, ws, 1).length) {
              tagHit = true;
              break;
            }
          }
        }

        if (!titleHits.length && !textHits.length && !tagHit) {
          allMatched = false;
          break;
        }

        if (tagHit) {
          score += 500;
        }
        if (titleHits.length) {
          if (doc.titleLower === term) {
            score += doc.isParent ? 1200 : 800;
          } else if (titleHits[0] === 0) {
            score += doc.isParent ? 450 : 300;
          } else {
            score += doc.isParent ? 300 : 200;
          }
        }
        if (textHits.length) {
          score += 20 + Math.min(textHits.length, 10) * 6;
          // Small boost for early occurrence
          if (textHits[0] < 120) score += 5;
        }
      }

      if (!allMatched) continue;

      score *= doc.boost;

      var termsMap = {};
      for (var k = 0; k < terms.length; k++) {
        termsMap[terms[k]] = true;
      }

      var resultItem = {
        location: doc.location,
        title: highlightString(doc.title, termsLower, wordStartFlags),
        text: doc.text ? buildSnippet(doc.text, termsLower, wordStartFlags) : "",
        score: score,
        terms: termsMap
      };
      if (doc.tags) {
        resultItem.tags = doc.tags.slice();
      }

      if (!matchedByPage.has(doc.parentLoc)) {
        matchedByPage.set(doc.parentLoc, []);
      }
      matchedByPage.get(doc.parentLoc).push(resultItem);
    }

    if (matchedByPage.size === 0) {
      return null;
    }

    var groups = [];
    matchedByPage.forEach(function (group, parentLoc) {
      group.sort(function (a, b) {
        return b.score - a.score;
      });
      var hasParent = group.some(function (item) {
        return item.location === parentLoc;
      });
      if (!hasParent) {
        var parentDoc = parentDocMap.get(parentLoc);
        if (parentDoc) {
          var parentItem = {
            location: parentDoc.location,
            title: escapeHtml(parentDoc.title),
            text: "",
            score: 0,
            terms: {}
          };
          if (parentDoc.tags) {
            parentItem.tags = parentDoc.tags.slice();
          }
          group.push(parentItem);
        }
      }
      groups.push(group);
    });

    groups.sort(function (a, b) {
      return b[0].score - a[0].score;
    });

    var payload = { items: groups };
    var suggestion = buildSuggest(rawTrimmed);
    if (suggestion) {
      payload.suggest = suggestion;
    }
    return payload;
  }

  function tryExactSearch(rawQuery) {
    var trimmed = (rawQuery || "").trim().replace(/\s+/g, " ");
    if (!trimmed) return { items: [] };

    // Preserve explicit Lunr query syntax (+, -, :, *, ~, ^, quotes)
    if (LUNR_OPERATOR_RE.test(trimmed)) {
      return null;
    }

    // Tier 1a: Full phrase match with word-start boundary for pure ASCII single tokens
    var isAsciiSingle = PURE_ASCII_WORD_RE.test(trimmed);
    var res = runExactPass([trimmed], [isAsciiSingle], trimmed);
    if (res) return res;

    // Tier 1b: If pure ASCII single token had no word-start match (e.g. searching "Flow" in "MeanFlow"),
    // allow inner substring exact match before falling back to segmented search
    if (isAsciiSingle) {
      res = runExactPass([trimmed], [false], trimmed);
      if (res) return res;
    }

    // Tier 2: Space-separated multi-term AND match (every term must appear in the same section)
    if (trimmed.indexOf(" ") !== -1) {
      var terms = trimmed.split(" ").filter(Boolean);
      if (terms.length > 1) {
        var wsFlags = terms.map(function (t) { return PURE_ASCII_WORD_RE.test(t); });
        res = runExactPass(terms, wsFlags, trimmed);
        if (res) return res;
      }
    }

    // Tier 3: No exact match -> return null so caller falls back to Material's segmented Lunr search
    return null;
  }

  // ---------------------------------------------------------------------------
  // Worker message dispatcher
  // ---------------------------------------------------------------------------

  nativeAddEventListener("message", function (event) {
    var msg = event && event.data;
    if (!msg) return;

    if (msg.type === 0 && msg.data) {
      buildExactIndex(msg.data.docs || [], msg.data.options);
      if (origMessageHandler) {
        origMessageHandler(event);
      } else {
        nativePostMessage({ type: 1 });
      }
      return;
    }

    if (msg.type === 2) {
      var exactResult = tryExactSearch(msg.data);
      if (exactResult !== null) {
        nativePostMessage({ type: 3, data: exactResult });
        return;
      }
      if (origMessageHandler) {
        origMessageHandler(event);
      } else {
        nativePostMessage({ type: 3, data: { items: [] } });
      }
      return;
    }

    if (origMessageHandler) {
      origMessageHandler(event);
    }
  });
})();
