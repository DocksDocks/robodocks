import { Schema } from "effect";
import { PublisherConfigurationSchema } from "./github-app-publisher.ts";
import type { PublisherConfiguration } from "./github-app-publisher.ts";
import type { GitHubTransport } from "./github-http.ts";

const api = "https://api.github.com";
const apiVersion = "2022-11-28";
const responseLimit = 64 * 1024;
const operationTimeoutMs = 20_000;

export interface GitHubAppProbeHost {
  readonly configuration: PublisherConfiguration;
  /** Host-owned RS256 signer. The signing key never crosses this interface. */
  readonly signRS256: (
    input: Uint8Array,
    signal: AbortSignal,
  ) => Promise<Uint8Array>;
  /** Trusted transport must enforce HTTPS, redirect:error and credentials:omit. */
  readonly transport: GitHubTransport;
}

function fail(stage: string): Error {
  return new Error(`GitHub App probe failed: ${stage}`);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function onlyIssuesWrite(value: unknown) {
  const permissions = object(value);
  return (
    permissions?.issues === "write" &&
    Object.entries(permissions).every(
      ([key, level]) =>
        key === "issues" || (key === "metadata" && level === "read"),
    )
  );
}

function exactlyOneRepository(value: unknown, config: PublisherConfiguration) {
  if (!Array.isArray(value) || value.length !== 1) return false;
  const item = object(value[0]);
  return (
    item?.id === config.repositoryId &&
    typeof item.full_name === "string" &&
    item.full_name.toLowerCase() === config.repository.toLowerCase()
  );
}

function bounded<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(fail("timeout"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void operation.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

async function readObject(response: Response, signal: AbortSignal) {
  const declared = response.headers.get("content-length");
  const reader = response.body?.getReader();
  let complete = false;
  try {
    if (
      !reader ||
      response.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() !== "application/json" ||
      (declared !== null &&
        (!/^\d+$/.test(declared) || Number(declared) > responseLimit))
    )
      throw fail("invalid response");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let body = "";
    let bytes = 0;
    while (true) {
      const part = await bounded(reader.read(), signal);
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > responseLimit) throw fail("response limit");
      body += decoder.decode(part.value, { stream: true });
    }
    complete = true;
    const parsed = object(JSON.parse(body + decoder.decode()));
    if (!parsed) throw fail("invalid response");
    return parsed;
  } finally {
    if (!complete) void reader?.cancel().catch(() => undefined);
    reader?.releaseLock();
  }
}

/**
 * Verifies installation identity and verifies the scope of an ephemeral lease.
 * Requires operator authorization to mint and revoke a real credential.
 * Performs no repository mutation, emits no comment and returns no credential.
 * Run only inside the trusted host, never with callbacks from the review agent.
 */
export async function probeGitHubAppInstallation(host: GitHubAppProbeHost) {
  let stage = "configuration";
  let token: string | undefined;
  const signal = AbortSignal.timeout(operationTimeoutMs);
  const request = async (
    path: string,
    method: "GET" | "POST" | "DELETE",
    credential: string | undefined,
    expectedStatus: number,
    deadline: AbortSignal,
    body?: string,
  ) => {
    if (deadline.aborted) throw fail("timeout");
    const url = api + path;
    const headers = new Headers({
      accept: "application/vnd.github+json",
      "x-github-api-version": apiVersion,
    });
    if (credential !== undefined)
      headers.set("authorization", `Bearer ${credential}`);
    if (body !== undefined) headers.set("content-type", "application/json");
    const response = await bounded(
      host.transport(
        new Request(url, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
          redirect: "error",
          credentials: "omit",
          signal: deadline,
        }),
      ),
      deadline,
    );
    if (
      response.redirected ||
      (response.url !== "" && response.url !== url) ||
      response.status !== expectedStatus ||
      response.headers.has("link")
    ) {
      void response.body?.cancel().catch(() => undefined);
      throw fail("unexpected response");
    }
    return response;
  };

  const verify = async () => {
    const config = Schema.decodeUnknownSync(PublisherConfigurationSchema)({
      ...host.configuration,
    });
    stage = "signer";
    const now = Math.floor(Date.now() / 1000);
    const jwtEnd = now + 300;
    const signingInput = [
      Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString(
        "base64url",
      ),
      Buffer.from(
        JSON.stringify({
          iss: String(config.appId),
          iat: now - 60,
          exp: jwtEnd,
        }),
      ).toString("base64url"),
    ].join(".");
    const signature = await bounded(
      host.signRS256(new TextEncoder().encode(signingInput), signal),
      signal,
    );
    if (
      !(signature instanceof Uint8Array) ||
      signature.byteLength < 256 ||
      signature.byteLength > 1024
    )
      throw fail("invalid signature");
    const jwt =
      signingInput + "." + Buffer.from(signature).toString("base64url");
    stage = "app identity";
    const app = await readObject(
      await request("/app", "GET", jwt, 200, signal),
      signal,
    );
    if (
      app.id !== config.appId ||
      typeof app.slug !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(app.slug) ||
      !onlyIssuesWrite(app.permissions)
    )
      throw fail("unexpected app");
    stage = "installation identity";
    const installation = await readObject(
      await request(
        "/repos/" + config.repository + "/installation",
        "GET",
        jwt,
        200,
        signal,
      ),
      signal,
    );
    const owner = config.repository.split("/")[0]?.toLowerCase();
    const account = object(installation.account);
    if (
      installation.id !== config.installationId ||
      installation.app_id !== config.appId ||
      installation.app_slug !== app.slug ||
      installation.repository_selection !== "selected" ||
      installation.suspended_at !== null ||
      typeof account?.login !== "string" ||
      account.login.toLowerCase() !== owner ||
      !onlyIssuesWrite(installation.permissions)
    )
      throw fail("unexpected installation");
    stage = "bot identity";
    const botLogin = app.slug + "[bot]";
    const bot = await readObject(
      await request(
        "/users/" + encodeURIComponent(botLogin),
        "GET",
        undefined,
        200,
        signal,
      ),
      signal,
    );
    if (
      bot.id !== config.botUserId ||
      bot.type !== "Bot" ||
      bot.login !== botLogin
    )
      throw fail("unexpected bot");
    stage = "lease issuance";
    const mintedAt = Date.now();
    if (Math.floor(mintedAt / 1000) >= jwtEnd)
      throw fail("expired app assertion");
    const receipt = await readObject(
      await request(
        `/app/installations/${config.installationId}/access_tokens`,
        "POST",
        jwt,
        201,
        signal,
        JSON.stringify({
          repository_ids: [config.repositoryId],
          permissions: { issues: "write" },
        }),
      ),
      signal,
    );
    if (
      typeof receipt.token !== "string" ||
      receipt.token.length > 4096 ||
      receipt.token.trim() !== receipt.token ||
      !/^[A-Za-z0-9._~+/-]+=*$/.test(receipt.token)
    )
      throw fail("invalid credential");
    token = receipt.token;
    const expiresAt =
      typeof receipt.expires_at === "string"
        ? Date.parse(receipt.expires_at)
        : NaN;
    if (
      !(expiresAt > Date.now() && expiresAt <= mintedAt + 3_660_000) ||
      receipt.repository_selection !== "selected" ||
      !exactlyOneRepository(receipt.repositories, config) ||
      !onlyIssuesWrite(receipt.permissions)
    )
      throw fail("unexpected lease scope");
    stage = "lease scope";
    const scope = await readObject(
      await request(
        "/installation/repositories?per_page=2",
        "GET",
        token,
        200,
        signal,
      ),
      signal,
    );
    if (
      expiresAt <= Date.now() ||
      scope.total_count !== 1 ||
      !exactlyOneRepository(scope.repositories, config)
    )
      throw fail("unexpected repository scope");
    return {
      status: "identity-and-scope-verified" as const,
      appId: config.appId,
      installationId: config.installationId,
      repositoryId: config.repositoryId,
      botUserId: config.botUserId,
      expiresAt,
      leaseRevoked: true as const,
    };
  };
  // Never expose a thrown transport error, response payload, JWT or token.
  const receipt = await verify().catch(() => undefined);
  if (token !== undefined) {
    try {
      await request(
        "/installation/token",
        "DELETE",
        token,
        204,
        AbortSignal.timeout(5000),
      );
    } catch {
      throw fail("lease revocation not confirmed");
    }
  }
  if (!receipt) throw fail(stage);
  return receipt;
}
