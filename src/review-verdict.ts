import type { Effect } from "effect";
import { AGENT_REVIEW_SCOPE } from "./contracts.ts";
import type { reviewGitHubSource } from "./agent-review.ts";
import type { ReviewContextResult } from "./github-review-context.ts";

type Review = Effect.Success<ReturnType<typeof reviewGitHubSource>>;

type FailedStage = ReviewContextResult["acquisition"]["failedStage"];

// Advisory codes are intentionally a subset of collector diagnostics. Unknown
// or stage-inappropriate reasons never fall back to free-form upstream text.
const sharedReasons = [
  "CANCELLED",
  "CONTEXT_IDENTITY",
  "CONTEXT_TIMEOUT",
  "HTTP_BYTES",
  "HTTP_JSON",
  "HTTP_NETWORK",
  "HTTP_NOT_FOUND",
  "HTTP_ORIGIN",
  "HTTP_PERMISSION",
  "HTTP_RATE_LIMIT",
  "HTTP_REDIRECT",
  "HTTP_REQUESTS",
  "HTTP_SERVER",
  "HTTP_STATUS",
  "HTTP_TIMEOUT",
];
const stageReasons: Record<NonNullable<FailedStage>, readonly string[]> = {
  checks: [
    "CHECK_CAP",
    "CHECK_CHANGED",
    "CHECK_IDENTITY",
    "CHECK_PRIVATE",
    "CHECK_SHAPE",
    "CHECK_STALE",
  ],
  discussion: [
    "DISCUSSION_CAP",
    "DISCUSSION_CHANGED",
    "DISCUSSION_IDENTITY",
    "DISCUSSION_PRIVATE",
    "DISCUSSION_SHAPE",
    "DISCUSSION_STALE",
    "DISCUSSION_TEXT_BYTES",
  ],
  source: [
    "COMPARE_FILE_CAP",
    "DECODED_BYTE_LIMIT",
    "SOURCE_IDENTITY",
    "SOURCE_SHAPE",
    "STALE_PULL_REQUEST",
    "TRUNCATED_TREE",
    "UNSUPPORTED_FORK",
    "UNSUPPORTED_PRIVATE",
  ],
};
function observedContextFailure({
  failedStage,
  reasons,
}: ReviewContextResult["acquisition"]) {
  if (
    failedStage !== "checks" &&
    failedStage !== "discussion" &&
    failedStage !== "source"
  )
    return { failedStage: null, reason: "CONTEXT_INCOMPLETE" };
  const reason = reasons[0];
  return {
    failedStage,
    reason:
      reason &&
      (sharedReasons.includes(reason) ||
        stageReasons[failedStage].includes(reason))
        ? reason
        : "CONTEXT_INCOMPLETE",
  };
}

/** Only for paired in-memory collector and admission results, not imported JSON.
 * Names select observed head check runs, not required checks or workflow provenance.
 */
