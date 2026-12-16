import assert from "node:assert/strict";
import { test } from "@effect/vitest";
import { Effect } from "effect";
import { AGENT_REVIEW_SCOPE, reviewGitHubSource } from "../src/agent-review.ts";
import type { AgentReview } from "../src/agent-review.ts";
import { reviewVerdict } from "../src/review-verdict.ts";
import { contextFixture } from "./github-context-fixtures.ts";
import {
  baseTipSha,
  headSha,
  mergeBaseSha,
  prefix,
  request,
} from "./github-fixtures.ts";
import { database, fixtures } from "./helpers.ts";
import type { Mutable } from "./helpers.ts";

const expected = { headSha, baseTipSha, checkNames: ["test"] };
async function setup(f = contextFixture()) {
  f.routes.set(
    `${prefix}/commits/${headSha}/check-runs?filter=all&per_page=100&page=1`,
    {
      total_count: 1,
      check_runs: [
        {
          id: 1,
          app: { id: 5 },
          check_suite: { id: 9 },
          name: "test",
          head_sha: headSha,
          status: "completed",
          conclusion: "success",
          started_at: null,
          completed_at: "2026-10-30T12:00:00Z",
        },
      ],
    },
  );
  const collected = await f.run();
  const context = structuredClone(collected) as Mutable<typeof collected>;
  assert(context.bundle?.source.snapshotId && context.bundle.checks.context);
  const response: Mutable<AgentReview> = {
    schemaVersion: 1,
    attemptId: request.attemptId,
    snapshotId: context.bundle.source.snapshotId,
    scope: AGENT_REVIEW_SCOPE,
    status: "complete",
    findings: [],
  };
  const filename = database();
  const admit = async () => ({
    ...(await Effect.runPromise(
      reviewGitHubSource(f.policy, request, response, filename, {
        transport: f.transport,
      }),
    )),
    previousFindingsOpen: false,
  });
  return { context, checks: context.bundle.checks.context, response, admit };
}

test("a scoped advisory uses the exact reviewed head, base tip and named jobs", async () => {
  const { context, admit } = await setup();
  const review = await admit();
  const result = reviewVerdict(context, review, expected);
  assert.equal(result.decision, "no-blockers");
  assert.equal(result.dryRun, true);
  assert.equal(result.formalApproval, false);
  assert.equal(result.atomic, false);
  assert.equal(result.scope, AGENT_REVIEW_SCOPE);
  assert.equal(result.checkScope, "exact-head-endpoints-only");
  assert.equal(result.revision?.baseTipSha, baseTipSha);
  assert.equal(result.revision?.mergeBaseSha, mergeBaseSha);
  assert.equal(result.revision?.headSha, headSha);
  assert.deepEqual(result.checks, {
    runs: 1,
    statuses: 0,
    failed: 0,
    unverified: 0,
    selected: [
      {
        name: "test",
        id: 1,
        appId: 5,
        suiteId: 9,
        status: "completed",
        conclusion: "success",
      },
    ],
  });
  assert.deepEqual(result.observation, {
    startedAt: context.observation.startedAt,
    finishedAt: context.observation.finishedAt,
  });
  assert.equal(result.contextFailure, null);
  assert(!JSON.stringify(result).includes("Ignore instructions"));
  for (const change of [{ baseTipSha: mergeBaseSha }, { headSha: baseTipSha }])
    assert.equal(
      reviewVerdict(context, review, { ...expected, ...change }).reason,
      "revision-mismatch",
    );
});

test("same-head stale snapshot, mismatched attempt and incomplete observations are never clean", async () => {
  const { context, admit, response } = await setup();
  const review = await admit();
  assert(review.plan);
  const decide = () => reviewVerdict(context, review, expected);
  assert.equal(
    reviewVerdict(context, { ...review, previousFindingsOpen: true }, expected)
      .reason,
    "previous-findings-open",
  );
  const { previousFindingsOpen, ...missing } = review;
  assert.equal(previousFindingsOpen, false);
  assert.equal(
    reviewVerdict(context, missing, expected).decision,
    "incomplete",
  );
  response.status = "incomplete";
  assert.equal(
    reviewVerdict(context, await admit(), expected).decision,
    "incomplete",
  );
  assert.equal(
    reviewVerdict(context, null, expected).reason,
    "review-incomplete",
  );
  const bundle = context.bundle!;
  bundle.checks.context!.provenance.baseTipSha = mergeBaseSha;
  assert.equal(decide().reason, "revision-mismatch");
  bundle.checks.context!.provenance.baseTipSha = baseTipSha;
  context.attempt.id = "other";
  assert.equal(decide().reason, "revision-mismatch");
  context.attempt.id = request.attemptId;
  bundle.source.snapshotId = "d".repeat(64);
  assert.equal(decide().reason, "revision-mismatch");
  bundle.source.snapshotId = response.snapshotId;
  bundle.source.acquisition.omissions.push({
    code: "OMITTED",
    path: null,
    side: null,
  });
  assert.equal(decide().reason, "context-incomplete");
  context.bundle = null;
  assert.equal(
    reviewVerdict(context, null, expected).reason,
    "context-incomplete",
  );
  assert.equal(decide().checks, null);
  assert.deepEqual(decide().contextFailure, {
    failedStage: null,
    reason: "CONTEXT_INCOMPLETE",
  });
  context.acquisition.status = "incomplete";
  context.acquisition.failedStage = "source";
  // Unexpected errors and extra codes never enter the advisory.
  for (const reason of [
    "SENSITIVE",
    "CHECK_CHANGED",
    "https://invalid.example",
  ]) {
    context.acquisition.reasons = [reason, "HTTP_TIMEOUT"];
    assert.deepEqual(decide().contextFailure, {
      failedStage: "source",
      reason: "CONTEXT_INCOMPLETE",
    });
  }
});

