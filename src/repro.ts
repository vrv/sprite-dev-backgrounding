import { parseArgs } from "node:util";

type ExecResult = {
  elapsedMs: number;
  httpStatus: number;
  exitCode: number;
  stdout: string;
};

type Mode = "bad" | "good" | "both";

type ScenarioResult = {
  name: string;
  spriteName: string;
  finalStatus: string;
  finalExitCode: number | null;
  launchElapsedMs: number;
  launchWallMs: number;
  pollElapsedMs: number;
  timedOut: boolean;
};

class SpritesApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body: string,
  ) {
    super(`${status} ${message}: ${body.slice(0, 500)}`);
  }
}

function log(message: string): void {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function fmt(ms: number): string {
  return `${ms.toFixed(1)}ms`;
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function buildJobScript(): string {
  // A script that makes timestamped date calls.
  // But in practice this would be a long running agent
  // like Claude, which might take minutes to run.
  return `#!/usr/bin/env bash
set -euo pipefail

ts() { echo "[$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)] $*"; }

echo '{"status":"running"}' > /tmp/status.json

ts "start"
for i in 1 2 3 4 5; do
  ts "date call $i/5"
  date -u +%Y-%m-%dT%H:%M:%S.%3NZ
done
echo '{"status":"completed","exitCode":0}' > /tmp/status.json
ts "done"
`;
}

function makeAuthHeader(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}` };
}

async function createSprite(
  baseUrl: string,
  apiKey: string,
  spriteName: string,
): Promise<number> {
  const started = performance.now();
  const res = await fetch(`${baseUrl}/v1/sprites`, {
    method: "POST",
    headers: {
      ...makeAuthHeader(apiKey),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: spriteName, wait_for_capacity: true }),
  });
  if (!res.ok) {
    throw new SpritesApiError(res.status, res.statusText, await res.text());
  }
  await res.json().catch(() => ({}));
  return performance.now() - started;
}

async function deleteSprite(
  baseUrl: string,
  apiKey: string,
  spriteName: string,
): Promise<number> {
  const started = performance.now();
  const res = await fetch(
    `${baseUrl}/v1/sprites/${encodeURIComponent(spriteName)}`,
    {
      method: "DELETE",
      headers: makeAuthHeader(apiKey),
    },
  );
  if (!res.ok && res.status !== 404) {
    throw new SpritesApiError(res.status, res.statusText, await res.text());
  }
  return performance.now() - started;
}

async function writeFile(
  baseUrl: string,
  apiKey: string,
  spriteName: string,
  path: string,
  content: string,
  options?: { mode?: string; mkdir?: boolean },
): Promise<void> {
  const url = new URL(
    `${baseUrl}/v1/sprites/${encodeURIComponent(spriteName)}/fs/write`,
  );
  url.searchParams.set("path", path);
  if (options?.mode) url.searchParams.set("mode", options.mode);
  if (options?.mkdir) url.searchParams.set("mkdir", "true");

  const res = await fetch(url.toString(), {
    method: "PUT",
    headers: makeAuthHeader(apiKey),
    body: content,
  });
  if (!res.ok) {
    throw new SpritesApiError(res.status, res.statusText, await res.text());
  }
}

async function readFile(
  baseUrl: string,
  apiKey: string,
  spriteName: string,
  path: string,
): Promise<string> {
  const url = new URL(
    `${baseUrl}/v1/sprites/${encodeURIComponent(spriteName)}/fs/read`,
  );
  url.searchParams.set("path", path);

  const res = await fetch(url.toString(), {
    method: "GET",
    headers: makeAuthHeader(apiKey),
  });
  if (!res.ok) {
    throw new SpritesApiError(res.status, res.statusText, await res.text());
  }
  return await res.text();
}

async function exec(
  baseUrl: string,
  apiKey: string,
  spriteName: string,
  cmd: string[],
): Promise<ExecResult> {
  const url = new URL(`${baseUrl}/v1/sprites/${encodeURIComponent(spriteName)}/exec`);
  for (const token of cmd) url.searchParams.append("cmd", token);

  const started = performance.now();
  const res = await fetch(url.toString(), {
    method: "POST",
    headers: makeAuthHeader(apiKey),
  });
  const stdout = await res.text();
  const elapsedMs = performance.now() - started;
  if (!res.ok) {
    throw new SpritesApiError(res.status, res.statusText, stdout);
  }

  const rawExitCode = res.headers.get("x-exit-code");
  const parsedExitCode =
    rawExitCode == undefined ? 0 : Number.parseInt(rawExitCode, 10);
  return {
    elapsedMs,
    httpStatus: res.status,
    exitCode: Number.isNaN(parsedExitCode) ? 0 : parsedExitCode,
    stdout,
  };
}

async function prepareJob(
  baseUrl: string,
  apiKey: string,
  spriteName: string,
): Promise<void> {
  await writeFile(baseUrl, apiKey, spriteName, "/tmp/job.sh", buildJobScript(), {
    mkdir: true,
    mode: "0755",
  });
  await writeFile(
    baseUrl,
    apiKey,
    spriteName,
    "/tmp/status.json",
    '{"status":"dispatching"}',
    { mkdir: true },
  );
  await exec(baseUrl, apiKey, spriteName, ["bash", "-lc", "chmod +x /tmp/job.sh"]);
}

async function pollStatus(
  baseUrl: string,
  apiKey: string,
  spriteName: string,
  timeoutSeconds: number,
  pollMs: number,
  label: string,
): Promise<{ status: string; exitCode: number | null; elapsedMs: number; timedOut: boolean }> {
  const started = performance.now();
  const deadline = Date.now() + timeoutSeconds * 1000;
  let lastStatus = "";

  while (Date.now() < deadline) {
    const rawStatus = await readFile(
      baseUrl,
      apiKey,
      spriteName,
      "/tmp/status.json",
    ).catch(() => "");

    if (rawStatus) {
      const parsed = JSON.parse(rawStatus) as { status?: string; exitCode?: number };
      const status = parsed.status ?? "unknown";
      if (status !== lastStatus) {
        log(`${label} Status: ${lastStatus || "(initial)"} -> ${status}`);
        lastStatus = status;
      }
      if (status === "completed" || status === "failed") {
        return {
          status,
          exitCode: parsed.exitCode ?? null,
          elapsedMs: performance.now() - started,
          timedOut: false,
        };
      }
    }

    await sleep(pollMs);
  }

  return {
    status: lastStatus || "timeout",
    exitCode: null,
    elapsedMs: performance.now() - started,
    timedOut: true,
  };
}

function printLogTail(label: string, text: string): void {
  log(`${label} --- /tmp/run.log (tail 80) ---`);
  const lines = text.split("\n");
  for (const line of lines.slice(-80)) {
    console.log(line);
  }
  log(`${label} --- End log ---`);
}

function resolveSpriteName(
  spriteBase: string | undefined,
  scenario: "bad" | "good",
  runId: string,
  bothMode: boolean,
): string {
  if (spriteBase) return bothMode ? `${spriteBase}-${scenario}` : spriteBase;
  return `repro-${runId}-${scenario}`;
}

function printSummary(results: ScenarioResult[]): void {
  log("=== Summary ===");
  for (const result of results) {
    console.log(
      `${result.name.padEnd(24)} status=${result.finalStatus} exit=${String(result.finalExitCode)} timedOut=${String(result.timedOut)} launch=${fmt(result.launchElapsedMs)} launchWall=${fmt(result.launchWallMs)} poll=${fmt(result.pollElapsedMs)} sprite=${result.spriteName}`,
    );
  }
}

async function main() {
  const args = parseArgs({
    options: {
      "base-url": { type: "string", default: "https://api.sprites.dev" },
      sprite: { type: "string" },
      mode: { type: "string", default: "both" },
      "poll-ms": { type: "string", default: "3000" },
      "timeout-seconds": { type: "string", default: "120" },
      "keep-sprite": { type: "boolean", default: false },
    },
  });

  const apiKey = process.env.SPRITES_API_KEY;
  if (!apiKey) {
    throw new Error("Missing API key. Set SPRITES_API_KEY.");
  }

  const baseUrl = args.values["base-url"];
  const mode = args.values.mode as Mode;
  const pollMs = Number.parseInt(args.values["poll-ms"], 10);
  const timeoutSeconds = Number.parseInt(args.values["timeout-seconds"], 10);
  const keepSprite = args.values["keep-sprite"];
  const spriteBase = args.values.sprite;

  if (mode !== "bad" && mode !== "good" && mode !== "both") {
    throw new Error("--mode must be one of: bad, good, both");
  }
  if (Number.isNaN(pollMs) || pollMs < 100) {
    throw new Error("--poll-ms must be >= 100");
  }
  if (Number.isNaN(timeoutSeconds) || timeoutSeconds < 1) {
    throw new Error("--timeout-seconds must be >= 1");
  }

  log(`Base URL: ${baseUrl}`);
  log(`Mode: ${mode}`);
  log(`Poll interval: ${pollMs}ms`);

  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const bothMode = mode === "both";
  const scenarios: Array<"bad" | "good"> =
    mode === "both" ? ["bad", "good"] : [mode];

  const results: ScenarioResult[] = [];

  for (const scenario of scenarios) {
    const spriteName = resolveSpriteName(spriteBase, scenario, runId, bothMode);
    const scenarioName =
      scenario === "bad" ? "bad-background" : "good-foreground-promise";
    const label = `[${scenarioName}]`;
    let created = false;

    try {
      const createMs = await createSprite(baseUrl, apiKey, spriteName);
      created = true;
      log(`${label} Sprite: ${spriteName}`);
      log(`${label} Created sprite in ${fmt(createMs)}`);

      await prepareJob(baseUrl, apiKey, spriteName);

      const launchStartedAt = performance.now();
      let launchResult: ExecResult | null = null;
      let launchError: unknown;
      let launchPromise: Promise<void> | null = null;

      if (scenario === "good") {
        // Exec just runs the job script normally.
        // We do not await the result.
        launchPromise = exec(baseUrl, apiKey, spriteName, [
          "bash",
          "-lc",
          "bash /tmp/job.sh",
        ]).then(
          (result) => {
            launchResult = result;
          },
          (error) => {
            launchError = error;
          },
        );
        log(`${label} Launch started and not awaited yet`);
      } else {
        // We kick off the potentially long-running job script in the background
        // and await that exec returns.
        try {
          launchResult = await exec(baseUrl, apiKey, spriteName, [
            "bash",
            "-lc",
            "bash /tmp/job.sh >> /tmp/run.log 2>&1 < /dev/null &",
          ]);
        } catch (error) {
          launchError = error;
        }
        if (launchError != undefined) throw launchError;
        if (launchResult == undefined) throw new Error("launch failed: no result");
        log(
          `${label} Launch returned: ${fmt(launchResult.elapsedMs)} (exit=${launchResult.exitCode})`,
        );
      }

      // We poll a file to know when it's done.
      const polled = await pollStatus(
        baseUrl,
        apiKey,
        spriteName,
        timeoutSeconds,
        pollMs,
        label,
      );

      const runLog = await readFile(baseUrl, apiKey, spriteName, "/tmp/run.log").catch(
        () => "",
      );

      if (launchPromise != null) {
        await launchPromise;
      }
      if (launchError != undefined) throw launchError;
      if (launchResult == undefined) throw new Error("launch did not produce result");

      const launchWallMs = performance.now() - launchStartedAt;
      log(
        `${label} Launch completed: ${fmt(launchResult.elapsedMs)} (exit=${launchResult.exitCode}, wall=${fmt(launchWallMs)})`,
      );
      printLogTail(label, runLog);

      results.push({
        name: scenarioName,
        spriteName,
        finalStatus: polled.status,
        finalExitCode: polled.exitCode,
        launchElapsedMs: launchResult.elapsedMs,
        launchWallMs,
        pollElapsedMs: polled.elapsedMs,
        timedOut: polled.timedOut,
      });
    } finally {
      if (created && !keepSprite) {
        const deletedMs = await deleteSprite(baseUrl, apiKey, spriteName);
        log(`${label} Deleted sprite in ${fmt(deletedMs)}`);
      } else if (created) {
        log(`${label} Kept sprite`);
      }
    }
  }

  printSummary(results);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Fatal: ${message}`);
  process.exit(1);
});
