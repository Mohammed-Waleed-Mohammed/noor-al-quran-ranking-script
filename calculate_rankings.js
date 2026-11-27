#!/usr/bin/env node

/**
 * Ranking calculator for Noor Al-Quran.
 *
 * Reads every user's cumulative score (`totalPoints`) from the Firebase
 * Realtime Database, calculates worldwide and per-country rankings, and
 * writes the results back in ONE atomic multi-path update.
 *
 * It does not schedule itself. It runs every day at 00:07 Saudi time
 * (21:07 UTC) via .github/workflows/rankings.yml.
 *
 * -------------------------------------------------------------------
 * Database paths READ:
 *   /users/{uid}       →  { totalPoints, displayName, country, ... }
 *   /rankings          →  existing leaderboards (to clear stale ones)
 *   /user_ranks        →  existing rank entries (to clear stale ones)
 *
 * Database paths WRITTEN:
 *   /rankings/worldwide          →  top-10 worldwide leaderboard
 *   /rankings/{countryCode}      →  top-100 per country (ISO alpha-2)
 *   /user_ranks/{uid}            →  individual rank info per ranked user
 * -------------------------------------------------------------------
 *
 * Ranking rules:
 *   - Only users with a finite totalPoints > 0 are ranked. Others get no
 *     /user_ranks entry (the app shows them as "not ranked yet").
 *   - Ties share a rank ("1, 2, 2, 4"). Display order within a tie is by
 *     uid, so the output is deterministic.
 *   - A country must be a 2-letter code (A–Z). Anything else is treated as
 *     "no country": the user is ranked worldwide but in no country list.
 *   - Country leaderboards and /user_ranks entries that no longer apply are
 *     deleted in the same update.
 *
 * Usage:
 *   FIREBASE_SERVICE_ACCOUNT="$(cat service-account.json)" node calculate_rankings.js
 *   FIREBASE_SERVICE_ACCOUNT="$(cat service-account.json)" node calculate_rankings.js --dry-run
 *
 * Environment:
 *   FIREBASE_SERVICE_ACCOUNT  (required) full JSON contents of a service-account key
 *   FIREBASE_DATABASE_URL     (optional) overrides the default database URL
 *   DRY_RUN=true              (optional) same as --dry-run: compute, write nothing
 *
 * Exit code: 0 on success (including "nothing to do"), 1 on any failure.
 */

"use strict";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const DEFAULT_DATABASE_URL =
  "https://noor-al-quran-dcfa0-default-rtdb.firebaseio.com";
const WORLDWIDE_TOP_N = 10;
const COUNTRY_TOP_N = 100;
/** Users fetched per read. Bounds memory; each page still includes history. */
const PAGE_SIZE = 500;
/** Hard limit for the whole run, so a hung connection can't stall CI. */
const RUN_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_DISPLAY_NAME_LENGTH = 60;
const COUNTRY_CODE_RE = /^[A-Z]{2}$/;

// ---------------------------------------------------------------------------
// Pure logic (no Firebase access, unit-tested)
// ---------------------------------------------------------------------------

/** Returns an uppercase ISO alpha-2 code, or "" if the value isn't one. */
function normalizeCountry(value) {
  if (typeof value !== "string") return "";
  const code = value.trim().toUpperCase();
  return COUNTRY_CODE_RE.test(code) ? code : "";
}

/** Extracts the ranking fields from a raw /users/{uid} value, or null. */
function toUserRecord(uid, data) {
  if (!data || typeof data !== "object") return null;
  return {
    uid,
    totalPoints: data.totalPoints,
    displayName:
      typeof data.displayName === "string"
        ? data.displayName.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
        : "",
    country: normalizeCountry(data.country),
  };
}

function isRankable(user) {
  return (
    typeof user.totalPoints === "number" &&
    Number.isFinite(user.totalPoints) &&
    user.totalPoints > 0
  );
}

/** Sorts by points desc, then uid asc, and gives tied users the same rank. */
function assignRanks(list, rankField) {
  list.sort(
    (a, b) =>
      b.totalPoints - a.totalPoints ||
      (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0)
  );
  for (let i = 0; i < list.length; i++) {
    const tied = i > 0 && list[i].totalPoints === list[i - 1].totalPoints;
    list[i][rankField] = tied ? list[i - 1][rankField] : i + 1;
  }
}

function toEntry(user, rank) {
  return {
    rank,
    uid: user.uid,
    displayName: user.displayName,
    country: user.country,
    totalPoints: user.totalPoints,
  };
}

/**
 * Builds the multi-path update object.
 *
 * @param {Array<{uid, totalPoints, displayName, country}>} records
 * @param {string[]} existingRankingKeys  keys currently under /rankings
 * @param {string[]} existingUserRankKeys keys currently under /user_ranks
 * @param {number} now  timestamp written as lastCheckpoint
 */
