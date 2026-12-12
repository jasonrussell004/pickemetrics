// Maps the team nickname (as it appears in your schedule data) to the
// abbreviation used by ESPN's public logo CDN and site API. NFL.com does
// not expose a stable, script-fetchable logo URL, so this uses ESPN's CDN
// instead, which hosts the same official team logos at predictable URLs.
// This same abbreviation is reused below to look up each team's roster for
// QB headshots, so it only needs to be maintained in one place.
var TEAM_LOGO_MAP = {
  "Cardinals": "ari",
  "Falcons": "atl",
  "Ravens": "bal",
  "Bills": "buf",
  "Panthers": "car",
  "Bears": "chi",
  "Bengals": "cin",
  "Browns": "cle",
  "Cowboys": "dal",
  "Broncos": "den",
  "Lions": "det",
  "Packers": "gb",
  "Texans": "hou",
  "Colts": "ind",
  "Jaguars": "jax",
  "Chiefs": "kc",
  "Raiders": "lv",
  "Chargers": "lac",
  "Rams": "lar",
  "Dolphins": "mia",
  "Vikings": "min",
  "Patriots": "ne",
  "Saints": "no",
  "Giants": "nyg",
  "Jets": "nyj",
  "Eagles": "phi",
  "Steelers": "pit",
  "49ers": "sf",
  "Seahawks": "sea",
  "Buccaneers": "tb",
  "Titans": "ten",
  "Commanders": "wsh"
};

// Per-run in-memory caches populated in parallel by prefetchMatchupAssets_()
// so buildMatchupImageBlobs() and buildFormItems() never fetch the same
// team's depth chart, roster, record, logo, or QB headshot twice.
var TEAM_ROSTER_CACHE_ = {};
var TEAM_RECORD_CACHE_ = {};
var QB_NAME_CACHE_ = {};
var TEAM_LOGO_BLOB_CACHE_ = {};
var QB_HEADSHOT_BLOB_CACHE_ = {};
var STALE_QB_WARNINGS_ = [];

// Executes UrlFetchApp.fetchAll() in polite chunks (default 32 requests)
// so we get parallel speed without tripping ESPN rate limits. If a chunk
// hits a transport error (which muteHttpExceptions does not silence), it
// falls back to per-request try/catch fetches so one bad URL never breaks
// form generation. Returns an array aligned with `requests` (null on error).
function fetchAllChunked_(requests, chunkSize) {
  var size = chunkSize || 32;
  var results = [];

  for (var start = 0; start < requests.length; start += size) {
    var chunk = requests.slice(start, start + size);
    try {
      var responses = UrlFetchApp.fetchAll(chunk);
      for (var i = 0; i < responses.length; i++) {
        results.push(responses[i]);
      }
    } catch (chunkErr) {
      Logger.log("fetchAll chunk failed (" + chunk.length + " requests), falling back to sequential fetch: " + chunkErr);
      for (var j = 0; j < chunk.length; j++) {
        try {
          var req = chunk[j];
          var opts = { muteHttpExceptions: true };
          if (req.headers) opts.headers = req.headers;
          if (req.method) opts.method = req.method;
          results.push(UrlFetchApp.fetch(req.url, opts));
        } catch (singleErr) {
          Logger.log("Fallback fetch failed for " + chunk[j].url + ": " + singleErr);
          results.push(null);
        }
      }
    }
  }

  return results;
}

// Parses ESPN's team endpoint JSON into "W-L-T" (e.g. "6-2-0"), padding
// ties with 0 when ESPN omits them.
function parseTeamRecordJson_(json) {
  var items = (json && json.team && json.team.record && json.team.record.items) || [];
  var total = items.find(function(r) { return r.type === "total"; }) || items[0];
  if (total && total.summary) {
    var parts = total.summary.split("-"); // "6-2" or "6-2-1"
    while (parts.length < 3) parts.push("0");
    return parts.slice(0, 3).join("-");
  }
  return null;
}

// Parses ESPN's depth chart JSON for the team's starting QB displayName.
function parseStartingQbJson_(json) {
  var subteamRosters = json && json.depthchart;
  if (!Array.isArray(subteamRosters)) return null;
  var startingQb = subteamRosters.find(team => team.positions?.qb?.athletes?.length > 0)?.positions?.qb?.athletes[0]?.displayName;
  return startingQb || null;
}

// Fetches a team's roster JSON from ESPN's public site API. Returns null —
// rather than throwing — on any failure, so a QB headshot lookup can never
// break form generation.
function getTeamRoster_(abbr) {
  if (abbr in TEAM_ROSTER_CACHE_) return TEAM_ROSTER_CACHE_[abbr];

  var url = "https://site.web.api.espn.com/apis/site/v2/sports/football/nfl/teams/" + abbr + "/roster";
  var roster = null;
  try {
    var response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (response.getResponseCode() === 200) {
      roster = JSON.parse(response.getContentText());
    } else {
      Logger.log("Roster fetch failed for " + abbr + " (HTTP " + response.getResponseCode() + ")");
    }
  } catch (e) {
    Logger.log("Error fetching roster for " + abbr + ": " + e);
  }
  TEAM_ROSTER_CACHE_[abbr] = roster;
  return roster;
}

