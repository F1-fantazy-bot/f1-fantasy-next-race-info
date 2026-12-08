const assert = require('node:assert/strict');
const { test } = require('node:test');
const storage = require('../src/azureBlobStorageService');
const telegram = require('../src/telegramService');
const ai = require('../src/azureOpenAiService');
const wikipedia = require('../src/wikipediaCircuitImageService');

function race(season, round, date) {
  return {
    season: String(season),
    round: String(round),
    raceName: 'Fixture Grand Prix',
    date,
    time: '12:00:00Z',
    Circuit: {
      circuitId: 'fixture',
      circuitName: 'Fixture Circuit',
      url: 'https://example.com',
      Location: {},
    },
  };
}

function cache(season, races, total = races.length) {
  return {
    fetchedAt: '2026-03-01T00:00:00Z',
    MRData: {
      limit: '100',
      offset: '0',
      total: String(total),
      RaceTable: { season: String(season), Races: races },
    },
  };
}

test('handles offseason, calendar, rollover, and upload outcomes', async (t) => {
  const opener = race(2026, 1, '2026-03-08');
  const finale = race(2026, 2, '2026-12-06');
  const nextOpener = race(2027, 1, '2027-03-14');
  const currentCalendar = cache(2026, [opener, finale]);
  const missingBlob = Object.assign(new Error('Blob not found'), {
    code: 'BlobNotFound',
  });
  let blobs;
  let uploadFails;

  const reads = t.mock.method(storage, 'readJsonFromBlob', async (path) => {
    if (blobs.has(path)) return blobs.get(path);
    throw missingBlob;
  });
  const upload = t.mock.method(storage, 'uploadJsonToBlob', async () => {
    if (uploadFails) throw new Error('Storage unavailable');
  });
  const success = t.mock.method(
    telegram,
    'sendTelegramMessage',
    async () => {},
  );
  const alert = t.mock.method(
    telegram,
    'sendTelegramErrorMessage',
    async () => {},
  );
  const image = t.mock.method(wikipedia, 'fetchCircuitImage', async () => null);
  t.mock.method(ai, 'getTrackHistoricalInfo', async () => null);
  const log = t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const { main } = require('../index');

  const results = [1, 2, 3].map((position) => ({
    position: String(position),
    grid: String(position),
    status: 'Finished',
    Driver: {
      driverId: `driver-${position}`,
      givenName: 'Test',
      familyName: 'Driver',
    },
    Constructor: { name: 'Test', constructorId: 'test' },
  }));
  const reset = (date) => {
    t.mock.timers.setTime(Date.parse(date));
    blobs = new Map([
      ['jolpica/calendar.json', currentCalendar],
      ['jolpica/calendar/2027.json', cache(2027, [nextOpener])],
    ]);
    uploadFails = false;
    for (let year = 2016; year <= 2026; year++) {
      const historicalRace = race(year, 1, `${year}-06-01`);
      historicalRace.Circuit.circuitId = 'different-circuit';
      historicalRace.Results = results;
      blobs.set(
        `jolpica/results/${year}.json`,
        cache(year, [historicalRace], 3),
      );
    }
    for (const mock of [reads, upload, success, alert, image, log]) {
      mock.mock.resetCalls();
    }
  };

  await t.test(
    'logs the completed season and exits without writes or messages',
    async () => {
      reset('2026-12-07T00:00:00Z');
      assert.equal(await main(), 0);
      assert.match(log.mock.calls[0].arguments[0], /2026 season complete/);
      assert.equal(reads.mock.callCount(), 1);
      for (const mock of [upload, success, alert, image]) {
        assert.equal(mock.mock.callCount(), 0);
      }
    },
  );

  await t.test('handles the finale in progress as a quiet skip', async () => {
    reset('2026-12-06T14:00:00Z');
    assert.equal(await main(), 0);
    assert.match(log.mock.calls[0].arguments[0], /finale has started/);
    assert.equal(upload.mock.callCount(), 0);
    assert.equal(success.mock.callCount(), 0);
    assert.equal(alert.mock.callCount(), 0);
  });

  await t.test(
    'alerts for a missing start time even with a later timed race',
    async () => {
      reset('2026-03-01T00:00:00Z');
      blobs.set(
        'jolpica/calendar.json',
        cache(2026, [{ ...opener, time: undefined }, finale]),
      );
      assert.equal(await main(), 1);
      assert.equal(alert.mock.callCount(), 1);
      assert.match(
        alert.mock.calls[0].arguments[0],
        /calendar for 2026 is missing the start time/,
      );
      assert.equal(upload.mock.callCount(), 0);
    },
  );

  await t.test(
    'alerts for missing and incomplete calendars after a scheduled finale',
    async () => {
      reset('2026-12-07T00:00:00Z');
      blobs.delete('jolpica/calendar.json');
      assert.equal(await main(), 1);
      assert.match(
        alert.mock.calls[0].arguments[0],
        /calendar for 2026: Blob not found/,
      );
      blobs.set('jolpica/calendar.json', cache(2026, [opener, finale], 3));
      assert.equal(await main(), 1);
      assert.match(
        alert.mock.calls[1].arguments[0],
        /Incomplete Jolpica calendar/,
      );
      assert.equal(upload.mock.callCount(), 0);
    },
  );

  await t.test(
    'publishes the next race during a gap in the season',
    async () => {
      reset('2026-08-03T00:00:00Z');
      assert.equal(await main(), 0);
      assert.equal(upload.mock.callCount(), 1);
      assert.equal(JSON.parse(upload.mock.calls[0].arguments[0]).round, 2);
      assert.equal(alert.mock.callCount(), 0);
    },
  );

  await t.test(
    'publishes the next season opener before the first January refresh',
    async () => {
      reset('2027-01-01T00:00:00Z');
      assert.equal(await main(), 0);
      assert.equal(upload.mock.callCount(), 1);
      assert.equal(JSON.parse(upload.mock.calls[0].arguments[0]).season, 2027);
      assert.equal(alert.mock.callCount(), 0);
    },
  );

  await t.test(
    'labels a storage write failure as an upload error',
    async () => {
      reset('2026-03-01T00:00:00Z');
      uploadFails = true;
      assert.equal(await main(), 1);
      assert.match(
        alert.mock.calls[0].arguments[0],
        /Failed to upload race data to Azure Blob Storage/,
      );
      assert.equal(success.mock.callCount(), 0);
    },
  );
});
