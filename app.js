"use strict";
/* Tesla fleet web clone — static page, no build step. Talks to Tessie either through the private
 * fleet Worker (pairing key in localStorage) or directly with a manual token.
 * No hardcoded home location ships in these files (privacy): the user sets it
 * in Settings via address lookup, pick-on-map, or manual coordinates. */

const KNOWN_CARS = [
  { vin: "5YJ3E1EA2JF051492", name: "Caroline's whip", img: "cars/car_whip.jpg",   imgMap: "cars/car_whip.png" },
  { vin: "5YJ3E1EA9SF060398", name: "Miracle Whip",    img: "cars/car_miracle.jpg",  imgMap: "cars/car_miracle.png" },
];

/* Paid-FSD per VIN. Tessie's API does not expose FSD purchase status, so this
 * is a static map — flip per car here if a car's status changes. */
const FSD_VINS = new Set([
  "5YJ3E1EA2JF051492",
  "5YJ3E1EA9SF060398",
]);

/* Wheel overlay specs, fractions of photo width/height (from wheel_specs.json).
 * Photos face right (nose at +x). */
const WHEEL_SPECS = {
  "5YJ3E1EA2JF051492": [{ cx: 0.806, cy: 0.722, r: 0.077 }, { cx: 0.199, cy: 0.724, r: 0.075 }],
  "5YJ3E1EA9SF060398": [{ cx: 0.815, cy: 0.758, r: 0.055 }, { cx: 0.220, cy: 0.760, r: 0.057 }],
};

/* Worker mode: a private Cloudflare Worker holds the Tessie token server-side.
 * The browser only holds a pairing key in localStorage ("tesla_worker_key"),
 * shared with the car hub (same origin, westonwhite.github.io), so pairing the
 * hub via hub.html#k=… pairs this page too. The key is never in this repo.
 * Opening this page as index.html#k=<key> also pairs and strips the hash. */
const WORKER_DEFAULT = "https://tesla-fleet.smithfleet.workers.dev";
(function pairFromHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  if (!h.has("k") && !h.has("unpair")) return;
  try {
    if (h.has("unpair")) { localStorage.removeItem("tesla_worker_key"); localStorage.removeItem("tesla_worker_url"); }
    else { localStorage.setItem("tesla_worker_key", h.get("k")); if (h.get("w")) localStorage.setItem("tesla_worker_url", h.get("w")); }
  } catch (e) {}
  history.replaceState(null, "", location.pathname + location.search);
})();

const store = {
  get workerKey() { return localStorage.getItem("tesla_worker_key") || ""; },
  get workerUrl() { return (localStorage.getItem("tesla_worker_url") || WORKER_DEFAULT).replace(/\/+$/, ""); },
  /* "auto" (Worker when paired, else manual token) | "worker" | "token" */
  get source()  { return localStorage.getItem("tw_source") || "auto"; },
  set source(v) { localStorage.setItem("tw_source", v); },
  get useWorker() { return this.source === "worker" || (this.source === "auto" && !!this.workerKey); },
  get ready()   { return this.useWorker ? !!this.workerKey : !!this.token; },
  get token()   { return localStorage.getItem("tw_token") || ""; },
  set token(v)  { localStorage.setItem("tw_token", v); },
  get rate()    { const v = parseFloat(localStorage.getItem("tw_rate")); return isNaN(v) ? 0.18 : v; },
  set rate(v)   { localStorage.setItem("tw_rate", String(v)); },
  /* gas price for the fleet "vs gas car" comparison; AAA national avg Oct 2026 */
  get gasPrice() { const v = parseFloat(localStorage.getItem("tw_gas")); return isNaN(v) ? 4.37 : v; },
  set gasPrice(v) { localStorage.setItem("tw_gas", String(v)); },
  /* null until the user sets home (address lookup / pick on map / manual).
   * homeLabel is the human-readable address ("123 Main St, Tampa, FL") so
   * Settings can show what's saved. Pass label===undefined to leave it alone. */
  get homeLat() { const v = localStorage.getItem("tw_home_lat"); return v === null ? null : parseFloat(v); },
  get homeLon() { const v = localStorage.getItem("tw_home_lon"); return v === null ? null : parseFloat(v); },
  get homeLabel() { return localStorage.getItem("tw_home_label") || ""; },
  /* Where the saved home came from: "manual" (address lookup, map pick, or
   * the lat/lon fields) or "detected" (auto-detected from fleet parking).
   * Homes saved before this key existed have no source and are treated as
   * manual — they were all set by one of the manual flows. Manual ALWAYS
   * wins: detection must never overwrite a manual home. */
  get homeSource() {
    if (localStorage.getItem("tw_home_lat") === null) return null;
    return localStorage.getItem("tw_home_source") === "detected" ? "detected" : "manual";
  },
  setHome(la, lo, label) {
    localStorage.setItem("tw_home_lat", String(la));
    localStorage.setItem("tw_home_lon", String(lo));
    localStorage.setItem("tw_home_source", "manual");
    if (label !== undefined) {
      if (label) localStorage.setItem("tw_home_label", label);
      else localStorage.removeItem("tw_home_label");
    }
  },
  /* Auto-detected home. Refuses to touch a manual home; may refine its own
   * earlier detection as more drive data accumulates. */
  setDetectedHome(la, lo) {
    if (this.homeSource === "manual") return false;
    localStorage.setItem("tw_home_lat", String(la));
    localStorage.setItem("tw_home_lon", String(lo));
    localStorage.setItem("tw_home_source", "detected");
    localStorage.setItem("tw_home_label", "Detected automatically");
    return true;
  },
  dist(vin)     { const v = localStorage.getItem("tw_dist_" + vin); return v === null ? null : parseFloat(v); },
  setDist(vin, d) {
    if (d === null || d === undefined || isNaN(d)) localStorage.removeItem("tw_dist_" + vin);
    else localStorage.setItem("tw_dist_" + vin, String(d));
  },
  fix(vin) {
    const la = localStorage.getItem("tw_lat_" + vin), lo = localStorage.getItem("tw_lon_" + vin);
    if (la === null || lo === null) return null;
    return [parseFloat(la), parseFloat(lo)];
  },
  setFix(vin, la, lo) {
    if (la === null || lo === null) return;
    localStorage.setItem("tw_lat_" + vin, String(la));
    localStorage.setItem("tw_lon_" + vin, String(lo));
  },
};