// Looks up a team's current overall record from ESPN's team endpoint and
// returns it as "W-L-T" (e.g. "6-2-0"). ESPN omits the tie count when it's
// zero, so this pads it. Cached per run; returns null (never throws) on any
// failure so a bad lookup just leaves the record off the title.
function getTeamRecord_(teamName) {
  if (teamName in TEAM_RECORD_CACHE_) return TEAM_RECORD_CACHE_[teamName];

  var abbr = TEAM_LOGO_MAP[teamName];
  var record = null;

  if (abbr) {
    try {
      var response = UrlFetchApp.fetch(
        "https://site.web.api.espn.com/apis/site/v2/sports/football/nfl/teams/" + abbr,
        { muteHttpExceptions: true }
      );
      if (response.getResponseCode() === 200) {
        record = parseTeamRecordJson_(JSON.parse(response.getContentText()));
      } else {
        Logger.log("Record fetch failed for " + teamName + " (HTTP " + response.getResponseCode() + ")");
      }
    } catch (e) {
      Logger.log("Error fetching record for " + teamName + ": " + e);
    }
  }

  TEAM_RECORD_CACHE_[teamName] = record;
  return record;
}

// ---------------------------------------------------------------------
// STARTING QB HEADSHOTS
// ---------------------------------------------------------------------
// Unlike team logos (which never change), a team's starting QB can change
// week to week — byes aside, injuries, benchings and trades all move this.
// So instead of hardcoding a player/image ID that would silently go stale,
// this maps each team to the *name* of its current starter (easy to read
// and update from any NFL news article) and looks that name up against
// ESPN's live team roster at generation time, pulling whatever headshot
// ESPN currently has on file for that player. If a name here doesn't match
// anyone on the roster (a typo, a spelling ESPN doesn't share, a rookie
// who was just called up), that QB's headshot is silently skipped — it
// never blocks the rest of form generation, same as a missing logo.
//
// >>> UPDATE THIS EVERY WEEK, BEFORE RUNNING generateForm() <<<
// Set each team to whoever is *this week's* starter. Spelling doesn't need
// to be exact (matching ignores punctuation/case and allows partial
// matches), but keep it recognizably close to how ESPN lists the player.
//
// Filled in as of the current NFL week; double-check any team with a
// live QB competition (marked below) before you run this for real.
var STARTING_QB_MAP = {
  "Cardinals": "Gardner Minshew II",
  "Falcons": "Michael Penix Jr.",
  "Ravens": "Jacoby Brissett",
  "Bills": "Josh Allen",
  "Panthers": "Bryce Young",
  "Bears": "Caleb Williams",
  "Bengals": "Joe Burrow",
  "Browns": "Shedeur Sanders",
  "Cowboys": "Dak Prescott",
  "Broncos": "Bo Nix",
  "Lions": "Jared Goff",
  "Packers": "Jordan Love",
  "Texans": "C.J. Stroud",
  "Colts": "Anthony Richardson Sr.",
  "Jaguars": "Trevor Lawrence",
  "Chiefs": "Patrick Mahomes",
  "Raiders": "Fernando Mendoza",
  "Chargers": "Justin Herbert",
  "Rams": "Matthew Stafford",
  "Dolphins": "Malik Willis",
  "Vikings": "Kirk Cousins",
  "Patriots": "Drake Maye",
  "Saints": "Tyler Shough",
  "Giants": "J.J. McCarthy",
  "Jets": "Geno Smith",
  "Eagles": "Joe Milton III",
  "Steelers": "Mason Rudolph",
  "49ers": "Brock Purdy",
  "Seahawks": "Sam Darnold",
  "Buccaneers": "Baker Mayfield",
  "Titans": "Cam Ward",
  "Commanders": "Jayden Daniels"
};

// Strips everything but letters and lowercases, so "C.J. Stroud" and
// "CJ Stroud" (or "Michael Penix Jr." and "Michael Penix") compare equal.
function normalizeName_(name) {
  return (name || "").toLowerCase().replace(/[^a-z]/g, "");
}

// Live-fetches the QB1 name off a team's current ESPN depth chart (not the
// roster endpoint — a depth chart is ranked and reflects who's actually
// starting, where a roster is just an unranked player list). Returns null
// — never throws — on any failure (network error, unexpected response
// shape, no QB listed), so a bad fetch just falls back to STARTING_QB_MAP
// downstream.
function getLiveStartingQbName_(abbr) {
  try {
    var response = UrlFetchApp.fetch(
      "https://site.web.api.espn.com/apis/site/v2/sports/football/nfl/teams/" + abbr + "/depthcharts",
      { muteHttpExceptions: true }
    );
    if (response.getResponseCode() !== 200) {
      Logger.log("Live depth chart lookup failed for " + abbr + " (HTTP " + response.getResponseCode() + ")");
      return null;
    }
    return parseStartingQbJson_(JSON.parse(response.getContentText()));
  } catch (e) {
    Logger.log("Live depth chart lookup failed for " + abbr + ": " + e);
    return null;
  }
}

