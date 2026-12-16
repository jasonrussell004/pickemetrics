// Default values used ONLY to seed the "Config" tab in MASTER_SHEET_ID the
// first time it is created. Once the Config tab exists, edit YEAR,
// SEASON_TYPE, WEEK, AUTOMATE, AUTO_ADVANCE, LOCK_FORM, and
// NOTIFY_SUBSCRIBERS there (or let checkWeeklyRollover() advance them).
DEFAULT_SEASON_TYPE = 2 // 1 = pre-season; 2 = regular season; 3 = post-season
DEFAULT_WEEK = 14
DEFAULT_YEAR = 2026

MASTER_SHEET_ID = "11M4rKFoVnsg9fXxB1hvHOHs4cX57ihmuv2DJM5TOUUE"
MASTER_FORM_ID = "1WrDhpwBtOeq7uf4AlDqV-W9EZRpxDLCrfurX11qiNns"

STANDINGS_SHEET_ID = "1kZVUh8ONbAIBvd3lGQkQP6j9kjXS8coqZZoecQwvl9s"

MAILING_SHEET_ID = "1aF6nF4oDeXnFbS-2GLMC-HT2pb-B_MkBjk8-pvAYdJE"
MAILING_WEB_APP_URL = "https://script.google.com/macros/s/AKfycbxnjRR6Qk3jQfxjCE-0QpksOPn66NYu9_dT8JOMXMG9zgM3BcXwyETHDyZCNZPVtTDX/exec"

DISCUSSION_SHEET_ID = "1cZAHZcU-gq9NG_Q5D3PHw-K1miTiLTiCMsYEwIIlw4k"

SITE_URL = "https://sites.google.com/view/pickemetrics/home"

// Manual weekly build/rebuild using the active week in the Config tab.
// Safe to run as a manual override even if some odds are missing (warnings
// are logged). Subscriber email is guarded by LAST_NOTIFIED_WEEK so re-runs
// never double-email unless you clear LAST_NOTIFIED_WEEK in Config.
function main() {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);

  try {
    var config = getConfig_(true);
    var ctx = getWeekContext_();

    updateMasterSheet();
    syncDiscussionTabs();
    var schedule = getEspnSchedule();
    generateForm(schedule);
    getLiveEspnData();
    SpreadsheetApp.flush();
    syncActiveWeekToStandings_();
    SpreadsheetApp.flush();

    if (config.NOTIFY_SUBSCRIBERS && config.LAST_NOTIFIED_WEEK !== ctx.weekKey) {
      sendWeeklyPickReminder();
      setConfigValues_({ LAST_NOTIFIED_WEEK: ctx.weekKey });
    }
  } finally {
    lock.releaseLock();
  }
}

function automatedScripts() {
  var lock = LockService.getScriptLock();
  // Skip this tick cleanly if main() or checkWeeklyRollover() is running.
  if (!lock.tryLock(0)) {
    Logger.log("automatedScripts: another script holds the lock; skipping this tick.");
    return;
  }

  try {
    var config = getConfig_(true);
    if (!config.AUTOMATE) {
      return;
    }

    var ctx = getWeekContext_();
    var liveStatus = getLiveEspnData();
    if (!liveStatus || !liveStatus.ok) {
      return;
    }

    // Ensure Game Results / Standings formulas finish recalculating with
    // the fresh ESPN API scores before pendingScoreAndMaxRank() reads them.
    SpreadsheetApp.flush();
    pendingScoreAndMaxRank();
    SpreadsheetApp.flush();
    syncActiveWeekToStandings_();
    SpreadsheetApp.flush();
    seasonStandings();
    SpreadsheetApp.flush();

    // Mark the week finalized once all games are officially Final and
    // Master Standings has no formula errors, so rollover can safely freeze it.
    if (liveStatus.allGamesFinal &&
        config.LAST_FINALIZED_WEEK !== ctx.weekKey &&
        isMasterStandingsClean_()) {
      setConfigValues_({ LAST_FINALIZED_WEEK: ctx.weekKey });
    }
  } finally {
    lock.releaseLock();
  }
}

function debug() {
  // var schedule = getEspnSchedule();
  // previewForm(schedule);
  
  var i = 0;
}
