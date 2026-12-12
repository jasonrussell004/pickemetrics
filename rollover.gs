// ----------------------------------------------------------------------
// AUTOMATED WEEKLY ROLLOVER
//
// Run setupRolloverTrigger() once to schedule checkWeeklyRollover() every
// 30 minutes (or configure a time-driven trigger manually).
//
// On every tick, checkWeeklyRollover() performs a cheap ~1-2 second
// pre-flight check before touching any Sheet, Form, or Slides file:
//   1. AUTO_ADVANCE must be TRUE in the Config tab.
//   2. Every game in the active week must be officially Final on ESPN.
//   3. Current time must be at or after Tuesday 9:00 AM ET (configurable
//      via ROLLOVER_EARLIEST_HOUR_ET) following the active week's games.
//   4. The active week's final scores/standings must already be finalized
//      and Season Standings IMPORTRANGE must be loaded (not "Loading..."
//      or #REF!) so updateMasterSheet() never freezes stale/broken data.
//   5. Next week must have complete odds on ESPN (away & home moneyline
//      for every game, plus a numeric over/under on the tiebreaker game).
//
// Only when ALL checks pass does it advance WEEK/SEASON_TYPE in Config,
// run the weekly rollover pipeline, notify subscribers once, and email
// the script owner a short summary.
// ----------------------------------------------------------------------

var ROLLOVER_TIMEZONE = "America/New_York";

// Idempotently installs a 30-minute time-driven trigger for
// checkWeeklyRollover(). Safe to run more than once.
function setupRolloverTrigger() {
  var handler = "checkWeeklyRollover";
  var existing = ScriptApp.getProjectTriggers().filter(function(trigger) {
    return trigger.getHandlerFunction() === handler;
  });

  if (existing.length > 0) {
    Logger.log("Trigger for " + handler + " already exists (" + existing.length + " found).");
    return;
  }

  ScriptApp.newTrigger(handler)
    .timeBased()
    .everyMinutes(30)
    .create();

  Logger.log("Created 30-minute time-driven trigger for " + handler + ".");
}

// Helper to update LAST_STATUS only when the message actually changed,
// avoiding unnecessary spreadsheet writes on idle ticks.
function updateRolloverStatus_(config, message) {
  if (config.LAST_STATUS !== message) {
    setConfigValues_({ LAST_STATUS: message });
  }
}

// Computes the Tuesday calendar date (YYYY-MM-DD in ET) immediately
// following a week whose first game starts on earliestGameDate.
// Works across every NFL kickoff pattern (Thu TNF, Fri Brazil, Wed
// Christmas, Sat/Sun playoffs, and Mon/Tue postponed games).
function getRolloverTuesdayDateStr_(earliestGameDate) {
  var earliestDateStr = Utilities.formatDate(earliestGameDate, ROLLOVER_TIMEZONE, "yyyy-MM-dd");
  var isoWeekday = Number(Utilities.formatDate(earliestGameDate, ROLLOVER_TIMEZONE, "u")); // Mon=1 .. Sun=7
  var daysToTuesday = (2 - isoWeekday + 7) % 7; // Tue=2

  var parts = earliestDateStr.split("-").map(Number);
  var tuesdayUtc = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + daysToTuesday));
  return Utilities.formatDate(tuesdayUtc, "UTC", "yyyy-MM-dd");
}

// Returns { ready, tuesdayDateStr, nowDateStr, nowHourEt } indicating
// whether now is at or after Tuesday at earliestHourEt (default 9:00 AM ET).
function getRolloverWindowStatus_(earliestGameDate, earliestHourEt, nowDate) {
  var now = nowDate || new Date();
  var hourThreshold = typeof earliestHourEt === "number" && !isNaN(earliestHourEt) ? earliestHourEt : 9;
  var tuesdayDateStr = getRolloverTuesdayDateStr_(earliestGameDate);
  var nowDateStr = Utilities.formatDate(now, ROLLOVER_TIMEZONE, "yyyy-MM-dd");
  var nowHourEt = Number(Utilities.formatDate(now, ROLLOVER_TIMEZONE, "H"));

  var ready =
    nowDateStr > tuesdayDateStr ||
    (nowDateStr === tuesdayDateStr && nowHourEt >= hourThreshold);

  return {
    ready: ready,
    tuesdayDateStr: tuesdayDateStr,
    nowDateStr: nowDateStr,
    nowHourEt: nowHourEt
  };
}

