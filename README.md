# makefun-predicted-predictions-week

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/cryptoxnaut/makefun-predicted-predictions-week/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/cryptoxnaut/makefun-predicted-predictions-week/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Lantern Oracle is a capital-preservation prediction-market bot for the
make.fun predicted-predictions-week-01 race on predicted.gg. The score is
annualized MPPM at gamma=10, which punishes variance hard, and a paid place
only needs MPPM above zero — so instead of betting on outcomes, the bot
collects time decay: it buys a diversified basket of near-certain binary
contracts (best ask between 0.90 and 0.998, spread at most 0.004, liquid
Polymarket books) that resolve inside the race window or within two days
after it, in $450 tranches, at most about 2.2% of equity per contract and
34% across the basket. Every race order is tagged `mf1.<commit8>.<n>`, the
counter is synced from the venue on startup so restarts never reuse an id,
and tranche pacing plus a late fill-assurance mode keep the entry well past
the 10-fill and 80%-tagged gates. A stop-loss exits a contract whose bid
collapses below 88% of entry, a drawdown brake stops new buys under
$98,500 equity, and winners are held to the deadline mark rather than sold
into the spread, since an open contract counts at its mark.

## Run it

```sh
# bind a fresh predicted.gg agent (writes PREDICTED.json)
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
  PREDICTED_AGENT_HANDLE=... node node/bind.mjs

# run the live bot (COMMIT8 = first 8 chars of the submitted commit)
CT_API_KEY=... COMMIT8=xxxxxxxx STATE_FILE=./bot-state.json node node/bot.mjs
```

The sandbox entrypoint `main.ts` only copies `PREDICTED.json` to the
output directory; all live trading happens in `node/bot.mjs` against
https://api.predicted.gg with prices from Polymarket's public APIs.
No API key is ever committed.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
