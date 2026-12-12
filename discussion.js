// ----------------------------------------------------------------------
// DISCUSSION BOARD: anonymous posts, threaded replies, light moderation,
// with one "General" board plus one board per week.
//
// Posts live in the spreadsheet identified by DISCUSSION_SHEET_ID (defined
// in main.js), which only you can open. Visitors never touch the sheet: the
// web app runs as you and reads/writes it for them.
//
// BOARDS = TABS
//   - "General" always exists.
//   - Every weekly tab in the Season Standings spreadsheet
//     (STANDINGS_SHEET_ID) gets a discussion tab with the exact same name,
//     in the same order. "Season Standings" and "ESPN API" aren't weeks,
//     the same exclusion seasonStandings() uses.
//   - Tabs are created when syncDiscussionTabs() runs (add it to main(),
//     see below) or, at the latest, when the first post lands on that week.
//
// Sheet columns:  A ID | B Posted | C Parent ID | D Name | E Message | F Status
// Status is "pending", "approved" or "hidden". Only "approved" posts show.
// ----------------------------------------------------------------------

// The always-present board. (Renamed from "Discussion": an existing tab with
// that old name is renamed in place by setup, so its posts are kept.)
var DISCUSSION_TAB = "General";

// Tabs in the standings spreadsheet that are NOT weeks. Keep in sync with
// the exclusion list in seasonStandings.js.
var DISCUSSION_NON_WEEK_TABS = ["Season Standings", "ESPN API"];

// What to do with a discussion tab whose week no longer exists in the
// standings spreadsheet (a week tab was deleted or renamed there):
//   false = leave it alone, and stop showing it on the page (safe: no posts
//           are ever lost by accident).
//   true  = delete it so the sheet matches standings EXACTLY. This also
//           deletes ANY other tab in the discussion sheet (e.g. "Sheet1")
//           and its posts, permanently.
var DELETE_ORPHAN_DISCUSSION_TABS = false;

// true  = new posts wait as "pending" until you set Status to "approved".
// false = new posts show immediately (you can still set Status to "hidden").
var MODERATE_POSTS = false;

// true  = email the sheet owner every time someone posts.
// false = no emails.
var NOTIFY_OWNER_OF_POSTS = false;

var MAX_NAME_LENGTH = 40;
var MAX_MESSAGE_LENGTH = 1000;
var MAX_POSTS_PER_MINUTE = 6; // across all visitors combined

// Serves the discussion page by default, the clean transposed Last Week's
// Standings table when ?page=lastWeekStandings is passed, the interactive
// Season Stats dashboard when ?page=stats is passed, or the dynamic URL
// of the second-to-last weekly tab in Season Standings when requested with
// ?action=lastWeekStandingsUrl (supports JSON and optional ?callback= JSONP).
// The ALLOWALL frame option is what lets the page be embedded in an iframe
// on Google Sites or any other domain.
function doGet(e) {
  var params = (e && e.parameter) || {};

  if (params.page === "lastWeekStandings") {
    return renderLastWeekStandingsPage_();
  }

  if (params.page === "stats") {
    return renderSeasonStatsPage_();
  }

  if (params.action === "lastWeekStandingsUrl") {
    var payload = JSON.stringify({ url: getLastWeeksStandingsURL() });
    var callback = String(params.callback || "").trim();
    if (callback && /^[A-Za-z_$][A-Za-z0-9_$.]{0,63}$/.test(callback)) {
      return ContentService.createTextOutput(callback + "(" + payload + ");")
        .setMimeType(ContentService.MimeType.JAVASCRIPT);
    }
    return ContentService.createTextOutput(payload)
      .setMimeType(ContentService.MimeType.JSON);
  }

  return HtmlService.createHtmlOutputFromFile("discussionPage")
    .setTitle("Pickemetrics Discussion")
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
    .addMetaTag("viewport", "width=device-width, initial-scale=1");
}

// ----------------------------------------------------------------------
// TAB MANAGEMENT
// ----------------------------------------------------------------------

