import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished, test } from "@effect/vitest";
import type { AgentReview } from "../src/agent-review.ts";
import type { CollectionResult } from "../src/github-source.ts";
import type { InspectionPage } from "../src/inspection.ts";
import { fixtures } from "./helpers.ts";
import type { reviewVerdict } from "../src/review-verdict.ts";
import { baseTipSha, headSha, prefix, repository } from "./github-fixtures.ts";
import { contextFixture } from "./github-context-fixtures.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
interface ReviewOutput {
  operation: string;
  scope: string;
  review: { status: string };
  acquisition: { status: string };
  plan: null | { deliveryStatus: string; intents: unknown[] };
}
function harness() {
  const dir = mkdtempSync(join(tmpdir(), "robodocks-review-cli-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = contextFixture();
  const preload = join(dir, "synthetic-fetch.ts");
  const routes = join(dir, "routes.json");
  const calls = join(dir, "calls.txt");
  const database = join(dir, "ledger.sqlite");
  const responseFile = join(dir, "response.json");
  const timeoutRoute = "synthetic: timeout";
  const saveRoutes = () =>
    writeFileSync(routes, JSON.stringify([...fixture.routes]));
  saveRoutes();
  // Trusted test-only preload, never a transport switch exposed by the CLI.
  writeFileSync(
    preload,
    `import { readFileSync, appendFileSync } from 'node:fs';
const routes = new Map(JSON.parse(readFileSync(${JSON.stringify(routes)}, 'utf8')));
const timeoutRoute = ${JSON.stringify(timeoutRoute)};
if ([...routes.values()].includes(timeoutRoute)) {
  const set = globalThis.setTimeout;
  // Exercise the real request abort/diagnostics without waiting ten seconds.
  globalThis.setTimeout = (callback, ms, ...args) => set(callback, ms === 10_000 ? 25 : ms, ...args);
}
globalThis.fetch = async (request) => {
  const url = new URL(request.url);
  if (url.origin !== 'https://api.github.com' || request.method !== 'GET' || request.headers.has('authorization') || request.headers.has('cookie')) throw new Error('Unexpected request');
  const path = url.pathname + url.search;
  appendFileSync(${JSON.stringify(calls)}, path + '\\n');
  if (routes.get(path) === timeoutRoute) return new Promise(() => {});
  return routes.has(path) ? Response.json(routes.get(path)) : Response.json({}, {status:404});
};`,
  );
  const run = (args: string[]) =>
    spawnSync(process.execPath, ["--preload", preload, "src/cli.ts", ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
    });
  const targetArgs = [
    "--policy",
    "examples/policy.json",
    "--repository",
    repository,
    "--pull-request",
    "7",
    "--attempt",
    "cli-attempt",
  ];
  const collection = run(["collect", ...targetArgs]);
  assert.equal(collection.status, 0, collection.stderr);
  const collected = JSON.parse(collection.stdout) as CollectionResult;
  assert.ok(collected.snapshotId);
  const response: AgentReview = {
    schemaVersion: 1,
    attemptId: collected.attempt.id,
    snapshotId: collected.snapshotId,
    scope: "changed-files-head-v1",
    status: "complete",
    findings: [
      {
        side: "after",
        finding: {
          ...fixtures().request.findings[0]!,
          path: "modified.ts",
          startLine: 1,
          endLine: 1,
          evidence: "new\r",
        },
      },
    ],
  };
  const saveResponse = (input: unknown = response) =>
    writeFileSync(responseFile, JSON.stringify(input));
  saveResponse();
  const reviewArgs = [
    "review",
    ...targetArgs,
    "--input",
    responseFile,
    "--database",
    database,
  ];
  const networkCalls = () =>
    existsSync(calls) ? readFileSync(calls, "utf8").split("\n").length - 1 : 0;
  return {
    run,
    fixture,
    database,
    response,
    saveResponse,
    saveRoutes,
    setTimeoutRoute(path: string) {
      fixture.routes.set(path, timeoutRoute);
      saveRoutes();
    },
    reviewArgs,
    networkCalls,
    sourceReads: () =>
      readFileSync(calls, "utf8").split("/compare/").length - 1,
  };
}

test("CLI collect to agent response to review persists and replays inspectable dry-run findings", () => {
  const h = harness();
  const before = h.networkCalls();
  const result = h.run(h.reviewArgs);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const body = JSON.parse(result.stdout) as ReviewOutput;
  assert.equal(body.operation, "review");
  assert.equal(body.review.status, "findings-proposed");
  assert.equal(body.scope, "changed-files-head-v1");
  assert.equal(body.plan?.deliveryStatus, "accepted");
  assert.equal(body.plan?.intents.length, 1);
  assert.ok(h.networkCalls() > before);
  const replay = h.run(h.reviewArgs);
  assert.equal(replay.status, 0, replay.stderr);
  const replayBody = JSON.parse(replay.stdout) as ReviewOutput;
  assert.equal(replayBody.plan?.deliveryStatus, "duplicate");
  assert.equal(replayBody.plan?.intents.length, 0);
  const inspect = h.run([
    "inspect",
    "--policy",
    "examples/policy.json",
    "--database",
    h.database,
    "--repository",
    repository,
  ]);
  assert.equal(inspect.status, 0, inspect.stderr);
  const page = JSON.parse(inspect.stdout) as InspectionPage;
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]?.intent.status, "pending");
  assert.equal(page.items[0]?.intent.finding.path, "modified.ts");
  assert.equal(page.items[0]?.intent.finding.evidence, "new\r");
});

