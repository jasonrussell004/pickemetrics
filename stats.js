// ----------------------------------------------------------------------
// SEASON STATS PAGE — SERVER DATA AGGREGATION
//
// Aggregates every weekly tab in STANDINGS_SHEET_ID ("Season Standings")
// into a rich, cached JSON payload powering the interactive stats page at:
//   <WEB_APP_URL>?page=stats
//
// Reuses PLAYER_NAME_MAP / normalizePlayerName_ / isRealPlayerName_ from
// seasonStandings.js so player totals match Live Season Standings exactly.
// ----------------------------------------------------------------------

var SEASON_STATS_CACHE_KEY = "season_stats_payload_v1";

// Classifies a cell's hex background color from the weekly standings sheet
// into "win" (green), "loss" (red), "tie" (yellow), or null (uncolored).
function classifyPickColor_(hex) {
  var c = String(hex || "").trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(c)) return null;
  if (c === "#ffffff") return null;

  var r = parseInt(c.slice(1, 3), 16);
  var g = parseInt(c.slice(3, 5), 16);
  var b = parseInt(c.slice(5, 7), 16);

  // Exact conditional-format shades used in Pickemetrics:
  //   Win:  #b7e1cd (183, 225, 205)
  //   Loss: #ea9999 (234, 153, 153)
  //   Tie:  #ffd966 (255, 217, 102)
  if (g > r + 20 && g > b + 5) return "win";
  if (r > 210 && g > 180 && b < 150) return "tie";
  if (r > g + 35 && r > b + 35) return "loss";
  return null;
}