/* ---------- geo ---------- */
function haversineMiles(la1, lo1, la2, lo2) {
  const R = 3958.8, p1 = la1 * Math.PI / 180, p2 = la2 * Math.PI / 180;
  const a = Math.sin((p2 - p1) / 2) ** 2 +
            Math.cos(p1) * Math.cos(p2) * Math.sin((lo2 - lo1) * Math.PI / 360) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
function compass8(deg) {
  const dirs = ["N","NE","E","SE","S","SW","W","NW"];
  return dirs[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
}
function bearing(la1, lo1, la2, lo2) {
  const p1 = la1 * Math.PI / 180, p2 = la2 * Math.PI / 180, d = (lo2 - lo1) * Math.PI / 180;
  const y = Math.sin(d) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(d);
  return ((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360;
}
function trend(prev, cur) {
  if (prev === null || cur === null) return "unknown";
  const diff = cur - prev;
  if (diff > 0.1) return "further";
  if (diff < -0.1) return "closer";
  return "holding";
}
const TREND_ARROW = { closer: "↓", further: "↑", holding: "→", unknown: "•" };

/* ---------- tessie ---------- */
async function tessie(path) {
  if (store.useWorker) {
    /* Read-only Worker passthrough: /tessie/{vin}/state|drives|charges */
    const r = await fetch(store.workerUrl + "/tessie" + path, {
      headers: { "X-Access-Key": store.workerKey, "Accept": "application/json" }, cache: "no-store",
    });
    if (!r.ok) throw new Error(r.status === 401 ? "Worker rejected the pairing key" : "Worker HTTP " + r.status);
    return r.json();
  }
  const r = await fetch("https://api.tessie.com" + path, {
    headers: { "Authorization": "Bearer " + store.token, "Accept": "application/json" },
  });
  if (!r.ok) throw new Error("Tessie HTTP " + r.status);
  return r.json();
}

/* drives cache: 15-min TTL so the 60s refresh doesn't hammer the endpoint */
const drivesCache = {};
async function getDrives(vin) {
  const c = drivesCache[vin];
  if (c && Date.now() - c.ts < 15 * 60 * 1000) return c.drives;
  let drives = [];
  try {
    const d = await tessie("/" + vin + "/drives?limit=200");
    drives = (d.results || []).map(x => ({
      startedAt: x.started_at || 0,
      dist: x.odometer_distance || 0,
      kwh: x.energy_used || 0,
      ap: x.autopilot_distance || 0,
      sLat: (x.starting_latitude === null || x.starting_latitude === undefined) ? null : x.starting_latitude,
      sLon: (x.starting_longitude === null || x.starting_longitude === undefined) ? null : x.starting_longitude,
      eLat: (x.ending_latitude === null || x.ending_latitude === undefined) ? null : x.ending_latitude,
      eLon: (x.ending_longitude === null || x.ending_longitude === undefined) ? null : x.ending_longitude,
    }));
    drivesCache[vin] = { ts: Date.now(), drives };
  } catch (e) { drives = (c && c.drives) || []; }
  return drives;
}

/* charges cache: same 15-min TTL */
const chargesCache = {};
async function getCharges(vin) {
  const c = chargesCache[vin];
  if (c && Date.now() - c.ts < 15 * 60 * 1000) return c.charges;
  let charges = [];
  try {
    const d = await tessie("/" + vin + "/charges?limit=200");
    charges = (d.results || []).map(x => ({
      startedAt: x.started_at || 0,
      added: x.energy_added || 0,
      cost: (x.cost === null || x.cost === undefined) ? null : x.cost,
    }));
    chargesCache[vin] = { ts: Date.now(), charges };
  } catch (e) { charges = (c && c.charges) || []; }
  return charges;
}

/* ---------- automatic home detection ----------
 * A fresh browser used to have NO home until someone fought through the
 * Settings flows, so the "set home" nudge fired on every launch. Instead,
 * derive home from the fleet's own data: the place cars park most often.
 * Evidence = every drive endpoint in the fetched drives (a drive ending
 * somewhere means the car parked there) plus each car's current position
 * (weighted up when parked). Points are bucketed into ~0.4 mi grid cells;
 * the fullest cell's centroid is home. Saved via setDetectedHome, which
 * never overwrites a manually set home. */
function detectHome(cars) {
  if (store.homeSource === "manual") return;
  const cells = {};
  const add = (lat, lon, w) => {
    if (lat === null || lon === null || lat === undefined || lon === undefined) return;
    const k = Math.round(lat / 0.006) + "," + Math.round(lon / 0.006);
    const c = cells[k] || (cells[k] = { n: 0, la: 0, lo: 0 });
    c.n += w; c.la += lat * w; c.lo += lon * w;
  };
  for (const car of cars) {
    const drives = (drivesCache[car.vin] && drivesCache[car.vin].drives) || [];
    for (const d of drives) { add(d.sLat, d.sLon, 1); add(d.eLat, d.eLon, 1); }
    if (car.lat !== null && car.lon !== null) add(car.lat, car.lon, car.driving ? 1 : 5);
  }
  let best = null;
  for (const k of Object.keys(cells)) {
    if (!best || cells[k].n > best.n) best = cells[k];
  }
  /* demand a real pattern (several parkings), not one stray endpoint */
  if (!best || best.n < 6) return;
  store.setDetectedHome(best.la / best.n, best.lo / best.n);
}

/* ---------- true first drive in Tessie ----------
 * The drives endpoint returns newest-first and ignores page/order params,
 * but it does honor "to": results are drives ENDING at or before the given
 * epoch (verified against the live API). So the earliest drive Tessie
 * holds is found by binary search: the newest drive ending at/before T,
 * for the smallest T that returns anything, is the car's first drive
 * (a car's drives never overlap, so earliest-ending = earliest-started).
 * ~22 one-drive requests, run once per car and cached in localStorage
 * for 30 days — the first drive can only change if Tessie imports older
 * history. Returns started_at epoch secs, or null on any failure. */
const firstDriveCache = {};
async function getFirstDrive(vin) {
  if (firstDriveCache[vin] !== undefined) return firstDriveCache[vin];
  try {
    const cached = parseFloat(localStorage.getItem("tw_first_" + vin));
    const cachedAt = parseFloat(localStorage.getItem("tw_first_at_" + vin));
    if (!isNaN(cached) && cached > 0 && !isNaN(cachedAt) &&
        Date.now() - cachedAt < 30 * 24 * 3600 * 1000) {
      firstDriveCache[vin] = cached;
      return cached;
    }
  } catch (e) { /* storage hiccup: fall through to the search */ }
  let found = null;
  try {
    let lo = Date.UTC(2013, 0, 1) / 1000;           /* no drives end before this */
    let hi = Math.floor(Date.now() / 1000);          /* the newest drive ends by now */
    let best = null;
    while (hi - lo > 90) {
      const mid = Math.floor((lo + hi) / 2);
      const d = await tessie("/" + vin + "/drives?limit=1&to=" + mid);
      const r = (d.results || [])[0];
      if (r) { best = r; hi = mid; } else { lo = mid; }
    }
    if (best && best.started_at) found = best.started_at;
  } catch (e) { found = null; }
  if (found !== null) {
    try {
      localStorage.setItem("tw_first_" + vin, String(found));
      localStorage.setItem("tw_first_at_" + vin, String(Date.now()));
    } catch (e) { /* non-fatal */ }
  }
  firstDriveCache[vin] = found;
  return found;
}

/* first of the current month, browser-local, epoch seconds */
function monthStartSecs() {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), 1).getTime() / 1000;
}

/* Month-to-date: Autopilot/FSD % (Tesla's autopilot_distance includes FSD —
   the API can't split basic AP from FSD), kWh charged + est. cost, kWh used. */
function computeMonth(drives, charges, rate) {
  const start = monthStartSecs();
  const md = drives.filter(d => d.startedAt >= start && d.dist > 0);
  const totalMi = md.reduce((s, d) => s + d.dist, 0);
  const autopilotPct = totalMi > 0
    ? md.reduce((s, d) => s + Math.min(d.ap, d.dist), 0) / totalMi * 100 : null;
  const mc = charges.filter(c => c.startedAt >= start && c.added > 0);
  const kwhAdded = mc.length ? mc.reduce((s, c) => s + c.added, 0) : null;
  const kwhUsed = md.length ? md.reduce((s, d) => s + d.kwh, 0) : null;
  const earliest = drives.filter(d => d.startedAt > 0).reduce((m, d) => Math.min(m, d.startedAt), Infinity);
  return {
    autopilotPct,
    kwhAdded,
    kwhUsed,
    /* cost is based on DRIVING energy (always present when the car drove),
     * not charge sessions (a car can drive all month without a logged charge) */
    estCost: kwhUsed !== null ? kwhUsed * rate : null,
    hasData: md.length > 0 || mc.length > 0,
    driveMiles: totalMi,
    /* same honesty rule as the year: if the fetched drives do not reach
     * back to the 1st, month totals are minimums, not the full month */
    truncated: earliest !== Infinity && earliest > start,
  };
}

/* Jan 1 of the current year, browser-local, epoch seconds */
function yearStartSecs() {
  const n = new Date();
  return new Date(n.getFullYear(), 0, 1).getTime() / 1000;
}

/* Year-to-date: same math as computeMonth (driving energy × rate),
 * from Jan 1. truncated is true when the earliest fetched drive is
 * after Jan 1, i.e. the 200-drive fetch window does not cover the
 * whole year, so totals are lower bounds, never full-year claims. */
function computeYear(drives, charges, rate) {
  const start = yearStartSecs();
  const yd = drives.filter(d => d.startedAt >= start && d.dist > 0);
  const totalMi = yd.reduce((s, d) => s + d.dist, 0);
  const autopilotPct = totalMi > 0
    ? yd.reduce((s, d) => s + Math.min(d.ap, d.dist), 0) / totalMi * 100 : null;
  const yc = charges.filter(c => c.startedAt >= start && c.added > 0);
  const kwhAdded = yc.length ? yc.reduce((s, c) => s + c.added, 0) : null;
  const kwhUsed = yd.length ? yd.reduce((s, d) => s + d.kwh, 0) : null;
  const earliest = drives.filter(d => d.startedAt > 0).reduce((m, d) => Math.min(m, d.startedAt), Infinity);
  return {
    autopilotPct,
    kwhAdded,
    kwhUsed,
    estCost: kwhUsed !== null ? kwhUsed * rate : null,
    hasData: yd.length > 0 || yc.length > 0,
    driveMiles: totalMi,
    truncated: earliest !== Infinity && earliest > start,
  };
}

function computeStats(drives, odometer, lifetimeChargedKwh) {
  const weekAgo = Date.now() / 1000 - 7 * 86400;
  const week = drives.filter(d => d.startedAt >= weekAgo && d.dist > 0);
  const sevenDayMiles = week.length ? week.reduce((s, d) => s + d.dist, 0) : null;
  const eff = week.filter(d => d.dist >= 1);
  const effDist = eff.reduce((s, d) => s + d.dist, 0);
  const whPerMile = eff.length && effDist > 0
    ? eff.reduce((s, d) => s + d.kwh, 0) / effDist * 1000 : null;
  return { sevenDayMiles, whPerMile, odometer, lifetimeChargedKwh };
}

async function poll() {
  const fetched = [];
  for (const kc of KNOWN_CARS) {
    let raw = null;
    try { raw = await tessie("/" + kc.vin + "/state"); } catch (e) { raw = null; }
    const drives = await getDrives(kc.vin);
    const charges = await getCharges(kc.vin);
    const firstDrive = await getFirstDrive(kc.vin);
    fetched.push({ kc, raw, drives, charges, firstDrive });
  }
  /* Detect home BEFORE building the cards, so distance-from-home works
   * on the very first load of a fresh browser, not one refresh later.
   * detectHome reads drive endpoints from drivesCache (just populated)
   * plus these current positions. Never overwrites a manual home. */
  detectHome(fetched.map(f => {
    const ds = (f.raw && f.raw.drive_state) || {};
    return {
      vin: f.kc.vin,
      lat: (ds.latitude === null || ds.latitude === undefined) ? null : ds.latitude,
      lon: (ds.longitude === null || ds.longitude === undefined) ? null : ds.longitude,
      driving: ds.shift_state === "D",
    };
  }));
  return fetched.map(f => buildCar(f.kc, f.raw, f.drives, f.charges, f.firstDrive));
}

function buildCar(kc, raw, drives, charges, firstDriveTs) {
  const cs = (raw && raw.charge_state) || {};
  const ds = (raw && raw.drive_state) || {};
  const vs = (raw && raw.vehicle_state) || {};
  const mi = vs.media_info || {};
  const num = (o, k) => (o && o[k] !== null && o[k] !== undefined) ? o[k] : null;
  const batteryPct = num(cs, "battery_level");
  const chargingState = cs.charging_state || null;
  /* Tesla's own rated-range estimate (mi remaining) + remaining energy (kWh):
   * used to derive the estimated full-battery range shown next to battery %. */
  const estRange = num(cs, "est_battery_range");
  const energyRem = num(cs, "energy_remaining");
  const speedMph = num(ds, "speed");
  const shiftState = ds.shift_state || null;
  const driving = shiftState === "D" || (speedMph !== null && speedMph > 0);
  let lat = num(ds, "latitude"), lon = num(ds, "longitude");
  const hLat = store.homeLat, hLon = store.homeLon;
  const miles = (lat !== null && lon !== null && hLat !== null && hLon !== null)
    ? haversineMiles(hLat, hLon, lat, lon) : null;
  const tr = trend(store.dist(kc.vin), miles);
  let headingDeg = num(ds, "heading");
  if (headingDeg === null && lat !== null && lon !== null) {
    const prev = store.fix(kc.vin);
    if (prev && (prev[0] !== lat || prev[1] !== lon)) headingDeg = bearing(prev[0], prev[1], lat, lon);
  }
  store.setDist(kc.vin, miles);
  store.setFix(kc.vin, lat, lon);
  // now playing: only when media is active with track info
  let nowPlaying = null;
  const pstat = mi.media_playback_status || null;
  if ((pstat === "Playing" || pstat === "Paused") && mi.now_playing_title) {
    nowPlaying = mi.now_playing_artist
      ? mi.now_playing_artist + " – " + mi.now_playing_title
      : mi.now_playing_title;
  }
  const stats = computeStats(
    drives || [],
    num(vs, "odometer"),
    num(cs, "lifetime_energy_charged")
  );
  const month = computeMonth(drives || [], charges || [], store.rate);
  const year = computeYear(drives || [], charges || [], store.rate);
  /* First drive in Tessie: getFirstDrive binary-searches the drives
   * endpoint's "to" filter for the TRUE earliest drive Tessie holds
   * (v20 wrongly showed the earliest of the 200 most recent, which for
   * a long-history car read Aug 2026 when the real first drive is in 2023).
   * It is NOT a purchase date. If the search fails, fall back to the
   * earliest fetched drive, labelled as window-only when the fetch hit
   * the 200-drive limit. */
  let firstAvailable = null;
  if (firstDriveTs) {
    firstAvailable = {
      date: new Date(firstDriveTs * 1000).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" }),
      windowOnly: false,
    };
  } else {
    const fd = (drives || []).filter(d => d.startedAt > 0)
      .reduce((m, d) => Math.min(m, d.startedAt), Infinity);
    if (fd !== Infinity) {
      firstAvailable = {
        date: new Date(fd * 1000).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" }),
        windowOnly: (drives || []).length >= 200,
      };
    }
  }
  return {
    vin: kc.vin, name: kc.name, img: kc.img, imgMap: kc.imgMap,
    year, firstAvailable,
    batteryPct, chargingState, driving, speedMph, headingDeg,
    estRange, energyRem,
    compass: headingDeg !== null ? compass8(headingDeg) : null,
    lat, lon, miles, trend: tr, nowPlaying, stats, month,
    error: raw ? null : "No state from Tessie",
  };
}

function batteryText(c) {
  if (c.batteryPct === null) return null;
  return c.chargingState === "Charging" ? "⚡Charging " + c.batteryPct + "%" : c.batteryPct + "%";
}
/* Color-coded battery % text: green ≥50, yellow 30–49, red <30. */
function batteryClass(c) {
  if (c.batteryPct === null) return null;
  if (c.batteryPct < 30) return "batt-r";
  if (c.batteryPct < 50) return "batt-y";
  return "batt-g";
}
function batteryHtml(c) {
  const t = batteryText(c), cls = batteryClass(c);
  if (!t || !cls) return "";
  const r = fullRangeMi(c);
  return '<span class="' + cls + '">' + escapeHtml(t) + "</span>" +
    (r !== null ? ' <span class="range">~' + r + ' mi full</span>' : "");
}
/* Estimated miles on a full battery, shown next to the battery %.
 * Prefers Tesla's own rated estimate scaled to 100%; falls back to
 * remaining-energy / recent (7-day) efficiency when the estimate is absent. */
function fullRangeMi(c) {
  const pct = c.batteryPct;
  if (pct === null || pct <= 0) return null;
  if (c.estRange !== null && c.estRange > 0) return Math.round(c.estRange * 100 / pct);
  const wh = c.stats && c.stats.whPerMile;
  if (c.energyRem !== null && c.energyRem > 0 && wh) {
    return Math.round(c.energyRem * 100 / pct * 1000 / wh);
  }
  return null;
}
function statusText(c) {
  if (!c.driving) return "Parked";
  return "Driving" + (c.speedMph !== null ? " " + c.speedMph + " mph" : "") +
         (c.compass ? " " + c.compass : "");
}
function distanceText(c) {
  if (c.miles === null) return null;
  const w = { closer: "closer", further: "further", holding: "holding", unknown: "" }[c.trend];
  return w ? c.miles.toFixed(1) + " mi " + TREND_ARROW[c.trend] + " " + w
           : c.miles.toFixed(1) + " mi";
}
function statsText(c) {
  const s = c.stats, parts = [];
  if (s.sevenDayMiles !== null) parts.push(s.sevenDayMiles.toFixed(0) + " mi this week");
  if (s.whPerMile !== null) parts.push(s.whPerMile.toFixed(0) + " Wh/mi");
  if (s.odometer !== null) parts.push(Math.round(s.odometer).toLocaleString() + " mi odo");
  if (s.lifetimeChargedKwh !== null) parts.push(Math.round(s.lifetimeChargedKwh).toLocaleString() + " kWh charged");
  return parts.length ? parts.join(" · ") : null;
}

/* Blue FSD badge, Tesla-style. Tooltip keeps the honesty note: Tesla reports
 * this as Autopilot engagement miles (includes FSD); the API can't split them. */
function fsdBadge(pct) {
  return '<span class="fsd-badge" title="Tesla reports this as Autopilot engagement ' +
    'miles (includes FSD); the API can\'t split basic Autopilot from FSD.">' +
    '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">' +
    '<circle cx="12" cy="12" r="9" fill="none" stroke="#2E9BFF" stroke-width="2.2"/>' +
    '<circle cx="12" cy="12" r="2.6" fill="#2E9BFF"/>' +
    '<path d="M12 12V3.5M12 12l-6.8 4.9M12 12l6.8 4.9" stroke="#2E9BFF" ' +
    'stroke-width="2.2" stroke-linecap="round"/></svg> FSD ' + pct.toFixed(0) + '%</span>';
}

/* Face (always visible): FSD badge + "Energy consumed: X kWh (~$Y)".
 * Details (charged vs driving, week stats, odo, lifetime) tuck into one
 * click-to-expand <details> so the card stays compact above the fold. */
function monthFace(m) {
  if (!m || !m.hasData) return "No drives yet this month";
  const face = [];
  if (m.autopilotPct !== null) face.push(fsdBadge(m.autopilotPct));
  if (m.kwhUsed !== null) {
    face.push("Energy consumed: <b>" + m.kwhUsed.toFixed(0) + " kWh (~$" +
      (m.estCost !== null ? m.estCost.toFixed(2) : "?") + ")</b>");
  }
  return face.length ? face.join(" · ") : "No drives yet this month";
}
function monthDetailText(m) {
  const det = [];
  if (!m) return "";
  if (m.driveMiles) det.push("Drove " + (m.truncated ? "at least " : "") +
    Math.round(m.driveMiles).toLocaleString() + " mi this month");
  if (m.kwhAdded !== null) det.push("Charged " + m.kwhAdded.toFixed(1) + " kWh");
  if (m.kwhUsed !== null) det.push("Driving used " + m.kwhUsed.toFixed(1) + " kWh");
  return det.join(" · ");
}

/* Year detail line: total miles driven year to date, with the same
 * "at least" minimum labelling when the drive window is truncated. */
function yearDetailText(y) {
  if (!y || !y.hasData || !y.driveMiles) return "";
  return "Drove " + (y.truncated ? "at least " : "") +
    Math.round(y.driveMiles).toLocaleString() + " mi this year";
}

/* Year face, same shape as monthFace, with the "at least" honesty
 * prefix when the 200-drive window does not reach Jan 1. */
function yearFace(y) {
  if (!y || !y.hasData) return "No drives yet this year";
  const face = [];
  if (y.autopilotPct !== null) face.push(fsdBadge(y.autopilotPct));
  if (y.kwhUsed !== null) {
    face.push("Energy consumed: <b>" + y.kwhUsed.toFixed(0) + " kWh (~$" +
      (y.estCost !== null ? y.estCost.toFixed(2) : "?") + ")</b>");
  }
  return (y.truncated ? "at least " : "") + (face.length ? face.join(" · ") : "No drives yet this year");
}

/* ---------- car photo canvases with spinning wheels ---------- */
const carImages = {};   // vin -> HTMLImageElement
let carsCache = [];

function preloadImages() {
  for (const kc of KNOWN_CARS) {
    const img = new Image();
    img.src = kc.img;
    carImages[kc.vin] = img;
  }
}

function drawWheel(ctx, cx, cy, r, angleDeg) {
  ctx.fillStyle = "#141414";
  ctx.beginPath(); ctx.arc(cx, cy, r * 1.04, 0, 7); ctx.fill();
  ctx.fillStyle = "#b9bec4";
  ctx.beginPath(); ctx.arc(cx, cy, r * 0.62, 0, 7); ctx.fill();
  ctx.strokeStyle = "#4a4f55"; ctx.lineWidth = Math.max(1, r * 0.18); ctx.lineCap = "round";
  for (let i = 0; i < 5; i++) {
    const a = (angleDeg + i * 72) * Math.PI / 180;
    ctx.beginPath(); ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(a) * r * 0.56, cy + Math.sin(a) * r * 0.56); ctx.stroke();
  }
  ctx.fillStyle = "#4a4f55";
  ctx.beginPath(); ctx.arc(cx, cy, r * 0.13, 0, 7); ctx.fill();
}

function drawCarPhoto(canvas, car, angleDeg) {
  const ctx = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height;
  const img = carImages[car.vin];
  ctx.clearRect(0, 0, W, H);
  if (!img || !img.naturalWidth) {
    ctx.fillStyle = "#262b33"; ctx.fillRect(0, 0, W, H);
    return;
  }
  const iw = img.naturalWidth, ih = img.naturalHeight;
  const tAsp = W / H, pAsp = iw / ih;
  let sx, sy, sw, sh;
  if (pAsp > tAsp) { sh = ih; sw = ih * tAsp; sx = (iw - sw) / 2; sy = 0; }
  else { sw = iw; sh = iw / tAsp; sx = 0; sy = (ih - sh) / 2; }
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, W, H);
  const spec = WHEEL_SPECS[car.vin];
  if (car.driving && spec) {
    const scale = W / sw;
    for (const wl of spec) {
      drawWheel(ctx, (wl.cx * iw - sx) * scale, (wl.cy * ih - sy) * scale,
                wl.r * iw * scale, angleDeg);
    }
  }
}

