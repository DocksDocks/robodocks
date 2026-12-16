// Test-only process fixture. Never use the synthetic witness or transport in a host.
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  publishGitHubComment,
  reconcileGitHubComment,
  renderPublication,
} from "../../src/github-app-publisher.ts";
import type { PublisherHost } from "../../src/github-app-publisher.ts";
import type { Finding } from "../../src/contracts.ts";
import { findingId, hash } from "../../src/observations.ts";
import { contextFixture } from "../github-context-fixtures.ts";
import { prefix, request } from "../github-fixtures.ts";
import { fixtures } from "../helpers.ts";

export const finding: Finding = {
  ...fixtures().request.findings[0]!,
  path: "modified.ts",
  startLine: 1,
  endLine: 1,
  evidence: "new\r",
};
const intentId = hash(["review-comment-v1", findingId(finding)]);
const input = { ...request, intentId };
const configuration = {
  repository: request.repository,
  repositoryId: 71,
  appId: 81,
  installationId: 91,
  botUserId: 101,
};
const expectedBody = renderPublication(finding, intentId).body;
const commentsPath = prefix + "/issues/7/comments?per_page=100&page=1";

// Compare a non-secret independently appointed commitment to logical state, not
// just a database file's name or an "active" flag stored in that same database.
export function observeLedger(filename: string) {
  assert.ok(existsSync(filename), "missing-ledger");
  const db = new Database(filename, { readonly: true, create: false });
  try {
    return db
      .transaction(() => {
        const control = db
          .query<{ restored: number }, []>(
            "SELECT restored FROM publication_control WHERE id = 1",
          )
          .get();
        const attempts = db
          .query<
            { intent_id: string; status: string; comment_id: number | null },
            []
          >("SELECT * FROM publication_attempts ORDER BY intent_id")
          .all();
        const outbox = db
          .query<{ id: string; external_reference: string | null }, []>(
            "SELECT * FROM outbox ORDER BY id",
          )
          .all();
        const findings = db.query("SELECT * FROM findings ORDER BY id").all();
        return {
          restored: control?.restored,
          attempts,
          outbox,
          checkpoint: hash([attempts, outbox, findings]),
        };
      })
      .deferred();
  } finally {
    db.close(true);
  }
}

if (import.meta.main) {
  const [mode, filename, authority, sender] = process.argv.slice(2);
  assert.ok(filename && authority && sender);
  // Negative control: even if source collection accidentally uses default fetch,
  // the fixture has no route to GitHub.
  globalThis.fetch = Object.assign(
    () => Promise.reject(new Error("Unexpected live fetch")),
    { preconnect: () => assert.fail("Unexpected live preconnect") },
  );
  const fixture = contextFixture();
  const activity = { grants: 0, leases: 0, posts: 0 };
  const host: PublisherHost = {
    configuration,
    readTransport: fixture.transport,
    authorizeOneIntent: async ({ body, ...binding }) => {
      activity.grants++;
      assert.equal(mode, "lost-response");
      assert.equal(body, expectedBody);
      assert.equal(binding.intentId, intentId);
      return {
        ...binding,
        expiresAt: Date.now() + 600_000,
        authoritativeLedger: true,
      };
    },
    acquireLease: async () => {
      activity.leases++;
      assert.equal(mode, "lost-response");
      return {
        identity: {
          ...configuration,
          expiresAt: Date.now() + 600_000,
          issuesWrite: true,
        },
        transport: async (req) => {
          activity.posts++;
          assert.equal(req.method, "POST");
          assert.equal(
            req.url,
            "https://api.github.com" + prefix + "/issues/7/comments",
          );
          assert.equal(req.headers.has("authorization"), false);
          assert.deepEqual(await req.json(), { body: expectedBody });
          assert.equal(observeLedger(filename).attempts[0]?.status, "sending");
          writeFileSync(
            join(sender, "receipt.json"),
            JSON.stringify({
              id: 201,
              body: expectedBody,
              user: {
                id: configuration.botUserId,
                type: "Bot",
                login: "fixture[bot]",
              },
              issue_url: "https://api.github.com" + prefix + "/issues/7",
              created_at: "2026-10-30T00:00:00Z",
              updated_at: "2026-10-30T00:00:00Z",
            }),
            { flag: "wx" },
          );
          throw new Error("Synthetic response lost after acceptance");
        },
      };
    },
  };
  const publish = () =>
    Effect.runPromise(
      publishGitHubComment(fixture.policy, filename, input, host),
    );
  const reconcile = () =>
    Effect.runPromise(
      reconcileGitHubComment(fixture.policy, filename, input, host),
    );
  let reason: string | undefined;
  try {
    assert.ok(existsSync(authority), "missing-witness");
    const appointed: { filename: string; checkpoint: string } = JSON.parse(
      readFileSync(authority, "utf8"),
    );
    assert.ok(appointed.filename === filename, "unappointed-path");
    const observed = observeLedger(filename);
    assert.ok(observed.restored === 0, "quarantined-ledger");
    assert.ok(observed.outbox[0]?.id === intentId, "wrong-ledger");
    assert.ok(
      observed.checkpoint === appointed.checkpoint,
      "rollback-or-replacement",
    );
  } catch (error) {
    reason = error instanceof Error ? error.message : "unavailable-authority";
  }
  if (reason !== undefined) {
    // Assert in the parent that foreseeable exclusions are not just generic failures.
    console.log(
      JSON.stringify({
        status: "refused",
        reason,
        ...activity,
        reads: fixture.calls.length,
      }),
    );
  } else {
    const first = await publish();
    if (mode === "reconcile") {
      assert.equal(first.status, "unknown");
      assert.equal((await reconcile()).status, "unknown");
      const receipt: { user: { id: number } } = JSON.parse(
        readFileSync(join(sender, "receipt.json"), "utf8"),
      );
      fixture.routes.set(commentsPath, [
        { ...receipt, user: { ...receipt.user, id: 999 } },
      ]);
      assert.equal((await reconcile()).status, "unknown");
      fixture.routes.set(commentsPath, [receipt]);
      const positive = await reconcile();
      assert.equal(positive.status, "acknowledged");
      assert.equal(positive.commentId, 201);
      console.log(
        JSON.stringify({
          status: positive.status,
          commentId: positive.commentId,
          ...activity,
        }),
      );
    } else {
      assert.ok(mode === "lost-response" || mode === "replay");
      console.log(
        JSON.stringify({
          status: first.status,
          commentId: first.commentId,
          ...activity,
        }),
      );
    }
  }
}