// True once it is at least Wednesday 12:00 PM ET (the day after the
// rollover Tuesday) so missing odds trigger a one-time owner alert.
function isPastStuckOddsAlertTime_(tuesdayDateStr, nowDate) {
  var now = nowDate || new Date();
  var parts = tuesdayDateStr.split("-").map(Number);
  var wednesdayUtc = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + 1));
  var wednesdayDateStr = Utilities.formatDate(wednesdayUtc, "UTC", "yyyy-MM-dd");

  var nowDateStr = Utilities.formatDate(now, ROLLOVER_TIMEZONE, "yyyy-MM-dd");
  var nowHourEt = Number(Utilities.formatDate(now, ROLLOVER_TIMEZONE, "H"));

  return (
    nowDateStr > wednesdayDateStr ||
    (nowDateStr === wednesdayDateStr && nowHourEt >= 12)
  );
}

// Lightweight read-only check of the active week's scoreboard on ESPN.
function fetchWeekCompletionStatus_(year, seasonType, week) {
  var url = buildScheduleUrl_(year, seasonType, week);
  try {
    var response = UrlFetchApp.fetch(url, { method: "get", muteHttpExceptions: true });
    var code = response.getResponseCode();
    if (code !== 200) {
      Logger.log("Week completion check failed (HTTP " + code + ") for " + url);
      return { ok: false, allGamesFinal: false, numGames: 0, earliestGameDate: null };
    }

    var json = JSON.parse(response.getContentText());
    var events = json && Array.isArray(json.events) ? json.events : [];
    if (events.length === 0) {
      return { ok: false, allGamesFinal: false, numGames: 0, earliestGameDate: null };
    }

    var earliestMs = Infinity;
    var allFinal = true;
    events.forEach(function(game) {
      var gameDate = new Date(game.date);
      if (!isNaN(gameDate.getTime()) && gameDate.getTime() < earliestMs) {
        earliestMs = gameDate.getTime();
      }
      var statusType = game.status && game.status.type;
      var isPost = statusType && statusType.state === "post";
      var isCompleted = statusType && statusType.completed !== false;
      if (!isPost || !isCompleted) {
        allFinal = false;
      }
    });

    return {
      ok: true,
      allGamesFinal: allFinal,
      numGames: events.length,
      earliestGameDate: isFinite(earliestMs) ? new Date(earliestMs) : null
    };
  } catch (e) {
    Logger.log("Error checking week completion: " + e);
    return { ok: false, allGamesFinal: false, numGames: 0, earliestGameDate: null };
  }
}

// Verifies that the active weekly tab in STANDINGS_SHEET_ID has finished
// evaluating its IMPORTRANGE before updateMasterSheet() freezes it into
// static values. Returns { ready, reason }.
function isStandingsSheetReadyToFreeze_() {
  var standingsSpreadsheet = SpreadsheetApp.openById(STANDINGS_SHEET_ID);
  var sheets = standingsSpreadsheet.getSheets();
  if (sheets.length === 0) {
    return { ready: false, reason: "Season Standings spreadsheet has no tabs." };
  }

  var lastWeekSheet = sheets[sheets.length - 1];
  var headerCell = lastWeekSheet.getRange(3, 1);

  // Already frozen (no formula in A3) -> safe to copy/advance.
  if (headerCell.getFormula() === "") {
    return { ready: true, reason: "Already frozen." };
  }

  var sample = lastWeekSheet.getRange("A3:D4").getDisplayValues();
  var headerVal = String(sample[0][0] || "").trim();
  var firstPlayerName = String(sample[1][1] || "").trim();

  if (!headerVal || headerVal === "Loading..." || headerVal.charAt(0) === "#") {
    return {
      ready: false,
      reason: lastWeekSheet.getName() + "!A3 is not ready (" + (headerVal || "blank") + ")."
    };
  }

  if (!firstPlayerName || firstPlayerName === "Loading..." || firstPlayerName.charAt(0) === "#") {
    return {
      ready: false,
      reason: lastWeekSheet.getName() + "!B4 is not ready (" + (firstPlayerName || "blank") + ")."
    };
  }

  return { ready: true, reason: "Loaded." };
}