function spinLoop() {
  let anyDriving = false;
  for (const car of carsCache) {
    if (!car.driving) continue;
    anyDriving = true;
    const cv = document.querySelector('canvas[data-vin="' + car.vin + '"]');
    if (cv) drawCarPhoto(cv, car, (Date.now() / 12) % 360);
  }
  if (anyDriving) requestAnimationFrame(spinLoop);
}

/* ---------- cards (compact: everything above the map must fit a phone
 * viewport, so battery merges into the status line and all month/week
 * details share one expandable block) ---------- */
function renderCards(cars) {
  carsCache = cars;
  const wrap = document.getElementById("cards");
  wrap.innerHTML = "";
  for (const car of cars) {
    const card = document.createElement("div");
    card.className = "card";
    const battH = batteryHtml(car);
    const dist = distanceText(car);
    const stats = statsText(car);
    const statusBits = [statusText(car), dist].filter(Boolean).map(escapeHtml);
    if (battH) statusBits.unshift(battH);
    const detBody = [monthDetailText(car.month), yearDetailText(car.year), stats].filter(Boolean).join(" · ");
    card.innerHTML =
      '<div class="card-top">' +
        '<canvas width="330" height="138" data-vin="' + car.vin + '"></canvas>' +
        '<div><div class="name">' + escapeHtml(car.name) +
          (FSD_VINS.has(car.vin) ? ' <span class="fsd-chip">FSD</span>' : '') +
        '</div>' +
        '<div class="statusline">' + statusBits.join(" · ") + '</div>' +
        (car.nowPlaying ? '<div class="statusline np">♪ ' + escapeHtml(car.nowPlaying) + '</div>' : '') +
        '</div>' +
      '</div>' +
      '<div class="details">' +
        (car.lat !== null && car.lon !== null
          ? '<div id="loc-' + car.vin + '">📍 Locating…</div>' : "") +
        '<details class="monthdet"><summary>This month: ' + monthFace(car.month) + '</summary>' +
        (detBody ? '<div>' + escapeHtml(detBody) + '</div>' : '') + '</details>' +
        '<details class="monthdet"><summary>This year: ' + yearFace(car.year) + '</summary>' +
        (yearDetailText(car.year) ? '<div>' + escapeHtml(yearDetailText(car.year)) + '</div>' : '') +
        (car.firstAvailable ? '<div>First drive in Tessie: ' + escapeHtml(car.firstAvailable.date) +
          (car.firstAvailable.windowOnly ? ' (earliest in the last 200 drives, not necessarily the first ever)' : ' — the earliest drive Tessie has recorded for this car, not a purchase date') + '</div>' : '') + '</details>' +
        (car.error ? '<div style="color:#e08a8a">' + escapeHtml(car.error) + '</div>' : "") +
      '</div>';
    wrap.appendChild(card);
    drawCarPhoto(card.querySelector("canvas"), car, 0);
  }
  const upd = document.getElementById("updated");
  upd.textContent = "Updated " + new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  enrichLocations(cars);
  spinLoop();
}

