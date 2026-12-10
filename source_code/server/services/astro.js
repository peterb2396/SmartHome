const axios  = require('axios');
const moment = require('moment');
const cron   = require('node-cron');
const settingsSvc = require('./settings');
const calendar    = require('./calendar');

// ── Location ───────────────────────────────────────────────────────────────────
const LAT = 41.722034;  // Wellsboro, PA
const LNG = -77.263969;
const TZ  = 'America/New_York';

const ASTRO_URL = `https://api.sunrise-sunset.org/json?lat=${LAT}&lng=${LNG}&formatted=0`;

let eveningDark  = null;
let morningLight = null;

// Shared cron options
const CRON_OPTS = { scheduled: true, timezone: TZ };

// ── Core fetch ──────────────────────────────────────────────────────────────────
async function fetchAstroData() {
  try {
    const { data } = await axios.get(ASTRO_URL, { timeout: 10000 });
    const { sunset, sunrise, astronomical_twilight_end, astronomical_twilight_begin } = data.results;

    const now = moment();
    eveningDark  = moment.utc(sunset).local();
    morningLight = moment.utc(sunrise).local();

    // If we've passed today's sunset, advance sunrise to tomorrow
    if (now.isAfter(eveningDark)) morningLight.add(1, 'day');

    const astroEnd   = moment.utc(astronomical_twilight_end).local();
    const astroBegin = moment.utc(astronomical_twilight_begin).local();
    if (now.isAfter(astroEnd)) astroBegin.add(1, 'day');

    await settingsSvc.updateSetting('stargazingStart', astroEnd.format('h:mm'));
    await settingsSvc.updateSetting('stargazingEnd',   astroBegin.format('h:mm'));
    await settingsSvc.updateSetting('sunset',  eveningDark.format('h:mm'));
    await settingsSvc.updateSetting('sunrise', morningLight.format('h:mm'));

    console.log(`[Astro] Sunrise: ${morningLight.format('h:mm A')}  Sunset: ${eveningDark.format('h:mm A')}`);
  } catch (err) {
    console.error('[Astro] Error fetching data:', err.message);
  }
}

function isAfterSunset() {
  if (!morningLight || !eveningDark) return false;
  return !moment().isBetween(morningLight, eveningDark);
}

// ── Sunrise/sunset for any date, computed locally ─────────────────────────────
// The fetch above only covers today, in mutable module state. Schedules
// (deviceSchedules.js) need any date and must work with the API down, so
// this is the standard almanac algorithm (USNO "Almanac for Computers",
// official zenith 90°50′) for this house's LAT/LNG — within a minute or so
// of sunrise-sunset.org. Returns local moments on `date`'s calendar day.
const RAD = Math.PI / 180;
const SUN_ZENITH = 90.833;
const mod = (x, m) => ((x % m) + m) % m;

function sunEvent(day, rising) {
  const lngHour = LNG / 15;
  const t = day.dayOfYear() + ((rising ? 6 : 18) - lngHour) / 24;
  const M = 0.9856 * t - 3.289; // mean anomaly
  const L = mod(M + 1.916 * Math.sin(M * RAD) + 0.020 * Math.sin(2 * M * RAD) + 282.634, 360); // true longitude
  let RA = mod(Math.atan(0.91764 * Math.tan(L * RAD)) / RAD, 360);
  RA = (RA + Math.floor(L / 90) * 90 - Math.floor(RA / 90) * 90) / 15; // into L's quadrant, in hours
  const sinDec = 0.39782 * Math.sin(L * RAD);
  const cosDec = Math.cos(Math.asin(sinDec));
  const cosH = (Math.cos(SUN_ZENITH * RAD) - sinDec * Math.sin(LAT * RAD)) / (cosDec * Math.cos(LAT * RAD));
  const H = (rising ? 360 - Math.acos(cosH) / RAD : Math.acos(cosH) / RAD) / 15; // |cosH| > 1 only past the Arctic Circle
  const ut = mod(H + RA - 0.06571 * t - 6.622 - lngHour, 24);
  const event = moment.utc([day.year(), day.month(), day.date()]).add(ut * 3600000, 'ms').local();
  // `ut` wraps at 24h — a summer sunset after 8 PM EDT is past midnight
  // UTC and lands on the previous local day; move it back onto `day`.
  return event.add(day.diff(moment(event).startOf('day'), 'days'), 'days');
}

