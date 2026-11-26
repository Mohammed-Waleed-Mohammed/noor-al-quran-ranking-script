"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeCountry,
  buildUpdates,
  readUserRecords,
  run,
} = require("../calculate_rankings");

const user = (uid, totalPoints, country = "SA", displayName = uid) => ({
  uid,
  totalPoints,
  displayName,
  country,
});

// ---------------------------------------------------------------------------
// Minimal in-memory stand-in for the Admin SDK's Realtime Database.
// ---------------------------------------------------------------------------

function fakeDb(initial) {
  const data = structuredClone(initial);
  const get = (path) =>
    path.split("/").filter(Boolean).reduce((n, k) => (n == null ? n : n[k]), data);
  const snapshot = (entries) => ({
    val: () => (entries.length ? Object.fromEntries(entries) : null),
    forEach: (cb) => entries.forEach(([key, value]) => cb({ key, val: () => value })),
  });
  const query = (path, opts = {}) => ({
    orderByKey: () => query(path, opts),
    startAfter: (k) => query(path, { ...opts, after: k }),
    limitToFirst: (n) => query(path, { ...opts, limit: n }),
    async once() {
      const node = get(path);
      if (!node || typeof node !== "object") return snapshot([]);
      let entries = Object.entries(node).sort(([a], [b]) => (a < b ? -1 : 1));
      if (opts.after !== undefined) entries = entries.filter(([k]) => k > opts.after);
      if (opts.limit !== undefined) entries = entries.slice(0, opts.limit);
      return snapshot(entries);
    },
    async update(updates) {
      for (const [p, v] of Object.entries(updates)) {
        const keys = p.split("/");
        const last = keys.pop();
        let node = data;
        for (const k of keys) node = node[k] ??= {};
        if (v === null) delete node[last];
        else node[last] = structuredClone(v);
      }
    },
  });
  return { ref: (path = "") => query(path), data };
}

// ---------------------------------------------------------------------------

test("normalizeCountry accepts only 2-letter codes", () => {
  assert.equal(normalizeCountry("sa"), "SA");
  assert.equal(normalizeCountry(" eg "), "EG");
  assert.equal(normalizeCountry("US.UTF-8"), "");
  assert.equal(normalizeCountry("LATN"), "");
  assert.equal(normalizeCountry("a/b"), "");
  assert.equal(normalizeCountry(""), "");
  assert.equal(normalizeCountry(42), "");
});

test("ties share a rank and are ordered by uid", () => {
  const { updates } = buildUpdates(
    [user("c", 50), user("b", 100), user("a", 100), user("d", 10)],
    [],
    [],
    1
  );
  assert.deepEqual(
    updates["rankings/worldwide"].map((e) => [e.uid, e.rank]),
    [["a", 1], ["b", 1], ["c", 3], ["d", 4]]
  );
});

test("users without positive finite points are not ranked", () => {
  const { updates, stats } = buildUpdates(
    [user("a", 5), user("b", 0), user("c", -3), user("d", undefined), user("e", "9"), user("f", NaN)],
    [],
    [],
    1
  );
  assert.equal(stats.ranked, 1);
  assert.deepEqual(updates["rankings/worldwide"].map((e) => e.uid), ["a"]);
  assert.equal(updates["user_ranks/b"], undefined);
});

test("users without a country are ranked worldwide only", () => {
  const { updates } = buildUpdates([user("a", 5, ""), user("b", 3, "EG")], [], [], 1);
  assert.equal(updates["user_ranks/a"].worldwide, 1);
  assert.equal(updates["user_ranks/a"].country, 0);
  assert.equal(updates["user_ranks/a"].countryCode, "");
  assert.equal(updates["user_ranks/b"].country, 1);
  assert.deepEqual(Object.keys(updates).filter((k) => k.startsWith("rankings/")).sort(), [
    "rankings/EG",
    "rankings/worldwide",
  ]);
});

test("country ranks are computed within the country", () => {
  const { updates } = buildUpdates(
    [user("a", 100, "EG"), user("b", 90, "SA"), user("c", 80, "SA")],
    [],
    [],
    1
  );
  assert.deepEqual(updates["user_ranks/c"], {
    worldwide: 3,
    country: 2,
    countryCode: "SA",
    checkpointPoints: 80,
    lastCheckpoint: 1,
  });
});

test("top-N limits are applied", () => {
  const many = Array.from({ length: 150 }, (_, i) => user(`u${String(i).padStart(3, "0")}`, 1000 - i));
  const { updates } = buildUpdates(many, [], [], 1);
  assert.equal(updates["rankings/worldwide"].length, 10);
  assert.equal(updates["rankings/SA"].length, 100);
  assert.equal(Object.keys(updates).filter((k) => k.startsWith("user_ranks/")).length, 150);
});

test("stale country boards and rank entries are removed", () => {
  const { updates, stats } = buildUpdates(
    [user("a", 5, "SA")],
    ["worldwide", "SA", "EG"],
    ["a", "gone", "zero"],
    1
  );
  assert.equal(updates["rankings/EG"], null);
  assert.notEqual(updates["rankings/SA"], null);
  assert.equal(updates["user_ranks/gone"], null);
  assert.equal(updates["user_ranks/zero"], null);
  assert.equal(stats.staleUserRanks, 2);
});

test("readUserRecords pages through every user", async () => {
  const users = {};
  for (let i = 0; i < 23; i++) users[`u${String(i).padStart(2, "0")}`] = { totalPoints: i, history: { x: 1 } };
  const records = await readUserRecords(fakeDb({ users }), 5);
  assert.equal(records.length, 23);
  assert.equal(new Set(records.map((r) => r.uid)).size, 23);
  assert.equal(records[0].history, undefined);
});

test("run writes rankings, is idempotent, and dry run writes nothing", async () => {
  const db = fakeDb({
    users: {
      a: { totalPoints: 10, displayName: "A", country: "sa", history: {} },
      b: { totalPoints: 20, displayName: "B", country: "EG" },
      c: { displayName: "C", country: "US.UTF-8" },
    },
    rankings: { worldwide: [], KW: [{ uid: "old" }] },
    user_ranks: { old: { worldwide: 1 } },
  });
  const quiet = () => {};

  const before = structuredClone(db.data);
  await run(db, { dryRun: true, now: 1, log: quiet });
  assert.deepEqual(db.data, before);

  await run(db, { now: 1, log: quiet });
  const first = structuredClone(db.data);
  assert.deepEqual(first.rankings.worldwide.map((e) => e.uid), ["b", "a"]);
  assert.deepEqual(Object.keys(first.rankings).sort(), ["EG", "SA", "worldwide"]);
  assert.deepEqual(Object.keys(first.user_ranks).sort(), ["a", "b"]);

  await run(db, { now: 1, log: quiet });
  assert.deepEqual(db.data, first);
});