/* ---------- human-readable area names (Nominatim reverse geocode) ----------
 * Raw lat/lon means nothing to a human, so each car card shows "Downtown
 * Tampa" style names. Results are cached in localStorage (keyed by rounded
 * coords) and the cars' first-time lookups are staggered ~1.2s apart to
 * respect Nominatim's ~1 req/sec courtesy limit. Coordinates are never shown
 * on the page — only the friendly name, with "On the road" as fallback. */
function areaKey(lat, lon) { return "tw_area_" + lat.toFixed(3) + "," + lon.toFixed(3); }
function getAreaName(lat, lon) { return localStorage.getItem(areaKey(lat, lon)); }
function setAreaName(lat, lon, name) {
  try { localStorage.setItem(areaKey(lat, lon), name); } catch (e) { /* storage full: skip */ }
}
function formatArea(addr) {
  if (!addr) return null;
  const hood = addr.suburb || addr.neighbourhood || addr.city_district ||
               addr.hamlet || addr.borough || addr.quarter || null;
  const city = addr.city || addr.town || addr.village || addr.municipality ||
               addr.county || null;
  if (hood && city && hood !== city) return hood + ", " + city;
  return hood || city || null;
}
async function reverseGeocode(lat, lon) {
  const cached = getAreaName(lat, lon);
  if (cached !== null) return cached || null;
  try {
    const r = await fetch("https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=" +
      lat.toFixed(5) + "&lon=" + lon.toFixed(5) + "&zoom=14");
    const j = await r.json();
    const name = formatArea(j.address);
    setAreaName(lat, lon, name || "");
    return name;
  } catch (e) { return null; }
}
/* Raw coordinates are NEVER rendered as text on the page — cards show only
 * the human-readable area name. If a live lookup fails, fall back to the
 * nearest previously-resolved area, then to "On the road". (Coords stay in
 * the data layer where the map needs them.) */
