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

    // Guard against freezing a still-loading or errored IMPORTRANGE into static values.
    if (lastWeekSheet.getRange(standingsFirstRow, 1).getFormula() !== "") {
      var freezeCheck = isStandingsSheetReadyToFreeze_();
      if (!freezeCheck.ready) {
        throw new Error("Refusing to freeze " + lastWeekSheet.getName() + ": " + freezeCheck.reason);
      }
    }

    var thisWeekSheet = lastWeekSheet.copyTo(standingsSpreadsheet);
    thisWeekSheet.setName(thisWeekSheetName);
    normalizeWeeklyStandingsNumberFormats_(thisWeekSheet);
    CacheService.getScriptCache().removeAll([
      LAST_WEEK_STANDINGS_URL_CACHE_KEY,
      LAST_WEEK_STANDINGS_TABLE_CACHE_KEY,
      SEASON_STATS_CACHE_KEY
    ]);

    if (lastWeekSheet.getRange(standingsFirstRow, 1).getFormula() !== "") {
      // var lastWeekStandings = masterStandingsSheet.getRange(standingsFirstRow, 1, masterStandingsSheet.getLastRow()-(standingsFirstRow-1), standingsColumns).getValues();
      // lastWeekSheet.getRange(standingsFirstRow, 1, lastWeekStandings.length, standingsColumns).setValues(lastWeekStandings);
      // Freeze last week's data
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

  var masterBettingSheet = masterSpreadsheet.getSheetByName("Betting Results");
  masterBettingSheet.getRange("B1").setValue(ctx.scoreMultiplier);
}
