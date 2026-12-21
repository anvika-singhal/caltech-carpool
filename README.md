# Caltech Airport Carpools

A small website where Caltech undergrads enter their flights and get grouped with people heading to the same airport at about the same time.

- Pick a session (winter break, spring break, ...). Only one is active at a time.
- Sign up for a ride **to the airport**, **back to campus**, or both. Each is matched separately.
- Enter name, Caltech email, phone (optional), class, house, airport (LAX, BUR, ONT), flight date and time, flexibility, and luggage.
- The **Groups** tab is laid out like a timetable: suggested groups of any size by date and time, with contact details, so people can reach out and sort out a car.
- The **Spreadsheet** tab shows every entry (sortable, searchable, CSV download) for matching by hand.
- Everything is behind an access code that you set. Admin tools are not in the tab bar: use the small "Admin" link at the bottom of the page (or add `#admin` to the URL). They have their own code.

## How matching works

Two people can share a ride if they use the same airport, go the same direction, and each person's flight time is within the other's flexibility (the "±30 min" setting). Formally, `|timeA - timeB| <= min(waitA, waitB)`. A suggested group is a set of people where every pair satisfies that. The app repeatedly picks the largest valid group, so each person appears in one suggested group. If someone is also compatible with people in a different group, their status box says so.

Times are compared as clock times on the actual dates, so a 11:50 PM flight and a 12:10 AM flight the next day can match.

## Setup (about 15 minutes)

### 1. Create the database (Supabase)

1. Make a free account at <https://supabase.com> and create a project (pick a US West region). Save the database password somewhere; you won't need it for the app.
2. Open `supabase/setup.sql` and change the two codes in the `INSERT` near the top:
   - `CHANGE-ME-ACCESS`: the code students type to get in
   - `CHANGE-ME-ADMIN`: your admin code (different from the access code)
3. In Supabase, open **SQL Editor**, paste the whole file, and run it. It is safe to run again later, and re-running upgrades an older database (for example, to make phone optional) without touching your data or codes.
4. Open **Project Settings -> API** and copy the **Project URL** and the **anon / publishable key**.

The app refuses to work while the codes are still the `CHANGE-ME` defaults.

### 2. Point the site at your database

Edit `config.js` and paste in the project URL and key. These two values are public by design and are safe to commit. **Never** paste the `service_role` or secret key anywhere in this repo.

### 3. Host it on GitHub Pages

Push the repo, then in GitHub go to **Settings -> Pages**, choose **Deploy from a branch**, branch `main`, folder `/ (root)`. Free Pages hosting needs a public repo. The site will be at `https://<username>.github.io/<repo>/`.

Share the link and the access code separately.

## Running it

- **Admin**: open the footer link, log in with the admin code to create sessions, switch the active one, view or delete entries, and download CSVs. Creating a new session with "make active" hides the old one from students without deleting it.
- **Changing a code later**: in the Supabase SQL editor run
  `update app_config set access_code = 'new-code' where id = 1;`
  (or `admin_code`). People already signed in on a device are asked for the new code next visit.
- **Editing or deleting an entry**: students can do this from **My entries**, but only in the same browser they signed up in. Otherwise the admin can delete it.
- **Cleaning up**: delete old sessions from the Admin tab when you no longer need the phone numbers.

## How the security works

The tables have row level security turned on with no policies, so the public key cannot read or write them. The page only calls database functions, and each function checks the access code (or admin code) first. Wrong codes are logged per IP, and 15 wrong attempts in 10 minutes blocks that IP for a while.

Honest limits:

- Anyone who has the link **and** the code can see every phone number and email. Treat the code like a password for your community, and change it if it leaks.
- Emails are checked to be `@caltech.edu` addresses, but nothing proves the person owns the address (no confirmation email yet).
- The IP throttle is best effort.

## Customizing

- **Class years, houses**: edit the lists at the top of `app.js`. Houses are also listed in `supabase/setup.sql` (the `house` check and `_clean_entry`).
- **Airports**: edit `AIRPORTS` in `app.js` and the three places `'LAX', 'BUR', 'ONT'` appear in `supabase/setup.sql`, then re-run the file. The table constraint is only created the first time, so for an existing database also run:
  `alter table entries drop constraint entries_airport_check, add constraint entries_airport_check check (airport in ('LAX','BUR','ONT','SNA'));`
- **Wait options**: edit `WAITS` in `app.js`.

## Design

Newsreader (headings, times) and IBM Plex Sans (everything else), both self-hosted in `fonts/` under the SIL Open Font License, so the site makes no third-party requests. The only accent color is brick red (`--brick` in `style.css`); change it there.

## Files

- `index.html`, `style.css`, `app.js`: the website (plain files, no build step)
- `fonts/`: self-hosted fonts and their licenses
- `matching.js`: the grouping logic
- `config.js`: your Supabase URL and key
- `supabase/setup.sql`: tables and functions
- `tests/matching.test.mjs`: tests for the grouping logic (`node --test`)

## Local preview

Any static file server works, for example `python -m http.server` in this folder, then open <http://localhost:8000>. ES modules do not load from `file://`.