function enrichLocations(cars) {
  cars.forEach((car, i) => {
    if (car.lat === null || car.lon === null) return;
    const el = document.getElementById("loc-" + car.vin);
    if (!el) return;
    const setName = (name) => {
      const box = document.getElementById("loc-" + car.vin);
      if (!box) return;
      box.innerHTML = "📍 <b>" + escapeHtml(name) + "</b>";
    };
    const cached = getAreaName(car.lat, car.lon);
    if (cached !== null) {
      setName(cached || nearestCachedArea(car.lat, car.lon) || "On the road");
      return;
    }
    setTimeout(async () => {
      const name = await reverseGeocode(car.lat, car.lon);
      setName(name || nearestCachedArea(car.lat, car.lon) || "On the road");
    }, i * 1200);
  });
}

/* nearest previously-resolved area within 25 miles — a friendly fallback
 * when a fresh reverse-geocode lookup fails */
function nearestCachedArea(lat, lon) {
  let best = null, bestD = 25;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || k.indexOf("tw_area_") !== 0) continue;
      const parts = k.slice(8).split(",");
      const la = parseFloat(parts[0]), lo = parseFloat(parts[1]);
      if (isNaN(la) || isNaN(lo)) continue;
      const name = localStorage.getItem(k);
      if (!name) continue;
      const d = haversineMiles(lat, lon, la, lo);
      if (d < bestD) { bestD = d; best = name; }
    }
  } catch (e) { /* storage hiccup: fall through to "On the road" */ }
  return best;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ---------- map ---------- */
let map = null, carLayer = null;
let streetsLayer = null, satelliteLayer = null, radarLayer = null, radarOn = true;
let mapCtl = null, pickMode = false, pickMarker = null, pickBar = null;

/* Default zoom is 11 (or 4 with no home pin). Mission Control passes ?zoom=9
 * so the embed starts two levels farther out. User pan/zoom is left alone. */
function defaultZoom() {
  const z = parseInt(new URLSearchParams(location.search).get("zoom"), 10);
  return (Number.isFinite(z) && z >= 2 && z <= 18) ? z : 11;
}
let autoFitMap = true;

function initMap() {
  const hLat = store.homeLat, hLon = store.homeLon;
  const z = defaultZoom();
  map = L.map("map").setView(
    (hLat !== null && hLon !== null) ? [hLat, hLon] : [39.5, -98.35],
    (hLat !== null && hLon !== null) ? z : 4);
  map.on("dragstart zoomstart", (e) => {
    if (e && e.originalEvent) autoFitMap = false;
  });
  streetsLayer = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  });
  satelliteLayer = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19,
    attribution: 'Imagery &copy; Esri, Maxar, Earthstar Geographics',
  });
  satelliteLayer.addTo(map);  /* satellite is the default base layer */
  carLayer = L.layerGroup().addTo(map);
  routeLayer = L.layerGroup();
  if (routesOn) routeLayer.addTo(map);
  buildMapCtl();
  loadRadar();
  setInterval(loadRadar, 10 * 60 * 1000);
}

function buildMapCtl() {
  mapCtl = L.DomUtil.create("div", "mapctl");
  const bS = L.DomUtil.create("button", "", mapCtl); bS.textContent = "Streets";
  const bT = L.DomUtil.create("button", "", mapCtl); bT.textContent = "Satellite";
  const bR = L.DomUtil.create("button", "", mapCtl); bR.textContent = "Radar";
  const bRt = L.DomUtil.create("button", "", mapCtl); bRt.textContent = "Routes";
  bRt.title = "Today's drive routes — road-following approximations, not exact GPS";
  const paint = () => {
    bS.className = map.hasLayer(streetsLayer) ? "active" : "";
    bT.className = map.hasLayer(satelliteLayer) ? "active" : "";
    bR.className = (radarOn && radarLayer) ? "active" : "";
    bRt.className = routesOn ? "active" : "";
  };
  bS.onclick = () => { map.removeLayer(satelliteLayer); streetsLayer.addTo(map); paint(); };
  bT.onclick = () => { map.removeLayer(streetsLayer); satelliteLayer.addTo(map); paint(); };
  bR.onclick = () => {
    radarOn = !radarOn;
    if (radarLayer) { if (radarOn) radarLayer.addTo(map); else map.removeLayer(radarLayer); }
    paint();
  };
  bRt.onclick = () => {
    routesOn = !routesOn;
    try { localStorage.setItem("tw_routes_on", routesOn ? "1" : "0"); } catch (e) {}
    if (routeLayer) { if (routesOn) routeLayer.addTo(map); else map.removeLayer(routeLayer); }
    if (routesOn) updateRoutes(carsCache);
    paint();
  };
  L.DomEvent.disableClickPropagation(mapCtl);
  document.getElementById("map").appendChild(mapCtl);
  mapCtl._paint = paint;
  paint();
}

/* RainViewer radar: latest frame, semi-transparent so roads/cars show through */
function loadRadar() {
  fetch("https://api.rainviewer.com/public/weather-maps.json")
    .then(r => r.json())
    .then(d => {
      const past = (d.radar && d.radar.past) || [];
      if (!past.length) return;
      const frame = past[past.length - 1];
      const url = d.host + frame.path + "/256/{z}/{x}/{y}/2/1_1.png";
      if (radarLayer) radarLayer.setUrl(url);
      else {
        /* RainViewer radar tiles only exist for zoom 0-7 (z8+ returns a
         * "zoom level not supported" tile). maxNativeZoom: 7 makes Leaflet
         * upscale the z7 tiles at closer zooms instead of requesting z8+. */
        radarLayer = L.tileLayer(url, { opacity: 0.45, zIndex: 10, maxNativeZoom: 7,
          attribution: 'Radar &copy; <a href="https://www.rainviewer.com/">RainViewer</a>' });
        if (radarOn) radarLayer.addTo(map);
        if (mapCtl && mapCtl._paint) mapCtl._paint();
      }
    }).catch(() => {});
}

