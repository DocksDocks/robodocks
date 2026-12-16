import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { test } from "@effect/vitest";
import { probeGitHubAppInstallation } from "../src/github-app-probe.ts";

const keypair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const target = {
  appId: 101,
  repository: "owner/demo",
  repositoryId: 202,
  installationId: 303,
  botUserId: 404,
};
const pretendLease = "synthetic-token-not-a-credential";
const targetRepository = {
  id: target.repositoryId,
  full_name: target.repository,
};
const observedPermissions = { issues: "write", metadata: "read" };
const expectedPaths = [
  "GET /app",
  "GET /repos/owner/demo/installation",
  "GET /users/sample-app%5Bbot%5D",
  "POST /app/installations/303/access_tokens",
  "GET /installation/repositories?per_page=2",
  "DELETE /installation/token",
];

function fixture(overrides: Partial<Record<string, () => Response>> = {}) {
  const paths: string[] = [];
  const settings = {
    configuration: target,
    signRS256: async (input: Uint8Array) =>
      sign("RSA-SHA256", input, keypair.privateKey),
    transport: async (request: Request) => {
      const url = new URL(request.url);
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(request.redirect, "error");
      const key = `${request.method} ${url.pathname}${url.search}`;
      assert.ok(expectedPaths.includes(key));
      paths.push(key);
      const credential = request.headers.get("authorization");
      if (key.startsWith("GET /users/")) {
        assert.equal(credential, null);
      } else if (
        key.startsWith("GET /installation/") ||
        key.startsWith("DELETE ")
      ) {
        assert.equal(credential, "Bearer " + pretendLease);
      } else {
        assert.ok(credential);
        const [header, claim, signature] = credential.slice(7).split(".");
        assert.ok(header && claim && signature);
        assert.deepEqual(
          JSON.parse(Buffer.from(header, "base64url").toString("utf8")),
          {
            alg: "RS256",
            typ: "JWT",
          },
        );
        const now = Math.floor(Date.now() / 1000);
        const claims = JSON.parse(
          Buffer.from(claim, "base64url").toString("utf8"),
        ) as {
          iss: string;
          iat: number;
          exp: number;
        };
        assert.equal(claims.iss, String(target.appId));
        assert.ok(claims.iat <= now - 60 && claims.iat > now - 100);
        assert.equal(claims.exp - claims.iat, 360);
        assert.ok(
          verify(
            "RSA-SHA256",
            Buffer.from(header + "." + claim),
            keypair.publicKey,
            Buffer.from(signature, "base64url"),
          ),
        );
      }
      if (key.startsWith("POST ")) {
        assert.deepEqual(await request.json(), {
          repository_ids: [target.repositoryId],
          permissions: { issues: "write" },
        });
      }
      if (overrides[key]) return overrides[key]();
      switch (key) {
        case "GET /app":
          return Response.json({
            id: target.appId,
            slug: "sample-app",
            permissions: observedPermissions,
          });
        case "GET /repos/owner/demo/installation":
          return Response.json({
            id: target.installationId,
            app_id: target.appId,
            app_slug: "sample-app",
            account: { login: "Owner" },
            suspended_at: null,
            permissions: observedPermissions,
            repository_selection: "selected",
          });
        case "GET /users/sample-app%5Bbot%5D":
          return Response.json({
            id: target.botUserId,
            login: "sample-app[bot]",
            type: "Bot",
          });
        case "POST /app/installations/303/access_tokens":
          return minted({});
        case "GET /installation/repositories?per_page=2":
          return Response.json({
            total_count: 1,
            repositories: [targetRepository],
          });
        case "DELETE /installation/token":
          return new Response(null, { status: 204 });
        default:
          throw new Error("unexpected synthetic route");
      }
    },
  };
  return { paths, settings };
}

function minted(overrides: Record<string, unknown>) {
  return Response.json(
    {
      token: pretendLease,
      permissions: observedPermissions,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      repository_selection: "selected",
      repositories: [targetRepository],
      ...overrides,
    },
    { status: 201 },
  );
}

test("verifies GitHub App facts and explicitly revokes the token without returning it", async () => {
  const { settings, paths } = fixture();
  const result = await probeGitHubAppInstallation(settings);
  assert.deepEqual(paths, expectedPaths);
  assert.deepEqual(result, {
    status: "identity-and-scope-verified",
    appId: target.appId,
    installationId: target.installationId,
    repositoryId: target.repositoryId,
    botUserId: target.botUserId,
    expiresAt: result.expiresAt,
    leaseRevoked: true,
  });
  assert.ok(result.expiresAt > Date.now());
  assert.ok(!JSON.stringify(result).includes(pretendLease));
});

