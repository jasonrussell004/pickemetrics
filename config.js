// ----------------------------------------------------------------------
// CONFIG TAB MANAGEMENT
//
// Mutable runtime configuration lives in a "Config" tab placed at the
// rightmost position of MASTER_SHEET_ID ("Weekly Standings").
//
// Why MASTER_SHEET_ID (and NOT STANDINGS_SHEET_ID or DISCUSSION_SHEET_ID):
//   - Every formula in MASTER_SHEET_ID references tabs by name, and the
//     only positional call (moveActiveSheet(3) for "Form Responses") sits
//     to the left of the trailing Config tab.
//   - STANDINGS_SHEET_ID uses =CEILING((SHEETS()-2)/2) in Season Standings!E1
//     and treats every non-excluded tab as a week; DISCUSSION_SHEET_ID
//     mirrors those weekly tabs. Adding a tab there would break both.
//
// Run setupConfigSheet() once from the editor (or let any script create it
// automatically on first run). Re-running is safe: existing values are
// preserved and only missing keys are appended.
// ----------------------------------------------------------------------

var CONFIG_SHEET_NAME = "Config";

// Per-execution in-memory cache so multiple helpers reading config in a
// single run only hit the spreadsheet once. Cleared whenever config is
// written via setConfigValues_().
var CONFIG_CACHE_ = null;

// Schema in display order: [key, defaultValue, type, notes]
function getConfigSchema_() {
  var defaultWeekKey = makeWeekKey_(DEFAULT_YEAR, DEFAULT_SEASON_TYPE, DEFAULT_WEEK);

  return [
    ["YEAR", DEFAULT_YEAR, "number", "NFL season year (e.g. 2026)."],
    ["SEASON_TYPE", DEFAULT_SEASON_TYPE, "number", "1 = Preseason, 2 = Regular Season, 3 = Postseason."],
    ["WEEK", DEFAULT_WEEK, "number", "Active NFL week number."],
    ["AUTOMATE", true, "boolean", "Master switch for automatedScripts() (live scores, pending ranks, season standings)."],
    ["AUTO_ADVANCE", true, "boolean", "Automatically roll over to next week after the week ends, Tue 9 AM ET+, and all odds are posted."],
    ["LOCK_FORM", true, "boolean", "Automatically close the form once the first game of the active week kicks off."],
    ["NOTIFY_SUBSCRIBERS", true, "boolean", "Send weekly pick reminder email after rollover (guarded by LAST_NOTIFIED_WEEK so each week sends once)."],
    ["OWNER_ALERTS", true, "boolean", "Email the script owner on rollover completion, errors, or missing odds past Wednesday noon ET."],
    ["UNKNOWN_PLAYER_ALERT_EMAIL", "jason.xbox42@gmail.com", "string", "Email address alerted once whenever an unrecognized player name appears in the active week (leave blank to disable)."],
    ["ROLLOVER_EARLIEST_HOUR_ET", 9, "number", "Earliest hour (0-23, America/New_York) on the Tuesday after a week ends before auto-rollover may run."],
    ["LAST_FINALIZED_WEEK", "", "string", "Auto-managed. Week key (YEAR-SEASON_TYPE-WEEK) whose final scores were flushed after all games went Final."],
    ["LAST_NOTIFIED_WEEK", defaultWeekKey, "string", "Auto-managed. Week key whose subscriber reminder email was sent. Clear this cell to allow re-sending."],
    ["LAST_STUCK_ALERT_WEEK", "", "string", "Auto-managed. Next-week key for which a Wednesday missing-odds alert was already emailed."],
    ["ALERTED_UNKNOWN_PLAYERS", "", "string", "Auto-managed. Comma-separated unrecognized player names already alerted (clear a name to re-alert)."],
    ["LAST_ROLLOVER_AT", "", "string", "Auto-managed. Timestamp (ET) of the most recent automated rollover."],
    ["LAST_STATUS", "", "string", "Auto-managed. Status message from the most recent rollover check."]
  ];
}

function makeWeekKey_(year, seasonType, week) {
  return year + "-" + seasonType + "-" + week;
}

function getWeekName_(seasonType, week) {
  var weekName = "Week " + week;
  if (seasonType === 1) {
    return "Preseason " + weekName;
  }
  if (seasonType === 3) {
    return "Postseason " + weekName;
  }
  return weekName;
}

function getScoreMultiplier_(seasonType, week) {
  var multiplier = 1;
  if (seasonType === 3) {
    multiplier += week;
  }
  return multiplier;
}

function buildScheduleUrl_(year, seasonType, week) {
  return "https://site.web.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?limit=1000" +
    "&dates=" + year +
    "&seasontype=" + seasonType +
    "&week=" + week;
}

