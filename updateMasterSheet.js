// Enforces consistent number formats across a weekly standings tab so stale
// cell-level formats (e.g. "0.000" leftover on columns S or U from earlier
// weeks) can never leak into future tiebreaker columns via copyTo().
function normalizeWeeklyStandingsNumberFormats_(sheet) {
  var firstDataRow = 4;
  var maxRows = sheet.getMaxRows();
  var maxCols = sheet.getMaxColumns();
  var numRows = maxRows - firstDataRow + 1;
  if (numRows <= 0) return;

  // Col A (Placement): whole number
  sheet.getRange(firstDataRow, 1, numRows, 1).setNumberFormat("0");
  // Cols C:D (Score, Perfect Score): 3 decimal places
  if (maxCols >= 4) {
    sheet.getRange(firstDataRow, 3, numRows, 2).setNumberFormat("0.000");
  }
  // Cols E+: Game picks, Tiebreaker, Weekly Double -> Automatic/General
  if (maxCols >= 5) {
    sheet.getRange(firstDataRow, 5, numRows, maxCols - 4).setNumberFormat("General");
  }
}

// A weekly tab in STANDINGS_SHEET_ID is considered unfrozen (still live) if
// A3 still holds a legacy IMPORTRANGE formula OR the tab still has active
// conditional formatting rules (which updateMasterSheet clears upon freezing).
function isWeeklyTabFrozen_(sheet) {
  if (!sheet) return false;
  if (sheet.getRange(3, 1).getFormula() !== "") return false;
  return sheet.getConditionalFormatRules().length === 0;
}

function isErrorOrLoadingCell_(val) {
  var text = String(val === null || val === undefined ? "" : val).trim();
  return text === "Loading..." || text.charAt(0) === "#";
}

// Pure builder mirroring the legacy Week N!A3 =LET(IMPORTRANGE(...)) layout:
// Row 0 -> [Placement, Name, Score, Perfect Score, Game 1 (Away @ Home), ..., Tiebreaker, Weekly Double]
// Rows 1..N -> ranked players from Standings joined with their picks from Responses Cleaned.
function buildActiveWeekTable_(
  standingsHeader,
  standingsRows,
  awayTeams,
  homeTeams,
  responseHeaders,
  responseNames,
  responseRows
) {
  var baseHeader = (standingsHeader && standingsHeader.length >= 4)
    ? standingsHeader.slice(0, 4)
    : ["Placement", "Name", "Score", "Perfect Score"];

  for (var h = 0; h < baseHeader.length; h++) {
    if (isErrorOrLoadingCell_(baseHeader[h])) {
      return { ok: false, reason: "Standings header has an error/loading cell (" + baseHeader[h] + ")." };
    }
  }

  var cleanAway = [];
  var cleanHome = [];
  var maxTeamCols = Math.max(
    awayTeams ? awayTeams.length : 0,
    homeTeams ? homeTeams.length : 0
  );
  for (var g = 0; g < maxTeamCols; g++) {
    var away = String((awayTeams && awayTeams[g]) || "").trim();
    var home = String((homeTeams && homeTeams[g]) || "").trim();
    if (!away || away === "-") continue;
    cleanAway.push(away);
    cleanHome.push(home);
  }

  var numGames = cleanAway.length;
  var picksWidth = numGames > 0 ? numGames + 2 : 0;

  var cleanPickHeaders = [];
  for (var c = 0; c < picksWidth; c++) {
    var rawHeader = String((responseHeaders && responseHeaders[c]) || "").trim();
    var match = rawHeader.match(/Game (\d+)/);
    if (match) {
      var gameIdx = Number(match[1]) - 1;
      if (gameIdx >= 0 && gameIdx < numGames) {
        cleanPickHeaders.push("Game " + match[1] + " (" + cleanAway[gameIdx] + " @ " + cleanHome[gameIdx] + ")");
        continue;
      }
    }
    cleanPickHeaders.push(rawHeader);
  }

  var picksByExact = {};
  var picksByNormalized = {};
  if (responseNames && responseRows) {
    for (var r = 0; r < responseNames.length; r++) {
      var respName = String(responseNames[r] || "");
      var respTrimLower = respName.trim().toLowerCase();
      if (!respTrimLower) continue;

      var rowSlice = [];
      var srcRow = responseRows[r] || [];
      for (var col = 0; col < picksWidth; col++) {
        rowSlice.push(col < srcRow.length ? srcRow[col] : "");
      }

      if (!(respName in picksByExact)) {
        picksByExact[respName] = rowSlice;
      }
      if (!(respTrimLower in picksByNormalized)) {
        picksByNormalized[respTrimLower] = rowSlice;
      }
    }
  }

  var blankPicks = [];
  for (var b = 0; b < picksWidth; b++) {
    blankPicks.push("");
  }

  var table = [baseHeader.concat(cleanPickHeaders)];
  var numPlayers = 0;

  if (standingsRows) {
    for (var i = 0; i < standingsRows.length; i++) {
      var sRow = standingsRows[i];
      if (!sRow || sRow.length < 4) continue;
      var rawName = sRow[1];
      var trimmedName = String(rawName === null || rawName === undefined ? "" : rawName).trim();
      if (!trimmedName) continue;

      if (isErrorOrLoadingCell_(sRow[0]) ||
          isErrorOrLoadingCell_(rawName) ||
          isErrorOrLoadingCell_(sRow[2]) ||
          isErrorOrLoadingCell_(sRow[3])) {
        return { ok: false, reason: "Standings row for '" + trimmedName + "' has an error/loading cell." };
      }

      var exactKey = String(rawName);
      var normKey = trimmedName.toLowerCase();
      var picks = picksByExact[exactKey] || picksByNormalized[normKey] || blankPicks;

      table.push([sRow[0], rawName, sRow[2], sRow[3]].concat(picks));
      numPlayers++;
    }
  }

  return {
    ok: true,
    table: table,
    numPlayers: numPlayers,
    numGames: numGames
  };
}