test("CLI incomplete agent response exits nonzero without admitting a ledger", () => {
  const h = harness();
  h.saveResponse({ ...h.response, status: "incomplete", findings: [] });
  const result = h.run(h.reviewArgs);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, "");
  const body = JSON.parse(result.stdout) as ReviewOutput;
  assert.equal(body.acquisition.status, "complete");
  assert.equal(body.review.status, "incomplete");
  assert.equal(body.plan, null);
  assert.equal(existsSync(h.database), false);
});

test("CLI incomplete source exits nonzero and never reports a clean review", () => {
  const h = harness();
  h.fixture.headTree.truncated = true;
  h.saveRoutes();
  const result = h.run(h.reviewArgs);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, "");
  const body = JSON.parse(result.stdout) as ReviewOutput;
  assert.equal(body.acquisition.status, "incomplete");
  assert.equal(body.review.status, "not-run");
  assert.equal(body.plan, null);
  assert.equal(existsSync(h.database), false);
});

test("CLI malformed review flags fail before network access or ledger creation", () => {
  const h = harness();
  const before = h.networkCalls();
  const without = (flag: string) => {
    const index = h.reviewArgs.indexOf(flag);
    return [...h.reviewArgs.slice(0, index), ...h.reviewArgs.slice(index + 2)];
  };
  for (const args of [
    without("--attempt"),
    without("--input"),
    without("--database"),
    [...h.reviewArgs, "--token", "SECRET"],
    [...h.reviewArgs, "--publish", "true"],
  ]) {
    const result = h.run(args);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(
      (JSON.parse(result.stderr) as { error: string }).error,
      "USAGE",
    );
    assert.ok(!result.stderr.includes("SECRET"));
  }
  assert.equal(h.networkCalls(), before);
  assert.equal(existsSync(h.database), false);
});

function verdictHarness() {
  const h = harness();
  h.saveResponse({ ...h.response, findings: [] });
  h.fixture.routes.set(
    `${prefix}/commits/${headSha}/check-runs?filter=all&per_page=100&page=1`,
    {
      total_count: 1,
      check_runs: [
        {
          id: 1,
          app: { id: 5 },
          check_suite: { id: 9 },
          name: "Full CI",
          details_url: "https://invalid.example/private-run",
          output: { summary: "untrusted check prose" },
          head_sha: headSha,
          status: "completed",
          conclusion: "success",
          started_at: "2026-10-30T12:00:00Z",
          completed_at: "2026-10-30T12:01:00Z",
        },
      ],
    },
  );
  h.saveRoutes();
  const args = ["review-verdict", ...h.reviewArgs.slice(1)];
  const target = ["--head", headSha, "--base", baseTipSha];
  const checks = ["--checks", '["Full CI"]'];
  const verdict = (flags = [...target, ...checks], exit = 1) => {
    const result = h.run([...args, ...flags]);
    assert.equal(result.status, exit, result.stderr || result.stdout);
    assert.equal(result.stderr, "");
    for (const excluded of [
      "Ignore instructions",
      "private-run",
      "untrusted check prose",
    ])
      assert(!result.stdout.includes(excluded));
    return JSON.parse(result.stdout) as ReturnType<typeof reviewVerdict>;
  };
  return { ...h, args, target, checks, verdict };
}