// Computes the next NFL week in sequence, handling season boundaries and
// skipping ESPN's Postseason Week 4 (Pro Bowl) to Week 5 (Super Bowl).
// Returns null when the season is complete (after the Super Bowl).
function getNextWeek_(year, seasonType, week) {
  if (seasonType === 1) {
    // ESPN preseason: week 1 = Hall of Fame, weeks 2-4 = Preseason Weeks 1-3
    if (week < 4) {
      return { year: year, seasonType: 1, week: week + 1 };
    }
    return { year: year, seasonType: 2, week: 1 };
  }

  if (seasonType === 2) {
    if (week < 18) {
      return { year: year, seasonType: 2, week: week + 1 };
    }
    return { year: year, seasonType: 3, week: 1 };
  }

  if (seasonType === 3) {
    if (week === 1) return { year: year, seasonType: 3, week: 2 }; // Wild Card -> Divisional
    if (week === 2) return { year: year, seasonType: 3, week: 3 }; // Divisional -> Conference Championships
    if (week === 3) return { year: year, seasonType: 3, week: 5 }; // Skip Pro Bowl (week 4) -> Super Bowl (week 5)
    return null; // Super Bowl (week 5) finished -> season complete
  }

  return null;
}

function parseConfigBoolean_(value, fallback) {
  if (typeof value === "boolean") return value;
  if (value === "" || value === null || value === undefined) return fallback;
  var normalized = String(value).trim().toLowerCase();
  if (normalized === "true" || normalized === "yes" || normalized === "1") return true;
  if (normalized === "false" || normalized === "no" || normalized === "0") return false;
  return fallback;
}

function parseConfigNumber_(value, fallback) {
  if (typeof value === "number" && !isNaN(value)) return value;
  if (value === "" || value === null || value === undefined) return fallback;
  var parsed = Number(String(value).trim());
  return isNaN(parsed) ? fallback : parsed;
}

function parseConfigString_(rawValue, displayValue) {
  if (displayValue !== undefined && displayValue !== null) {
    return String(displayValue).trim();
  }
  if (rawValue === null || rawValue === undefined) return "";
  return String(rawValue).trim();
}

function getConfigTypeMap_() {
  var types = {};
  getConfigSchema_().forEach(function(entry) {
    types[entry[0]] = entry[2];
  });
  return types;
}

function invalidateConfigCache_() {
  CONFIG_CACHE_ = null;
}

// Creates the "Config" tab at the rightmost position of MASTER_SHEET_ID if
// it does not exist, or appends any missing schema keys without overwriting
// existing values. Safe to run manually from the Apps Script editor.
function setupConfigSheet() {
  var ss = SpreadsheetApp.openById(MASTER_SHEET_ID);
  var sheet = ensureConfigSheet_(ss);
  invalidateConfigCache_();
  Logger.log("Config sheet ready: " + ss.getUrl() + "#gid=" + sheet.getSheetId());
  return sheet;
}

function ensureConfigSheet_(masterSpreadsheet) {
  var ss = masterSpreadsheet || SpreadsheetApp.openById(MASTER_SHEET_ID);
  var schema = getConfigSchema_();
  var sheet = ss.getSheetByName(CONFIG_SHEET_NAME);
  var created = false;

  if (!sheet) {
    // Insert at the very end (rightmost tab) so existing tab indices 1..N never shift.
    sheet = ss.insertSheet(CONFIG_SHEET_NAME, ss.getSheets().length);
    created = true;
  }

  if (created || sheet.getLastRow() === 0 || String(sheet.getRange("A1").getValue()).trim() === "") {
    var rows = [["Key", "Value", "Notes"]];
    schema.forEach(function(entry) {
      rows.push([entry[0], entry[1], entry[3]]);
    });

    // Format string value cells as Plain Text BEFORE writing so week keys like
    // "2026-2-14" are never auto-parsed by Google Sheets as Date values.
    schema.forEach(function(entry, idx) {
      if (entry[2] === "string") {
        sheet.getRange(idx + 2, 2).setNumberFormat("@");
      }
    });

    sheet.getRange(1, 1, rows.length, 3).setValues(rows);
    sheet.getRange(1, 1, 1, 3)
      .setFontWeight("bold")
      .setBackground("#f3f3f3");
    sheet.setFrozenRows(1);

    // Put dropdown validation on boolean rows for easy editing in Sheets.
    var boolRule = SpreadsheetApp.newDataValidation()
      .requireValueInList(["TRUE", "FALSE"], true)
      .setAllowInvalid(false)
      .build();
    schema.forEach(function(entry, idx) {
      if (entry[2] === "boolean") {
        sheet.getRange(idx + 2, 2).setDataValidation(boolRule);
      }
    });

    sheet.setColumnWidth(1, 230);
    sheet.setColumnWidth(2, 220);
    sheet.setColumnWidth(3, 560);
    return sheet;
  }

  // Sheet already exists: append any newly added schema keys without touching existing values.
  var lastRow = sheet.getLastRow();
  var existingKeys = {};
  if (lastRow >= 2) {
    sheet.getRange(2, 1, lastRow - 1, 1).getValues().forEach(function(row) {
      var key = String(row[0] || "").trim();
      if (key) existingKeys[key] = true;
    });
  }

  var missingRows = [];
  var missingTypes = [];
  schema.forEach(function(entry) {
    if (!existingKeys[entry[0]]) {
      missingRows.push([entry[0], entry[1], entry[3]]);
      missingTypes.push(entry[2]);
    }
  });

  if (missingRows.length > 0) {
    var startRow = lastRow + 1;
    missingTypes.forEach(function(type, idx) {
      if (type === "string") {
        sheet.getRange(startRow + idx, 2).setNumberFormat("@");
      }
    });

    sheet.getRange(startRow, 1, missingRows.length, 3).setValues(missingRows);

    var boolRule = SpreadsheetApp.newDataValidation()
      .requireValueInList(["TRUE", "FALSE"], true)
      .setAllowInvalid(false)
      .build();
    missingTypes.forEach(function(type, idx) {
      if (type === "boolean") {
        sheet.getRange(startRow + idx, 2).setDataValidation(boolRule);
      }
    });
  }

  return sheet;
}