// Reconciles a live depth chart QB name against STARTING_QB_MAP, logging
// and recording any mismatch while letting the live name win.
function resolveStartingQbName_(teamName, liveName) {
  var mappedName = STARTING_QB_MAP[teamName];

  if (liveName && mappedName && normalizeName_(liveName) !== normalizeName_(mappedName)) {
    var warning = teamName + ": map says '" + mappedName + "', live depth chart says '" + liveName + "'";
    Logger.log("STARTING_QB_MAP is stale for the " + warning + ".");
    STALE_QB_WARNINGS_.push(warning);
  }
  return liveName || mappedName || null;
}

// Resolves a team's starting QB name once per run: live ESPN depth chart
// first, STARTING_QB_MAP only as a fallback. Cached so the title and the
// headshot lookup share one fetch and always agree.
function getStartingQbName_(teamName) {
  if (teamName in QB_NAME_CACHE_) return QB_NAME_CACHE_[teamName];

  var abbr = TEAM_LOGO_MAP[teamName];
  var name = null;

  if (abbr) {
    var liveName = getLiveStartingQbName_(abbr);
    name = resolveStartingQbName_(teamName, liveName);
  }

  QB_NAME_CACHE_[teamName] = name;
  return name;
}

// Looks up the headshot URL ESPN currently has on file for a team's
// starting QB. Prefers the LIVE depth chart's QB1 (see
// getLiveStartingQbName_) over the hand-maintained STARTING_QB_MAP, since
// the depth chart reflects reality without needing a weekly manual update.
// If the live name disagrees with STARTING_QB_MAP, that mismatch is logged
// — so you notice and can update the map — but the live name still wins
// for this run. STARTING_QB_MAP is used only as a fallback when the live
// lookup fails outright.
// Returns null if neither source has a usable name, the roster fetch
// fails, or no QB on the roster matches the resolved name closely enough.
function getQbHeadshotUrl_(teamName) {
  var abbr = TEAM_LOGO_MAP[teamName];
  if (!abbr) return null;

  var qbName = getStartingQbName_(teamName);
  if (!qbName) return null;

  var roster = getTeamRoster_(abbr);
  if (!roster || !roster.athletes) return null;

  var target = normalizeName_(qbName);
  var qbCandidates = [];

  roster.athletes.forEach(function(group) {
    (group.items || []).forEach(function(athlete) {
      var posAbbr = athlete.position && athlete.position.abbreviation;
      if (posAbbr === "QB") qbCandidates.push(athlete);
    });
  });

  for (var i = 0; i < qbCandidates.length; i++) {
    var athlete = qbCandidates[i];
    var candidateName = normalizeName_(athlete.displayName || athlete.fullName);
    if (candidateName === target ||
        candidateName.indexOf(target) !== -1 ||
        target.indexOf(candidateName) !== -1) {
      return athlete.headshot && athlete.headshot.href;
    }
  }

  Logger.log("No roster match for QB '" + qbName + "' on the " + teamName +
             " (checked " + qbCandidates.length + " QB(s) on the roster) — " +
             "update STARTING_QB_MAP or check the spelling.");
  return null;
}

// Fetches a starting QB's headshot as a Blob. Returns null (rather than
// throwing) if anything above fails, so a bad/missing headshot never
// breaks form generation — matches the behavior of getTeamLogoBlob.
function getQbHeadshotBlob(teamName) {
  if (teamName in QB_HEADSHOT_BLOB_CACHE_) return QB_HEADSHOT_BLOB_CACHE_[teamName];

  var url = getQbHeadshotUrl_(teamName);
  var blob = null;
  if (url) {
    try {
      var response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
      if (response.getResponseCode() === 200) {
        blob = response.getBlob().setName(teamName + "_qb.png");
      } else {
        Logger.log("QB headshot fetch failed for " + teamName + " (HTTP " + response.getResponseCode() + ")");
      }
    } catch (e) {
      Logger.log("Error fetching QB headshot for " + teamName + ": " + e);
    }
  }

  QB_HEADSHOT_BLOB_CACHE_[teamName] = blob;
  return blob;
}

// Fetches a team's logo as a Blob from ESPN's CDN. Returns null (rather than
// throwing) if the team isn't in the map or the fetch fails, so a bad/missing
// logo never breaks form generation.
function getTeamLogoBlob(teamName) {
  if (teamName in TEAM_LOGO_BLOB_CACHE_) return TEAM_LOGO_BLOB_CACHE_[teamName];

  var abbr = TEAM_LOGO_MAP[teamName];
  if (!abbr) {
    Logger.log("No logo mapping found for team: " + teamName);
    TEAM_LOGO_BLOB_CACHE_[teamName] = null;
    return null;
  }

  var url = "https://a.espncdn.com/i/teamlogos/nfl/500/" + abbr + ".png";
  var blob = null;

  try {
    var response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (response.getResponseCode() === 200) {
      blob = response.getBlob().setName(teamName + "_logo.png");
    } else {
      Logger.log("Logo fetch failed for " + teamName + " (HTTP " + response.getResponseCode() + ")");
    }
  } catch (e) {
    Logger.log("Error fetching logo for " + teamName + ": " + e);
  }

  TEAM_LOGO_BLOB_CACHE_[teamName] = blob;
  return blob;
}

