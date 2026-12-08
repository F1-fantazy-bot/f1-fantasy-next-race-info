// Fetch data from the F1 APIs and generate JSON output

const { readCalendar, readResults } = require('./jolpicaCache');
const OPENF1_API_BASE = 'https://api.openf1.org';
const { getTrackHistoricalInfo } = require('./azureOpenAiService');
const { fetchCircuitImage } = require('./wikipediaCircuitImageService');
const MIN_RACE_INTERRUPTION_YEAR = 2023;
const OPENF1_REQUEST_DELAY_MS = 2500;
const OPENF1_429_RETRY_DELAY_MS = 5000;

// Languages supported for track history generation
const SUPPORTED_LANGUAGES = [
  { code: 'en', name: 'English' },
  { code: 'he', name: 'Hebrew' },
];
const { getSheetRaceName } = require('./raceNameMapping');

async function fetchNextRaceData(now = new Date()) {
  try {
    const year = now.getUTCFullYear();
    const today = now.toISOString().slice(0, 10);
    const races = await readCalendar(year);
    const race = races
      .filter(
        (entry) =>
          entry.date >= today &&
          (!entry.time || Date.parse(`${entry.date}T${entry.time}`) >= now),
      )
      .sort((a, b) =>
        `${a.date}T${a.time ?? ''}`.localeCompare(`${b.date}T${b.time ?? ''}`),
      )[0];
    if (!race) {
      const skipReason = races.some((entry) => entry.date === today)
        ? `${year} finale has started. No upcoming race is scheduled.`
        : `${year} season complete. No upcoming race is scheduled.`;
      return { skipReason };
    }
    if (!race.time) {
      throw new Error(
        `Jolpica calendar for ${year} is missing the start time for ${race.raceName} on ${race.date}`,
      );
    }

    // Only include sessions that exist
    const sessions = {};
    if (race.FirstPractice?.date && race.FirstPractice.time) {
      sessions.firstPractice = `${race.FirstPractice.date}T${race.FirstPractice.time}`;
    }
    if (race.SecondPractice?.date && race.SecondPractice.time) {
      sessions.secondPractice = `${race.SecondPractice.date}T${race.SecondPractice.time}`;
    }
    if (race.ThirdPractice?.date && race.ThirdPractice.time) {
      sessions.thirdPractice = `${race.ThirdPractice.date}T${race.ThirdPractice.time}`;
    }
    if (race.Sprint?.date && race.Sprint.time) {
      sessions.sprint = `${race.Sprint.date}T${race.Sprint.time}`;
    }
    if (race.SprintQualifying?.date && race.SprintQualifying.time) {
      sessions.sprintQualifying = `${race.SprintQualifying.date}T${race.SprintQualifying.time}`;
    }
    if (race.Qualifying?.date && race.Qualifying.time) {
      sessions.qualifying = `${race.Qualifying.date}T${race.Qualifying.time}`;
    }
    sessions.race = `${race.date}T${race.time}`;

    const circuitImageUrl = await fetchCircuitImage(race.Circuit.url);

    return {
      circuitId: race.Circuit.circuitId,
      raceName: race.raceName,
      round: Number(race.round),
      season: Number(race.season),
      circuitName: race.Circuit.circuitName,
      circuitImageUrl,
      location: {
        lat: race.Circuit.Location.lat,
        long: race.Circuit.Location.long,
        locality: race.Circuit.Location.locality,
        country: race.Circuit.Location.country,
      },
      sessions,
      weekendFormat: race.Sprint ? 'sprint' : 'regular',
    };
  } catch (error) {
    console.error('Error fetching next race data:', error);
    throw error;
  }
}

/**
 * Fetches the number of safety car deployments (regular and virtual) and red flags
 * for a given year and race name using the OpenF1 API.
 * - Safety cars: Counts messages with category=SafetyCar containing "DEPLOYED" (case-insensitive).
 * - Red flags: Counts messages with flag=RED.
 */
/**
 * Fetches race interruption data from OpenF1 API
 * @param {number} year - The year of the race
 * @param {string} raceName - The name of the race
 * @returns {Promise<{safetyCarDeployments: number|null, redFlags: number|null}>}
 * @throws {Error} If year is invalid or raceName is empty
 */
async function fetchRaceInterruptionData(year, raceName) {
  const meetingKey = await getMeetingKey(year, raceName);
  if (!meetingKey) {
    return { safetyCarDeployments: null, redFlags: null };
  }

  const sessionKey = await getSessionKey(meetingKey);
  if (!sessionKey) {
    return { safetyCarDeployments: null, redFlags: null };
  }

  return {
    safetyCarDeployments: await fetchSafetyCarData(sessionKey),
    redFlags: await fetchRedFlagData(sessionKey),
  };
}