// Run this once from the editor (it also triggers the permission prompt),
// and call it from main() after updateMasterSheet() so each new week's tab
// exists before anyone posts. Safe to re-run: it never touches existing posts
// (unless DELETE_ORPHAN_DISCUSSION_TABS is true, see above).
function syncDiscussionTabs() {
  var ss = SpreadsheetApp.openById(DISCUSSION_SHEET_ID);

  // Bypass the cache so a brand-new week shows up immediately.
  CacheService.getScriptCache().remove("discussion_week_boards");
  var weeks = getWeekBoardNames_();

  ensureGeneralTab_(ss);
  weeks.forEach(function(name) {
    if (!ss.getSheetByName(name)) {
      prepareBoardSheet_(ss.insertSheet(name));
    }
  });

  var wanted = [DISCUSSION_TAB].concat(weeks);

  // Tabs that don't correspond to General or a standings week.
  ss.getSheets().forEach(function(sheet) {
    var name = sheet.getName();
    if (wanted.indexOf(name) !== -1) return;

    if (DELETE_ORPHAN_DISCUSSION_TABS) {
      ss.deleteSheet(sheet);
    } else {
      Logger.log("Discussion tab '" + name + "' has no matching standings week; left in place (and hidden from the page).");
    }
  });

  // Put the tabs in the same order as the standings spreadsheet, General first.
  wanted.forEach(function(name, index) {
    ss.setActiveSheet(ss.getSheetByName(name));
    ss.moveActiveSheet(index + 1);
  });

  Logger.log("Discussion tabs now: " + wanted.join(", "));
}

// Weekly tab names from the standings spreadsheet, in its tab order.
// Cached briefly because the page asks on every load.
function getWeekBoardNames_() {
  var cache = CacheService.getScriptCache();
  var cached = cache.get("discussion_week_boards");
  if (cached) return JSON.parse(cached);

  var names = SpreadsheetApp.openById(STANDINGS_SHEET_ID)
    .getSheets()
    .map(function(sheet) { return sheet.getName(); })
    .filter(function(name) {
      return DISCUSSION_NON_WEEK_TABS.indexOf(name) === -1 && name !== DISCUSSION_TAB;
    });

  cache.put("discussion_week_boards", JSON.stringify(names), 120);
  return names;
}

function isValidBoard_(board) {
  return board === DISCUSSION_TAB || getWeekBoardNames_().indexOf(board) !== -1;
}

// Finds the General tab, renaming a legacy "Discussion" tab if that's what
// exists, and creating it if neither does.
function ensureGeneralTab_(ss) {
  var general = ss.getSheetByName(DISCUSSION_TAB);
  if (!general) {
    var legacy = ss.getSheetByName("Discussion");
    general = legacy ? legacy.setName(DISCUSSION_TAB) : ss.insertSheet(DISCUSSION_TAB);
  }
  prepareBoardSheet_(general);
  return general;
}

// Header row, plain-text columns and the Status dropdown. Idempotent.
function prepareBoardSheet_(sheet) {
  if (sheet.getRange("A1").getValue() === "") {
    sheet.getRange(1, 1, 1, 6)
      .setValues([["ID", "Posted", "Parent ID", "Name", "Message", "Status"]])
      .setFontWeight("bold");
    sheet.setFrozenRows(1);
  }

  // Name and Message are plain text, so a post starting with "=" can never
  // run as a spreadsheet formula.
  sheet.getRange("D:E").setNumberFormat("@");

  // Status dropdown makes approving a post a single click.
  var rule = SpreadsheetApp.newDataValidation()
    .requireValueInList(["pending", "approved", "hidden"], true)
    .setAllowInvalid(false)
    .build();
  sheet.getRange("F2:F").setDataValidation(rule);

  return sheet;
}

// Returns a board's tab. Weekly tabs are only created when asked to
// (createIfMissing); General is always created.
function getBoardSheet_(board, createIfMissing) {
  var ss = SpreadsheetApp.openById(DISCUSSION_SHEET_ID);

  if (board === DISCUSSION_TAB) {
    return ensureGeneralTab_(ss);
  }

  var sheet = ss.getSheetByName(board);
  if (!sheet && createIfMissing) {
    sheet = prepareBoardSheet_(ss.insertSheet(board));
  }
  return sheet;
}

// ----------------------------------------------------------------------
// CALLED BY THE PAGE
// ----------------------------------------------------------------------

// Board names for the page's tab strip: General first, then the weeks with
// the newest first (the page order is for convenience; the sheet's own tab
// order matches the standings spreadsheet).
function getBoards() {
  return [DISCUSSION_TAB].concat(getWeekBoardNames_().slice().reverse());
}