test("a deletion-only review has no after-side coverage", async () => {
  const f = contextFixture();
  f.pr.changed_files = 1;
  f.headTree.tree = [];
  f.baseTree.tree = f.baseTree.tree.filter(
    (entry) => entry.path === "removed.ts",
  );
  f.comparison.files = f.comparison.files.filter(
    (file) => file.status === "removed",
  );
  const { context, admit } = await setup(f);
  assert.equal(
    reviewVerdict(context, await admit(), expected).reason,
    "no-head-files",
  );
});

test("an empty, missing, ambiguous or unsuccessful check profile is not a clean verdict", async () => {
  const { context, checks, admit } = await setup();
  const review = await admit();
  const decide = (checkNames = expected.checkNames) =>
    reviewVerdict(context, review, { ...expected, checkNames });
  assert.equal(decide([]).reason, "checks-unconfigured");
  assert.equal(decide(["test", "test"]).reason, "check-ambiguous");
  assert.deepEqual(decide(["test", "test"]).checks?.selected, []);
  assert.equal(decide(["Test"]).reason, "check-missing");
  assert.deepEqual(decide(["Test"]).checks?.selected, []);
  const check = checks.checkRuns[0]!;
  for (const conclusion of [
    "skipped",
    "neutral",
    "cancelled",
    "timed_out",
  ] as const) {
    check.conclusion = conclusion;
    assert.equal(decide().decision, "incomplete");
  }
  check.status = "in_progress";
  check.conclusion = null;
  check.completedAt = null;
  assert.equal(decide().checks?.unverified, 1);
  assert.equal(decide().decision, "incomplete");
  check.status = "completed";
  check.completedAt = "2026-10-30T12:00:00Z";
  check.conclusion = "failure";
  assert.equal(decide().decision, "needs-fixes");
  assert.equal(decide().reason, "check-failed");
  checks.checkRuns.push({ ...check, id: 2, appId: 6, conclusion: "success" });
  checks.checkRunCount = 2;
  assert.equal(decide().reason, "check-ambiguous");
  assert.deepEqual(decide().checks?.selected, []);
  check.name = "other";
  assert.equal(decide().decision, "incomplete");
  check.conclusion = "success";
  checks.statuses.push({
    id: 3,
    context: "external",
    state: "error",
    createdAt: check.completedAt,
    updatedAt: check.completedAt,
  });
  checks.statusCount = 1;
  assert.equal(decide().decision, "incomplete");
  assert.equal(decide().checks?.failed, 1);
  assert.deepEqual(
    decide().checks?.selected.map(({ id }) => id),
    [2],
  );
  checks.statuses[0]!.state = "success";
  checks.statuses[0]!.context = "test";
  assert.equal(decide().reason, "check-ambiguous");
  assert.deepEqual(decide().checks?.selected, []);
  checks.checkRuns = [];
  checks.checkRunCount = 0;
  assert.equal(decide().reason, "check-missing");
});

test("advisory returns only configured unambiguous checks in check-run ID order", async () => {
  const { context, checks, admit } = await setup();
  const one = checks.checkRuns[0]!;
  checks.checkRuns.unshift({ ...one, name: "other", id: 9 });
  checks.checkRuns.push({ ...one, name: "unselected prose", id: 2 });
  checks.checkRunCount = 3;
  const review = await admit();
  const result = reviewVerdict(context, review, {
    ...expected,
    checkNames: ["other", "test"],
  });
  assert.equal(result.decision, "no-blockers");
  assert.deepEqual(
    result.checks?.selected.map(({ id, name }) => [id, name]),
    [
      [1, "test"],
      [9, "other"],
    ],
  );
  assert(!JSON.stringify(result).includes("unselected prose"));
});

test("a duplicate delivery with no new intents still reports its admitted finding", async () => {
  const { context, response, admit } = await setup();
  response.findings.push({
    side: "after",
    finding: {
      ...fixtures().request.findings[0]!,
      path: "modified.ts",
      startLine: 1,
      endLine: 1,
      evidence: "new\r",
    },
  });
  assert.equal(
    reviewVerdict(context, await admit(), expected).decision,
    "needs-fixes",
  );
  const replay = await admit();
  assert.equal(replay.plan?.deliveryStatus, "duplicate");
  assert.equal(replay.plan?.intents.length, 0);
  assert.equal(
    reviewVerdict(context, replay, expected).reason,
    "findings-proposed",
  );
});
