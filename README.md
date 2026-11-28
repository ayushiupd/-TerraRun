# TerraRun

**TerraRun – Turn Every Run into an Adventure!**

TerraRun is a gamified fitness platform that transforms everyday running into an interactive experience. Users can track their running activities, explore routes, claim virtual territories (Kingdoms), and compete with other runners.

The platform combines fitness tracking, GPS-based location services, territory management, and gamification to make running more engaging and competitive.

## Key Features

- GPS-Based Running and Route Tracking
- Virtual Territory (Kingdom) Claiming
- User Authentication
- Interactive Map Experience
- Running Activity Tracking
- Territory Management
- Database Integration
## Requirements

- Node.js 18+
- PostgreSQL 14+
- npm

## 1. Put the files together

Keep these files in one project folder:

```text
terrarun/
  index.html          
  server.js
  package.json
  schema.sql
  .env
```

The supplied `index.html` should be copied from your frontend ZIP into this folder. The backend serves it from the project root.

## 2. Create a PostgreSQL database

In pgAdmin:
1. Connect to your local PostgreSQL server.
2. Right-click **Databases** → **Create** → **Database**.
3. Name it `terrarun`.
4. Save.

Or run this in the PostgreSQL query tool while connected to the default `postgres` database:

```sql
CREATE DATABASE terrarun;
```

## 3. Configure connection

Copy `.env.example` to `.env`, then update `DATABASE_URL`.

Local example:

```env
DATABASE_URL=postgresql://postgres:YOUR_PASSWORD@localhost:5432/terrarun
DATABASE_SSL=false
PORT=3000
```

For hosted PostgreSQL (for example, a provider that requires SSL), set `DATABASE_SSL=true` and use the provider's connection string. Keep `.env` private; do not upload it or commit it to GitHub.

## 4. Install and run

Open a terminal in the project folder:

```bash
npm install
npm start
```

On startup, the server creates the required tables and inserts two demo map kingdoms if they do not already exist.

Open:

- Frontend: http://localhost:3000
- Health check: http://localhost:3000/api/health

The health check should return `{"ok":true,"database":"connected"}`.

## 5. Test the app

1. Click **Sign in with email**.
2. Create an account with a name, email and password (6+ characters).
3. The app should move to the map after signup.
4. Try the demo GPS run to test the run API and territory logic.

The Google and Apple buttons currently use **demo social sign-in**. They create/login a demo TerraRun account; they do not verify a real Google or Apple account. Real OAuth requires provider credentials and callback configuration.

## API endpoints retained for this frontend

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/auth/register` | Create email/password account |
| POST | `/api/auth/login` | Sign in |
| POST | `/api/auth/social` | Demo Google/Apple sign in |
| POST | `/api/auth/logout` | Sign out |
| GET | `/api/me` | User stats, kingdoms, recent runs |
| GET | `/api/kingdoms` | Map kingdom data |
| POST | `/api/kingdoms/:id/challenge` | Challenge a kingdom |
| POST | `/api/runs` | Save GPS run and process territory |
| GET | `/api/health` | Backend/database status |

## Database tables

- `users`: TerraRun accounts
- `sessions`: hashed login session tokens and expiry
- `runs`: running activity summaries
- `run_points`: ordered GPS points for each run
- `kingdoms`: territory owner, polygon and strength
- `kingdom_claims`: claim/conquest/reinforcement history

`server.js` automatically creates tables. `schema.sql` is also supplied for manual inspection or setup.

## Important notes

- Do not put your database password in frontend JavaScript.
- The browser talks to Express at `/api/...`; only the Express server connects to PostgreSQL.
- The current frontend uses `localStorage` for the session token. For a production app, consider secure, HTTP-only cookies and CSRF protection.
- The current app's map uses demo coordinates around San Francisco. Change the `CENTER` and seed territory coordinates in `server.js` when you are ready to use another city.
- GPS validation in a browser demo is not strong anti-cheat protection. A production app should add server-side rate limits and stronger location validation.