/**
 * Fetches overtake data from the Google Sheet CSV for a specific year and race
 * @param {number} year - The year of the race
 * @param {string} sheetRaceName - The race name as it appears in the Google Sheet
 * @returns {Promise<number|null>} - The number of overtakes, or null if not found
 */
async function fetchOvertakeData(year, sheetRaceName) {
  if (!year || !sheetRaceName) {
    return null;
  }

  try {
    const sheetId = '1XueNI7ZawEX0RLDq5dAGVqsEb1-DBOK2kUWGwM1OMKs';
    const csvUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv`;

    const response = await fetch(csvUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch overtake data: ${response.status}`);
    }

    const csvText = await response.text();
    const lines = csvText
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line);

    if (lines.length === 0) {
      return null;
    }

    // Parse CSV header to find column indices
    const headers = lines[0]
      .split(',')
      .map((header) => header.trim().replace(/"/g, ''));
    const yearIndex = headers.findIndex((h) =>
      h.toLowerCase().includes('season'),
    );
    const raceIndex = headers.findIndex((h) =>
      h.toLowerCase().includes('race'),
    );
    const overtakeIndex = headers.findIndex((h) =>
      h.toLowerCase().includes('overtakes'),
    );

    if (yearIndex === -1 || raceIndex === -1 || overtakeIndex === -1) {
      console.warn('Could not find required columns in overtake data sheet');
      return null;
    }

    // Search for matching row
    for (let i = 1; i < lines.length; i++) {
      const cells = lines[i]
        .split(',')
        .map((cell) => cell.trim().replace(/"/g, ''));

      if (cells.length <= Math.max(yearIndex, raceIndex, overtakeIndex)) {
        continue; // Skip incomplete rows
      }

      const rowYear = parseInt(cells[yearIndex], 10);
      const rowRace = cells[raceIndex];

      if (
        rowYear === year &&
        rowRace &&
        rowRace.toLowerCase().includes(sheetRaceName.toLowerCase())
      ) {
        const overtakes = parseInt(cells[overtakeIndex], 10);
        return isNaN(overtakes) ? null : overtakes;
      }
    }

    return null; // No matching data found
  } catch (error) {
    console.warn(
      `Failed to fetch overtake data for ${year} ${sheetRaceName}:`,
      error,
    );
    return null;
  }
}

async function fetchHistoricalResults(
  circuitId,
  currentYear = new Date().getUTCFullYear(),
) {
  try {
    const startYear = currentYear - 10;
    const endYear = currentYear - 1;
    const results = [];

    // Validate every season before making requests to the enrichment sources.
    const seasons = await Promise.all(
      Array.from({ length: endYear - startYear + 1 }, (_, i) =>
        readResults(startYear + i),
      ),
    );
    for (let year = startYear; year <= endYear; year++) {
      const race = seasons[year - startYear].find(
        (entry) => entry.Circuit.circuitId === circuitId,
      );

      if (race && race.Results && race.Results.length > 0) {
        // Get the winner (first position)
        const winner = race.Results[0].Driver;
        const winnerName = `${winner.givenName} ${winner.familyName}`;
        const constructor = race.Results[0].Constructor.name;

        // Get pole position (driver with grid position "1")
        const poleSitter = race.Results.find((result) => result.grid === '1');
        const polePosition = poleSitter
          ? `${poleSitter.Driver.givenName} ${poleSitter.Driver.familyName}`
          : null;
        const poleConstructor = poleSitter?.Constructor.name ?? null;

        // Get 2nd place finisher
        const secondPlace = race.Results[1];
        const secondPlaceDriver = `${secondPlace.Driver.givenName} ${secondPlace.Driver.familyName}`;
        const secondPlaceConstructor = secondPlace.Constructor.name;

        // Get 3rd place finisher
        const thirdPlace = race.Results[2];
        const thirdPlaceDriver = `${thirdPlace.Driver.givenName} ${thirdPlace.Driver.familyName}`;
        const thirdPlaceConstructor = thirdPlace.Constructor.name;

        // Count finished cars (including those that completed the race but weren't on the lead lap)
        const finishedCars = race.Results.filter(
          (result) =>
            result.status === 'Finished' || result.status.includes('Lap'),
        ).length;

        // Fetch total SC/VSC deployments from OpenF1 using year and raceName
        let safetyCarDeployments = null;
        let redFlags = null;
        let overtakes = null;

        if (race.raceName) {
          if (year >= MIN_RACE_INTERRUPTION_YEAR) {
            try {
              const interruptionData = await fetchRaceInterruptionData(
                year,
                race.raceName,
              );
              safetyCarDeployments = interruptionData.safetyCarDeployments;
              redFlags = interruptionData.redFlags;
            } catch (err) {
              console.warn(
                `Failed to fetch race interruption data for ${year} ${race.raceName}`,
              );
            }
          }

          // Fetch overtake data using race name mapping
          try {
            const sheetRaceName = getSheetRaceName(race.raceName);
            if (sheetRaceName) {
              overtakes = await fetchOvertakeData(year, sheetRaceName);
            } else {
              console.warn(`No race name mapping found for: ${race.raceName}`);
            }
          } catch (err) {
            console.warn(
              `Failed to fetch overtake data for ${year} ${race.raceName}:`,
              err,
            );
          }
        }

        const resultObj = {
          season: year,
          winner: winnerName,
          constructor,
          polePosition,
          poleConstructor,
          secondPlaceDriver,
          secondPlaceConstructor,
          thirdPlaceDriver,
          thirdPlaceConstructor,
          carsFinished: finishedCars,
        };
        if (
          safetyCarDeployments !== null &&
          safetyCarDeployments !== undefined
        ) {
          resultObj.safetyCars = safetyCarDeployments;
        }
        if (redFlags !== null && redFlags !== undefined) {
          resultObj.redFlags = redFlags;
        }
        if (overtakes !== null && overtakes !== undefined) {
          resultObj.overtakes = overtakes;
        }
        results.push(resultObj);
      }
    }

    // Order results by year descending
    return results.sort((a, b) => b.season - a.season);
  } catch (error) {
    console.error('Error fetching historical results:', error);
    throw error;
  }
}

async function fetchAllF1Data() {
  const nextRaceData = await fetchNextRaceData();
  if (nextRaceData.skipReason) return nextRaceData;
  const historicalRaceStats = await fetchHistoricalResults(
    nextRaceData.circuitId,
    nextRaceData.season,
  );

  // Get track historical information using Azure OpenAI
  const trackHistory = [];
  try {
    for (const { code, name } of SUPPORTED_LANGUAGES) {
      const history = await getTrackHistoricalInfo(
        nextRaceData.circuitName,
        nextRaceData.raceName,
        nextRaceData.location,
        name,
      );
      if (history) {
        trackHistory.push({ lang: code, text: history });
      }
    }
  } catch (error) {
    console.warn('Failed to get track historical information:', error);
  }

  return {
    ...nextRaceData,
    historicalRaceStats,
    trackHistory,
  };
}

module.exports = {
  fetchNextRaceData,
  fetchHistoricalResults,
  fetchAllF1Data,
  fetchRaceInterruptionData,
  fetchOvertakeData,
};

/**
 * Helper function for API requests
 * @private
 */
async function fetchWithErrorHandling(url) {
  await sleep(OPENF1_REQUEST_DELAY_MS);

  let response = await fetch(url);
  if (response.status === 429) {
    await sleep(OPENF1_429_RETRY_DELAY_MS);
    response = await fetch(url);
  }

  if (!response.ok) {
    throw new Error(`API request failed: ${response.status}`);
  }

  return response.json();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Helper function to get meeting key from OpenF1 API
 * @private
 */
async function getMeetingKey(year, raceName) {
  try {
    const url = `${OPENF1_API_BASE}/v1/meetings?meeting_name=${encodeURIComponent(raceName)}&year=${year}`;
    const meetings = await fetchWithErrorHandling(url);
    const meeting = meetings.find((m) =>
      m.meeting_name?.toLowerCase().includes(raceName.toLowerCase()),
    );
    return meeting?.meeting_key || null;
  } catch (error) {
    console.warn('Error fetching meeting key:', error);
    return null;
  }
}

/**
 * Helper function to get session key from OpenF1 API
 * @private
 */
async function getSessionKey(meetingKey) {
  try {
    const url = `${OPENF1_API_BASE}/v1/sessions?meeting_key=${meetingKey}&session_name=Race`;
    const sessions = await fetchWithErrorHandling(url);
    if (!Array.isArray(sessions) || sessions.length === 0) return null;

    const raceSession = sessions.find((s) => s.session_name === 'Race');
    return raceSession?.session_key || null;
  } catch (error) {
    console.warn('Error fetching session key:', error);
    return null;
  }
}

/**
 * Helper function to fetch safety car deployments
 * @private
 */
async function fetchSafetyCarData(sessionKey) {
  try {
    const url = `${OPENF1_API_BASE}/v1/race_control?session_key=${sessionKey}&category=SafetyCar`;
    const scMsgs = await fetchWithErrorHandling(url);
    return scMsgs.filter((msg) =>
      msg.message?.toUpperCase().includes('DEPLOYED'),
    ).length;
  } catch (error) {
    console.warn('Error fetching Safety Car deployments:', error);
    return null;
  }
}

/**
 * Helper function to fetch red flag data
 * @private
 */
async function fetchRedFlagData(sessionKey) {
  try {
    const url = `${OPENF1_API_BASE}/v1/race_control?session_key=${sessionKey}&flag=RED`;
    const rfMsgs = await fetchWithErrorHandling(url);
    return Array.isArray(rfMsgs) ? rfMsgs.length : null;
  } catch (error) {
    console.warn('Error fetching Red Flags:', error);
    return null;
  }
}
