function getEspnSchedule(year, seasonType, week) {
  var result = getEspnScheduleWithMeta_(year, seasonType, week);
  if (!result.ok) {
    throw new Error(result.error || "Failed to fetch ESPN schedule.");
  }
  return result.schedule;
}

// Fetches and formats a week's ESPN schedule along with odds completeness
// metadata so checkWeeklyRollover() can verify every game has valid moneyline
// odds (and the final tiebreaker game has a valid over/under) before rolling
// over. Defaults to the active week in Config when arguments are omitted.
function getEspnScheduleWithMeta_(year, seasonType, week) {
  var ctx = getWeekContext_(year, seasonType, week);

  // 1. Fetch data
  const options = {
    method: "get",
    muteHttpExceptions: true
  };
  var response = UrlFetchApp.fetch(ctx.scheduleUrl, options);
  // var response = UrlFetchApp.fetch("https://site.web.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=20260101-20260301", options);
  var responseCode = response.getResponseCode();
  if (responseCode !== 200) {
    return {
      ok: false,
      schedule: null,
      allOddsFound: false,
      missingOdds: [],
      numGames: 0,
      error: "ESPN schedule request failed (HTTP " + responseCode + ") for " + ctx.weekName
    };
  }

  var json = JSON.parse(response.getContentText());
  var events = json && Array.isArray(json.events) ? json.events : [];
  // events = events.filter(e => e.name === "Australian Open");

  if (events.length === 0) {
    return {
      ok: false,
      schedule: null,
      allOddsFound: false,
      missingOdds: [],
      numGames: 0,
      error: "ESPN returned no games for " + ctx.weekName
    };
  }

  // 2. Set Headers
  var data = [['dateObj', 'Game Info', 'Favorites', 'Favorite Odds', 'Away Team', 'Home Team', 'Total Points', 'overUnderFound']];
  var missingOdds = [];

  // 3. Loop through games
  events.forEach(function(game) {
    var dateObj = new Date(game.date);

    // Create Column 1 -- e.g. "Sun @ 1:00 PM ET"
    var gameInfo = Utilities.formatDate(dateObj, "America/New_York", "EEE @ h:mm a z");

    // Extract Teams
    var comps = game.competitions[0];
    var homeTeam = comps.competitors.find(c => c.homeAway === 'home').team.name;
    var awayTeam = comps.competitors.find(c => c.homeAway === 'away').team.name;
    
    // Extract Favorite and Total Points Expected
    var favorite = awayTeam + " (Away)";
    var favoriteProb = "50.0%";
    var totalPointsExpected = "39.5";
    var awayOddsStr = "-100";
    var homeOddsStr = "-100";
    var awayOddsFound = false;
    var homeOddsFound = false;
    var overUnderFound = false;

    if (comps.odds && comps.odds.length > 0 && comps.odds[0]) {
      var odds = comps.odds[0];

      if ("overUnder" in odds && odds.overUnder !== null && odds.overUnder !== "" && !isNaN(parseFloat(odds.overUnder))) {
        totalPointsExpected = odds.overUnder;
        overUnderFound = true;
      }

      if ("moneyline" in odds && odds.moneyline) {
        var moneyline = odds.moneyline;

        if ("away" in moneyline && moneyline.away) {
          var awayMoneyline = moneyline.away;
          if ("close" in awayMoneyline && awayMoneyline.close && "odds" in awayMoneyline.close) {
            awayOddsStr = awayMoneyline.close.odds;
            awayOddsFound = true;
          } else if ("open" in awayMoneyline && awayMoneyline.open && "odds" in awayMoneyline.open) {
            awayOddsStr = awayMoneyline.open.odds;
            awayOddsFound = true;
          }
        }
        if ("home" in moneyline && moneyline.home) {
          var homeMoneyline = moneyline.home;
          if ("close" in homeMoneyline && homeMoneyline.close && "odds" in homeMoneyline.close) {
            homeOddsStr = homeMoneyline.close.odds;
            homeOddsFound = true;
          } else if ("open" in homeMoneyline && homeMoneyline.open && "odds" in homeMoneyline.open) {
            homeOddsStr = homeMoneyline.open.odds;
            homeOddsFound = true;
          }
        }

        if (String(homeOddsStr).toUpperCase() === "EVEN") {
          homeOddsStr = '-100';
        }
        if (String(awayOddsStr).toUpperCase() === "EVEN") {
          awayOddsStr = '-100';
        }
      }

      var awayOdds = parseInt(awayOddsStr, 10);
      var homeOdds = parseInt(homeOddsStr, 10);

      // Treat unparseable values the same as missing odds
      if (isNaN(awayOdds)) {
        awayOdds = -100;
        awayOddsFound = false;
      }
      if (isNaN(homeOdds)) {
        homeOdds = -100;
        homeOddsFound = false;
      }

      var awayProb = Math.max(-awayOdds, 100) / (Math.abs(awayOdds) + 100);
      var homeProb = Math.max(-homeOdds, 100) / (Math.abs(homeOdds) + 100);

      if (awayProb > homeProb) {
        favorite = awayTeam;
        favoriteProb = 100 * awayProb / (awayProb + homeProb);
      } else {
        favorite = homeTeam;
        favoriteProb = 100 * homeProb / (awayProb + homeProb);
      }

      favoriteProb = favoriteProb.toFixed(1) + "%";
      
      if ("provider" in odds && odds.provider && "name" in odds.provider) {
        favoriteProb += " (Source: " + odds.provider.name + ")";
        totalPointsExpected += " (Source: " + odds.provider.name + ")";
      }
    }

    // Warn if the moneyline couldn't be found and we fell back to defaults
    var gameLabel = awayTeam + " @ " + homeTeam;
    if (!awayOddsFound && !homeOddsFound) {
      console.warn("WARNING: No odds found for " + gameLabel + " (" + gameInfo + "). Defaulting to 50.0% probability.");
      missingOdds.push(gameLabel + " (no moneyline)");
    } else if (!awayOddsFound) {
      console.warn("WARNING: Away odds missing for " + gameLabel + " (" + gameInfo + "). Defaulted away moneyline to -100, so the probability is not based on real odds.");
      missingOdds.push(gameLabel + " (away moneyline missing)");
    } else if (!homeOddsFound) {
      console.warn("WARNING: Home odds missing for " + gameLabel + " (" + gameInfo + "). Defaulted home moneyline to -100, so the probability is not based on real odds.");
      missingOdds.push(gameLabel + " (home moneyline missing)");
    }

    // Push row: Info, Away, Home
    data.push([dateObj, gameInfo, favorite, favoriteProb, awayTeam, homeTeam, totalPointsExpected, overUnderFound]);
  });

  // 4. Remove Headers so we don't sort them
  var headers = data.shift(); 

  // 5. Apply the Multi-Level Sort
  data.sort((a, b) => {
    // Primary: Compare Dates (Time)
    var timeDiff = a[0] - b[0];
    if (timeDiff !== 0) {
      return timeDiff;
    }
    
    // Secondary: Compare Away Team (Alphabetical)
    // Use Column 4 (Away Team) to break the tie
    var teamA = a[4].toString();
    var teamB = b[4].toString();
    return teamA.localeCompare(teamB);
  });

  // Check whether the final (tiebreaker) game has an over/under line.
  var lastGameRow = data[data.length - 1];
  if (!lastGameRow[7]) {
    var tiebreakerLabel = lastGameRow[4] + " @ " + lastGameRow[5];
    console.warn("WARNING: Tiebreaker over/under missing for " + tiebreakerLabel + " (" + lastGameRow[1] + "). Defaulting to 39.5.");
    missingOdds.push(tiebreakerLabel + " (tiebreaker over/under missing)");
  }

  // 6. Re-Add Headers and remove dateObj, Total Points, and overUnderFound columns
  data.unshift(headers);
  var lastTotalPoints = data[data.length - 1][data[0].length - 2];
  data = data.map(row => row.slice(1, row.length - 2));

  var lastAwayTeam = data[data.length - 1][3];
  var lastHomeTeam = data[data.length - 1][4];
  data.push(["Tiebreaker: Total Points Scored in " + lastAwayTeam + "-" + lastHomeTeam + " Game", lastTotalPoints, "-", "-", "-"]);

  // 7. Transpose the data (Flip rows to columns)
  // Input:  [[Game 1, Away, Home], [Game 2, Away, Home]...]
  // Output: [[Game 1, Game 2...], [Away 1, Away 2...], [Home 1, Home 2...]]
  var transposedData = data[0].map((_, colIndex) => data.map(row => row[colIndex]));
  transposedData[0] = transposedData[0].map((gameInfo, index) => {
    if (index === 0 || index === transposedData[0].length - 1) {
      return gameInfo;
    } else {
      return "Game " + index + " (" + gameInfo + ")";
    }
  });
  
  return {
    ok: true,
    schedule: transposedData,
    allOddsFound: missingOdds.length === 0,
    missingOdds: missingOdds,
    numGames: events.length,
    error: null
  };
}