// Verifies that MASTER_SHEET_ID's Standings tab has no formula errors in
// active rows before marking the week finalized.
function isMasterStandingsClean_() {
  var masterSpreadsheet = SpreadsheetApp.openById(MASTER_SHEET_ID);
  var standingsSheet = masterSpreadsheet.getSheetByName("Standings");
  if (!standingsSheet) return false;

  var lastRow = standingsSheet.getLastRow();
  if (lastRow < 4) return false;

  var rows = standingsSheet.getRange(4, 1, lastRow - 3, 3).getDisplayValues();
  var sawPlayer = false;

  for (var i = 0; i < rows.length; i++) {
    var name = String(rows[i][1] || "").trim();
    if (!name) continue;

    if (name === "Loading..." || name.charAt(0) === "#") {
      return false;
    }

    var score = String(rows[i][2] || "").trim();
    if (!score || score === "Loading..." || score.charAt(0) === "#") {
      return false;
    }

    sawPlayer = true;
  }

  return sawPlayer;
}

// Sends an email to the script owner if OWNER_ALERTS is enabled.
// Never throws so an email failure can never abort rollover logic.
function notifyOwner_(subject, body) {
  try {
    var config = getConfig_();
    if (!config.OWNER_ALERTS) return;

    var ownerEmail = Session.getEffectiveUser().getEmail();
    if (!ownerEmail) {
      Logger.log("Skipping owner alert (no effective user email): " + subject);
      return;
    }

    MailApp.sendEmail(ownerEmail, subject, body);
  } catch (e) {
    Logger.log("Could not send owner alert (" + subject + "): " + e);
  }
}