// Prefetches depth charts, rosters, team records, logos, and QB headshots
// for every team in `schedule` using two parallel UrlFetchApp.fetchAll()
// waves instead of ~150 sequential HTTP round trips.
function prefetchMatchupAssets_(schedule) {
  STALE_QB_WARNINGS_ = [];

  var awayTeams = schedule[3];
  var homeTeams = schedule[4];
  var seen = {};
  var uniqueTeams = [];

  for (var i = 1; i < awayTeams.length; i++) {
    [awayTeams[i], homeTeams[i]].forEach(function(teamName) {
      if (teamName && teamName !== "-" && !seen[teamName] && TEAM_LOGO_MAP[teamName]) {
        seen[teamName] = true;
        uniqueTeams.push(teamName);
      }
    });
  }

  if (uniqueTeams.length === 0) return;

  // Wave 1: depth charts, rosters, team records, and logos in parallel.
  var wave1Requests = [];
  var wave1Meta = [];

  uniqueTeams.forEach(function(teamName) {
    var abbr = TEAM_LOGO_MAP[teamName];

    if (!(teamName in QB_NAME_CACHE_)) {
      wave1Requests.push({
        url: "https://site.web.api.espn.com/apis/site/v2/sports/football/nfl/teams/" + abbr + "/depthcharts",
        muteHttpExceptions: true
      });
      wave1Meta.push({ kind: "depthchart", teamName: teamName, abbr: abbr });
    }

    if (!(abbr in TEAM_ROSTER_CACHE_)) {
      wave1Requests.push({
        url: "https://site.web.api.espn.com/apis/site/v2/sports/football/nfl/teams/" + abbr + "/roster",
        muteHttpExceptions: true
      });
      wave1Meta.push({ kind: "roster", teamName: teamName, abbr: abbr });
    }

    if (!(teamName in TEAM_RECORD_CACHE_)) {
      wave1Requests.push({
        url: "https://site.web.api.espn.com/apis/site/v2/sports/football/nfl/teams/" + abbr,
        muteHttpExceptions: true
      });
      wave1Meta.push({ kind: "record", teamName: teamName, abbr: abbr });
    }

    if (!(teamName in TEAM_LOGO_BLOB_CACHE_)) {
      wave1Requests.push({
        url: "https://a.espncdn.com/i/teamlogos/nfl/500/" + abbr + ".png",
        muteHttpExceptions: true
      });
      wave1Meta.push({ kind: "logo", teamName: teamName, abbr: abbr });
    }
  });

  if (wave1Requests.length > 0) {
    var wave1Responses = fetchAllChunked_(wave1Requests, 32);

    wave1Responses.forEach(function(response, idx) {
      var meta = wave1Meta[idx];
      var code = response ? response.getResponseCode() : 0;

      if (meta.kind === "depthchart") {
        var liveName = null;
        if (response && code === 200) {
          try {
            liveName = parseStartingQbJson_(JSON.parse(response.getContentText()));
          } catch (e) {
            Logger.log("Error parsing depth chart for " + meta.abbr + ": " + e);
          }
        } else {
          Logger.log("Live depth chart lookup failed for " + meta.abbr + " (HTTP " + code + ")");
        }
        QB_NAME_CACHE_[meta.teamName] = resolveStartingQbName_(meta.teamName, liveName);
      } else if (meta.kind === "roster") {
        var roster = null;
        if (response && code === 200) {
          try {
            roster = JSON.parse(response.getContentText());
          } catch (e) {
            Logger.log("Error parsing roster for " + meta.abbr + ": " + e);
          }
        } else {
          Logger.log("Roster fetch failed for " + meta.abbr + " (HTTP " + code + ")");
        }
        TEAM_ROSTER_CACHE_[meta.abbr] = roster;
      } else if (meta.kind === "record") {
        var record = null;
        if (response && code === 200) {
          try {
            record = parseTeamRecordJson_(JSON.parse(response.getContentText()));
          } catch (e) {
            Logger.log("Error parsing record for " + meta.teamName + ": " + e);
          }
        } else {
          Logger.log("Record fetch failed for " + meta.teamName + " (HTTP " + code + ")");
        }
        TEAM_RECORD_CACHE_[meta.teamName] = record;
      } else if (meta.kind === "logo") {
        var logoBlob = null;
        if (response && code === 200) {
          logoBlob = response.getBlob().setName(meta.teamName + "_logo.png");
        } else {
          Logger.log("Logo fetch failed for " + meta.teamName + " (HTTP " + code + ")");
        }
        TEAM_LOGO_BLOB_CACHE_[meta.teamName] = logoBlob;
      }
    });
  }

  // Wave 2: resolve QB headshot URLs from cached depth charts + rosters,
  // then fetch all headshot PNGs in parallel.
  var wave2Requests = [];
  var wave2Teams = [];

  uniqueTeams.forEach(function(teamName) {
    if (teamName in QB_HEADSHOT_BLOB_CACHE_) return;

    var url = getQbHeadshotUrl_(teamName);
    if (url) {
      wave2Requests.push({ url: url, muteHttpExceptions: true });
      wave2Teams.push(teamName);
    } else {
      QB_HEADSHOT_BLOB_CACHE_[teamName] = null;
    }
  });

  if (wave2Requests.length > 0) {
    var wave2Responses = fetchAllChunked_(wave2Requests, 32);

    wave2Responses.forEach(function(response, idx) {
      var teamName = wave2Teams[idx];
      var code = response ? response.getResponseCode() : 0;
      if (response && code === 200) {
        QB_HEADSHOT_BLOB_CACHE_[teamName] = response.getBlob().setName(teamName + "_qb.png");
      } else {
        Logger.log("QB headshot fetch failed for " + teamName + " (HTTP " + code + ")");
        QB_HEADSHOT_BLOB_CACHE_[teamName] = null;
      }
    });
  }
}