function buildUpdates(records, existingRankingKeys, existingUserRankKeys, now) {
  const ranked = records.filter(isRankable);
  assignRanks(ranked, "worldwideRank");

  const countryGroups = new Map();
  for (const user of ranked) {
    if (!user.country) continue;
    if (!countryGroups.has(user.country)) countryGroups.set(user.country, []);
    countryGroups.get(user.country).push(user);
  }
  for (const group of countryGroups.values()) assignRanks(group, "countryRank");

  const updates = {};

  updates["rankings/worldwide"] = ranked
    .slice(0, WORLDWIDE_TOP_N)
    .map((u) => toEntry(u, u.worldwideRank));

  for (const [code, group] of countryGroups) {
    updates[`rankings/${code}`] = group
      .slice(0, COUNTRY_TOP_N)
      .map((u) => toEntry(u, u.countryRank));
  }

  // Remove leaderboards for countries that no longer have ranked users.
  for (const key of existingRankingKeys) {
    if (key !== "worldwide" && !countryGroups.has(key)) {
      updates[`rankings/${key}`] = null;
    }
  }

  const rankedUids = new Set();
  for (const user of ranked) {
    rankedUids.add(user.uid);
    updates[`user_ranks/${user.uid}`] = {
      worldwide: user.worldwideRank,
      country: user.countryRank || 0,
      countryCode: user.country,
      checkpointPoints: user.totalPoints,
      lastCheckpoint: now,
    };
  }

  // Remove rank entries for users who were deleted or have no points now.
  let staleUserRanks = 0;
  for (const uid of existingUserRankKeys) {
    if (!rankedUids.has(uid)) {
      updates[`user_ranks/${uid}`] = null;
      staleUserRanks++;
    }
  }

  return {
    updates,
    stats: {
      users: records.length,
      ranked: ranked.length,
      countries: countryGroups.size,
      staleUserRanks,
      topPoints: ranked.length ? ranked[0].totalPoints : 0,
    },
  };
}

// ---------------------------------------------------------------------------
// Firebase I/O
// ---------------------------------------------------------------------------

/** Reads /users page by page, keeping only the ranking fields. */
async function readUserRecords(db, pageSize = PAGE_SIZE) {
  const records = [];
  let lastKey = null;
  for (;;) {
    let query = db.ref("users").orderByKey();
    if (lastKey !== null) query = query.startAfter(lastKey);
    const snap = await query.limitToFirst(pageSize).once("value");
    let count = 0;
    snap.forEach((child) => {
      count++;
      lastKey = child.key;
      const record = toUserRecord(child.key, child.val());
      if (record) records.push(record);
    });
    if (count < pageSize) break;
  }
  return records;
}

async function readKeys(db, path) {
  const snap = await db.ref(path).once("value");
  const val = snap.val();
  return val && typeof val === "object" ? Object.keys(val) : [];
}

async function run(db, { dryRun = false, now = Date.now(), log = console.log, pageSize } = {}) {
  log(`[Rankings] Starting ranking calculation${dryRun ? " (dry run)" : ""}…`);

  const [records, rankingKeys, userRankKeys] = await Promise.all([
    readUserRecords(db, pageSize),
    readKeys(db, "rankings"),
    readKeys(db, "user_ranks"),
  ]);

  const { updates, stats } = buildUpdates(records, rankingKeys, userRankKeys, now);

  // Counts only, no names: this repo is public, so its Actions logs are too.
  log(
    `[Rankings] ${stats.users} users read, ${stats.ranked} ranked across ` +
      `${stats.countries} countries, ${stats.staleUserRanks} stale rank entries to remove. ` +
      `Top score: ${stats.topPoints.toFixed(1)} pts. ${Object.keys(updates).length} paths in update.`
  );

  if (dryRun) {
    log("[Rankings] Dry run: nothing written.");
    return { stats, updates };
  }

  await db.ref().update(updates);
  log("[Rankings] Done. Update written.");
  return { stats, updates };
}

function loadServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) {
    throw new Error(
      "FIREBASE_SERVICE_ACCOUNT env var is missing. " +
        "Set it to the full JSON contents of your service-account key."
    );
  }
  try {
    return JSON.parse(raw);
  } catch {
    // Don't include the parse error: it quotes part of the secret.
    throw new Error("FIREBASE_SERVICE_ACCOUNT is not valid JSON.");
  }
}

async function main() {
  const timer = setTimeout(() => {
    console.error(`[Rankings] Timed out after ${RUN_TIMEOUT_MS / 60000} minutes.`);
    process.exit(1);
  }, RUN_TIMEOUT_MS);
  timer.unref();

  const dryRun =
    process.argv.includes("--dry-run") || process.env.DRY_RUN === "true";
  const serviceAccount = loadServiceAccount();

  const { initializeApp, cert, deleteApp } = require("firebase-admin/app");
  const { getDatabase } = require("firebase-admin/database");
  const credential = cert(serviceAccount);
  // The database client retries a bad credential forever (warnings only),
  // so fetch a token first to fail fast on a wrong or revoked key.
  try {
    await credential.getAccessToken();
  } catch (err) {
    throw new Error(
      `Could not get an access token with FIREBASE_SERVICE_ACCOUNT ` +
        `(wrong project, revoked key, or clock skew): ${err.message.split("\n")[0]}`
    );
  }

  const app = initializeApp({
    credential,
    databaseURL: process.env.FIREBASE_DATABASE_URL || DEFAULT_DATABASE_URL,
  });

  try {
    await run(getDatabase(app), { dryRun });
  } finally {
    await deleteApp(app);
  }
}

module.exports = {
  normalizeCountry,
  toUserRecord,
  assignRanks,
  buildUpdates,
  readUserRecords,
  run,
};

if (require.main === module) {
  main().then(
    () => process.exit(0),
    (err) => {
      console.error("[Rankings] Failed:", err && err.message ? err.message : String(err));
      process.exit(1);
    }
  );
}