// Time-driven entry point for automated weekly rollover.
function checkWeeklyRollover() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    Logger.log("checkWeeklyRollover: another script holds the lock; skipping this tick.");
    return;
  }

  try {
    var config = getConfig_(true);
    if (!config.AUTO_ADVANCE) {
      Logger.log("checkWeeklyRollover: AUTO_ADVANCE is false; exiting.");
      return;
    }

    var ctx = getWeekContext_();

    // 1. Check whether every game in the current week is officially Final.
    var completion = fetchWeekCompletionStatus_(ctx.year, ctx.seasonType, ctx.week);
    if (!completion.ok) {
      Logger.log("checkWeeklyRollover: could not read current week completion status for " + ctx.weekName + ".");
      return;
    }
    if (!completion.allGamesFinal) {
      Logger.log("checkWeeklyRollover: " + ctx.weekName + " still has games in progress or not started.");
      return;
    }
    if (!completion.earliestGameDate) {
      Logger.log("checkWeeklyRollover: could not determine earliest kickoff date for " + ctx.weekName + ".");
      return;
    }

    // 2. Enforce the "no sooner than Tuesday 9:00 AM ET" rollover window.
    var windowStatus = getRolloverWindowStatus_(
      completion.earliestGameDate,
      config.ROLLOVER_EARLIEST_HOUR_ET
    );
    if (!windowStatus.ready) {
      var waitMsg = ctx.weekName + " final; waiting until " +
        windowStatus.tuesdayDateStr + " at " + config.ROLLOVER_EARLIEST_HOUR_ET + ":00 ET.";
      Logger.log("checkWeeklyRollover: " + waitMsg);
      updateRolloverStatus_(config, waitMsg);
      return;
    }

    // 3. Ensure final scores & standings for the finished week have been
    //    written and flushed BEFORE freezing last week's tab.
    if (config.LAST_FINALIZED_WEEK !== ctx.weekKey) {
      Logger.log("checkWeeklyRollover: finalizing " + ctx.weekName + " scores/standings before rollover.");
      var liveStatus = getLiveEspnData();
      if (!liveStatus.ok || !liveStatus.allGamesFinal) {
        Logger.log("checkWeeklyRollover: live ESPN data did not confirm all games final; will retry next tick.");
        return;
      }
      SpreadsheetApp.flush();
      pendingScoreAndMaxRank();
      SpreadsheetApp.flush();
      seasonStandings();
      SpreadsheetApp.flush();

      if (isMasterStandingsClean_()) {
        setConfigValues_({
          LAST_FINALIZED_WEEK: ctx.weekKey,
          LAST_STATUS: ctx.weekName + " finalized; will roll over on next tick once IMPORTRANGE settles."
        });
      } else {
        Logger.log("checkWeeklyRollover: Master Standings still evaluating formulas; will retry next tick.");
      }
      // Return now so Season Standings IMPORTRANGE has time to propagate
      // before the next tick freezes it (also keeps execution well under 6 min).
      return;
    }

    // 4. Verify Season Standings' IMPORTRANGE tab is loaded and error-free.
    var freezeCheck = isStandingsSheetReadyToFreeze_();
    if (!freezeCheck.ready) {
      var freezeWaitMsg = "Waiting for Season Standings to finish loading before rollover: " + freezeCheck.reason;
      Logger.log("checkWeeklyRollover: " + freezeWaitMsg);
      updateRolloverStatus_(config, freezeWaitMsg);
      return;
    }

    // 5. Determine next week (handles Week 18 -> Playoffs, skips Pro Bowl, stops after Super Bowl).
    var nextWeek = getNextWeek_(ctx.year, ctx.seasonType, ctx.week);
    if (!nextWeek) {
      var doneMsg = "Season complete after " + ctx.weekName + ". AUTO_ADVANCE disabled.";
      Logger.log("checkWeeklyRollover: " + doneMsg);
      setConfigValues_({
        AUTO_ADVANCE: false,
        LAST_STATUS: doneMsg
      });
      notifyOwner_(
        "Pickemetrics: Season complete (" + ctx.weekName + ")",
        doneMsg + "\n\nUpdate YEAR / SEASON_TYPE / WEEK in the Config tab when you are ready for next season."
      );
      return;
    }

    var nextWeekName = getWeekName_(nextWeek.seasonType, nextWeek.week);
    var nextWeekKey = makeWeekKey_(nextWeek.year, nextWeek.seasonType, nextWeek.week);

    // 6. Lightweight pre-flight check of next week's schedule & odds.
    var scheduleResult = getEspnScheduleWithMeta_(nextWeek.year, nextWeek.seasonType, nextWeek.week);
    if (!scheduleResult.ok) {
      var fetchErrMsg = "Waiting to roll over to " + nextWeekName + ": " + scheduleResult.error;
      Logger.log("checkWeeklyRollover: " + fetchErrMsg);
      updateRolloverStatus_(config, fetchErrMsg);
      return;
    }

    if (!scheduleResult.allOddsFound) {
      var missingText = scheduleResult.missingOdds.join("; ");
      var oddsWaitMsg = "Waiting for " + nextWeekName + " odds (" +
        scheduleResult.missingOdds.length + " missing): " + missingText;
      Logger.log("checkWeeklyRollover: " + oddsWaitMsg);
      updateRolloverStatus_(config, oddsWaitMsg);

      // Alert owner once if odds are still missing past Wednesday noon ET.
      if (isPastStuckOddsAlertTime_(windowStatus.tuesdayDateStr) &&
          config.LAST_STUCK_ALERT_WEEK !== nextWeekKey) {
        setConfigValues_({ LAST_STUCK_ALERT_WEEK: nextWeekKey });
        notifyOwner_(
          "Pickemetrics: Waiting on " + nextWeekName + " odds",
          "Auto-rollover to " + nextWeekName + " is still waiting because the following odds are missing on ESPN:\n\n- " +
          scheduleResult.missingOdds.join("\n- ") +
          "\n\nAuto-rollover will keep checking and run automatically once all odds appear, " +
          "or you can update the Config tab and run main() manually to override."
        );
      }
      return;
    }

    // 7. All prerequisites met! Commit the new week and run the rollover pipeline.
    Logger.log("checkWeeklyRollover: all checks passed! Rolling over from " + ctx.weekName + " to " + nextWeekName + ".");

    setConfigValues_({
      YEAR: nextWeek.year,
      SEASON_TYPE: nextWeek.seasonType,
      WEEK: nextWeek.week,
      LAST_FINALIZED_WEEK: "",
      LAST_STATUS: "Rolling over to " + nextWeekName + "..."
    });

    updateMasterSheet();
    syncDiscussionTabs();
    var formSummary = generateForm(scheduleResult.schedule);

    // Populate ESPN API immediately for the new week so sheets aren't blank
    // until the next automatedScripts() tick.
    getLiveEspnData();
    SpreadsheetApp.flush();

    var freshConfig = getConfig_(true);
    var emailedCount = 0;
    if (freshConfig.NOTIFY_SUBSCRIBERS && freshConfig.LAST_NOTIFIED_WEEK !== nextWeekKey) {
      emailedCount = sendWeeklyPickReminder();
      setConfigValues_({ LAST_NOTIFIED_WEEK: nextWeekKey });
    }

    var rolloverTimestamp = Utilities.formatDate(new Date(), ROLLOVER_TIMEZONE, "MM/dd/yyyy h:mm:ss a z");
    var successMsg = "Rolled over to " + nextWeekName + " (" + scheduleResult.numGames + " games, " +
      emailedCount + " subscribers notified).";

    setConfigValues_({
      LAST_ROLLOVER_AT: rolloverTimestamp,
      LAST_STATUS: successMsg
    });

    Logger.log("checkWeeklyRollover: " + successMsg);

    var ownerBody =
      "Automated rollover to " + nextWeekName + " completed at " + rolloverTimestamp + ".\n\n" +
      "- Games scheduled: " + scheduleResult.numGames + "\n" +
      "- Subscribers notified: " + emailedCount + "\n" +
      "- Form URL: " + FormApp.openById(MASTER_FORM_ID).getPublishedUrl() + "\n" +
      "- Weekly Standings: " + SpreadsheetApp.openById(MASTER_SHEET_ID).getUrl() + "\n";

    if (formSummary && formSummary.staleQbWarnings && formSummary.staleQbWarnings.length > 0) {
      ownerBody += "\nHeads up — STARTING_QB_MAP differed from ESPN's live depth chart (live QB was used):\n- " +
        formSummary.staleQbWarnings.join("\n- ") + "\n";
    }

    notifyOwner_("Pickemetrics: Rolled over to " + nextWeekName, ownerBody);
  } catch (err) {
    var errMsg = "ERROR during rollover: " + (err && err.message ? err.message : err);
    Logger.log(errMsg + (err && err.stack ? "\n" + err.stack : ""));
    try {
      setConfigValues_({ LAST_STATUS: errMsg });
    } catch (e) { /* ignore secondary failure */ }
    notifyOwner_(
      "Pickemetrics: Weekly rollover error",
      errMsg + (err && err.stack ? "\n\nStack trace:\n" + err.stack : "")
    );
    throw err;
  } finally {
    lock.releaseLock();
  }
}