test("wrong app/install/bot identity or redirect fails before minting a lease", async () => {
  const invalid = [
    {
      path: "GET /app",
      response: () =>
        Response.json({
          id: 999,
          slug: "sample-app",
          permissions: observedPermissions,
        }),
    },
    {
      path: "GET /repos/owner/demo/installation",
      response: () =>
        Response.json({
          id: 999,
          app_id: target.appId,
          app_slug: "sample-app",
          account: { login: "owner" },
          suspended_at: null,
          permissions: observedPermissions,
          repository_selection: "selected",
        }),
    },
    {
      path: "GET /repos/owner/demo/installation",
      response: () =>
        Response.json({
          id: target.installationId,
          app_id: target.appId,
          app_slug: "sample-app",
          account: { login: "owner" },
          suspended_at: null,
          permissions: observedPermissions,
          repository_selection: "all",
        }),
    },
    {
      path: "GET /users/sample-app%5Bbot%5D",
      response: () =>
        Response.json({
          id: target.botUserId,
          login: "sample-app[bot]",
          type: "User",
        }),
    },
    {
      path: "GET /app",
      response: () =>
        Response.redirect("https://example.org/synthetic-redirect"),
    },
  ];
  for (const item of invalid) {
    const { settings, paths } = fixture({ [item.path]: item.response });
    await assert.rejects(
      probeGitHubAppInstallation(settings),
      /^Error: GitHub App probe failed: (app|installation|bot) identity$/,
    );
    assert.ok(!paths.some((path) => path.startsWith("POST ")));
  }
});

test("a token with a broad, missing, wrong or expired scope is revoked and never used to inspect repositories", async () => {
  for (const bad of [
    { permissions: { issues: "write", contents: "write" } },
    { repositories: [targetRepository, { id: 999, full_name: "owner/other" }] },
    { repositories: [{ ...targetRepository, id: 999 }] },
    { repositories: undefined },
    { expires_at: new Date(Date.now() - 5000).toISOString() },
    { expires_at: new Date(Date.now() + 4_000_000).toISOString() },
  ]) {
    const { settings, paths } = fixture({
      "POST /app/installations/303/access_tokens": () => minted(bad),
    });
    await assert.rejects(
      probeGitHubAppInstallation(settings),
      /^Error: GitHub App probe failed: lease issuance$/,
    );
    assert.deepEqual(paths, [
      ...expectedPaths.slice(0, 4),
      "DELETE /installation/token",
    ]);
  }
});

test("a plausible receipt alone cannot prove scope; canonical repository-list evidence is required", async () => {
  const responseSet = [
    () =>
      Response.json({
        total_count: 1,
        repositories: [{ ...targetRepository, full_name: "owner/other" }],
      }),
    () =>
      Response.json({
        total_count: 2,
        repositories: [targetRepository],
      }),
    () =>
      Response.json(
        {
          total_count: 1,
          repositories: [targetRepository],
        },
        {
          headers: {
            link: '<https://api.github.com/installation/repositories?page=2>; rel="next"',
          },
        },
      ),
  ];
  for (const response of responseSet) {
    const { settings, paths } = fixture({
      "GET /installation/repositories?per_page=2": response,
    });
    await assert.rejects(
      probeGitHubAppInstallation(settings),
      /^Error: GitHub App probe failed: lease scope$/,
    );
    assert.deepEqual(paths, expectedPaths);
  }
});

test("unconfirmed revocation or response size failure never reports success or leaks credentials", async () => {
  const revoke = fixture({
    "DELETE /installation/token": () =>
      Response.json({ token: pretendLease }, { status: 500 }),
  });
  await assert.rejects(
    probeGitHubAppInstallation(revoke.settings),
    /^Error: GitHub App probe failed: lease revocation not confirmed$/,
  );
  const excess = fixture({
    "GET /app": () => Response.json({ oversized: pretendLease.repeat(10_000) }),
  });
  await assert.rejects(
    probeGitHubAppInstallation(excess.settings),
    /^Error: GitHub App probe failed: app identity$/,
  );
  assert.deepEqual(excess.paths, ["GET /app"]);
  const signer = fixture();
  await assert.rejects(
    probeGitHubAppInstallation({
      ...signer.settings,
      signRS256: async () => {
        throw new Error(pretendLease);
      },
    }),
    /^Error: GitHub App probe failed: signer$/,
  );
  assert.deepEqual(signer.paths, []);
});