// Builds one combined "Away QB + Away Logo @ Home Logo + Home QB" image per
// matchup, using a single temporary Slides presentation (one slide per game)
// so we only create/delete one file total instead of one per game. NOTE:
// the Slides API does not support a custom page size (Slides.Presentations.create()
// silently ignores a pageSize field, and there is no request to resize a
// page afterward), so every slide is the standard 720x405pt canvas. The
// artwork is laid out as two rows (QBs on top, logos/@ below — see the
// comment inside the function) so its proportions are close enough to that
// fixed 16:9 canvas to fill most of it, rather than leaving most of the
// canvas blank the way a single flat row of four squares would. Returns an
// object mapping the schedule column index -> image Blob. Returns {} (and
// logs why) if anything fails, e.g. the Slides API advanced service isn't
// enabled yet — callers should treat a missing entry as "no composite image
// available".
function buildMatchupImageBlobs(schedule) {
  var awayTeams = schedule[3];
  var homeTeams = schedule[4];

  // Only real matchup columns have both an away and home team (not "-").
  var matchupIndices = [];
  for (var i = 1; i < awayTeams.length; i++) {
    if (awayTeams[i] !== "-" && homeTeams[i] !== "-") {
      matchupIndices.push(i);
    }
  }

  if (matchupIndices.length === 0) return {};

  var blobsByIndex = {};
  var presentation;

  try {
    presentation = SlidesApp.create("TEMP_matchup_combos_" + Utilities.getUuid());
    var pageWidth = presentation.getPageWidth();   // 720pt on a standard slide
    var pageHeight = presentation.getPageHeight(); // 405pt on a standard slide

    // Laid out as two rows instead of one flat row of four. A single row
    // of 4 square images is much wider than it is tall, but every slide is
    // stuck at a fixed 720x405 (16:9) canvas — so at the largest square
    // size that fits the width, most of that height goes unused no matter
    // how "big" the images are. Two rows brings the composite's overall
    // shape close enough to 16:9 that both width AND height end up mostly
    // filled:
    //   Top row:    Away QB           Home QB
    //   Bottom row: Away Logo    @    Home Logo
    // Each QB sits directly above its own team's logo (same x, same size),
    // so it still reads left-to-right as away-vs-home.
    var margin = 6;
    var rowGap = 12; // vertical gap between the QB row and the logo/@ row
    var gap = 34;    // fixed width for the "@" symbol between the two logos

    var imgSize = Math.min(
      (pageWidth - margin * 2 - gap) / 2,
      (pageHeight - margin * 2 - rowGap) / 2
    ); // small shrink so images don't butt right up against each other

    var rowWidth = (imgSize * 2) + gap;
    var startX = (pageWidth - rowWidth) / 2;
    var totalHeight = (imgSize * 2) + rowGap;
    var topY = (pageHeight - totalHeight) / 2;  // top of the QB row
    var bottomY = topY + imgSize + rowGap;      // top of the logo/@ row

    var xAway = startX;               // shared x for away QB + away logo
    var xHome = startX + imgSize + gap; // shared x for home QB + home logo
    var xAt = startX + imgSize;         // "@" sits between the two logos

    // Reuse the presentation's default first slide, add one blank slide per
    // additional matchup.
    var slides = [presentation.getSlides()[0]];
    for (var s = 1; s < matchupIndices.length; s++) {
      slides.push(presentation.appendSlide(SlidesApp.PredefinedLayout.BLANK));
    }

    matchupIndices.forEach(function(idx, s) {
      var slide = slides[s];
      slide.getShapes().forEach(function(shape) { shape.remove(); }); // clear placeholders

      var awayTeam = awayTeams[idx];
      var homeTeam = homeTeams[idx];

      var awayQbBlob = getQbHeadshotBlob(awayTeam);
      var awayLogoBlob = getTeamLogoBlob(awayTeam);
      var homeLogoBlob = getTeamLogoBlob(homeTeam);
      var homeQbBlob = getQbHeadshotBlob(homeTeam);

      if (awayQbBlob) {
        slide.insertImage(awayQbBlob, xAway, topY, imgSize, imgSize);
      }
      if (awayLogoBlob) {
        slide.insertImage(awayLogoBlob, xAway, bottomY, imgSize, imgSize);
      }

      var atBox = slide.insertTextBox("@", xAt, bottomY + (imgSize / 2) - 22, gap, 44);
      atBox.getText().getTextStyle().setFontSize(24).setBold(true);
      atBox.getText().getParagraphStyle().setParagraphAlignment(SlidesApp.ParagraphAlignment.CENTER);

      if (homeLogoBlob) {
        slide.insertImage(homeLogoBlob, xHome, bottomY, imgSize, imgSize);
      }
      if (homeQbBlob) {
        slide.insertImage(homeQbBlob, xHome, topY, imgSize, imgSize);
      }
    });

    presentation.saveAndClose();
    var fileId = presentation.getId();

    // Fetch each slide's thumbnail metadata, then download all PNGs in parallel.
    var authHeader = { Authorization: "Bearer " + ScriptApp.getOAuthToken() };
    var thumbnailRequests = [];
    var thumbnailIndices = [];

    matchupIndices.forEach(function(idx, s) {
      try {
        var slideId = slides[s].getObjectId();
        var thumbnail = Slides.Presentations.Pages.getThumbnail(fileId, slideId, {
          "thumbnailProperties.thumbnailSize": "LARGE"
        });
        thumbnailRequests.push({
          url: thumbnail.getContentUrl(),
          headers: authHeader,
          muteHttpExceptions: true
        });
        thumbnailIndices.push(idx);
      } catch (e) {
        Logger.log("Could not generate composite image for matchup index " + idx + ": " + e);
      }
    });

    if (thumbnailRequests.length > 0) {
      var thumbnailResponses = fetchAllChunked_(thumbnailRequests, 32);
      thumbnailResponses.forEach(function(response, i) {
        var idx = thumbnailIndices[i];
        var code = response ? response.getResponseCode() : 0;
        if (response && code === 200) {
          blobsByIndex[idx] = response.getBlob().setName("matchup_" + idx + "_images.png");
        } else {
          Logger.log("Thumbnail fetch failed for matchup index " + idx + " (HTTP " + code + ")");
        }
      });
    }

    DriveApp.getFileById(fileId).setTrashed(true); // clean up the temp file

  } catch (e) {
    Logger.log("Composite image generation failed — is the Slides API advanced service enabled? " + e);
    if (presentation) {
      try { DriveApp.getFileById(presentation.getId()).setTrashed(true); } catch (cleanupError) { /* ignore */ }
    }
    return {};
  }

  return blobsByIndex;
}

