// ----------------------------------------------------------------------
// LAST WEEK'S STANDINGS — TRANSPOSED HTML VIEW
//
// Reads the 2nd rightmost tab in STANDINGS_SHEET_ID ("Season Standings"),
// transposes it so players are columns and games/metrics are rows (fitting
// cleanly inside a Google Sites page width), and preserves each cell's
// background color, font color, and bold weight from the sheet.
//
// Served via doGet(e) at:
//   <WEB_APP_URL>?page=lastWeekStandings
// ----------------------------------------------------------------------

var LAST_WEEK_STANDINGS_TABLE_CACHE_KEY = "last_week_standings_table_v1";

function sanitizeHexColor_(color) {
  var c = String(color || "").trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(c) ? c.toLowerCase() : "";
}

// Pure transposer: takes parallel 2D grids (displayValues, backgrounds,
// fontColors, fontWeights) from a weekly standings sheet and returns
// { weekName, sheetUrl, headers, rows } ready for rendering.
//
// Input rows are expected to have a header row like:
//   [Placement, Name, Score, Perfect Score, Game 1 (...), ..., Tiebreaker, Weekly Double]
// followed by one row per player.
//
// Output puts "Name" as the column header row (so each column is a player),
// followed by Placement, Score, Perfect Score, all Game rows, Tiebreaker,
// and Weekly Double.
function buildTransposedStandingsData_(weekName, sheetUrl, displayValues, backgrounds, fontColors, fontWeights) {
  // 1. Find the header row (first non-empty row, typically row 3 in the sheet).
  var headerRowIdx = -1;
  for (var r = 0; r < displayValues.length; r++) {
    var hasAny = displayValues[r].some(function(v) { return String(v || "").trim() !== ""; });
    if (hasAny) {
      headerRowIdx = r;
      break;
    }
  }

  if (headerRowIdx === -1) {
    return { weekName: weekName, sheetUrl: sheetUrl, headers: [], rows: [] };
  }

  // 2. Keep only columns that have a non-empty header.
  var rawHeaders = displayValues[headerRowIdx];
  var colIndices = [];
  for (var c = 0; c < rawHeaders.length; c++) {
    if (String(rawHeaders[c] || "").trim() !== "") {
      colIndices.push(c);
    }
  }

  // 3. Keep only player rows that have at least one non-empty cell and aren't formula errors.
  var playerRowIndices = [];
  for (var r2 = headerRowIdx + 1; r2 < displayValues.length; r2++) {
    var rowVals = displayValues[r2];
    var nonEmpty = colIndices.some(function(col) {
      var text = String(rowVals[col] || "").trim();
      return text !== "" && text.charAt(0) !== "#";
    });
    if (nonEmpty) {
      playerRowIndices.push(r2);
    }
  }

  if (colIndices.length === 0 || playerRowIndices.length === 0) {
    return { weekName: weekName, sheetUrl: sheetUrl, headers: [], rows: [] };
  }

  // Locate the "Name" column so it becomes the top column header row.
  var nameColPos = -1;
  for (var ci = 0; ci < colIndices.length; ci++) {
    if (String(rawHeaders[colIndices[ci]]).trim().toLowerCase() === "name") {
      nameColPos = ci;
      break;
    }
  }

  var headerCells = [{ text: weekName, isLabel: true }];
  if (nameColPos !== -1) {
    var nameCol = colIndices[nameColPos];
    playerRowIndices.forEach(function(rowIdx) {
      headerCells.push({
        text: String(displayValues[rowIdx][nameCol] || "").trim(),
        isLabel: false
      });
    });
  } else {
    playerRowIndices.forEach(function(_, idx) {
      headerCells.push({ text: "Player " + (idx + 1), isLabel: false });
    });
  }

  // Build one transposed row per original column (excluding the Name column
  // which is already promoted to the table header).
  var transposedRows = [];
  colIndices.forEach(function(col, pos) {
    if (pos === nameColPos) return;

    var label = String(rawHeaders[col] || "").trim();
    var lowerLabel = label.toLowerCase();
    var isSummary =
      lowerLabel === "placement" ||
      lowerLabel === "score" ||
      lowerLabel === "perfect score";
    var isFooter =
      lowerLabel.indexOf("tiebreaker") === 0 ||
      lowerLabel === "weekly double";

    var cells = [];
    playerRowIndices.forEach(function(rowIdx) {
      var text = String(displayValues[rowIdx][col] || "").trim();
      var bg = sanitizeHexColor_(backgrounds[rowIdx] && backgrounds[rowIdx][col]);
      var fg = sanitizeHexColor_(fontColors[rowIdx] && fontColors[rowIdx][col]);
      var weight = fontWeights[rowIdx] && fontWeights[rowIdx][col];

      // Ignore default white background and default black text so the table
      // blends cleanly onto Google Sites.
      if (bg === "#ffffff" || bg === "#fff") bg = "";
      if (fg === "#000000" || fg === "#000") fg = "";

      cells.push({
        text: text,
        bg: bg,
        fg: fg,
        bold: weight === "bold"
      });
    });

    transposedRows.push({
      label: label,
      isSummary: isSummary,
      isFooter: isFooter,
      cells: cells
    });
  });

  return {
    weekName: weekName,
    sheetUrl: sheetUrl,
    headers: headerCells,
    rows: transposedRows
  };
}

// Loads (with 5-minute ScriptCache) the transposed data for the 2nd rightmost
// tab in STANDINGS_SHEET_ID.
function getLastWeekStandingsTableData_(forceRefresh) {
  var cache = CacheService.getScriptCache();
  if (!forceRefresh) {
    var cached = cache.get(LAST_WEEK_STANDINGS_TABLE_CACHE_KEY);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch (e) { /* fall through and rebuild */ }
    }
  }

  var ss = SpreadsheetApp.openById(STANDINGS_SHEET_ID);
  var sheets = ss.getSheets();
  if (sheets.length < 2) {
    return { weekName: "", sheetUrl: ss.getUrl(), headers: [], rows: [] };
  }

  var targetSheet = sheets[sheets.length - 2];
  var weekName = targetSheet.getName();
  var sheetUrl = "https://docs.google.com/spreadsheets/d/" + STANDINGS_SHEET_ID + "/edit#gid=" + targetSheet.getSheetId();

  var lastRow = targetSheet.getLastRow();
  var lastCol = targetSheet.getLastColumn();
  if (lastRow === 0 || lastCol === 0) {
    return { weekName: weekName, sheetUrl: sheetUrl, headers: [], rows: [] };
  }

  var range = targetSheet.getRange(1, 1, lastRow, lastCol);
  var data = buildTransposedStandingsData_(
    weekName,
    sheetUrl,
    range.getDisplayValues(),
    range.getBackgrounds(),
    range.getFontColors(),
    range.getFontWeights()
  );

  try {
    cache.put(LAST_WEEK_STANDINGS_TABLE_CACHE_KEY, JSON.stringify(data), 300);
  } catch (e) {
    Logger.log("Could not cache last week standings table: " + e);
  }

  return data;
}

// Renders the clean, transposed HTML table for Google Sites embedding.
function renderLastWeekStandingsPage_() {
  var template = HtmlService.createTemplateFromFile("lastWeekStandingsPage");
  template.data = getLastWeekStandingsTableData_(false);

  return template.evaluate()
    .setTitle("Last Week's Standings")
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
    .addMetaTag("viewport", "width=device-width, initial-scale=1");
}