function sunTimes(date = new Date()) {
  const day = moment(date).startOf('day');
  return { sunrise: sunEvent(day, true), sunset: sunEvent(day, false) };
}

// ── Weather helper ──────────────────────────────────────────────────────────────
/**
 * Fetch the hourly forecast starting the given date.
 * @param {Date} date
 * @param {number} days How many calendar days to pull, starting at `date`
 *   (default 1). The dial's outdoor-conditions cache needs 2 — a +9h
 *   forecast point requested late in the evening can fall after midnight,
 *   into the next calendar day's rows.
 * @returns {Promise<{times:string[], temps:number[], codes:number[], precipProbs:number[], isDay:number[]}>}
 *   codes are Open-Meteo's WMO weather codes (see weatherCategory() below
 *   for how those get simplified for the dial); precipProbs are 0-100%;
 *   isDay is 1 between that hour's actual sunrise and sunset, else 0.
 */
async function getHourlyForecast(date, days = 1) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const endDate = new Date(date);
  endDate.setDate(endDate.getDate() + (days - 1));
  const ey = endDate.getFullYear();
  const em = String(endDate.getMonth() + 1).padStart(2, '0');
  const ed = String(endDate.getDate()).padStart(2, '0');
  const url =
    `https://api.open-meteo.com/v1/forecast` +
    `?latitude=${LAT}&longitude=${LNG}` +
    `&hourly=temperature_2m,weathercode,precipitation_probability,is_day&temperature_unit=fahrenheit` +
    `&timezone=${encodeURIComponent(TZ)}` +
    `&start_date=${y}-${m}-${d}&end_date=${ey}-${em}-${ed}`;

  // Hard 10s timeout — this is a background job, never let it hang
  const { data } = await axios.get(url, { timeout: 10000 });
  return {
    times: data?.hourly?.time || [],
    temps: data?.hourly?.temperature_2m || [],
    codes: data?.hourly?.weathercode || [],
    precipProbs: data?.hourly?.precipitation_probability || [],
    isDay: data?.hourly?.is_day || [],
  };
}