export function reviewVerdict(
  context: ReviewContextResult,
  review: Review | null,
  expected: {
    readonly headSha: string;
    readonly baseTipSha: string;
    readonly checkNames: readonly string[];
  },
) {
  const base = {
    schemaVersion: 1,
    operation: "review-verdict",
    dryRun: true,
    formalApproval: false,
    scope: AGENT_REVIEW_SCOPE,
    checkScope: "exact-head-endpoints-only",
    atomic: false,
    observation: {
      startedAt: context.observation.startedAt,
      finishedAt: context.observation.finishedAt,
    },
  } as const;
  const incomplete = (
    reason: string,
    contextFailure: ReturnType<typeof observedContextFailure> | null = null,
  ) => ({
    ...base,
    revision: null,
    checks: null,
    decision: "incomplete" as const,
    reason,
    contextFailure,
  });
  const incompleteContext = () =>
    incomplete(
      "context-incomplete",
      observedContextFailure(context.acquisition),
    );
  if (review?.review.status === "revision-mismatch")
    return incomplete("revision-mismatch");
  if (context.acquisition.status !== "context-observed" || !context.bundle)
    return incompleteContext();
  const { source, checks, discussion } = context.bundle;
  if (
    source.acquisition.status !== "complete" ||
    source.acquisition.omissions.length ||
    !source.snapshotId ||
    !source.snapshot ||
    checks.acquisition.status !== "endpoint-observed" ||
    !checks.context ||
    discussion.acquisition.status !== "endpoint-observed" ||
    !discussion.context
  )
    return incompleteContext();
  if (
    !review?.plan ||
    review.acquisition.status !== "complete" ||
    review.acquisition.omissions.length ||
    review.scope !== AGENT_REVIEW_SCOPE
  )
    return incomplete("review-incomplete");

  const revision = source.snapshot.provenance;
  const { headSha, baseTipSha, checkNames } = expected;
  const { checkRuns, statuses } = checks.context;
  if (
    context.attempt.id !== review.attemptId ||
    source.snapshotId !== review.snapshotId ||
    revision.baseTipSha !== baseTipSha ||
    revision.headSha !== headSha ||
    checkRuns.some((run) => run.headSha !== headSha) ||
    [checks.context, discussion.context].some(
      ({ provenance: p }) =>
        p.baseTipSha !== baseTipSha ||
        p.headSha !== headSha ||
        p.repositoryId !== revision.repositoryId ||
        p.pullRequestId !== revision.pullRequestId,
    )
  )
    return incomplete("revision-mismatch");

  const names = new Set(checkNames);
  const matchingRuns = new Map<string, (typeof checkRuns)[number] | null>();
  for (const run of checkRuns)
    if (names.has(run.name))
      matchingRuns.set(run.name, matchingRuns.has(run.name) ? null : run);
  for (const status of statuses)
    if (matchingRuns.has(status.context))
      matchingRuns.set(status.context, null);
  const selected =
    names.size !== checkNames.length
      ? []
      : [...matchingRuns.values()]
          .flatMap((run) =>
            run === null
              ? []
              : [
                  {
                    name: run.name,
                    id: run.id,
                    appId: run.appId,
                    suiteId: run.suiteId,
                    status: run.status,
                    conclusion: run.conclusion,
                  },
                ],
          )
          .sort((a, b) => a.id - b.id);

  const outcomes = [
    ...checkRuns.map((run) =>
      run.status === "completed" ? run.conclusion : null,
    ),
    ...statuses.map((status) => status.state),
  ];
  const failed = outcomes.filter(
    (s) => s === "failure" || s === "error",
  ).length;
  const result = (
    decision: "needs-fixes" | "incomplete" | "no-blockers",
    reason: string,
  ) => ({
    ...base,
    revision,
    decision,
    reason,
    contextFailure: null,
    checks: {
      runs: checkRuns.length,
      statuses: statuses.length,
      failed,
      unverified: outcomes.filter((s) => s !== "success").length - failed,
      selected,
    },
  });
  // Duplicate deliveries can have no new intents even with confirmed findings.
  if (review.review.status === "findings-proposed")
    return result("needs-fixes", "findings-proposed");
  if (review.previousFindingsOpen !== false)
    return result("incomplete", "previous-findings-open");
  if (!source.snapshot.files.some((file) => file.after !== null))
    return result("incomplete", "no-head-files");
  if (!checkNames.length || checkNames.some((name) => !name.trim()))
    return result("incomplete", "checks-unconfigured");
  if (names.size !== checkNames.length)
    return result("incomplete", "check-ambiguous");
  let selectedFailure = false;
  for (const name of checkNames) {
    const matching = matchingRuns.get(name);
    if (matching === undefined) return result("incomplete", "check-missing");
    if (matching === null) return result("incomplete", "check-ambiguous");
    if (matching.conclusion === "failure") selectedFailure = true;
  }
  if (selectedFailure) return result("needs-fixes", "check-failed");
  if (outcomes.some((s) => s !== "success"))
    return result("incomplete", "checks-incomplete");
  return result("no-blockers", "no-confirmed-findings");
}