/* ---------- today's route lines (OSRM road-following approximations) ----------
 * Tessie has no GPS breadcrumbs, so each of today's drives is re-routed along
 * roads between its start/end points via the free OSRM demo server.
 * Two mechanisms:
 *  1. ROUTE_HINTS: known corridor waypoints. Some routers never propose the
 *     corridor actually driven (e.g. alternatives for the home->Tampa drive
 *     are all western variants, never the eastern Keystone->Suncoast
 *     corridor), so distance-matching can't fix that. A matching hint forces
 *     the route through a via point.
 *  2. Otherwise OSRM is asked for alternatives and the one whose length
 *     best matches the drive's actual odometer_distance is drawn.
 * These are approximations of the path driven, NOT the car's exact GPS track. */
const ROUTE_COLORS = {
  "5YJ3E1EA2JF051492": "#64d2ff",  /* Caroline's whip — blue */
  "5YJ3E1EA9SF060398": "#bf5af2",  /* Miracle Whip — purple */
};
/* Corridor hints: {via: [lon, lat], a: {lat, lon, radius_mi},
 * b: {lat, lon, radius_mi}}. Matched bidirectionally: drive start near a &
 * end near b, OR start near b & end near a. "a" is resolved from the user's
 * saved home at route time (never hardcoded). Keep labels neutral. */