test("CLI verdict requires configured checks on the reviewed head and base, never approves", () => {
  const h = verdictHarness();
  const clean = h.verdict([...h.target, ...h.checks], 0);
  assert.equal(
    h.sourceReads(),
    2,
    "one initial collect and one bound context read",
  );
  assert.ok(
    h.networkCalls() <= 60,
    "small PR fits a fresh anonymous request budget",
  );
  assert.equal(clean.operation, "review-verdict");
  assert.equal(clean.decision, "no-blockers");
  assert.equal(clean.dryRun, true);
  assert.equal(clean.formalApproval, false);
  assert.equal(clean.revision?.headSha, headSha);
  assert.equal(clean.revision?.baseTipSha, baseTipSha);
  assert.equal(clean.checks?.runs, 1);
  assert.equal(clean.contextFailure, null);
  assert.deepEqual(clean.checks?.selected, [
    {
      name: "Full CI",
      id: 1,
      appId: 5,
      suiteId: 9,
      status: "completed",
      conclusion: "success",
    },
  ]);
  assert.equal(h.verdict(h.target).reason, "checks-unconfigured");
  assert.equal(
    h.verdict([...h.target, "--checks", '["absent"]']).reason,
    "check-missing",
  );
});

test("CLI verdict refuses stale base or head before admitting a finding to a ledger", () => {
  const h = verdictHarness();
  h.saveResponse();
  for (const target of [
    ["--head", headSha, "--base", "f".repeat(40)],
    ["--head", "e".repeat(40), "--base", baseTipSha],
  ]) {
    const stale = h.verdict([...target, ...h.checks]);
    assert.equal(stale.decision, "incomplete");
    assert.equal(stale.reason, "revision-mismatch");
    assert.equal(stale.revision, null);
    assert.equal(existsSync(h.database), false);
  }
});

test("CLI verdict revalidates findings on replay and does not trust missing context", () => {
  const h = verdictHarness();
  h.saveResponse();
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = h.verdict();
    assert.equal(result.decision, "needs-fixes");
    assert.equal(result.reason, "findings-proposed");
  }
  h.fixture.routes.delete(`${prefix}/pulls/7/reviews?per_page=100&page=1`);
  h.saveRoutes();
  const missing = h.verdict();
  assert.equal(missing.decision, "incomplete");
  assert.equal(missing.reason, "context-incomplete");
  assert.deepEqual(missing.contextFailure, {
    failedStage: "discussion",
    reason: "HTTP_NOT_FOUND",
  });
});

test("CLI verdict reports the observed request timeout without a ledger or check claims", () => {
  const h = verdictHarness();
  h.setTimeoutRoute(prefix);
  const before = h.networkCalls();
  const result = h.verdict();
  assert.equal(result.decision, "incomplete");
  assert.equal(result.reason, "context-incomplete");
  assert.deepEqual(result.contextFailure, {
    failedStage: "checks",
    reason: "HTTP_TIMEOUT",
  });
  assert.equal(h.networkCalls(), before + 1);
  assert.equal(existsSync(h.database), false);
  assert.equal(result.revision, null);
  assert.equal(result.checks, null);
  assert.equal(result.atomic, false);
  const { startedAt, finishedAt } = result.observation;
  assert(Number.isFinite(Date.parse(startedAt)));
  assert(Date.parse(finishedAt) >= Date.parse(startedAt));
});

test("CLI verdict cannot clear an unresolved finding by retrying the same head with empty findings", () => {
  const h = verdictHarness();
  h.saveResponse();
  assert.equal(h.verdict().decision, "needs-fixes");
  const attemptId = "second-attempt";
  h.saveResponse({ ...h.response, attemptId, findings: [] });
  const again = h.run([
    ...h.args.map((value) =>
      value === h.response.attemptId ? attemptId : value,
    ),
    ...h.target,
    ...h.checks,
  ]);
  assert.equal(again.status, 1, again.stderr);
  const result = JSON.parse(again.stdout) as ReturnType<typeof reviewVerdict>;
  assert.equal(result.decision, "incomplete");
  assert.equal(result.reason, "previous-findings-open");
});

test("CLI verdict rejects incomplete revisions, imported context and malformed profiles before acquisition", () => {
  const h = verdictHarness();
  const before = h.networkCalls();
  const help = h.run(["review-verdict", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /review-verdict .*--head .*--base .*--checks /);
  for (const flags of [
    ["--head", headSha],
    ["--base", baseTipSha],
    ["--head", "abcdef", "--base", baseTipSha],
    [...h.target, "--checks", "Full CI"],
    [...h.target, "--checks", "[42]"],
    [...h.target, "--context", "imported.json"],
    [...h.target, "--token", "SECRET"],
    [...h.target, "--publish", "true"],
  ]) {
    const result = h.run([...h.args, ...flags]);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(
      (JSON.parse(result.stderr) as { error: string }).error,
      "USAGE",
    );
    assert.ok(!result.stderr.includes("SECRET"));
  }
  assert.equal(h.networkCalls(), before);
  assert.equal(existsSync(h.database), false);
});