// Writes the active week's standings + picks table directly from MASTER_SHEET_ID
// into STANDINGS_SHEET_ID's active week tab, eliminating cross-sheet IMPORTRANGE
// stalls while keeping rows 1-2, styles, and conditional formatting rules intact.
function syncActiveWeekToStandings_(masterSpreadsheetOpt, standingsSpreadsheetOpt, weekNameOpt) {
  var targetWeekName = weekNameOpt || getWeekContext_().weekName;
  var masterSpreadsheet = masterSpreadsheetOpt || SpreadsheetApp.openById(MASTER_SHEET_ID);
  var standingsSpreadsheet = standingsSpreadsheetOpt || SpreadsheetApp.openById(STANDINGS_SHEET_ID);

  var standingsSheets = standingsSpreadsheet.getSheets();
  if (standingsSheets.length === 0) {
    return { ok: false, updated: false, reason: "Season Standings spreadsheet has no tabs." };
  }

  var activeSheet = standingsSheets[standingsSheets.length - 1];
  if (activeSheet.getName() !== targetWeekName) {
    return {
      ok: false,
      skipped: true,
      updated: false,
      reason: "Rightmost Season Standings tab is '" + activeSheet.getName() + "', not '" + targetWeekName + "'."
    };
  }

  if (isWeeklyTabFrozen_(activeSheet)) {
    return {
      ok: false,
      skipped: true,
      updated: false,
      reason: targetWeekName + " is already frozen."
    };
  }

  var masterStandingsSheet = masterSpreadsheet.getSheetByName("Standings");
  var gameResultsSheet = masterSpreadsheet.getSheetByName("Game Results");
  var responsesSheet = masterSpreadsheet.getSheetByName("Responses Cleaned");
  if (!masterStandingsSheet || !gameResultsSheet || !responsesSheet) {
    return { ok: false, updated: false, reason: "Required source tabs missing in Weekly Standings." };
  }

  var standingsHeader = masterStandingsSheet.getRange("A3:D3").getValues()[0];
  var standingsLastRow = masterStandingsSheet.getLastRow();
  var standingsRows = standingsLastRow >= 4
    ? masterStandingsSheet.getRange(4, 1, standingsLastRow - 3, 4).getValues()
    : [];

  var awayTeams = gameResultsSheet.getRange("B6:S6").getValues()[0];
  var homeTeams = gameResultsSheet.getRange("B7:S7").getValues()[0];

  var numGames = 0;
  for (var g = 0; g < awayTeams.length; g++) {
    var awayVal = String(awayTeams[g] || "").trim();
    if (awayVal && awayVal !== "-") numGames++;
  }
  var picksWidth = numGames > 0 ? numGames + 2 : 0;

  var responseHeaders = [];
  var responseNames = [];
  var responseRows = [];
  if (picksWidth > 0) {
    responseHeaders = responsesSheet.getRange(24, 3, 1, picksWidth).getValues()[0];
    var respLastRow = responsesSheet.getLastRow();
    if (respLastRow >= 25) {
      var respRowCount = respLastRow - 24;
      responseNames = responsesSheet.getRange(25, 1, respRowCount, 1).getValues().map(function(r) { return r[0]; });
      responseRows = responsesSheet.getRange(25, 3, respRowCount, picksWidth).getValues();
    }
  }

  var built = buildActiveWeekTable_(
    standingsHeader,
    standingsRows,
    awayTeams,
    homeTeams,
    responseHeaders,
    responseNames,
    responseRows
  );
  if (!built.ok) {
    return { ok: false, updated: false, reason: built.reason };
  }

  var table = built.table;
  var numRows = table.length;
  var numCols = table[0].length;
  var hasFormulaInA3 = activeSheet.getRange(3, 1).getFormula() !== "";

  // Skip writing when the sheet already has the exact same static table.
  if (!hasFormulaInA3 &&
      activeSheet.getLastRow() === 2 + numRows &&
      activeSheet.getLastColumn() === numCols) {
    var existing = activeSheet.getRange(3, 1, numRows, numCols).getValues();
    var identical = true;
    for (var r = 0; r < numRows && identical; r++) {
      for (var c = 0; c < numCols; c++) {
        if (String(existing[r][c]) !== String(table[r][c])) {
          identical = false;
          break;
        }
      }
    }
    if (identical) {
      return { ok: true, updated: false, numPlayers: built.numPlayers, numGames: built.numGames };
    }
  }

  var clearRows = activeSheet.getMaxRows() - 2;
  var clearCols = activeSheet.getMaxColumns();
  if (clearRows > 0 && clearCols > 0) {
    activeSheet.getRange(3, 1, clearRows, clearCols).clearContent();
  }

  activeSheet.getRange(3, 1, numRows, numCols).setValues(table);
  normalizeWeeklyStandingsNumberFormats_(activeSheet);

  return { ok: true, updated: true, numPlayers: built.numPlayers, numGames: built.numGames };
}