// Builds all the question items (name field, matchups + images, tiebreaker,
// weekly double) onto whatever Form is passed in. Shared by both the live
// generateForm() and the throwaway previewForm(), so preview mode can never
// drift out of sync with what actually gets published.
function buildFormItems(form, schedule, masterSpreadsheet) {
  var ctx = getWeekContext_();
  var titles = schedule[0];
  var favorites = schedule[1];
  var favoritesProbs = schedule[2];
  var awayTeams = schedule[3];
  var homeTeams = schedule[4];

  var firstGameTimeMatch = titles[1] ? String(titles[1]).match(/\(([^)]+)\)/) : null;
  var firstGameTime = firstGameTimeMatch ? firstGameTimeMatch[0] : ""; // Get time of first game from parentheses of first title

  form.setTitle("NFL " + ctx.weekName + " Pick 'Em");
  form.setDescription("Get your picks in before the first game this week " + firstGameTime + ".\n\nEach correct pick is worth " + ctx.scoreMultiplier + " points.\n\nView this week's live standings here:\n" + masterSpreadsheet.getUrl().replace("/edit", ""));
  form.setAcceptingResponses(true);

  // WIPE OLD RESPONSES & QUESTIONS
  form.deleteAllResponses();
  form.getItems().forEach(item => form.deleteItem(item));

  // Prefetch all team depth charts, rosters, records, logos, and QB headshots
  // in parallel before building composite images and question titles.
  prefetchMatchupAssets_(schedule);

  // Build all combined "Away QB + Away Logo @ Home Logo + Home QB" images up
  // front, in one temp file.
  var matchupImageBlobs = buildMatchupImageBlobs(schedule);

  // Loop through each column to create questions
  var matchupList = [];

  for (var i = 0; i < titles.length; i++) {
    var title = i === 0 ? "What is your name?" : titles[i];
    var favorite = favorites[i];
    var favoritesProb = favoritesProbs[i];
    var awayTeam = awayTeams[i];
    var homeTeam = homeTeams[i];

    
    // CASE 1: The First Column ("What is your name?")
    if (i === 0) {
      form.addTextItem().setTitle(title).setRequired(true);
    } 
    // CASE 2: The Last Column (Tiebreaker)
    // We check if the options are both "-"
    else if (awayTeam === "-" && homeTeam === "-") {
      // Build the validation rule: Must be Number >= 0
      var validation = FormApp.createTextValidation().requireNumberGreaterThanOrEqualTo(0).requireNumberLessThanOrEqualTo(100).build();
      
      var item = form.addTextItem().setTitle(title).setRequired(true).setValidation(validation);

      if (favorite !== "") {
        item.setHelpText("The expected number of points to be scored in this game is " + favorite + ".");
      }
    } 
    // CASE 3: Game Matchups (Multiple Choice)
    else {
      // One small combined image (both QBs + both logos) above the question.
      // Falls back to separate QB/logo images only if the composite image
      // couldn't be built (e.g. Slides API isn't enabled yet).
      var comboImage = matchupImageBlobs[i];
      if (comboImage) {
        var awayQbName = getStartingQbName_(awayTeam);
        var homeQbName = getStartingQbName_(homeTeam);
        var awayRecord = getTeamRecord_(awayTeam);
        var homeRecord = getTeamRecord_(homeTeam);

        // (QB Away) Away (W-L-T) @ Home (W-L-T) (QB Home)
        var comboTitle = (awayQbName ? "(" + awayQbName + ") " : "") +
                        awayTeam + (awayRecord ? " (" + awayRecord + ")" : "") +
                        " @ " +
                        homeTeam + (homeRecord ? " (" + homeRecord + ")" : "") +
                        (homeQbName ? " (" + homeQbName + ")" : "");

        form.addImageItem()
          .setImage(comboImage)
          .setTitle(comboTitle)
          .setWidth(320);
      } else {
        var awayQbBlob = getQbHeadshotBlob(awayTeam);
        if (awayQbBlob) {
          form.addImageItem().setImage(awayQbBlob).setWidth(60);
        }
        var awayLogo = getTeamLogoBlob(awayTeam);
        if (awayLogo) {
          form.addImageItem().setImage(awayLogo).setWidth(60);
        }
        var homeLogo = getTeamLogoBlob(homeTeam);
        if (homeLogo) {
          form.addImageItem().setImage(homeLogo).setWidth(60);
        }
        var homeQbBlob = getQbHeadshotBlob(homeTeam);
        if (homeQbBlob) {
          form.addImageItem().setImage(homeQbBlob).setWidth(60);
        }
      }

      var item = form.addMultipleChoiceItem();
      item.setTitle(title)
          .setRequired(true)
          .setChoices([
            item.createChoice(awayTeam + " (Away)"), // First option (Away Team)
            item.createChoice(homeTeam + " (Home)")  // Second option (Home Team)
          ]);
      
      if (favorite !== "") {
        item.setHelpText("The " + favorite + " are favored to win with a probability of " + favoritesProb + ".");
      }

      matchupList.push(title + " " + awayTeam + " @ " + homeTeam);
    }
  }

  // Weekly Double
  var item = form.addMultipleChoiceItem();
  item.setTitle("Weekly Double")
      .setRequired(true)
      .setHelpText("Select which game this week you want to be worth double points.\nThis selection only applies to your own scoring.\nEveryone may choose their own Weekly Double game.")
      .setChoices(matchupList.map(m => item.createChoice(m)));
}