// Pure aggregator: converts an array of weekly sheet snapshots:
//   [{ name, isFinalized, values, backgrounds }]
// into the complete stats payload for statsPage.html.
function computeSeasonStats_(weeklySnapshots) {
  var playersByName = {};
  var weekList = [];
  var totalWeeksWithData = 0;

  function ensurePlayer(name) {
    if (!playersByName[name]) {
      playersByName[name] = {
        name: name,
        earned: 0,
        attempted: 0,
        weeksPlayed: 0,
        finalizedWeeksPlayed: 0,
        wins: 0,
        podiums: 0,
        bestWeek: null,
        worstWeek: null,
        doubleHits: 0,
        doubleTies: 0,
        doubleAttempts: 0,
        weeklyHistory: [],
        finalizedPctHistory: [],
        teamRecords: {},
        h2h: {}
      };
    }
    return playersByName[name];
  }

  weeklySnapshots.forEach(function(snap) {
    var values = snap.values || [];
    var backgrounds = snap.backgrounds || [];
    if (values.length < 4) return;

    // Row 3 (index 2) is the header row; rows 4+ (index 3+) are players.
    var headerRow = values[2] || [];
    var gameColsByNum = {};
    var doubleCol = -1;

    for (var c = 4; c < headerRow.length; c++) {
      var h = String(headerRow[c] || "").trim();
      var gm = h.match(/^Game\s+(\d+)\b/i);
      if (gm) {
        gameColsByNum[Number(gm[1])] = c;
      } else if (h.toLowerCase() === "weekly double") {
        doubleCol = c;
      }
    }

    var weekEntries = [];
    var seenInWeek = {};

    for (var r = 3; r < values.length; r++) {
      var row = values[r] || [];
      var bgRow = backgrounds[r] || [];
      var rawName = row[1]; // Col B = Name
      if (!isRealPlayerName_(rawName)) continue;

      var name = normalizePlayerName_(rawName);
      if (seenInWeek[name]) continue;
      seenInWeek[name] = true;

      var placement = parseInt(row[0], 10);
      var score = parseFloat(row[2]) || 0;
      var playerMax = parseFloat(row[3]) || 0;
      var pct = playerMax > 0 ? (score / playerMax) : null;

      var p = ensurePlayer(name);
      p.earned += score;
      p.attempted += playerMax;
      p.weeksPlayed += 1;

      var entry = {
        name: name,
        placement: isNaN(placement) ? null : placement,
        score: score,
        possible: playerMax,
        pct: pct
      };
      weekEntries.push(entry);

      // Parse per-game pick outcomes (green/red/yellow) for Team Accuracy & Double Hit %.
      var gameNums = Object.keys(gameColsByNum);
      for (var g = 0; g < gameNums.length; g++) {
        var col = gameColsByNum[gameNums[g]];
        var pickTeam = String(row[col] || "").trim();
        if (!pickTeam || pickTeam === "-") continue;
        var outcome = classifyPickColor_(bgRow[col]);
        if (!outcome) continue;

        if (!p.teamRecords[pickTeam]) {
          p.teamRecords[pickTeam] = { wins: 0, losses: 0, ties: 0 };
        }
        if (outcome === "win") p.teamRecords[pickTeam].wins += 1;
        else if (outcome === "loss") p.teamRecords[pickTeam].losses += 1;
        else if (outcome === "tie") p.teamRecords[pickTeam].ties += 1;
      }

      // Weekly Double hit rate
      if (doubleCol !== -1) {
        var doubleText = String(row[doubleCol] || "");
        var dm = doubleText.match(/(\d+)/);
        if (dm) {
          var dGameCol = gameColsByNum[Number(dm[1])];
          if (dGameCol !== undefined) {
            var dOutcome = classifyPickColor_(bgRow[dGameCol]);
            if (dOutcome === "win") {
              p.doubleHits += 1;
              p.doubleAttempts += 1;
            } else if (dOutcome === "tie") {
              p.doubleTies += 1;
              p.doubleAttempts += 1;
            } else if (dOutcome === "loss") {
              p.doubleAttempts += 1;
            }
          }
        }
      }
    }

    if (weekEntries.length === 0) return;
    totalWeeksWithData += 1;

    // Determine week winners (highest score among players in this week).
    var maxScoreInWeek = -Infinity;
    weekEntries.forEach(function(e) {
      if (e.score > maxScoreInWeek) maxScoreInWeek = e.score;
    });

    // Compute clean rank per player within the week (handling ties).
    var sortedWeek = weekEntries.slice().sort(function(a, b) { return b.score - a.score; });
    var rankByName = {};
    var curRank = 1;
    for (var i = 0; i < sortedWeek.length; i++) {
      if (i > 0 && sortedWeek[i].score < sortedWeek[i - 1].score) {
        curRank = i + 1;
      }
      rankByName[sortedWeek[i].name] = curRank;
    }

    // Record weekly snapshots & finalized-only stats (wins, podiums, best/worst, H2H).
    var weekScoresMap = {};
    weekEntries.forEach(function(e) {
      var p = playersByName[e.name];
      var rank = rankByName[e.name];
      var isWinner = snap.isFinalized && e.possible > 0 && e.score === maxScoreInWeek;
      var cumPct = p.attempted > 0 ? (p.earned / p.attempted) : null;

      weekScoresMap[e.name] = {
        score: Number(e.score.toFixed(3)),
        possible: Number(e.possible.toFixed(3)),
        pct: e.pct !== null ? Number((e.pct * 100).toFixed(2)) : null,
        cumPct: cumPct !== null ? Number((cumPct * 100).toFixed(2)) : null,
        rank: rank,
        isWinner: isWinner
      };

      if (snap.isFinalized && e.possible > 0) {
        p.finalizedWeeksPlayed += 1;
        if (isWinner) p.wins += 1;
        if (rank <= 3) p.podiums += 1;

        var wkSummary = {
          week: snap.name,
          pct: Number((e.pct * 100).toFixed(2)),
          score: Number(e.score.toFixed(3)),
          possible: Number(e.possible.toFixed(3))
        };
        p.finalizedPctHistory.push(wkSummary);

        if (!p.bestWeek || e.pct > p.bestWeek.pctRaw ||
            (e.pct === p.bestWeek.pctRaw && e.score > p.bestWeek.score)) {
          p.bestWeek = {
            week: snap.name,
            pct: Number((e.pct * 100).toFixed(1)),
            pctRaw: e.pct,
            score: Number(e.score.toFixed(3)),
            possible: Number(e.possible.toFixed(3))
          };
        }
        if (!p.worstWeek || e.pct < p.worstWeek.pctRaw ||
            (e.pct === p.worstWeek.pctRaw && e.score < p.worstWeek.score)) {
          p.worstWeek = {
            week: snap.name,
            pct: Number((e.pct * 100).toFixed(1)),
            pctRaw: e.pct,
            score: Number(e.score.toFixed(3)),
            possible: Number(e.possible.toFixed(3))
          };
        }
      }
    });

    // Head-to-head comparison across finalized weeks (using score for that week).
    if (snap.isFinalized) {
      for (var a = 0; a < weekEntries.length; a++) {
        for (var b = a + 1; b < weekEntries.length; b++) {
          var ea = weekEntries[a];
          var eb = weekEntries[b];
          if (ea.possible <= 0 || eb.possible <= 0) continue;

          var pa = playersByName[ea.name];
          var pb = playersByName[eb.name];
          if (!pa.h2h[eb.name]) pa.h2h[eb.name] = { w: 0, l: 0, t: 0 };
          if (!pb.h2h[ea.name]) pb.h2h[ea.name] = { w: 0, l: 0, t: 0 };

          if (ea.score > eb.score) {
            pa.h2h[eb.name].w += 1;
            pb.h2h[ea.name].l += 1;
          } else if (eb.score > ea.score) {
            pa.h2h[eb.name].l += 1;
            pb.h2h[ea.name].w += 1;
          } else {
            pa.h2h[eb.name].t += 1;
            pb.h2h[ea.name].t += 1;
          }
        }
      }
    }

    weekList.push({
      name: snap.name,
      isFinalized: Boolean(snap.isFinalized),
      scores: weekScoresMap
    });
  });

  var minWeeksRequired = Math.ceil(totalWeeksWithData / 2);

  // Build final sorted player list (eligible first by Point %, then ineligible).
  var players = Object.keys(playersByName).map(function(name) {
    var p = playersByName[name];
    var pct = p.attempted > 0 ? (p.earned / p.attempted) : 0;
    var eligible = p.weeksPlayed >= minWeeksRequired;

    // Last 3 finalized weeks Point %
    var recent = p.finalizedPctHistory.slice(-3);
    var last3Earned = 0;
    var last3Possible = 0;
    recent.forEach(function(w) {
      last3Earned += w.score;
      last3Possible += w.possible;
    });
    var last3Pct = last3Possible > 0 ? Number(((last3Earned / last3Possible) * 100).toFixed(1)) : null;

    var doublePct = p.doubleAttempts > 0
      ? Number((((p.doubleHits + 0.5 * p.doubleTies) / p.doubleAttempts) * 100).toFixed(1))
      : null;

    // Flatten team records into sorted array for player deep-dive
    var teams = Object.keys(p.teamRecords).map(function(team) {
      var tr = p.teamRecords[team];
      var total = tr.wins + tr.losses + tr.ties;
      var winPct = total > 0 ? Number((((tr.wins + 0.5 * tr.ties) / total) * 100).toFixed(1)) : 0;
      return {
        team: team,
        w: tr.wins,
        l: tr.losses,
        t: tr.ties,
        total: total,
        pct: winPct
      };
    });

    var vsVegas = p.h2h["Vegas Line"] || null;

    return {
      name: name,
      eligible: eligible,
      pct: Number((pct * 100).toFixed(3)),
      earned: Number(p.earned.toFixed(3)),
      attempted: Number(p.attempted.toFixed(3)),
      weeksPlayed: p.weeksPlayed,
      finalizedWeeksPlayed: p.finalizedWeeksPlayed,
      wins: p.wins,
      podiums: p.podiums,
      bestWeek: p.bestWeek ? {
        week: p.bestWeek.week,
        pct: p.bestWeek.pct,
        score: p.bestWeek.score,
        possible: p.bestWeek.possible
      } : null,
      worstWeek: p.worstWeek ? {
        week: p.worstWeek.week,
        pct: p.worstWeek.pct,
        score: p.worstWeek.score,
        possible: p.worstWeek.possible
      } : null,
      doubleHits: p.doubleHits,
      doubleTies: p.doubleTies,
      doubleAttempts: p.doubleAttempts,
      doublePct: doublePct,
      last3Pct: last3Pct,
      vsVegas: vsVegas,
      h2h: p.h2h,
      teams: teams
    };
  });

  players.sort(function(a, b) {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    return b.pct - a.pct || a.name.localeCompare(b.name);
  });

  // Assign official season rank to eligible players (with tie handling).
  var rank = 1;
  var eligibleIdx = 0;
  players.forEach(function(p) {
    if (!p.eligible) {
      p.rank = null;
      return;
    }
    if (eligibleIdx > 0 && p.pct < players[eligibleIdx - 1].pct) {
      rank = eligibleIdx + 1;
    }
    p.rank = rank;
    eligibleIdx += 1;
  });

  // Top KPI highlights
  var eligibleOnly = players.filter(function(p) { return p.eligible; });
  var leader = eligibleOnly.length > 0 ? eligibleOnly[0] : (players[0] || null);

  var topWinners = [];
  var maxWins = 0;
  players.forEach(function(p) {
    if (p.wins > maxWins) {
      maxWins = p.wins;
      topWinners = [p.name];
    } else if (p.wins > 0 && p.wins === maxWins) {
      topWinners.push(p.name);
    }
  });

  var bestSingleWeek = null;
  players.forEach(function(p) {
    if (!p.bestWeek) return;
    if (!bestSingleWeek || p.bestWeek.pct > bestSingleWeek.pct ||
        (p.bestWeek.pct === bestSingleWeek.pct && p.bestWeek.score > bestSingleWeek.score)) {
      bestSingleWeek = {
        name: p.name,
        week: p.bestWeek.week,
        pct: p.bestWeek.pct,
        score: p.bestWeek.score,
        possible: p.bestWeek.possible
      };
    }
  });

  var bestDouble = null;
  players.forEach(function(p) {
    if (p.doubleAttempts < 3 || p.doublePct === null) return;
    if (!bestDouble || p.doublePct > bestDouble.pct ||
        (p.doublePct === bestDouble.pct && p.doubleAttempts > bestDouble.attempts)) {
      bestDouble = {
        name: p.name,
        pct: p.doublePct,
        hits: p.doubleHits,
        ties: p.doubleTies,
        attempts: p.doubleAttempts
      };
    }
  });

  return {
    totalWeeks: totalWeeksWithData,
    minWeeksRequired: minWeeksRequired,
    players: players,
    weeks: weekList,
    highlights: {
      leader: leader ? { name: leader.name, pct: leader.pct, earned: leader.earned, attempted: leader.attempted } : null,
      mostWins: maxWins > 0 ? { names: topWinners, wins: maxWins } : null,
      bestSingleWeek: bestSingleWeek,
      bestDouble: bestDouble
    }
  };
}