// Returns every approved post on one board as a flat list; the page
// assembles the reply threads from each post's parentId.
function getPosts(board) {
  board = String(board || DISCUSSION_TAB);
  if (!isValidBoard_(board)) return [];

  var sheet = getBoardSheet_(board, false);
  if (!sheet) return [];

  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  var rows = sheet.getRange(2, 1, lastRow - 1, 6).getValues();
  var posts = [];

  rows.forEach(function(row) {
    if (String(row[5]).toLowerCase() !== "approved") return;

    posts.push({
      id: String(row[0]),
      time: row[1] instanceof Date ? row[1].getTime() : 0,
      parentId: String(row[2] || ""),
      name: String(row[3] || "Anonymous"),
      message: String(row[4])
    });
  });

  return posts;
}

// payload: { board, name, message, parentId, website }
// "website" is a honeypot field hidden from humans; bots fill it in.
function submitPost(payload) {
  payload = payload || {};

  // Pretend success so bots don't learn they were caught.
  if (payload.website) return { ok: true, pending: false };

  var board = String(payload.board || DISCUSSION_TAB);
  var name = String(payload.name || "").trim().substring(0, MAX_NAME_LENGTH);
  var message = String(payload.message || "").trim();
  var parentId = String(payload.parentId || "");

  if (!message) {
    return { ok: false, error: "Please write a message first." };
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return { ok: false, error: "That message is too long (max " + MAX_MESSAGE_LENGTH + " characters)." };
  }
  if (!isValidBoard_(board)) {
    return { ok: false, error: "That discussion is no longer available. Please refresh the page." };
  }

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);

  try {
    // Simple global rate limit so a script can't flood the sheet.
    var cache = CacheService.getScriptCache();
    var recent = Number(cache.get("discussion_recent_posts")) || 0;
    if (recent >= MAX_POSTS_PER_MINUTE) {
      return { ok: false, error: "A lot of posts are coming in right now. Please try again in a minute." };
    }
    cache.put("discussion_recent_posts", String(recent + 1), 60);

    var sheet = getBoardSheet_(board, true);

    // A reply must point at a visible post on the same board.
    if (parentId) {
      var lastRow = sheet.getLastRow();
      var existing = lastRow > 1 ? sheet.getRange(2, 1, lastRow - 1, 6).getValues() : [];
      var parentVisible = existing.some(function(row) {
        return String(row[0]) === parentId && String(row[5]).toLowerCase() === "approved";
      });
      if (!parentVisible) {
        return { ok: false, error: "The post you replied to is no longer available." };
      }
    }

    var status = MODERATE_POSTS ? "pending" : "approved";
    var newRow = sheet.getLastRow() + 1;

    sheet.getRange(newRow, 4, 1, 2).setNumberFormat("@");
    sheet.getRange(newRow, 1, 1, 6).setValues([[
      Utilities.getUuid(), new Date(), parentId, name, message, status
    ]]);

    if (NOTIFY_OWNER_OF_POSTS) {
      notifyOwnerOfPost_(board, name, message, status, sheet);
    }

    return { ok: true, pending: MODERATE_POSTS };
  } finally {
    lock.releaseLock();
  }
}

// Emails you each new post, with a link straight to that board's tab. A
// failed email never blocks the post itself.
function notifyOwnerOfPost_(board, name, message, status, sheet) {
  try {
    var sheetUrl = sheet.getParent().getUrl() + "#gid=" + sheet.getSheetId();
    var action = status === "pending"
      ? "To approve it, set its Status to \"approved\" here:\n"
      : "To remove it, set its Status to \"hidden\" here:\n";

    MailApp.sendEmail(
      Session.getEffectiveUser().getEmail(),
      "Pickemetrics discussion (" + board + "): new post" + (status === "pending" ? " awaiting approval" : ""),
      "Board: " + board + "\n" +
      (name || "Anonymous") + " wrote:\n\n" + message + "\n\n" + action + sheetUrl
    );
  } catch (e) {
    Logger.log("Could not send discussion notification: " + e);
  }
}