// Simplifies Open-Meteo's ~30-value WMO weather code table down to the
// small set of icon categories dial_node.ino actually knows how to draw
// (0=clear, 1=partlyCloudy, 2=cloudy, 3=fog, 4=drizzle, 5=rain, 6=snow,
// 7=thunderstorm, 8=clearNight, 9=partlyCloudyNight — 0/1 after dark,
// drawn with a moon instead of the sun; isDay is Open-Meteo's own per-hour
// flag, so "night" follows the real sunset, not a fixed clock hour, and a
// missing flag reads as day) — done here, once, server-side, so the dial
// only ever carries this one small enum over the wire and never needs its
// own copy of the full WMO table. Unrecognized codes fall back to "cloudy"
// (a safe, unremarkable default) rather than guessing something more
// specific that might be wrong.
function weatherCategory(code, isDay = 1) {
  if (code === 0 || code === 1) return isDay === 0 ? 8 : 0; // clear sky / mainly clear
  if (code === 2) return isDay === 0 ? 9 : 1; // partly cloudy
  if (code === 3) return 2;                // overcast
  if (code === 45 || code === 48) return 3; // fog / rime fog
  if ([51, 53, 55, 56, 57].includes(code)) return 4;         // drizzle (incl. freezing)
  if ([61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return 5; // rain + rain showers (incl. freezing)
  if ([71, 73, 75, 77, 85, 86].includes(code)) return 6;     // snow + snow showers
  if ([95, 96, 99].includes(code)) return 7;                 // thunderstorm (+ hail)
  return 2;
}

async function getTempFAt7am(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const { times, temps } = await getHourlyForecast(date);
  const target = `${y}-${m}-${d}T07:00`;
  const idx = times.indexOf(target);
  if (idx === -1) throw new Error(`No 07:00 reading for ${target}`);
  return temps[idx];
}

// ── Outdoor conditions cache — for RS485 dial nodes (rs485.js) ───────────────────
// getHourlyForecast() above fetches live every call, which is fine for the
// existing cron/car-start use, but a dial's fast poll loop needs an instant
// value with no internet round-trip — that's also what keeps a dial's
// weather display working while the Pi itself is offline (there's no such
// thing as offline weather, but "last known reading" degrades gracefully
// instead of the dial hanging on a fetch or showing nothing).
// weatherCategory: see getHourlyForecast()'s own comment above.
// rainHour: hour-of-day (0-23) the FIRST hour still remaining TODAY crosses
// RAIN_PROBABILITY_THRESHOLD, or null if nothing today does — deliberately
// never looks into tomorrow, matching what "will it rain today" actually
// means asked at any hour, including late evening.
// forecast: up to 3 entries, [{ hoursAhead: 3|6|9, tempF, weatherCategory }],
// computed relative to whenever this last refreshed — a few hours stale
// during a real Pi/internet outage the same way tempF already tolerates.
let cachedOutdoor = { tempF: null, weatherCategory: 2, fetchedAt: 0, rainHour: null, forecast: [] };
const OUTDOOR_CACHE_MAX_AGE_MS = 2 * 60 * 60 * 1000; // stale past this, but still shown (flagged stale)
const RAIN_PROBABILITY_THRESHOLD = 40; // % — below this, today doesn't get flagged as a rain day

function hourKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}T${String(date.getHours()).padStart(2, '0')}:00`;
}

async function refreshOutdoorCacheOnce() {
  const now = new Date();
  // 2 days, not 1 — see getHourlyForecast()'s param comment: a +9h point
  // requested in the evening can land after midnight.
  const { times, temps, codes, precipProbs, isDay } = await getHourlyForecast(now, 2);
  const nowIdx = times.indexOf(hourKey(now));
  if (nowIdx === -1) return; // API didn't have this exact hour — leave the last known cache alone rather than clobber it with nothing

  const forecast = [3, 6, 9].map(hoursAhead => {
    const idx = times.indexOf(hourKey(new Date(now.getTime() + hoursAhead * 60 * 60 * 1000)));
    return idx === -1 ? null : { hoursAhead, tempF: temps[idx], weatherCategory: weatherCategory(codes[idx], isDay[idx]) };
  }).filter(Boolean);

  let rainHour = null;
  const todayStr = hourKey(now).slice(0, 10);
  for (let i = nowIdx; i < times.length && times[i].startsWith(todayStr); i++) {
    if ((precipProbs[i] ?? 0) >= RAIN_PROBABILITY_THRESHOLD) {
      rainHour = new Date(times[i]).getHours();
      break;
    }
  }

  cachedOutdoor = { tempF: temps[nowIdx], weatherCategory: weatherCategory(codes[nowIdx], isDay[nowIdx]), fetchedAt: Date.now(), rainHour, forecast };
}

// Real-world evidence: this reliably failed with 503s every single hour,
// on the hour — the exact same URL/params succeed fine when tried again
// moments later, so this isn't a bad request, it's the classic "thundering
// herd" problem: this used to be scheduled for :00 exactly (see
// scheduleCronJobs()), the single most congested instant for any free
// public API, since an enormous number of OTHER cron jobs worldwide are
// also scheduled for the top of the hour and all hit it simultaneously.
// Moving off :00 (below) fixes most of it on its own; this one retry after
// a short backoff mops up whatever's left, since a load spike like that
// typically clears within seconds, not the hour you'd otherwise wait for
// the next scheduled attempt.
async function refreshOutdoorCache() {
  try {
    await refreshOutdoorCacheOnce();
  } catch (err) {
    await new Promise(resolve => setTimeout(resolve, 15000));
    try {
      await refreshOutdoorCacheOnce();
    } catch (err2) {
      console.warn('[Astro] Outdoor cache refresh failed twice in a row (keeping last known value):', err2.message);
    }
  }
}

// tempF is null only if we've never once successfully fetched since boot;
// stale means "still the last real reading, just old." weatherCategory/
// rainHour/forecast — see cachedOutdoor's own comment above for what each
// means; they share tempF's same staleness rather than getting their own,
// since they all come from the same refresh.
function getCachedOutdoorConditions() {
  return {
    tempF: cachedOutdoor.tempF,
    weatherCategory: cachedOutdoor.weatherCategory,
    rainHour: cachedOutdoor.rainHour,
    forecast: cachedOutdoor.forecast,
    stale: cachedOutdoor.tempF === null || (Date.now() - cachedOutdoor.fetchedAt) > OUTDOOR_CACHE_MAX_AGE_MS,
  };
}

// ── Car start helper ────────────────────────────────────────────────────────────
async function maybeStartCar(tag) {
  const now = new Date();
  try {
    if (!calendar.shouldRunToday(now)) {
      console.log(`[AutoStart] Skip (${tag}): not an eligible workday.`);
      return;
    }
    const tempF = await getTempFAt7am(now);
    const triggers = tempF < 60 || tempF > 80;
    if (!triggers) {
      console.log(`[AutoStart] Skip (${tag}): temp ${tempF}°F is comfortable (60–80°F).`);
      return;
    }
    console.log(`[AutoStart] Conditions met (${tag}). Temp ${tempF}°F. Queuing car start.`);
    const { queueCommand } = require('./vehicleQueue');
    // Fire-and-forget — do NOT await this. queueCommand waits up to 35s for the
    // car to respond, which exceeds Render's 30s request timeout and causes a 504.
    // The cron callback returns immediately; the promise resolves in the background.
    queueCommand('SUBURBAN', 'start').then(result => {
      if (result.ok) {
        console.log(`[AutoStart] Car started successfully (${tag}).`);
      } else if (result.timeout) {
        console.warn(`[AutoStart] Car did not respond in time (${tag}). May not be in range.`);
      } else {
        console.warn(`[AutoStart] Car start failed (${tag}): ${result.message}`);
      }
    }).catch(err => {
      console.error(`[AutoStart] queueCommand error (${tag}):`, err.message);
    });
  } catch (err) {
    // Must catch everything — a cron callback must never throw an unhandled rejection
    console.error(`[AutoStart] Error (${tag}):`, err.message);
  }
}

// ── Cron jobs ───────────────────────────────────────────────────────────────────
function scheduleCronJobs() {
  // Refresh astro data + SmartThings token at midnight
  cron.schedule('0 0 * * *', async () => {
    console.log('[Cron] Midnight maintenance');
    try {
      await fetchAstroData();
      const smartthings = require('./smartthings');
      await smartthings.refreshToken();
    } catch (err) {
      console.error('[Cron] Midnight maintenance error:', err.message);
    }
  }, CRON_OPTS);

  // Keep the dial nodes' outdoor-conditions cache fresh — see
  // refreshOutdoorCache()'s comment above. Deliberately NOT :00 — see that
  // comment for why the exact top of the hour is the worst possible time
  // to hit a free public API.
  cron.schedule('6 * * * *', refreshOutdoorCache, CRON_OPTS);

  // Auto-start car at 7:00 AM — await so unhandled rejections can't escape
//   cron.schedule('0 7 * * *', async () => {
//     console.log('[Cron] 07:00 triggered');
//     await maybeStartCar('07:00');
//   }, CRON_OPTS);

//   // Retry at 7:11 AM
//   cron.schedule('11 7 * * *', async () => {
//     console.log('[Cron] 07:11 triggered');
//     await maybeStartCar('07:11');
//   }, CRON_OPTS);
}

// ── Ping keepalive ───────────────────────────────────────────────────────────────
// Keeps Render from spinning down. Always hits /ping specifically — it's
// a one-liner that returns Date.now(), no DB, no downstream calls, never slow.
// That way a slow lights/sensor request can't cause a ping 504.
function schedulePing() {
  const rawUrl = process.env.PING_URL;
  if (!rawUrl) {
    console.log('[Ping] PING_URL not set, skipping.');
    return;
  }

  const url = rawUrl.replace(/\/$/, '') + '/ping';

  const ping = () =>
    axios.get(url, { timeout: 8000 })
      .then(r => console.log('[Ping] ok', r.data))
      .catch(err => {
        console.warn('[Ping] failed:', err.message);
        // Back off 5s and retry once quietly — don't cascade
        setTimeout(() => axios.get(url, { timeout: 8000 }).catch(() => {}), 5000);
      });

  cron.schedule('*/10 * * * *', ping, CRON_OPTS);
  ping();
}

async function init() {
  await fetchAstroData();
  await refreshOutdoorCache(); // populate before anything polls a dial, not just on the next hourly tick
  scheduleCronJobs();
  schedulePing();
}

module.exports = {
  init, fetchAstroData, isAfterSunset, sunTimes, getTempFAt7am, getHourlyForecast,
  getCachedOutdoorConditions, LAT, LNG, TZ,
};
