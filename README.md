# Creekstone Estates Contractor Inventory

A neighbourhood directory of local contractors, rated by the people who hired them.
Neighbours filter by skill (painters, roofers, handymen and more), read reviews and leave a 1 to 5 star rating.
An admin page, protected by a passcode, is where new contractors get added.

![The inventory on a laptop](docs/inventory.png)

| Rate a contractor | Admin page | On a phone |
| --- | --- | --- |
| ![Rating dialog](docs/rating.png) | ![Admin page](docs/admin.png) | ![Phone view](docs/phone.png) |

*Screenshots use made-up sample data.*

## Features

- **Filter by skill.** Chips along the top show every skill in use with a count. Tap one to narrow the list. Search and sort (top rated, most reviewed, A to Z, newest) work alongside it.
- **1 to 5 star ratings.** Each neighbour gets one rating per contractor, with an optional comment and name. Rating again updates it, and it can be removed. Cards show the average and the number of ratings.
- **Admin page at `/admin`.** Add, edit and delete contractors, pick skills from a standard list or add your own, and remove reviews that don't belong.
- **Neighbour logins.** Neighbours create an account with a username and password, then log in on any device to see the list and rate. Their ratings follow the account. They can change their name and password from the account button.
- **Optional neighbourhood code** (`NEIGHBOR_PASSCODE`). If set, it's needed to create an account, so only people you give it to can sign up.
- **Account admin.** The admin page lists every account, and can reset a forgotten password or delete an account.
- **Phone friendly**, with light and dark mode.

## How it works

| Part | Choice |
| --- | --- |
| Server | Node 20+ with Express 5 (`server.js`) |
| Database | Postgres via `pg`, built for a free [Neon](https://neon.tech) database. Tables are created on first start. |
| Front end | Plain HTML, CSS and JavaScript modules in `public/`, no build step |
| Hosting | [Render](https://render.com) free web service (`render.yaml`) |

Accounts live in the same Postgres database as the contractors, in a `users` table. Passwords are hashed with scrypt (built into Node, with a random salt per password), so the plain password is never stored. Logging in creates a random session token: the browser keeps it in an HttpOnly cookie for 30 days and the `sessions` table keeps only its SHA-256 hash. Logging out deletes the session, and an admin password reset signs that person out everywhere.

Each account gets one rating per contractor. Ratings made before logins existed move to the account the first time that browser logs in. Admins can remove reviews that look wrong.

There's no email, so there's no "forgot password" link: an admin sets a new password on the admin page. Repeated wrong passwords, codes and passcodes from one address are paused for 15 minutes.

The admin passcode is separate from neighbour accounts. It's checked on the server and stored as a signed, HttpOnly cookie.

## Settings

| Variable | Required | What it does |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Neon connection string |
| `ADMIN_PASSCODE` | Yes | Passcode for `/admin`. If it's empty, the admin page is off. |
| `NEIGHBOR_PASSCODE` | No | If set, it's the neighbourhood code needed to create an account |
| `SESSION_SECRET` | No | Signs the login cookies. Render generates one for you. |

No secrets live in this repository. Set them in Render's dashboard, or in a local `.env` file (git ignores it).

## Deploy

1. **Neon:** create a project at [console.neon.tech](https://console.neon.tech) and copy its connection string.
2. **Render:** New > Blueprint, pick this repo. Render reads `render.yaml`. Paste `DATABASE_URL` and choose an `ADMIN_PASSCODE` when asked.
3. Open the site, go to `/admin`, and add your first contractor.
4. Go back to the main page, choose **Create account**, and make your own login. Share the link (and the neighbourhood code, if you set one) with neighbours.

The free Render plan sleeps after 15 minutes without visitors, so the first visit after a quiet spell takes 30 to 60 seconds.

## Run it on your own computer

```bash
cp .env.example .env      # then fill in DATABASE_URL and ADMIN_PASSCODE
npm install
npm run seed              # optional: adds made-up sample contractors
npm run dev               # http://localhost:3000
```

## Tests

```bash
TEST_DATABASE_URL=postgres://... npm test
```

Use a throwaway database: the tests empty the tables.