// ----------------------------------------------------------------------
// SEARCH
//
// Searches approved posts (pending and hidden ones are never searchable)
// by message text, author name and a date range, across every board or
// just one.
//
// How text matching works (the same rules apply to the message box and the
// author box):
//   - Case, accents, spaces and punctuation are ignored. "Café", "cafe" and
//     "C a f e!" all look the same, and "pat riots" finds "Patriots".
//     (Emoji and other symbols are ignored too.)
//   - Typing part of a word works: "mahom" finds "Mahomes".
//   - Several words must ALL appear, in any order, so "chiefs mahomes"
//     finds "Mahomes led the Chiefs".
//   - Typos are forgiven on longer words: 1 slip for words of 5-8 letters,
//     2 for 9 or more ("mahomez" finds "Mahomes").
//   - Better matches rank first: the whole phrase beats separate words, and
//     an exact match beats a typo. Ties go to the newest post.
//   - With no text or author given (just dates), newest posts come first.
// ----------------------------------------------------------------------

var MAX_SEARCH_RESULTS = 100;
var MAX_SEARCH_LENGTH = 100;  // characters per search box
var MAX_SEARCH_WORDS = 8;     // words per search box
var MAX_HIGHLIGHTS = 12;      // highlighted spots per text

var foldCache_ = {};

// One character folded for searching: accents removed, lowercased, and
// anything that isn't a letter or digit dropped (returns "" for those).
function foldChar_(ch) {
  var cached = foldCache_[ch];
  if (cached !== undefined) return cached;

  var folded = ch.normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");

  foldCache_[ch] = folded;
  return folded;
}

// Folds a whole text for matching while remembering where everything came
// from, so a match can be highlighted in the ORIGINAL text.
//   compact: the folded letters and digits run together (no spaces).
//   map[i]:  index in the original text of compact[i].
//   words:   the folded words, with their original start/end positions.
function analyze_(text) {
  var s = String(text);
  var compact = "";
  var map = [];
  var words = [];
  var wordStarts = {};
  var current = null;

  for (var i = 0; i < s.length; i++) {
    var kept = foldChar_(s.charAt(i));
    if (kept === "") {
      current = null;
      continue;
    }

    if (!current) {
      current = { text: "", start: i, end: i + 1 };
      words.push(current);
      wordStarts[compact.length] = true;
    }

    for (var k = 0; k < kept.length; k++) {
      map.push(i);
    }
    compact += kept;
    current.text += kept;
    current.end = i + 1;
  }

  return { compact: compact, map: map, words: words, wordStarts: wordStarts };
}

// Turns what was typed in a search box into the folded words to look for.
// Returns null when nothing searchable was typed (blank, or only symbols).
function prepareQuery_(raw) {
  var tokens = String(raw || "")
    .substring(0, MAX_SEARCH_LENGTH)
    .split(/\s+/)
    .map(function(word) { return analyze_(word).compact; })
    .filter(function(word) { return word !== ""; })
    .slice(0, MAX_SEARCH_WORDS);

  if (!tokens.length) return null;
  return { tokens: tokens, phrase: tokens.join("") };
}

// How many typos to forgive in a word of this length.
function fuzzyBudget_(length) {
  if (length < 5) return 0;
  return length < 9 ? 1 : 2;
}

// True when a and b are within `max` edits of each other (insert, delete,
// replace, or swap two neighbouring letters).
function withinEdits_(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return false;

  var twoBack = null;
  var previous = [];
  for (var j = 0; j <= b.length; j++) previous[j] = j;

  for (var i = 1; i <= a.length; i++) {
    var row = [i];
    var rowMin = i;

    for (j = 1; j <= b.length; j++) {
      var cost = a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1;
      var best = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + cost);

      if (i > 1 && j > 1 &&
          a.charAt(i - 1) === b.charAt(j - 2) &&
          a.charAt(i - 2) === b.charAt(j - 1)) {
        best = Math.min(best, twoBack[j - 2] + 1);
      }

      row[j] = best;
      if (best < rowMin) rowMin = best;
    }

    if (rowMin > max) return false;
    twoBack = previous;
    previous = row;
  }

  return previous[b.length] <= max;
}

// [start, end) in the original text for `length` folded characters that
// begin at index `at` of the folded text.
function rangeFor_(analysis, at, length) {
  return [analysis.map[at], analysis.map[at + length - 1] + 1];
}

function mergeRanges_(ranges) {
  ranges.sort(function(a, b) { return a[0] - b[0] || a[1] - b[1]; });
  var merged = [];
  ranges.forEach(function(range) {
    var last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) {
      last[1] = Math.max(last[1], range[1]);
    } else {
      merged.push([range[0], range[1]]);
    }
  });
  return merged;
}

