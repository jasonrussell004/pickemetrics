// 1. CONFIGURATION: THE ALIAS MAP (shared with stats.js)
// Format: "Variation Name": "Official Master Name"
var PLAYER_NAME_MAP = {
  "Uncle Paul": "Paul",
  "Gui Alves": "Gui",
  "Daniel H": "Daniel",
  "Gram": "Barb"
};

function isRealPlayerName_(rawName) {
  return (
    typeof rawName === "string" &&
    rawName.trim() !== "" &&
    rawName.trim().charAt(0) !== "#"
  );
}

function normalizePlayerName_(rawName) {
  var cleanName = String(rawName || "").trim();
  return PLAYER_NAME_MAP[cleanName] || cleanName;
}

// Simple Levenshtein edit distance to suggest likely typos in unknown-player alerts.
function editDistance_(a, b) {
  var s = String(a || "").toLowerCase();
  var t = String(b || "").toLowerCase();
  var dp = [];
  for (var j = 0; j <= t.length; j++) dp[j] = j;
  for (var i = 1; i <= s.length; i++) {
    var prev = dp[0];
    dp[0] = i;
    for (var k = 1; k <= t.length; k++) {
      var temp = dp[k];
      var cost = s.charAt(i - 1) === t.charAt(k - 1) ? 0 : 1;
      dp[k] = Math.min(dp[k] + 1, dp[k - 1] + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[t.length];
}

function findClosestKnownPlayers_(candidate, knownNames) {
  var cLow = String(candidate || "").toLowerCase();
  var matches = [];

  knownNames.forEach(function(known) {
    var kLow = known.toLowerCase();
    var dist = editDistance_(cLow, kLow);
    var prefixOrSub = cLow.indexOf(kLow) !== -1 || kLow.indexOf(cLow) !== -1;
    if (prefixOrSub || dist <= Math.max(2, Math.floor(Math.min(cLow.length, kLow.length) / 2))) {
      matches.push({ name: known, dist: prefixOrSub ? 0 : dist });
    }
  });

  matches.sort(function(a, b) { return a.dist - b.dist || a.name.localeCompare(b.name); });
  return matches.slice(0, 3).map(function(m) { return m.name; });
}

// Emails UNKNOWN_PLAYER_ALERT_EMAIL (default jason.xbox42@gmail.com) once per
// unrecognized player name that appears in the latest weekly tab.
function alertOnUnknownPlayers_(unknownEntries, knownNamesSet, standingsUrl) {
  if (!unknownEntries || unknownEntries.length === 0) return;

  try {
    var config = getConfig_();
    var recipient = config.UNKNOWN_PLAYER_ALERT_EMAIL;
    if (!recipient) return;

    var alertedList = config.ALERTED_UNKNOWN_PLAYERS
      ? config.ALERTED_UNKNOWN_PLAYERS.split(",").map(function(s) { return s.trim(); }).filter(Boolean)
      : [];
    var alertedLookup = {};
    alertedList.forEach(function(n) { alertedLookup[n.toLowerCase()] = true; });

    var fresh = unknownEntries.filter(function(entry) {
      return !alertedLookup[entry.masterName.toLowerCase()];
    });
    if (fresh.length === 0) return;

    var knownNames = Object.keys(knownNamesSet).sort();
    var lines = fresh.map(function(entry) {
      var suggestions = findClosestKnownPlayers_(entry.masterName, knownNames);
      var hint = suggestions.length > 0 ? " (possible match: " + suggestions.join(", ") + ")" : "";
      var rawNote = entry.rawName !== entry.masterName ? ' [raw: "' + entry.rawName + '"]' : "";
      return '- "' + entry.masterName + '"' + rawNote + " in " + entry.weekName + hint;
    });

    var subject = fresh.length === 1
      ? 'Pickemetrics: Unrecognized player "' + fresh[0].masterName + '"'
      : "Pickemetrics: " + fresh.length + " unrecognized players detected";

    var body =
      "The following player name(s) appeared in the active week and do not match any player from previous weeks or PLAYER_NAME_MAP:\n\n" +
      lines.join("\n") + "\n\n" +
      "If this is an alias or typo for an existing player, add a mapping to PLAYER_NAME_MAP in seasonStandings.js so their season stats stay combined.\n" +
      "If they are a genuinely new player, no action is needed — you will not be emailed about these name(s) again.\n\n" +
      "Season Standings: " + standingsUrl;

    MailApp.sendEmail(recipient, subject, body);
    Logger.log("Sent unknown-player alert to " + recipient + " for: " + fresh.map(function(e) { return e.masterName; }).join(", "));

    fresh.forEach(function(entry) {
      alertedList.push(entry.masterName);
      alertedLookup[entry.masterName.toLowerCase()] = true;
    });
    setConfigValues_({ ALERTED_UNKNOWN_PLAYERS: alertedList.join(", ") });
  } catch (e) {
    Logger.log("Could not send unknown-player alert: " + e);
  }
}

function seasonStandings() {
  var standingsSpreadsheet = SpreadsheetApp.openById(STANDINGS_SHEET_ID);

  // 2. SETUP STORAGE
  // { "Paul": { earned: 0, attempted: 0, weeksPlayed: 0 } }
  var playerData = {};
  var weeklySheets = standingsSpreadsheet.getSheets().filter(function(sheet) {
    return !["Season Standings", "ESPN API"].includes(sheet.getName());
  });
  var totalWeeks = 0;

  // Track players seen in earlier weeks so brand-new/misspelled names in the
  // latest week can trigger a one-time alert without manual list maintenance.
  var historicalKnownPlayers = { "Vegas Line": true };
  Object.keys(PLAYER_NAME_MAP).forEach(function(alias) {
    historicalKnownPlayers[PLAYER_NAME_MAP[alias]] = true;
  });
  var sawPriorWeekWithData = false;
  var unknownPlayersInLatestWeek = [];
  var seenUnknownInLatest = {};

  // 3. LOOP THROUGH ALL WEEKLY SHEETS
  weeklySheets.forEach(function(sheet, sheetIndex) {
    var sheetName = sheet.getName();
    var isLatestWeek = sheetIndex === weeklySheets.length - 1;

    var lastRow = sheet.getLastRow();
    if (lastRow > 1) {

      // Data format: Col B = Name, Col C = Score, Col D = that player's max/optimal
      // score for the week (can differ per player if their double game hasn't
      // happened yet), starting row 4
      var data = sheet.getRange("B4:D" + lastRow).getValues();
      var weekHasData = false;

      data.forEach(function(row) {
        var rawName = row[0];
        var score = parseFloat(row[1]) || 0;
        var playerMax = parseFloat(row[2]) || 0;

        // A cell can be non-empty but still not a real player: a formula that
        // hasn't resolved yet returns an error string like "#N/A" or "#REF!",
        // and getValues() reports that string as the cell's value. Treat those
        // as blank rather than as a player named "#N/A".
        if (isRealPlayerName_(rawName)) {
          weekHasData = true;

          // NORMALIZATION: Check the map. If not found, use the raw name.
          var masterName = normalizePlayerName_(rawName);

          if (!isLatestWeek) {
            historicalKnownPlayers[masterName] = true;
          } else if (sawPriorWeekWithData &&
                     !historicalKnownPlayers[masterName] &&
                     !seenUnknownInLatest[masterName.toLowerCase()]) {
            seenUnknownInLatest[masterName.toLowerCase()] = true;
            unknownPlayersInLatestWeek.push({
              rawName: rawName,
              masterName: masterName,
              weekName: sheetName
            });
          }

          if (!playerData[masterName]) {
            playerData[masterName] = { earned: 0, attempted: 0, weeksPlayed: 0 };
          }

          playerData[masterName].earned += score;
          playerData[masterName].attempted += playerMax;
          playerData[masterName].weeksPlayed += 1;
        }
      });

      // Only count this as an official "week" if someone actually played
      if (weekHasData) {
        totalWeeks += 1;
        if (!isLatestWeek) {
          sawPriorWeekWithData = true;
        }
      }
    }
  });

  // Minimum weeks needed to be eligible: at least half the season, rounded up
  var minWeeksRequired = Math.ceil(totalWeeks / 2);

  // 4. BUILD OUTPUT ARRAY WITH PERCENTAGES + ELIGIBILITY
  var allPlayers = [];
  for (var name in playerData) {
    var pd = playerData[name];
    var pct = pd.attempted > 0 ? (pd.earned / pd.attempted) : 0;
    var eligible = pd.weeksPlayed >= minWeeksRequired;

    allPlayers.push({
      name: name,
      earned: pd.earned,
      attempted: pd.attempted,
      weeksPlayed: pd.weeksPlayed,
      pct: pct,
      eligible: eligible
    });
  }

  // Split into eligible / ineligible groups
  var eligiblePlayers = allPlayers.filter(function(p) { return p.eligible; });
  var ineligiblePlayers = allPlayers.filter(function(p) { return !p.eligible; });

  // Sort eligible players by percentage descending
  eligiblePlayers.sort(function(a, b) {
    return b.pct - a.pct;
  });

  // Sort ineligible players by percentage descending too (just for consistency)
  ineligiblePlayers.sort(function(a, b) {
    return b.pct - a.pct;
  });

  // 5. APPLY RANKS WITH TIE LOGIC (eligible players only)
  var finalOutput = [];
  var currentRank = 1;

  for (var i = 0; i < eligiblePlayers.length; i++) {
    var p = eligiblePlayers[i];

    if (i > 0) {
      var prevPct = eligiblePlayers[i - 1].pct;
      if (p.pct < prevPct) {
        currentRank = i + 1;
      }
      // if equal, currentRank stays the same (tie)
    }

    finalOutput.push([
      currentRank,
      p.name,
      (p.pct * 100).toFixed(3) + "%",
      p.earned.toFixed(3),
      p.attempted.toFixed(3),
      p.weeksPlayed
    ]);
  }

  // Ineligible players go at the bottom, marked in the Placement column
  ineligiblePlayers.forEach(function(p) {
    finalOutput.push([
      "Ineligible",
      p.name,
      (p.pct * 100).toFixed(3) + "%",
      p.earned.toFixed(3),
      p.attempted.toFixed(3),
      p.weeksPlayed
    ]);
  });

  // Add Header
  finalOutput.unshift(["Placement", "Name", "Point %", "Points Earned", "Points Possible", "Weeks Played"]);

  // 6. WRITE TO 'SEASON STANDINGS' SHEET
  var seasonStandingsSheet = standingsSpreadsheet.getSheetByName("Season Standings");

  if (!seasonStandingsSheet) {
    seasonStandingsSheet = standingsSpreadsheet.insertSheet("Season Standings");
  }

  if (seasonStandingsSheet.getLastRow() > 2 && seasonStandingsSheet.getLastColumn() > 0) {
    seasonStandingsSheet.getRange(3, 1, seasonStandingsSheet.getLastRow() - 2, seasonStandingsSheet.getLastColumn()).clearContent();
  }
  var outputRange = seasonStandingsSheet.getRange(3, 1, finalOutput.length, finalOutput[0].length);
  outputRange.setValues(finalOutput);

  // 7. ALIGNMENT: Names (Col B) left-aligned, everything else right-aligned
  var numRows = finalOutput.length;
  var numCols = finalOutput[0].length;

  outputRange.setHorizontalAlignment("right"); // default everything to right

  // Column B is the 2nd column in the range (Name)
  seasonStandingsSheet.getRange(3, 2, numRows, 1).setHorizontalAlignment("left");

  // Weeks Played (last column) is always a whole number
  seasonStandingsSheet.getRange(3, numCols, numRows, 1).setNumberFormat("0");

  // Also mirror directly into Weekly Standings' "Season Standings" tab so the
  // two workbooks never have circular IMPORTRANGE formulas pointing at each other.
  var masterSpreadsheet = SpreadsheetApp.openById(MASTER_SHEET_ID);
  var masterSeasonSheet = masterSpreadsheet.getSheetByName("Season Standings");
  if (masterSeasonSheet) {
    if (masterSeasonSheet.getRange("A1").getFormula() !== "") {
      masterSeasonSheet.getRange("A1").clearContent();
    }
    masterSeasonSheet.getRange("A1").setValue("Minimum Weeks Played for Eligibility (50% of Total Weeks)");
    masterSeasonSheet.getRange("E1").setValue(minWeeksRequired);

    if (masterSeasonSheet.getLastRow() > 2 && masterSeasonSheet.getLastColumn() > 0) {
      masterSeasonSheet.getRange(3, 1, masterSeasonSheet.getLastRow() - 2, masterSeasonSheet.getLastColumn()).clearContent();
    }
    var masterOutRange = masterSeasonSheet.getRange(3, 1, numRows, numCols);
    masterOutRange.setValues(finalOutput);
    masterOutRange.setHorizontalAlignment("right");
    masterSeasonSheet.getRange(3, 2, numRows, 1).setHorizontalAlignment("left");
    masterSeasonSheet.getRange(3, numCols, numRows, 1).setNumberFormat("0");
  }

  try {
    CacheService.getScriptCache().remove(SEASON_STATS_CACHE_KEY);
  } catch (e) { /* ignore cache errors */ }

  // 8. ALERT ONCE ON ANY UNRECOGNIZED PLAYER NAME IN THE ACTIVE WEEK
  if (unknownPlayersInLatestWeek.length > 0) {
    alertOnUnknownPlayers_(
      unknownPlayersInLatestWeek,
      historicalKnownPlayers,
      standingsSpreadsheet.getUrl()
    );
  }
}