// Loads and caches the season stats payload from STANDINGS_SHEET_ID.
function getSeasonStatsData_(forceRefresh) {
  var cache = CacheService.getScriptCache();
  if (!forceRefresh) {
    var cached = cache.get(SEASON_STATS_CACHE_KEY);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch (e) { /* rebuild below */ }
    }
  }

  var ss = SpreadsheetApp.openById(STANDINGS_SHEET_ID);
  var sheets = ss.getSheets().filter(function(sheet) {
    return !["Season Standings", "ESPN API"].includes(sheet.getName());
  });

  var snapshots = [];
  sheets.forEach(function(sheet) {
    var lastRow = sheet.getLastRow();
    var lastCol = sheet.getLastColumn();
    if (lastRow < 4 || lastCol < 4) return;

    var isFinalized = sheet.getRange(3, 1).getFormula() === "";
    var range = sheet.getRange(1, 1, lastRow, lastCol);

    snapshots.push({
      name: sheet.getName(),
      isFinalized: isFinalized,
      values: range.getValues(),
      backgrounds: range.getBackgrounds()
    });
  });

  var payload = computeSeasonStats_(snapshots);
  payload.generatedAt = Utilities.formatDate(new Date(), "America/New_York", "MMM d, h:mm a z");

  try {
    cache.put(SEASON_STATS_CACHE_KEY, JSON.stringify(payload), 300);
  } catch (e) {
    Logger.log("Could not cache season stats payload: " + e);
  }

  return payload;
}

// Renders the interactive Season Stats page for Google Sites embedding.
function renderSeasonStatsPage_() {
  var template = HtmlService.createTemplateFromFile("statsPage");
  var data = getSeasonStatsData_(false);
  // Escape "<" so embedded JSON can never close the <script> tag.
  template.statsJson = JSON.stringify(data).replace(/</g, "\\u003c");

  return template.evaluate()
    .setTitle("Pickemetrics Season Stats")
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
    .addMetaTag("viewport", "width=device-width, initial-scale=1");
}