const ROUTE_HINTS = [
  { via: [-82.60, 28.08],  /* eastern corridor via FL-589 */
    aHome: true, aRadiusMi: 1.5,
    b: { lat: 27.9364, lon: -82.4575 }, bRadiusMi: 1.5 },
];
/* great-circle distance in miles */
function haversineMi(la1, lo1, la2, lo2) {
  const R = 3958.7613, toRad = Math.PI / 180;
  const dLa = (la2 - la1) * toRad, dLo = (lo2 - lo1) * toRad;
  const h = Math.sin(dLa / 2) ** 2 +
    Math.cos(la1 * toRad) * Math.cos(la2 * toRad) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function nearPt(la, lo, pt, radiusMi) {
  return haversineMi(la, lo, pt.lat, pt.lon) <= radiusMi;
}
/* return the matching hint or null; aHome hints resolve "a" from saved home */
function matchRouteHint(d) {
  const hLa = store.homeLat, hLo = store.homeLon;
  for (const h of ROUTE_HINTS) {
    const a = h.aHome ? { lat: hLa, lon: hLo } : h.a;
    if (!a || a.lat === null || a.lon === null) continue;
    const aR = h.aRadiusMi, bR = h.bRadiusMi;
    const ab = nearPt(d.sLat, d.sLon, a, aR) && nearPt(d.eLat, d.eLon, h.b, bR);
    const ba = nearPt(d.sLat, d.sLon, h.b, bR) && nearPt(d.eLat, d.eLon, a, aR);
    if (ab || ba) return h;
  }
  return null;
}
let routeLayer = null;
let routesOn = true;
try { routesOn = (localStorage.getItem("tw_routes_on") || "1") === "1"; } catch (e) {}
let routeQueue = [];
let routeTimer = null;
let routeGen = 0;

function routeCacheKey(vin, sLat, sLon, eLat, eLon) {
  return [vin, sLat.toFixed(4), sLon.toFixed(4), eLat.toFixed(4), eLon.toFixed(4)].join("|");
}
function getRouteCache() {
  try { return JSON.parse(localStorage.getItem("tw_routes_v3") || "{}"); }
  catch (e) { return {}; }
}
function setRouteCache(obj) {
  try {
    const keys = Object.keys(obj);
    if (keys.length > 150) {
      const drop = keys.slice(0, keys.length - 150);
      for (const k of drop) delete obj[k];
    }
    localStorage.setItem("tw_routes_v3", JSON.stringify(obj));
  } catch (e) {}
}
/* local midnight, browser-local, epoch seconds */
function todayStartSecs() {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime() / 1000;
}
/* today's drives worth drawing: >= 0.5 mi with usable endpoints, max 10/car */
function routeableDrives(drives) {
  const t0 = todayStartSecs();
  return (drives || [])
    .filter(d => d.startedAt >= t0 && (d.dist || 0) >= 0.5 &&
      d.sLat !== null && d.sLon !== null && d.eLat !== null && d.eLon !== null)
    .slice(0, 10);
}
/* OSRM wants lon,lat order. osrmUrl asks for up to 3 route options so we
 * can pick the one whose length best matches the miles actually driven
 * (see pickBestRoute below). osrmUrlVia routes through a corridor hint
 * waypoint instead (no alternatives needed — the via fixes the corridor). */
function osrmUrl(sLat, sLon, eLat, eLon) {
  return "https://router.project-osrm.org/route/v1/driving/" +
    sLon + "," + sLat + ";" + eLon + "," + eLat +
    "?overview=full&geometries=geojson&alternatives=3";
}
function osrmUrlVia(sLat, sLon, eLat, eLon, via) {  /* via = [lon, lat] */
  return "https://router.project-osrm.org/route/v1/driving/" +
    sLon + "," + sLat + ";" + via[0] + "," + via[1] + ";" + eLon + "," + eLat +
    "?overview=full&geometries=geojson";
}
/* Pick the OSRM route whose length (meters -> miles) is closest to the
 * drive's actual odometer_distance. OSRM's default first route is the
 * fastest, which isn't always the route taken (e.g. northern vs southern
 * route around Lake Tarpon). Falls back to routes[0] when there's only one
 * route or the actual distance is missing/zero. */
function pickBestRoute(routes, odometerMiles) {
  if (!routes || !routes.length) return null;
  if (routes.length === 1 || !(odometerMiles > 0)) return routes[0];
  let best = routes[0], bestDiff = Infinity;
  for (const r of routes) {
    const mi = (r.distance || 0) / 1609.344;
    const diff = Math.abs(mi - odometerMiles);
    if (diff < bestDiff) { bestDiff = diff; best = r; }
  }
  return best;
}
function drawRouteLine(vin, latlons) {
  if (!routeLayer || !latlons || latlons.length < 2) return;
  L.polyline(latlons, { color: ROUTE_COLORS[vin] || "#64d2ff", weight: 4, opacity: 0.7 })
    .addTo(routeLayer);
}
async function fetchRoute(d, vin, gen) {
  try {
    const hint = matchRouteHint(d);
    const r = await fetch(hint
      ? osrmUrlVia(d.sLat, d.sLon, d.eLat, d.eLon, hint.via)
      : osrmUrl(d.sLat, d.sLon, d.eLat, d.eLon));
    const j = await r.json();
    /* hinted routes take the single via-forced route; unhinted drives
     * distance-match across alternatives as before */
    const route = hint ? (j.routes && j.routes[0]) : pickBestRoute(j.routes, d.dist);
    const coords = route && route.geometry && route.geometry.coordinates;
    if (!coords || coords.length < 2 || gen !== routeGen) return;
    const latlons = coords.map(p => [p[1], p[0]]);  /* GeoJSON is [lon,lat] */
    const c = getRouteCache();
    c[routeCacheKey(vin, d.sLat, d.sLon, d.eLat, d.eLon)] = latlons;
    setRouteCache(c);
    drawRouteLine(vin, latlons);
  } catch (e) { /* skip this drive's line quietly */ }
}
function pumpRouteQueue() {
  if (!routeQueue.length) { routeTimer = null; return; }
  const job = routeQueue.shift();
  fetchRoute(job.d, job.vin, job.gen).finally(() => {
    routeTimer = setTimeout(pumpRouteQueue, 1000);  /* ~1 req/sec courtesy */
  });
}
function updateRoutes(cars) {
  routeGen++;
  if (!routeLayer) return;
  routeLayer.clearLayers();
  routeQueue = [];
  if (routeTimer) { clearTimeout(routeTimer); routeTimer = null; }
  if (!routesOn) return;
  const cache = getRouteCache();
  for (const car of cars) {
    const drives = (drivesCache[car.vin] && drivesCache[car.vin].drives) || [];
    for (const d of routeableDrives(drives)) {
      const key = routeCacheKey(car.vin, d.sLat, d.sLon, d.eLat, d.eLon);
      if (cache[key]) drawRouteLine(car.vin, cache[key]);
      else routeQueue.push({ d, vin: car.vin, gen: routeGen });
    }
  }
  if (routeQueue.length) pumpRouteQueue();
}

function renderMap(cars) {
  carLayer.clearLayers();
  const bounds = [];
  const hLat = store.homeLat, hLon = store.homeLon;
  if (hLat !== null && hLon !== null) {
    const home = L.circleMarker([hLat, hLon],
      { radius: 8, color: "#2e7d32", fillColor: "#66bb6a", fillOpacity: 0.9, weight: 2 });
    home.bindPopup("<b>Home</b>" + (store.homeLabel ? "<br/>" + escapeHtml(store.homeLabel) : ""));
    carLayer.addLayer(home);
    bounds.push([hLat, hLon]);
  }

  // last-seen fallback for asleep cars, then de-collide stacked pins
  const items = [];
  for (const car of cars) {
    let lat = car.lat, lon = car.lon, stale = false;
    if (lat === null || lon === null) {
      const fix = store.fix(car.vin);
      if (fix) { lat = fix[0]; lon = fix[1]; stale = true; }
    }
    if (lat === null || lon === null) continue;
    items.push({ car, lat, lon, stale });
  }
  const groups = {};
  for (const it of items) {
    const k = it.lat.toFixed(4) + "," + it.lon.toFixed(4);
    (groups[k] = groups[k] || []).push(it);
  }
  const spread = [];
  for (const k of Object.keys(groups)) {
    const g = groups[k];
    if (g.length === 1) { spread.push(g[0]); continue; }
    g.forEach((it, i) => {
      const a = 2 * Math.PI * i / g.length, r = 0.0012;
      spread.push({ car: it.car, lat: it.lat + r * Math.cos(a), lon: it.lon + r * Math.sin(a), stale: it.stale });
    });
  }

  for (const it of spread) {
    const car = it.car;
    const battH = batteryHtml(car);
    const detailBits = [statusText(car),
        car.nowPlaying ? "♪ " + car.nowPlaying : null, distanceText(car)]
      .filter(Boolean).map(escapeHtml);
    if (battH) detailBits.unshift(battH);
    const detail = detailBits.join(" · ") + (it.stale ? " · last seen" : "");
    const img = carMapImages[car.vin];
    let mk;
    if (img && img.naturalWidth) {
      // Transparent car photo, no box; nose points along travel when driving.
      const rot = (car.driving && car.headingDeg !== null && car.headingDeg !== undefined)
        ? car.headingDeg - 90 : 0;
      const h = Math.max(16, Math.round(64 * img.naturalHeight / img.naturalWidth));
      const html = '<div style="transform: rotate(' + rot + 'deg);">' +
        '<img src="' + car.imgMap + '" style="width:64px;height:' + h + 'px;display:block;"/></div>';
      mk = L.marker([it.lat, it.lon], {
        icon: L.divIcon({ html, iconSize: [64, h], iconAnchor: [32, h / 2], className: "car-photo-icon" }),
        opacity: it.stale ? 0.7 : 1.0,
      });
    } else {
      mk = L.circleMarker([it.lat, it.lon],
        { radius: 10, color: "#0d47a1", fillColor: "#42a5f5", fillOpacity: 0.9, weight: 2 });
    }
    mk.bindPopup("<b>" + escapeHtml(car.name) + "</b><br/>" + detail);
    carLayer.addLayer(mk);
    bounds.push([it.lat, it.lon]);
  }
  if (!pickMode && autoFitMap) {
    const z = defaultZoom();
    if (bounds.length > 1) map.fitBounds(bounds, { padding: [48, 48], maxZoom: z });
    else if (bounds.length === 1) map.setView(bounds[0], z);
  }
}

/* transparent PNGs for map markers (preloaded; cards keep the JPEGs) */
const carMapImages = {};
function preloadMapImages() {
  for (const kc of KNOWN_CARS) {
    const img = new Image();
    img.src = kc.imgMap;
    carMapImages[kc.vin] = img;
  }
}

/* ---------- pick-on-map mode (Settings) ---------- */
function setPickMode(on) {
  pickMode = on;
  const bar = document.getElementById("pickbar");
  if (on) {
    const hLat = store.homeLat, hLon = store.homeLon;
    const start = (hLat !== null && hLon !== null) ? [hLat, hLon] : map.getCenter();
    pickMarker = L.marker(start, { draggable: true }).addTo(map);
    map.on("click", pickClick);
    bar.hidden = false;
  } else {
    if (pickMarker) { map.removeLayer(pickMarker); pickMarker = null; }
    map.off("click", pickClick);
    bar.hidden = true;
  }
}
function pickClick(e) { if (pickMarker) pickMarker.setLatLng(e.latlng); }

/* ---------- refresh / settings ---------- */
/* Home counts as set only when both coords are real numbers (guards against
 * empty-string/NaN values that are !== null but unusable). */
function isHomeSet() {
  const la = store.homeLat, lo = store.homeLon;
  return la !== null && lo !== null && !isNaN(la) && !isNaN(lo);
}

/* Shows the currently-saved home in Settings so it's obvious it persisted
 * across reloads ("Home saved ✓ — 123 Main St, Tampa, FL"). */
function refreshHomeLine() {
  const el = document.getElementById("homeLine");
  if (!el) return;
  if (isHomeSet()) {
    const lbl = store.homeLabel;
    el.textContent = store.homeSource === "detected"
      ? "Home detected automatically ✓ (where the cars park most) — set it manually below to override."
      : "Home saved ✓" + (lbl ? " — " + lbl : "");
    el.style.color = "#7ee2a0";
  } else {
    el.textContent = "Home not set yet.";
    el.style.color = "#8e8e93";
  }
}

/* Fleet month-to-date totals, shared math (testable without DOM).
 * Electricity is based on DRIVING energy summed across cars — always present
 * when a car drove (charge sessions can be missing entirely, e.g. Miracle
 * Whip drove 50.8 mi on 10.1 kWh with zero logged charges). */
function computeFleetTotals(cars, rate, gas, period) {
  let kwh = 0, miles = 0, any = false;
  for (const c of cars) {
    const m = c[period || "month"];
    if (!m || !m.hasData) continue;
    any = true;
    if (m.kwhUsed) kwh += m.kwhUsed;
    if (m.driveMiles) miles += m.driveMiles;
  }
  if (!any) return { any: false };
  const evCost = kwh * rate;
  const gasCost = miles / 15 * gas;
  return { any: true, evCost, gasCost, saved: gasCost - evCost };
}

/* Thin month-totals strip under the header: ⚡ electricity (amber) ·
 * ⛽ gas-car equivalent (orange) · 💰 saved (green). Savings over $25 get a
 * glowing 🎉 pill as the exclamation point. */
function monthLabel() {
  const d = new Date();
  return d.toLocaleString("en-US", { month: "long" });
}
/* Year-to-date strip line, appended under the month strip. Same
 * driving-energy math; "at least" when any car's 200-drive window
 * does not reach Jan 1. */
function ytdStripHtml(cars) {
  const y = computeFleetTotals(cars, store.rate, store.gasPrice, "year");
  if (!y.any) return "";
  const anyTruncated = cars.some(c => c.year && c.year.truncated);
  const yr = new Date().getFullYear();
  return '<br><span class="win">' + yr + ' to date: </span>' +
    '<span class="ev" title="Electricity this year: driving energy × your $/kWh rate">⚡ ' +
    (anyTruncated ? 'at least $' : '$') + y.evCost.toFixed(2) + ' electricity</span>' +
    '<span class="sep">·</span>' +
    '<span class="gas" title="Same miles in a 15-mpg gas car">⛽ ~$' + y.gasCost.toFixed(2) + ' in a 15-mpg gas car</span>' +
    '<span class="sep">—</span>' +
    '<span class="sv">saved ~$' + y.saved.toFixed(2) + '</span>';
}

function renderFleetStrip(cars) {
  const el = document.getElementById("fleetstrip");
  if (!el) return;
  const t = computeFleetTotals(cars, store.rate, store.gasPrice);
  if (!t.any) { el.hidden = true; el.innerHTML = ""; return; }
  let savedHtml;
  if (t.saved > 25) {
    savedHtml = '<span class="sv-pill">saved ~$' + t.saved.toFixed(2) + '</span>';
  } else if (t.saved >= 0) {
    savedHtml = '<span class="sv">saved ~$' + t.saved.toFixed(2) + '</span>';
  } else {
    savedHtml = '<span class="svneg">gas ~$' + Math.abs(t.saved).toFixed(2) + ' cheaper</span>';
  }
  el.innerHTML =
    '<span class="win">' + monthLabel() + ' · month to date: </span>' +
    '<span class="ev" title="Electricity this month: driving energy × your $/kWh rate">⚡ $' + t.evCost.toFixed(2) + ' electricity</span>' +
    '<span class="sep">·</span>' +
    '<span class="gas" title="Same miles in a 15-mpg gas car">⛽ ~$' + t.gasCost.toFixed(2) + ' in a 15-mpg gas car</span>' +
    '<span class="sep">—</span>' + savedHtml +
    ytdStripHtml(cars);
  el.hidden = false;
}

/* The "set home" nudge may appear at most once per page load, and only
 * when there is genuinely no home from any source (manual or detected).
 * If home coordinates exist in localStorage, no prompt ever shows. */
let homeNudgeShown = false;

async function refresh() {
  const errBox = document.getElementById("err");
  errBox.hidden = true;
  refreshSourceLine();
  if (!store.ready) {
    document.getElementById("settings").hidden = false;
    errBox.hidden = false;
    errBox.textContent = store.source === "worker"
      ? "Not paired — open the pairing link once on this browser, or switch Data source to the Tessie token."
      : "Enter your Tessie API token in Settings (or pair this browser with the Worker) to load the fleet.";
    return;
  }
  try {
    const cars = await poll();
    /* Fill a missing home from the fleet's own parking pattern BEFORE
     * anything renders, so distance-from-home works on first load and
     * the nudge below almost never has a reason to exist. Never touches
     * a manually set home. */
    detectHome(cars);
    renderCards(cars);
    renderMap(cars);
    updateRoutes(cars);
    renderFleetStrip(cars);
    refreshHomeLine();
    if (!isHomeSet() && !homeNudgeShown) {
      homeNudgeShown = true;
      errBox.hidden = false;
      errBox.textContent = "Set your home location in Settings (address lookup or pick on map).";
    }
  } catch (e) {
    errBox.hidden = false;
    errBox.textContent = store.useWorker
      ? "Could not reach the fleet Worker: " + e.message + " — re-pair, or switch Data source to the Tessie token in Settings."
      : "Could not reach Tessie: " + e.message + " — check the token in Settings.";
  }
}

function refreshSourceLine() {
  const el = document.getElementById("sourceLine");
  if (!el) return;
  const paired = !!store.workerKey;
  el.textContent = (store.useWorker ? "Using: private Worker" : "Using: Tessie token (direct)") +
    " · Worker " + (paired ? "paired ✓" : "not paired");
  el.style.color = paired ? "#7ee2a0" : "#8e8e93";
}

function initSettings() {
  const sec = document.getElementById("settings");
  document.getElementById("sourceSelect").value = store.source;
  refreshSourceLine();
  document.getElementById("settingsBtn").addEventListener("click", () => {
    sec.hidden = !sec.hidden;
  });
  document.getElementById("tokenInput").value = store.token;
  document.getElementById("rateInput").value = String(store.rate);
  document.getElementById("gasInput").value = String(store.gasPrice);
  document.getElementById("latInput").value = localStorage.getItem("tw_home_lat") || "";
  document.getElementById("lonInput").value = localStorage.getItem("tw_home_lon") || "";
  document.getElementById("latInput").placeholder = "e.g. 28.1397";
  document.getElementById("lonInput").placeholder = "e.g. -82.7324";
  refreshHomeLine();

  document.getElementById("saveBtn").addEventListener("click", () => {
    store.token = document.getElementById("tokenInput").value.trim();
    store.source = document.getElementById("sourceSelect").value;
    const r = parseFloat(document.getElementById("rateInput").value);
    if (!isNaN(r) && r >= 0) store.rate = r;
    const gp = parseFloat(document.getElementById("gasInput").value);
    if (!isNaN(gp) && gp > 0) store.gasPrice = gp;
    const la = parseFloat(document.getElementById("latInput").value);
    const lo = parseFloat(document.getElementById("lonInput").value);
    if (!isNaN(la) && !isNaN(lo)) {
      store.setHome(la, lo, "");  /* clear any stale label; lookup below sets a fresh one */
      refreshHomeLine();
      reverseGeocode(la, lo).then(name => {
        if (name) { store.setHome(la, lo, name); refreshHomeLine(); }
      });
    } else if (lookupHit) {
      /* The v20 trap: a user who looked up an address and tapped Save
       * (never seeing the separate "Use this address" button) saved
       * NOTHING — the lat/lon fields were still empty, parseFloat gave
       * NaN, and setHome was silently skipped, so the site asked about
       * home again on every launch. Save now honors the lookup too. */
      store.setHome(lookupHit.lat, lookupHit.lon, lookupHit.label);
      document.getElementById("latInput").value = lookupHit.lat;
      document.getElementById("lonInput").value = lookupHit.lon;
      refreshHomeLine();
    } else if (document.getElementById("latInput").value.trim() ||
               document.getElementById("lonInput").value.trim()) {
      /* Coordinates were typed but don't parse: say so instead of the
       * old silent skip that left home unset with no explanation. */
      const el = document.getElementById("homeLine");
      el.textContent = "Those home coordinates don't look right — home was not saved. Check the latitude/longitude fields.";
      el.style.color = "#e08a8a";
      return;
    }
    sec.hidden = true;
    refresh();
  });
  document.getElementById("refreshBtn").addEventListener("click", refresh);

  /* address lookup via Nominatim (no coordinates to type) */
  let lookupHit = null;
  document.getElementById("lookupBtn").addEventListener("click", async () => {
    const q = document.getElementById("addrInput").value.trim();
    const res = document.getElementById("lookupResult");
    const useBtn = document.getElementById("useAddrBtn");
    if (!q) { res.textContent = "Type an address first."; return; }
    res.textContent = "Looking up…";
    useBtn.hidden = true;
    lookupHit = null;
    try {
      const r = await fetch("https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=" +
        encodeURIComponent(q));
      const arr = await r.json();
      if (!arr.length) { res.textContent = "No match — try more detail (street, city, state)."; return; }
      lookupHit = { lat: parseFloat(arr[0].lat), lon: parseFloat(arr[0].lon), label: arr[0].display_name };
      res.textContent = arr[0].display_name;
      useBtn.hidden = false;
    } catch (e) {
      res.textContent = "Lookup failed — check your connection and try again.";
    }
  });
  document.getElementById("useAddrBtn").addEventListener("click", () => {
    if (!lookupHit) return;
    /* Persist immediately — don't depend on the user also tapping Save. */
    store.setHome(lookupHit.lat, lookupHit.lon, lookupHit.label);
    document.getElementById("latInput").value = lookupHit.lat;
    document.getElementById("lonInput").value = lookupHit.lon;
    document.getElementById("lookupResult").textContent = "Home saved ✓";
    document.getElementById("useAddrBtn").hidden = true;
    refreshHomeLine();
    refresh();
  });

  /* pick on map */
  document.getElementById("pickMapBtn").addEventListener("click", () => {
    sec.hidden = true;
    setPickMode(true);
    document.getElementById("map").scrollIntoView({ behavior: "smooth", block: "center" });
  });
  document.getElementById("pickOkBtn").addEventListener("click", () => {
    if (pickMarker) {
      const p = pickMarker.getLatLng();
      store.setHome(p.lat, p.lng, "Picked on map");
      document.getElementById("latInput").value = p.lat;
      document.getElementById("lonInput").value = p.lng;
      refreshHomeLine();
      /* swap in a friendly area name for the picked point when it resolves */
      reverseGeocode(p.lat, p.lng).then(name => {
        if (name) { store.setHome(p.lat, p.lng, name); refreshHomeLine(); }
      });
    }
    setPickMode(false);
    refresh();
  });
  document.getElementById("pickCancelBtn").addEventListener("click", () => setPickMode(false));
}

preloadImages();
preloadMapImages();
initSettings();
initMap();
refresh();
setInterval(refresh, 60000);
