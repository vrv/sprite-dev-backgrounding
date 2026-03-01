# Sprites Background-Execution Repro

Minimal standalone repro for detached/background execution behavior in Sprites.

## Setup

```bash
npm install
export SPRITES_API_KEY=...
```

## Run

```bash
npm run repro
```

Optional flags:

```bash
npm run repro -- --poll-ms 3000 --timeout-seconds 120
npm run repro -- --mode bad
npm run repro -- --mode good
```

## What to look for

Flow:
- write `job.sh` into the Sprite
- call `/exec` to launch `job.sh`
- bad path (`--mode bad`): launch is backgrounded (`... &`), so `/exec` returns immediately
- good path (`--mode good`): launch stays foreground, but client starts `/exec` and does not await immediately
- poll `/tmp/status.json` until terminal state

The job runs `date` 5 times with timestamps. The default (`--mode both`) runs both paths back-to-back and prints a summary.

## Paths

Bad path:

```bash
bash /tmp/job.sh >> /tmp/run.log 2>&1 < /dev/null &
```

Good path:

```bash
bash /tmp/job.sh
```

The important comparison is that both paths use the same post-launch polling loop, but the good path avoids detached execution inside the Sprite.