// Submits an automatic entry for "Vegas Line" to the given form.
//
// Picks, for every game, the team favored by the odds (the schedule's
// "Favorites" row). If there is no clear favorite - no odds were found, or
// the probabilities are exactly even - the home team is picked, matching
// how getEspnSchedule() already breaks ties. The Weekly Double goes on the
// game with the highest favorite win probability (earliest game wins a
// tie), and the tiebreaker guess is the oddsmakers' expected total points
// for the last game.
//
// `schedule` is the same transposed array passed to generateForm():
//   schedule[0] titles, [1] favorites, [2] favorite probs,
//   [3] away teams,     [4] home teams
function submitVegasLineResponse_(form, schedule) {
  var VEGAS_NAME = "Vegas Line";
  var DEFAULT_TIEBREAKER = "39.5";

  var titles = schedule[0];
  var favorites = schedule[1];
  var probs = schedule[2];
  var awayTeams = schedule[3];
  var homeTeams = schedule[4];

  // Work out the pick for each real matchup column, keyed by question title.
  var pickByTitle = {};
  var doubleTitle = null;
  var bestProb = -1;

  for (var i = 1; i < titles.length; i++) {
    if (awayTeams[i] === "-" || homeTeams[i] === "-") continue;

    // Away only if it is strictly favored. A missing-odds default
    // ("Team (Away)") or an even game falls through to the home team.
    var pickAway = favorites[i] === awayTeams[i];
    pickByTitle[titles[i]] = pickAway
      ? awayTeams[i] + " (Away)"
      : homeTeams[i] + " (Home)";

    var prob = parseFloat(probs[i]); // e.g. "63.2% (Source: ...)" -> 63.2
    if (!isNaN(prob) && prob > bestProb) {
      bestProb = prob;
      doubleTitle = titles[i] + " " + awayTeams[i] + " @ " + homeTeams[i];
    }
  }

  // Tiebreaker: the expected total (may carry a "(Source: ...)" suffix).
  var expectedTotal = parseFloat(favorites[favorites.length - 1]);
  var tiebreakerGuess = isNaN(expectedTotal) ? DEFAULT_TIEBREAKER : String(expectedTotal);

  var response = form.createResponse();

  form.getItems().forEach(function(item) {
    var type = item.getType();
    var title = item.getTitle();

    if (type === FormApp.ItemType.TEXT) {
      var text = item.asTextItem();
      if (title === "What is your name?") {
        response.withItemResponse(text.createResponse(VEGAS_NAME));
      } else {
        response.withItemResponse(text.createResponse(tiebreakerGuess));
      }
    } else if (type === FormApp.ItemType.MULTIPLE_CHOICE) {
      var mc = item.asMultipleChoiceItem();
      if (title === "Weekly Double") {
        if (doubleTitle) {
          response.withItemResponse(mc.createResponse(doubleTitle));
        }
      } else if (title in pickByTitle) {
        response.withItemResponse(mc.createResponse(pickByTitle[title]));
      }
    }
  });

  response.submit();
  Logger.log("Submitted '" + VEGAS_NAME + "' entry (Weekly Double: " + doubleTitle +
             ", tiebreaker: " + tiebreakerGuess + ").");
}