// Reads and parses all configuration values from the Config tab.
function getConfig_(forceRefresh) {
  if (CONFIG_CACHE_ && !forceRefresh) {
    return CONFIG_CACHE_;
  }

  var ss = SpreadsheetApp.openById(MASTER_SHEET_ID);
  var sheet = ensureConfigSheet_(ss);
  var schema = getConfigSchema_();

  var rawByKey = {};
  var displayByKey = {};
  var lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    var range = sheet.getRange(2, 1, lastRow - 1, 2);
    var values = range.getValues();
    var displayValues = range.getDisplayValues();
    values.forEach(function(row, idx) {
      var key = String(row[0] || "").trim();
      if (key) {
        rawByKey[key] = row[1];
        displayByKey[key] = displayValues[idx][1];
      }
    });
  }

  var config = {};
  schema.forEach(function(entry) {
    var key = entry[0];
    var defaultVal = entry[1];
    var type = entry[2];
    var hasKey = key in rawByKey;
    var raw = hasKey ? rawByKey[key] : defaultVal;

    if (type === "boolean") {
      config[key] = parseConfigBoolean_(raw, defaultVal);
    } else if (type === "number") {
      config[key] = parseConfigNumber_(raw, defaultVal);
    } else {
      // Use getDisplayValues() for string keys so legacy cells previously
      // auto-parsed by Sheets as Date objects (e.g. "2026-2-14" -> Feb 14, 2026)
      // still read back cleanly as "2026-2-14".
      config[key] = parseConfigString_(raw, hasKey ? displayByKey[key] : undefined);
    }
  });

  CONFIG_CACHE_ = config;
  return config;
}

// Updates one or more keys in the Config tab in place and clears the cache.
function setConfigValues_(updates) {
  if (!updates || Object.keys(updates).length === 0) return;

  var ss = SpreadsheetApp.openById(MASTER_SHEET_ID);
  var sheet = ensureConfigSheet_(ss);
  var lastRow = sheet.getLastRow();
  var typeByKey = getConfigTypeMap_();

  var rowByKey = {};
  if (lastRow >= 2) {
    var keys = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    keys.forEach(function(row, idx) {
      var key = String(row[0] || "").trim();
      if (key) rowByKey[key] = idx + 2;
    });
  }

  Object.keys(updates).forEach(function(key) {
    var value = updates[key];
    var isStringKey = typeByKey[key] === "string" || typeof value === "string";
    var targetCell;

    if (key in rowByKey) {
      targetCell = sheet.getRange(rowByKey[key], 2);
    } else {
      var newRow = sheet.getLastRow() + 1;
      sheet.getRange(newRow, 1).setValue(key);
      targetCell = sheet.getRange(newRow, 2);
      rowByKey[key] = newRow;
    }

    if (isStringKey) {
      // Force Plain Text format BEFORE setting the value so strings like
      // "2026-2-14" are never coerced into Date serial numbers by Sheets.
      targetCell.setNumberFormat("@");
    }
    targetCell.setValue(value);
  });

  invalidateConfigCache_();
}

// Returns derived metadata for the active week (or an explicit override).
function getWeekContext_(yearOverride, seasonTypeOverride, weekOverride) {
  var config = getConfig_();
  var year = yearOverride !== undefined ? yearOverride : config.YEAR;
  var seasonType = seasonTypeOverride !== undefined ? seasonTypeOverride : config.SEASON_TYPE;
  var week = weekOverride !== undefined ? weekOverride : config.WEEK;

  return {
    year: year,
    seasonType: seasonType,
    week: week,
    weekKey: makeWeekKey_(year, seasonType, week),
    weekName: getWeekName_(seasonType, week),
    scoreMultiplier: getScoreMultiplier_(seasonType, week),
    scheduleUrl: buildScheduleUrl_(year, seasonType, week)
  };
}
