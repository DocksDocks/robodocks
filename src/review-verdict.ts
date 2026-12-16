import type { Effect } from "effect";
import { AGENT_REVIEW_SCOPE } from "./contracts.ts";
import type { reviewGitHubSource } from "./agent-review.ts";
import type { ReviewContextResult } from "./github-review-context.ts";

type Review = Effect.Success<ReturnType<typeof reviewGitHubSource>>;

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
  } as const;
  const incomplete = (reason: string) => ({
    ...base,
    revision: null,
    checks: null,
    decision: "incomplete" as const,
    reason,
  });
  if (review?.review.status === "revision-mismatch")
    return incomplete("revision-mismatch");
  if (context.acquisition.status !== "context-observed" || !context.bundle)
    return incomplete("context-incomplete");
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
    return incomplete("context-incomplete");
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
    checks: {
      runs: checkRuns.length,
      statuses: statuses.length,
      failed,
      unverified: outcomes.filter((s) => s !== "success").length - failed,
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
  if (new Set(checkNames).size !== checkNames.length)
    return result("incomplete", "check-ambiguous");
  let selectedFailure = false;
  for (const name of checkNames) {
    const matching = checkRuns.filter((run) => run.name === name);
    if (!matching.length) return result("incomplete", "check-missing");
    if (matching.length !== 1 || statuses.some((s) => s.context === name))
      return result("incomplete", "check-ambiguous");
    if (matching[0]?.conclusion === "failure") selectedFailure = true;
  }
  if (selectedFailure) return result("needs-fixes", "check-failed");
  if (outcomes.some((s) => s !== "success"))
    return result("incomplete", "checks-incomplete");
  return result("no-blockers", "no-confirmed-findings");
}