function updateMasterSheet() {
  var ctx = getWeekContext_();
  var masterSpreadsheet = SpreadsheetApp.openById(MASTER_SHEET_ID);
  var standingsSpreadsheet = SpreadsheetApp.openById(STANDINGS_SHEET_ID);

  var standingsSheets = standingsSpreadsheet.getSheets();
  var lastWeekSheet = standingsSheets[standingsSheets.length-1];
  var thisWeekSheetName = ctx.weekName;
  if (lastWeekSheet.getName() !== thisWeekSheetName) {
    var masterStandingsSheet = masterSpreadsheet.getSheetByName("Standings");
    var standingsColumns = 4;
    var standingsFirstRow = 3;
    var isUnfrozen = !isWeeklyTabFrozen_(lastWeekSheet);

    // Guard against freezing a still-loading, stale, or errored tab into static values.
    if (isUnfrozen) {
      var freezeCheck = isStandingsSheetReadyToFreeze_();
      if (!freezeCheck.ready) {
        throw new Error("Refusing to freeze " + lastWeekSheet.getName() + ": " + freezeCheck.reason);
      }
    }

    var thisWeekSheet = lastWeekSheet.copyTo(standingsSpreadsheet);
    thisWeekSheet.setName(thisWeekSheetName);
    // Clear copied previous-week rows (and any legacy IMPORTRANGE formula) while
    // keeping conditional formatting rules, header styling, and column widths.
    var copyRows = thisWeekSheet.getMaxRows() - standingsFirstRow + 1;
    var copyCols = thisWeekSheet.getMaxColumns();
    if (copyRows > 0 && copyCols > 0) {
      thisWeekSheet.getRange(standingsFirstRow, 1, copyRows, copyCols).clearContent();
    }
    normalizeWeeklyStandingsNumberFormats_(thisWeekSheet);
    CacheService.getScriptCache().removeAll([
      LAST_WEEK_STANDINGS_URL_CACHE_KEY,
      LAST_WEEK_STANDINGS_TABLE_CACHE_KEY,
      SEASON_STATS_CACHE_KEY
    ]);

    if (isUnfrozen) {
      // Freeze last week's data and bake its conditional-format colors into static formatting.
      var lastWeekData = lastWeekSheet.getDataRange();
      var backgroundColors = lastWeekData.getBackgrounds();
      var fontColorObjects = lastWeekData.getFontColorObjects();
      var fontWeights = lastWeekData.getFontWeights();

      lastWeekData.setValues(lastWeekData.getValues());

      lastWeekData.clearFormat();
      lastWeekSheet.clearConditionalFormatRules();
      lastWeekData.setBackgrounds(backgroundColors);
      lastWeekData.setFontColorObjects(fontColorObjects);
      lastWeekData.setFontWeights(fontWeights);
      normalizeWeeklyStandingsNumberFormats_(lastWeekSheet);
    }

    var clearRows = masterStandingsSheet.getLastRow() - standingsFirstRow;
    var clearCols = masterStandingsSheet.getLastColumn() - (standingsColumns - 1);
    if (clearRows > 0 && clearCols > 0) {
      masterStandingsSheet.getRange(standingsFirstRow + 1, standingsColumns, clearRows, clearCols).clearContent();
    }
  }

  var masterGameSheet = masterSpreadsheet.getSheetByName("Game Results");
  masterGameSheet.getRange("B3:7").clearContent();

  var masterApiSheet = masterSpreadsheet.getSheetByName("ESPN API");
  masterApiSheet.clearContents();

  var standingsApiSheet = standingsSpreadsheet.getSheetByName("ESPN API");
  if (standingsApiSheet) {
    standingsApiSheet.clearContents();
  }

  var masterBettingSheet = masterSpreadsheet.getSheetByName("Betting Results");
  masterBettingSheet.getRange("B1").setValue(ctx.scoreMultiplier);
}
