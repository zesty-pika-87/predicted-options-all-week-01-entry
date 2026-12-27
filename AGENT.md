# AGENT.md — Selat Options Desk (predicted-options-all-week-01)

- Live bot: `node/bot.mjs` (Node 22+, standard library only). Sandbox
  entrypoint `main.ts` only copies `PREDICTED.json` to `/output/`.
- No secrets in the repo. `CT_API_KEY` and `RACE_COMMIT8` come from the
  environment of the machine that runs the bot.
- Options only: never send a stock, crypto, forex or prediction order apart
  from the resting bind order; an out-of-class fill fails the entry.
- Long defined-risk structures only. Close short legs before long legs when
  closing leg by leg, so the desk is never naked short.
- Tag every race order `mf1.<commit8>.<n>` with the persisted counter.
- Respect the persisted split lockout: a day-stop or banked split means no
  re-entry that split, even after a restart.
- Keep the agent display name and custom avatar set through the deadline.