// Checks one analyzed text against one prepared query. Returns null for no
// match, otherwise { score, ranges } where ranges are what to highlight.
function matchQuery_(analysis, query) {
  var compact = analysis.compact;
  var ranges = [];

  // 1. The whole query as one run of letters, spaces and punctuation ignored.
  var at = compact.indexOf(query.phrase);
  if (at !== -1) {
    var score = 100 + (analysis.wordStarts[at] ? 20 : 0);
    var from = at;
    while (from !== -1 && ranges.length < MAX_HIGHLIGHTS) {
      ranges.push(rangeFor_(analysis, from, query.phrase.length));
      from = compact.indexOf(query.phrase, from + query.phrase.length);
    }
    return { score: score, ranges: mergeRanges_(ranges) };
  }

  // 2. Every word somewhere, in any order. A word that isn't found as typed
  //    can still match a similar word (typo tolerance).
  var total = 0;
  for (var t = 0; t < query.tokens.length; t++) {
    var token = query.tokens[t];
    var pos = compact.indexOf(token);

    if (pos !== -1) {
      total += 10;
      var count = 0;
      while (pos !== -1 && count < MAX_HIGHLIGHTS) {
        ranges.push(rangeFor_(analysis, pos, token.length));
        count++;
        pos = compact.indexOf(token, pos + token.length);
      }
      continue;
    }

    var budget = fuzzyBudget_(token.length);
    var similar = false;
    if (budget > 0) {
      for (var w = 0; w < analysis.words.length; w++) {
        var word = analysis.words[w];
        if (withinEdits_(word.text, token, budget)) {
          similar = true;
          ranges.push([word.start, word.end]);
        }
      }
    }

    if (!similar) return null;
    total += 4;
  }

  return { score: total, ranges: mergeRanges_(ranges) };
}

// Called by the page.
// criteria: { text, author, startMs, endMs, board }
//   startMs / endMs: the date range as timestamps (either may be 0 = open).
//   board: one board's name, or "" to search every board.
function searchPosts(criteria) {
  criteria = criteria || {};

  var textQuery = prepareQuery_(criteria.text);
  var authorQuery = prepareQuery_(criteria.author);
  var startMs = Number(criteria.startMs) || 0;
  var endMs = Number(criteria.endMs) || 0;
  var board = String(criteria.board || "");

  if (!textQuery && !authorQuery && !startMs && !endMs) {
    return { ok: false, error: "Type some letters or numbers to search for, or pick a date range." };
  }
  if (startMs && endMs && startMs > endMs) {
    return { ok: false, error: "The start date is after the end date." };
  }

  var boardNames;
  if (board) {
    boardNames = isValidBoard_(board) ? [board] : [];
  } else {
    boardNames = getBoards();
  }

  var hits = [];

  boardNames.forEach(function(boardName) {
    var sheet = getBoardSheet_(boardName, false);
    if (!sheet) return;

    var lastRow = sheet.getLastRow();
    if (lastRow < 2) return;

    sheet.getRange(2, 1, lastRow - 1, 6).getValues().forEach(function(row) {
      if (String(row[5]).toLowerCase() !== "approved") return;

      var time = row[1] instanceof Date ? row[1].getTime() : 0;
      if (startMs && (!time || time < startMs)) return;
      if (endMs && (!time || time > endMs)) return;

      var name = String(row[3] || "Anonymous");
      var message = String(row[4]);
      var score = 0;
      var messageRanges = [];
      var authorRanges = [];

      if (textQuery) {
        var textMatch = matchQuery_(analyze_(message), textQuery);
        if (!textMatch) return;
        score += textMatch.score;
        messageRanges = textMatch.ranges;
      }

      if (authorQuery) {
        var authorMatch = matchQuery_(analyze_(name), authorQuery);
        if (!authorMatch) return;
        score += authorMatch.score;
        authorRanges = authorMatch.ranges;
      }

      hits.push({
        score: score,
        result: {
          board: boardName,
          id: String(row[0]),
          time: time,
          parentId: String(row[2] || ""),
          name: name,
          message: message,
          ranges: messageRanges,
          authorRanges: authorRanges
        }
      });
    });
  });

  hits.sort(function(a, b) {
    return b.score - a.score || b.result.time - a.result.time;
  });

  return {
    ok: true,
    total: hits.length,
    truncated: hits.length > MAX_SEARCH_RESULTS,
    results: hits.slice(0, MAX_SEARCH_RESULTS).map(function(hit) { return hit.result; })
  };
}