// PREVIEW MODE: builds the exact same questions/images onto a brand-new,
// throwaway Form. Does NOT touch MASTER_FORM_ID, does NOT write to the
// "Game Results" sheet, and does NOT relink/rename any spreadsheet tabs.
// Run this, check the Execution Log for the URL, open it, and delete the
// temp form (or leave it — it's not linked to anything live) when done.
//
// This is also the easiest way to sanity-check STARTING_QB_MAP each week:
// the Execution Log will call out any team whose mapped QB name didn't
// match anyone on that team's roster, before you touch the live form.
function previewForm(schedule) {
  var ctx = getWeekContext_();
  var masterSpreadsheet = SpreadsheetApp.openById(MASTER_SHEET_ID);

  var previewForm = FormApp.create("PREVIEW - NFL " + ctx.weekName + " Pick 'Em");
  buildFormItems(previewForm, schedule, masterSpreadsheet);

  Logger.log("Preview form (edit view): " + previewForm.getEditUrl());
  Logger.log("Preview form (respondent view): " + previewForm.getPublishedUrl());
}

function generateForm(schedule) {
  var masterSpreadsheet = SpreadsheetApp.openById(MASTER_SHEET_ID);
  var gameResultsSheet = masterSpreadsheet.getSheetByName("Game Results");

  // Write to Rows 3, 4, 5, 6, and 7 starting in column A
  gameResultsSheet.getRange(3, 1, schedule.length, schedule[0].length).setValues(schedule);

  // Create/update the live form
  var masterForm = FormApp.openById(MASTER_FORM_ID);
  buildFormItems(masterForm, schedule, masterSpreadsheet);

  // 5. LINK TO MAIN SHEET & IDENTIFY THE NEW TAB
  var sheetsBefore = masterSpreadsheet.getSheets().map(s => s.getSheetId());
  
  // Unlink from the old sheet and Relink to the new sheet
  masterForm.removeDestination();
  masterForm.setDestination(FormApp.DestinationType.SPREADSHEET, MASTER_SHEET_ID);
  
  SpreadsheetApp.flush(); // Force script to apply all pending changes 
  Utilities.sleep(1000); // Wait a moment for the tab to appear
  
  // Find the new tab (the one ID that wasn't there before)
  var sheetsAfter = masterSpreadsheet.getSheets();
  var newSheet = sheetsAfter.find(s => !sheetsBefore.includes(s.getSheetId()));

  // 6. RENAME THE TAB
  var finalTabName = "Form Responses";
  if (newSheet) {
    // If a tab with our desired name exists, delete it
    var existingSheet = masterSpreadsheet.getSheetByName(finalTabName);
    if (existingSheet) {
      masterSpreadsheet.deleteSheet(existingSheet);
    }
    
    newSheet.setName(finalTabName);

    masterSpreadsheet.setActiveSheet(newSheet); // Make the new sheet "Active" so we can move it    
    masterSpreadsheet.moveActiveSheet(3); // Move "Form Responses" sheet to index 3 (3rd from the left)

    var cleanedResponseSheet = masterSpreadsheet.getSheetByName("Responses Cleaned");
    cleanedResponseSheet.getRange("A24").setValue("=ARRAYFORMULA(LET(\n  swapped, HSTACK('" + finalTabName + "'!B:B, '" + finalTabName + "'!A:A, '" + finalTabName + "'!C:T),\n  IFERROR(REGEXREPLACE(swapped, " + '" \\(Away\\)| \\(Home\\)| \\(.*\\).*\\@.*", ""), swapped)\n))');
  }

  // Auto-submit the "Vegas Line" entry now that the form is linked to the sheet
  submitVegasLineResponse_(masterForm, schedule);
  SpreadsheetApp.flush();

  return {
    staleQbWarnings: STALE_QB_WARNINGS_.slice()
  };
}