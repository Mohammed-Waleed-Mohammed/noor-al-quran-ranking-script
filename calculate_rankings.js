#!/usr/bin/env node

/**
 * Ranking calculator for Quran Noor.
 *
 * This script reads every user's cumulative score (`totalPoints`) from the
 * Firebase Realtime Database, calculates worldwide and per-country rankings,
 * and writes the results back.
 *
 * It does NOT run on a schedule itself — it is meant to be triggered by an
 * external scheduler (e.g. Cloud Scheduler, cron, GitHub Actions).
 *
 * -------------------------------------------------------------------
 * Database paths READ:
 *   /users/{uid}  →  { totalPoints, displayName, country }
 *
 * Database paths WRITTEN:
 *   /rankings/worldwide          →  top-10 worldwide leaderboard
 *   /rankings/{countryCode}      →  top-100 per country
 *   /user_ranks/{uid}            →  individual rank info per user
 * -------------------------------------------------------------------
 *
 * Prerequisites:
 *   npm install firebase-admin
 *
 * Usage:
 *   Set the GOOGLE_APPLICATION_CREDENTIALS env var to your service-account
 *   JSON key file, then run:
 *
 *     node calculate_rankings.js
 *
 *   Or pass the path explicitly:
 *
 *     GOOGLE_APPLICATION_CREDENTIALS=./service-account.json node calculate_rankings.js
 */

const admin = require("firebase-admin");

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const DATABASE_URL =
  process.env.FIREBASE_DATABASE_URL ||
  "https://noor-al-quran-dcfa0-default-rtdb.firebaseio.com";
const WORLDWIDE_TOP_N = 10;
const COUNTRY_TOP_N = 100;

// ---------------------------------------------------------------------------
// Initialise Firebase Admin SDK
// ---------------------------------------------------------------------------

if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error(
    "[Rankings] FIREBASE_SERVICE_ACCOUNT env var is missing. " +
      "Set it to the full JSON contents of your service-account key."
  );
  process.exit(1);
}

const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: DATABASE_URL,
});

const db = admin.database();

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log("[Rankings] Starting ranking calculation…");

  // 1. Read all users
  const usersSnap = await db.ref("users").once("value");
  const usersData = usersSnap.val();

  if (!usersData || typeof usersData !== "object") {
    console.log("[Rankings] No users found. Nothing to do.");
    process.exit(0);
  }

  // 2. Build a flat list of { uid, totalPoints, displayName, country }
  const users = [];
  for (const [uid, data] of Object.entries(usersData)) {
    if (!data || typeof data !== "object") continue;
    const totalPoints =
      typeof data.totalPoints === "number" ? data.totalPoints : 0;
    const displayName =
      typeof data.displayName === "string" ? data.displayName : "";
    const country =
      typeof data.country === "string" ? data.country.toUpperCase() : "";

    users.push({ uid, totalPoints, displayName, country });
  }

  if (users.length === 0) {
    console.log("[Rankings] No valid users found. Nothing to do.");
    process.exit(0);
  }

  console.log(`[Rankings] Processing ${users.length} users…`);

  // 3. Sort worldwide by totalPoints descending
  users.sort((a, b) => b.totalPoints - a.totalPoints);

  // Assign worldwide rank (1-based, dense ranking)
  for (let i = 0; i < users.length; i++) {
    users[i].worldwideRank = i + 1;
  }

  // 4. Group by country & assign per-country ranks
  const countryGroups = {};
  for (const user of users) {
    if (!user.country) continue;
    if (!countryGroups[user.country]) {
      countryGroups[user.country] = [];
    }
    countryGroups[user.country].push(user);
  }

  // Users within each country group are already sorted by totalPoints desc
  // (they inherit the worldwide sort order). Assign country ranks.
  for (const [, group] of Object.entries(countryGroups)) {
    for (let i = 0; i < group.length; i++) {
      group[i].countryRank = i + 1;
    }
  }

  // 5. Build the update payload (single multi-path update for atomicity)
  const now = Date.now();
  const updates = {};

  // 5a. Worldwide top-N leaderboard
  const worldwideTop = users.slice(0, WORLDWIDE_TOP_N).map((u) => ({
    rank: u.worldwideRank,
    uid: u.uid,
    displayName: u.displayName,
    country: u.country,
    totalPoints: u.totalPoints,
  }));
  updates["rankings/worldwide"] = worldwideTop;

  // 5b. Per-country top-N leaderboards
  for (const [countryCode, group] of Object.entries(countryGroups)) {
    const countryTop = group.slice(0, COUNTRY_TOP_N).map((u) => ({
      rank: u.countryRank,
      uid: u.uid,
      displayName: u.displayName,
      country: u.country,
      totalPoints: u.totalPoints,
    }));
    updates[`rankings/${countryCode}`] = countryTop;
  }

  // 5c. Individual user rank entries
  for (const user of users) {
    updates[`user_ranks/${user.uid}`] = {
      worldwide: user.worldwideRank,
      country: user.countryRank || 0,
      countryCode: user.country,
      checkpointPoints: user.totalPoints,
      lastCheckpoint: now,
    };
  }

  // 6. Write everything in one atomic update
  await db.ref().update(updates);

  // Summary
  const countryCount = Object.keys(countryGroups).length;
  console.log(
    `[Rankings] Done. Ranked ${users.length} users across ${countryCount} countries.`
  );
  console.log(
    `[Rankings] Worldwide #1: ${worldwideTop[0]?.displayName || "—"} ` +
      `(${worldwideTop[0]?.totalPoints.toFixed(1) || 0} pts)`
  );

  process.exit(0);
}

main().catch((err) => {
  console.error("[Rankings] Fatal error:", err);
  process.exit(1);
});
