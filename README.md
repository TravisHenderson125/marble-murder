# Marble Murder

The family marble and card game. Play on one phone passed around the table, or on everyone's own phone with a 4-letter join code.

## What's in this folder

| File | What it does |
|---|---|
| `public/index.html` | The whole game: board, cards, tutorial, Locker, animations |
| `server.js` | A small Node.js server that shows the game and passes online games between phones |
| `package.json` | Tells Render this is a Node.js app and how to start it |
| `render.yaml` | Optional settings file for Render |

There's nothing to install: the server uses only what comes with Node.js.

## Run it on your own computer (optional)

1. Install Node.js 18 or newer from https://nodejs.org
2. In this folder, run `node server.js`
3. Open http://localhost:3000

## Put it online with Render

1. Upload this folder to a GitHub repository.
2. On https://render.com, create a **Web Service** from that repository.
   - Language: **Node**
   - Build command: `npm install`
   - Start command: `node server.js`
   - Instance type: **Free**
3. When it shows **Live**, open the `onrender.com` address it gives you.

## Updating the game

Replace `public/index.html` (or any file) in GitHub. Render redeploys automatically within a couple of minutes.

## Good to know

- On Render's free plan the server sleeps after about 15 minutes with no visitors. The first visit after that takes up to a minute to wake it.
- Online games are kept in the server's memory, so a game in progress ends if the server restarts or redeploys.
- Wins, unlocks and settings are saved on each phone, not on the server.


## Saving data with Neon

Accounts (name + 4-digit PIN), wins, unlocks, the leaderboard and online games in progress are saved in a
Neon Postgres database when the `DATABASE_URL` environment variable is set on Render. The server creates its
tables (`mm_players`, `mm_sessions`, `mm_results`, `mm_docs`) by itself on startup. Without `DATABASE_URL`
everything still works, but accounts and the leaderboard are lost whenever the server restarts.

Leaderboard scoring: when you win, you get 1 point for every opponent marble that isn't in a safe zone yet.
