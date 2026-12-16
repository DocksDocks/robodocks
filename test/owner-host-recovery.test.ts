import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { test } from "@effect/vitest";
import { initializePublicationLedger } from "../src/storage.ts";
import { backupLedger, restoreLedger } from "../src/recovery.ts";
import { finding, observeLedger } from "./fixtures/owner-host-recovery.ts";
import { database, fixtures, runReviewer } from "./helpers.ts";

test("owner-host recovery drill: appointed ledger survives fresh processes; lost or replaced authority never writes", async () => {
  const root = dirname(database());
  const state = join(root, "state");
  mkdirSync(state);
  const appointed = join(state, "retained.sqlite");
  const witness = join(root, "authority");
  const simulatedReceiver = join(root, "synthetic-receiver");
  mkdirSync(witness);
  mkdirSync(simulatedReceiver);
  const witnessFile = join(witness, "checkpoint.json");
  const run = Effect.runPromise;
  const policy = fixtures().policy;
  await run(initializePublicationLedger(appointed));
  await runReviewer(
    policy,
    (r) =>
      r.plan({
        deliveryId: "owner-host-recovery-fixture",
        context: {
          repository: finding.repository,
          pullRequest: finding.pullRequest,
          headSha: finding.headSha,
          currentHeadSha: finding.headSha,
          files: [{ path: finding.path, content: finding.evidence }],
        },
        findings: [finding],
      }),
    appointed,
  );
  function checkpoint() {
    writeFileSync(
      witnessFile,
      JSON.stringify({
        filename: appointed,
        checkpoint: observeLedger(appointed).checkpoint,
      }),
    );
  }
  function rawSnapshot(filename: string) {
    const db = new Database(appointed, { readonly: true, create: false });
    try {
      db.run("VACUUM INTO ?", [filename]);
    } finally {
      db.close(true);
    }
  }
  const script = fileURLToPath(
    new URL("./fixtures/owner-host-recovery.ts", import.meta.url),
  );
  let launches = 0;
  function processAt(
    mode: string,
    authority = witnessFile,
    filename = appointed,
  ): unknown {
    const cwd = join(root, "runner-" + ++launches);
    mkdirSync(cwd);
    const proc = spawnSync(
      process.execPath,
      [script, mode, filename, authority, simulatedReceiver],
      {
        cwd,
        encoding: "utf8",
        env: { DO_NOT_TRACK: "1", BUN_CONFIG_NO_INSTALL: "1" },
        timeout: 3000,
      },
    );
    assert.equal(
      proc.status,
      0,
      proc.stderr || proc.error?.message || "Bun child exited",
    );
    return JSON.parse(proc.stdout);
  }
  const idle = { grants: 0, leases: 0, posts: 0 };
  function refuses(reason: string, authority?: string, filename?: string) {
    const observed = processAt("replay", authority, filename);
    assert.deepEqual(observed, {
      status: "refused",
      reason,
      ...idle,
      reads: 0,
    });
  }
  const preSend = join(root, "pre-send.sqlite");
  rawSnapshot(preSend);
  checkpoint();
  assert.deepEqual(processAt("lost-response"), {
    status: "unknown",
    commentId: null,
    grants: 1,
    leases: 1,
    posts: 1,
  });
  assert.equal(observeLedger(appointed).attempts[0]?.status, "unknown");
  checkpoint();

  const preserved = join(root, "preserved.sqlite");
  const wrong = join(root, "wrong.sqlite");
  await run(initializePublicationLedger(wrong));
  const managedBackup = join(root, "backup.sqlite");
  const managedRestore = join(root, "restore.sqlite");
  await run(backupLedger(policy, appointed, managedBackup));
  await run(restoreLedger(policy, managedBackup, managedRestore));
  assert.equal(observeLedger(managedRestore).attempts[0]?.status, "unknown");
  function closeSidecars() {
    if (!existsSync(appointed)) return;
    const db = new Database(appointed, { create: false });
    try {
      const result = db
        .query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)")
        .get();
      assert.equal(result?.busy, 0);
    } finally {
      db.close(true);
    }
    for (const suffix of ["-wal", "-shm"])
      assert.equal(existsSync(appointed + suffix), false);
  }
  function substitute(filename?: string, inPlace = false) {
    // All handles are closed. This is deliberately confined to this test DB.
    // Tests for rollback below keep the filename AND inode after overwriting bytes.
    closeSidecars();
    if (inPlace) copyFileSync(appointed, preserved);
    else renameSync(appointed, preserved);
    try {
      if (filename) {
        const inode = inPlace ? statSync(appointed).ino : undefined;
        copyFileSync(filename, appointed);
        if (inode !== undefined) assert.equal(statSync(appointed).ino, inode);
      }
      if (!filename) {
        refuses("missing-ledger");
        assert.equal(existsSync(appointed), false);
      } else if (filename === wrong) refuses("wrong-ledger");
      else if (filename === managedBackup || filename === managedRestore)
        refuses("quarantined-ledger");
      else refuses("rollback-or-replacement");
    } finally {
      closeSidecars();
      renameSync(preserved, appointed);
    }
  }
  refuses("missing-witness", join(witness, "absent.json"));
  refuses("unappointed-path", witnessFile, managedRestore);
  substitute();
  substitute(wrong);
  substitute(preSend, true);
  substitute(managedBackup);
  substitute(managedRestore);
  const preAck = join(root, "pre-ack.sqlite");
  rawSnapshot(preAck);
  assert.deepEqual(processAt("reconcile"), {
    status: "acknowledged",
    commentId: 201,
    ...idle,
  });
  assert.equal(
    observeLedger(appointed).outbox[0]?.external_reference,
    "github-comment:201",
  );
  checkpoint();
  substitute(preAck, true);
  assert.deepEqual(processAt("replay"), {
    status: "acknowledged",
    commentId: 201,
    ...idle,
  });
});
