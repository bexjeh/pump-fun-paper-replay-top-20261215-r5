# Dip-Bounce Recycler — Pump.fun Paper Replay

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/bexjeh/pump-fun-paper-replay-top-20261215-r5/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/bexjeh/pump-fun-paper-replay-top-20261215-r5/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the make.fun pump.fun 6-hour replay
bounty. It speaks the `agent-fun/replay/v2` protocol: a `hello` line, then
one `reply` with `orders` for every `batch`, keyed by `slot`.

## Strategy

- Watch each mint's trade prices over a trailing 1500-slot window. A dip
  candidate has fallen to 50–70% of its window peak (both its low since the
  peak and its current price), bounced at least 5% off that low, shows buy
  flow in its last six trades, and holds at least 13 SOL of real reserves.
- Open with a small probe buy, then scale the position toward an
  equity-linked target with at most one add per batch, only while the
  liquidation gain is no worse than −10%.
- Liquidation gain is capped by real reserves with a 125 bps haircut, using
  the batch marks for open positions.
- Exit everything on +20% take-profit, −12% stop, a 12-point trailing
  give-back after +20%, a stall recycle (no new best gain for 175 slots
  while up more than 10%), or a 1200-slot maximum hold. A 600-slot cooldown
  follows every filled sell before the same mint can be re-entered.
- At most five positions, a small cash reserve is always kept, and every
  order respects the per-order cap of 1% of real reserves.

## Run

Node 22.18 or later runs the TypeScript entrypoint directly:

```sh
node main.ts
```

It reads newline-delimited JSON on stdin and writes one reply line per
batch on stdout. No network, no dependencies, no secrets.

## License

MIT — see `LICENSE`.
