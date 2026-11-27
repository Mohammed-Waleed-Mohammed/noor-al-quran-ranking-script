# Noor Al-Quran: daily rankings

Computes the leaderboards for the Noor Al-Quran app once a day and writes them to the Firebase Realtime Database (`noor-al-quran-dcfa0`).

- **Reads** `/users/{uid}` → `totalPoints`, `displayName`, `country` (written by the app).
- **Writes**, in one atomic update:
  - `/rankings/worldwide`: top 10
  - `/rankings/{CC}`: top 100 per country (2-letter code)
  - `/user_ranks/{uid}`: each ranked user's worldwide and country rank

The app only reads these paths. The contract is documented at the top of `lib/firebase/firebase_db_service.dart` in the mobile repo.

## Ranking rules

- Only users with more than 0 points are ranked. Users without points get no `/user_ranks` entry, and the app shows them as "not ranked yet".
- Tied users share a rank (1, 2, 2, 4). Within a tie they're listed by uid, so the same data always gives the same result.
- A country must be a 2-letter code. Anything else, such as `US.UTF-8` from an odd device locale, counts as "no country": the user is ranked worldwide only.
- Country leaderboards with no ranked users left, and `/user_ranks` entries for deleted or zero-point users, are removed.

## Schedule

[`.github/workflows/rankings.yml`](.github/workflows/rankings.yml) runs every day at **00:07 Saudi time (21:07 UTC)**. It is deliberately not on the hour: GitHub is busiest at minute 0, and an on-the-hour schedule once started 6.5 hours late.

- **Late starts:** GitHub can still start scheduled runs late at busy times. If that keeps happening, Google Cloud Scheduler (Firebase Blaze plan) runs on time.
- **Failures:** a failed scheduled run opens (or comments on) an issue titled "Daily rankings run failed". GitHub also emails you about failed runs.
- **Keep-alive:** GitHub turns off schedules in public repos after 60 days without activity. Every run re-enables the workflow to prevent that.
- **Timing vs. the app:** the app uploads points at 23:00 device time. Gulf users (UTC+3) upload an hour before the run. Users further west upload after it, so their points show up in the next day's rankings. Points are cumulative, so nothing is lost.

## One-time setup

### 1. Create a service-account key

1. Open the [Firebase console](https://console.firebase.google.com/) → project **noor-al-quran-dcfa0** → ⚙️ **Project settings** → **Service accounts**.
2. Click **Generate new private key** and download the JSON file.
3. Keep this file private. Anyone who has it gets full admin access to the database. Don't commit it: `.gitignore` already blocks `service-account*.json`.

### 2. Add it as a GitHub secret

GitHub → this repo → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**:

- **Name:** `FIREBASE_SERVICE_ACCOUNT`
- **Value:** the *entire contents* of the JSON file (open it, copy everything, paste)

Or from a terminal:

```bash
gh secret set FIREBASE_SERVICE_ACCOUNT --repo Mohammed-Waleed-Mohammed/noor-al-quran-ranking-script < service-account.json
```

### 3. Make sure Actions are on

GitHub → **Actions** tab. If asked, enable workflows for this repo.

## Running it manually

**From GitHub:** **Actions** → **Daily rankings** → **Run workflow**. *Dry run* is ticked by default: it reads everything, logs counts, and writes nothing. Untick it to write for real.

```bash
gh workflow run rankings.yml -f dry_run=true
```

**On your computer** (Node 22 or newer):

```bash
npm ci
FIREBASE_SERVICE_ACCOUNT="$(cat service-account.json)" npm run dry-run   # writes nothing
FIREBASE_SERVICE_ACCOUNT="$(cat service-account.json)" npm start         # writes to production
```

The script exits 0 on success and 1 on any failure, such as a missing or invalid key, a database error, or the 10-minute timeout. Logs show counts only, never user names, because this repo's Actions logs are public.

## Checking that it worked

1. **Run log:** the last lines look like `… N users read, M ranked across K countries … Done. Update written.`
2. **Firebase console:** **Realtime Database** → **Data**. Open `rankings/worldwide` and check the entries. Open any `user_ranks/{uid}` and check that `lastCheckpoint` is a recent timestamp in milliseconds.
3. **In the app:** open the Rankings tab and pull to refresh.

## Tests

```bash
npm test
```

The tests cover tie handling, filtering, country validation, stale-entry cleanup, paging, dry runs, and idempotency, using an in-memory fake database. They never touch Firebase.

## Known limits

- **Reads every user's full record:** the Realtime Database can't read only some fields, so each user's `history` is downloaded too. Reads are paged (500 users per page) to limit memory, but the download size still grows with history. The long-term fix is for the app to also write the three ranking fields to a small node, such as `/leaderboard/{uid}`, and have this script read that instead.
- **Write size:** one atomic write can be at most 16 MB. That's about 130,000 ranked users. Past that, `/user_ranks` would need to be written in chunks.
