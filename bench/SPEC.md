# The hot path, four ways

What is measured is the thing that decides whether a chart keeps up: **one
tick in, seven timeframes updated, one frame out.** Everything else in a
charting stack — HTTP routing, template rendering, the database nobody has
— happens once per request. This happens on every print, all day.

Each implementation does exactly the same work:

1. Take a tick `(timestamp, price, volume)`.
2. For each of seven timeframes (1s, 5s, 1m, 5m, 15m, 1h, 1d), find the bar
   that timestamp belongs to and fold the tick into it: open on first touch,
   high and low extended, close replaced, volume added.
3. A tick older than the newest bar of a timeframe is a **late correction**:
   find its bar, extend high and low, add volume, and *do not* move the
   close — the close is the last trade by time, and a straggler is not it.
4. Serialise the resulting one-minute bar to the wire.

Rings are fixed-capacity circular buffers of 4,096 bars per timeframe, so
nothing allocates after start-up in any implementation that can promise it.

The tick stream is generated from the same xorshift64 seed in all four
languages, so every implementation sees byte-identical input. A run is
reproducible from the seed alone.

## Two wire formats, same data

- **binary** — the 8-byte header and 48-byte bar this project actually
  sends over its WebSocket.
- **json** — the same bar as `{"t":…,"o":…,"h":…,"l":…,"c":…,"v":…}`, which
  is what a REST or JSON-over-WebSocket design sends instead.

Both are measured, because "REST instead of a binary socket" is mostly a
question about this cost multiplied by every bar of every snapshot.

## What this is not

This is a microbenchmark of one loop. It does not measure HTTP overhead,
TLS, connection handling, garbage-collector pauses under real memory
pressure, or how any of these languages behave with a thousand live
sockets attached. It is the narrow comparison it claims to be: the same
algorithm, the same input, four runtimes, one machine.
