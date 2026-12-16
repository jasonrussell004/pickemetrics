function getLiveEspnData() {
  var config = getConfig_();
  var ctx = getWeekContext_();
  var activeGames = false;
  var allGamesFinal = true;
  var nowDateObj = new Date();

  // 1. Fetch data
  var response = UrlFetchApp.fetch(ctx.scheduleUrl, { method: "get", muteHttpExceptions: true });
  var responseCode = response.getResponseCode();
  if (responseCode !== 200) {
    Logger.log("getLiveEspnData: ESPN request failed (HTTP " + responseCode + ") for " + ctx.weekName);
    return { ok: false, allGamesFinal: false, activeGames: false, numGames: 0, earliestGameDate: null };
  }

  var json = JSON.parse(response.getContentText());
  var events = json && Array.isArray(json.events) ? json.events : [];
  if (events.length === 0) {
    Logger.log("getLiveEspnData: ESPN returned no events for " + ctx.weekName);
    return { ok: false, allGamesFinal: false, activeGames: false, numGames: 0, earliestGameDate: null };
  }
  
  // 2. Set Headers
  var output = [['dateObj', 'Day & Time', 'Network(s)', 'Away Team', 'Home Team', 'Away Score', 'Home Score', 'Status', 'Game Winner', 'Game Loser', 'Total Points']];

  // 3. Loop through games
  events.forEach(function(game) {
    var dateObj = new Date(game.date);

    // Create Column 1 -- e.g. "Game 1 (Sun @ 1:00 PM EST/EDT)"
    var dayTime = Utilities.formatDate(dateObj, "America/New_York", "EEE @ h:mm a z");

    var competition = game.competitions[0];
    var statusType = game.status && game.status.type ? game.status.type : {};
    var status = statusType.state; // 'pre', 'in', or 'post'
    
    // Get Teams
    var homeTeam = competition.competitors.find(c => c.homeAway === 'home');
    var awayTeam = competition.competitors.find(c => c.homeAway === 'away');

    // Get Scores (Ensure numbers)
    var homeScore = parseInt(homeTeam.score, 10) || 0;
    var awayScore = parseInt(awayTeam.score, 10) || 0;
    var totalPoints = homeScore + awayScore;

    // Determine Winner/Loser (Only if game is over)
    var winner = "";
    var loser = "";
    
    if (status === 'post') {
      if (homeScore > awayScore) {
        winner = homeTeam.team.name;
        loser = awayTeam.team.name;
      } else if (awayScore > homeScore) {
        winner = awayTeam.team.name;
        loser = homeTeam.team.name;
      } else {
        winner = "Tie";
        loser = "Tie";
      }
    }

    if (status !== 'post' || statusType.completed === false) {
      allGamesFinal = false;
    }

    // Determine Detailed Game Status
    var fullStatus = "";
    
    if (status === 'pre') {
      fullStatus = "Not Started";
    } else {
      fullStatus = statusType.detail || "";
      activeGames = true;
    }

    // Determine Network(s) Hosting the Game
    var networks = (competition.broadcasts || []).flatMap(bc => bc.names || []).join("; ");

    // Push Row
    output.push([
      dateObj,
      dayTime,
      networks,
      awayTeam.team.name,
      homeTeam.team.name,
      awayScore,
      homeScore,
      fullStatus,
      winner,
      loser,
      totalPoints,
      // dateTime,
    ]);
  });

  // 4. Remove Headers so we don't sort them
  var headers = output.shift(); 

  // 5. Apply the Multi-Level Sort BEFORE reading firstGameTime
  output.sort((a, b) => {
    // Primary: Compare Dates (Time)
    var timeDiff = a[0] - b[0];
    if (timeDiff !== 0) {
      return timeDiff;
    }
    
    // Secondary: Compare Away Team (Alphabetical)
    // Use Column 3 (Away Team) to break the tie
    var teamA = a[3].toString();
    var teamB = b[3].toString();
    return teamA.localeCompare(teamB);
  });

  var earliestGameDate = output.length > 0 ? output[0][0] : null;
  var firstGameTime = output.length > 0 ? output[0][1] : "";

  var masterSpreadsheet = SpreadsheetApp.openById(MASTER_SHEET_ID);
  var masterForm = FormApp.openById(MASTER_FORM_ID);
  if (activeGames) {
    var masterSpreadsheetUrl = masterSpreadsheet.getUrl().replace("/edit", "");

    if (config.LOCK_FORM && masterForm.isAcceptingResponses()) {
      var closedFormMessage = "Sorry, the " + ctx.weekName + " pool is locked from accepting new entries! The first game of the week has already started on " + firstGameTime + ".\n\nYou can view the live weekly spreadsheet here:\n" + masterSpreadsheetUrl + "\n\nOr experience the integrated site with all the live data at your fingertips here:\n" + SITE_URL;

      masterForm.setCustomClosedFormMessage(closedFormMessage);
      masterForm.setAcceptingResponses(false);
    } else if (!config.LOCK_FORM && !masterForm.isAcceptingResponses()) {
      masterForm.setAcceptingResponses(true);
    }
  }

  // 6. Re-Add Headers and remove dateObj column
  output.unshift(headers);
  output = output.map(row => row.slice(1));

  // 7. Write to Sheet (both Weekly Standings and Season Standings directly,
  //    avoiding fragile cross-sheet IMPORTRANGE caching/Loading hangs)
  var nowString = Utilities.formatDate(nowDateObj, "America/New_York", "MM/dd/yyyy h:mm:ss a z");
  var espnApiSheet = masterSpreadsheet.getSheetByName("ESPN API");
  writeEspnApiSheet_(espnApiSheet, output, nowString);

  var standingsSpreadsheet = SpreadsheetApp.openById(STANDINGS_SHEET_ID);
  var standingsApiSheet = standingsSpreadsheet.getSheetByName("ESPN API");
  if (standingsApiSheet) {
    writeEspnApiSheet_(standingsApiSheet, output, nowString);
  }

  return {
    ok: true,
    allGamesFinal: allGamesFinal,
    activeGames: activeGames,
    numGames: events.length,
    earliestGameDate: earliestGameDate
  };
}

// Writes the ESPN API header/game rows (starting at A3) and timestamp (B1),
// clearing any legacy IMPORTRANGE formula in A1 and any trailing rows left over
// from a previous week with more games.
function writeEspnApiSheet_(sheet, output, nowString) {
  if (!sheet || !output || output.length === 0) return;

  if (sheet.getRange("A1").getFormula() !== "") {
    sheet.clearContents();
  } else {
    var existingLastRow = sheet.getLastRow();
    var targetLastRow = 2 + output.length;
    if (existingLastRow > targetLastRow) {
      sheet.getRange(targetLastRow + 1, 1, existingLastRow - targetLastRow, sheet.getMaxColumns()).clearContent();
    }
  }

  sheet.getRange(3, 1, output.length, output[0].length).setValues(output);
  sheet.getRange("B1").setValue(nowString);
}
