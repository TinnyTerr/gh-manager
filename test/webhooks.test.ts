import { describe, expect, mock, test } from "bun:test";
import { parseWebhook, sign, verifySignature, WebhookError, WebhookHandlerError, Webhooks } from "../src/index";

const SECRET = "topsecret";

function delivery(name: string, payload: object, opts: { secret?: string; id?: string } = {}) {
  const body = JSON.stringify(payload);
  return {
    headers: {
      "X-GitHub-Event": name,
      "X-GitHub-Delivery": opts.id ?? crypto.randomUUID(),
      "X-Hub-Signature-256": sign(body, opts.secret ?? SECRET),
      "content-type": "application/json",
    },
    body,
  };
}

const repo = (full: string) => ({ full_name: full, owner: { login: full.split("/")[0] } });
const pushPayload = (ref: string, extra: object = {}) => ({
  ref,
  repository: repo("acme/api"),
  sender: { login: "alice", type: "User" },
  ...extra,
});

describe("parse", () => {
  test("verifies signatures (with rotation)", () => {
    const body = '{"a":1}';
    expect(verifySignature(body, sign(body, "old"), ["new", "old"])).toBe(true);
    expect(verifySignature(body, sign(body, "x"), "y")).toBe(false);
    expect(verifySignature(body, "sha256=zz", "y")).toBe(false);
    expect(verifySignature(body, undefined, "y")).toBe(false);
  });

  test("accepts Headers, plain objects and byte bodies", () => {
    const d = delivery("ping", { zen: "hi" });
    const headers = new Headers(d.headers);
    const bytes = new TextEncoder().encode(d.body);
    const e = parseWebhook({ headers, body: bytes }, { secret: SECRET });
    expect(e.name).toBe("ping");
    expect(parseWebhook({ headers: d.headers, body: bytes.buffer }, { secret: SECRET }).id).toBe(e.id);
  });

  test("node-style lowercase / array headers", () => {
    const d = delivery("ping", {});
    const headers = Object.fromEntries(Object.entries(d.headers).map(([k, v]) => [k.toLowerCase(), [v]]));
    expect(parseWebhook({ headers, body: d.body }, { secret: SECRET }).name).toBe("ping");
  });

  test("form-encoded payloads", () => {
    const body = `payload=${encodeURIComponent(JSON.stringify({ zen: "x" }))}`;
    const e = parseWebhook(
      {
        headers: {
          "x-github-event": "ping",
          "x-github-delivery": "1",
          "x-hub-signature-256": sign(body, SECRET),
          "content-type": "application/x-www-form-urlencoded",
        },
        body,
      },
      { secret: SECRET },
    );
    expect(e.payload).toEqual({ zen: "x" } as never);
  });

  test("errors carry HTTP statuses", () => {
    const d = delivery("ping", {}, { secret: "wrong" });
    expect(() => parseWebhook(d, { secret: SECRET })).toThrow(WebhookError);
    try {
      parseWebhook(d, { secret: SECRET });
    } catch (e) {
      expect((e as WebhookError).status).toBe(401);
    }
    expect(() => parseWebhook({ headers: {}, body: "{}" }, { secret: false })).toThrow("X-GitHub-Event");
    expect(() =>
      parseWebhook({ headers: { "x-github-event": "ping", "x-github-delivery": "1" }, body: "nope" }, { secret: false }),
    ).toThrow("JSON");
  });
});

describe("dispatch", () => {
  test("routes bare, action-qualified and wildcard listeners", async () => {
    const hooks = new Webhooks({ secret: SECRET });
    const calls: string[] = [];
    hooks.on("*", () => void calls.push("*"));
    hooks.on("issues", () => void calls.push("issues"));
    hooks.on("issues.opened", () => void calls.push("issues.opened"));
    hooks.on("issues.closed", () => void calls.push("issues.closed"));
    const { handled } = await hooks.receive(delivery("issues", { action: "opened", issue: {} }));
    expect(calls.sort()).toEqual(["*", "issues", "issues.opened"]);
    expect(handled).toBe(3);
  });

  test("a listener on multiple matching names runs once", async () => {
    const hooks = new Webhooks({ secret: SECRET });
    const fn = mock();
    hooks.on(["issues", "issues.opened", "*"], fn);
    await hooks.receive(delivery("issues", { action: "opened" }));
    expect(fn).toHaveBeenCalledTimes(1);
  });

  test("once, unsubscribe and waitFor", async () => {
    const hooks = new Webhooks({ secret: SECRET });
    const once = mock();
    const on = mock();
    hooks.once("ping", once);
    const off = hooks.on("ping", on);
    const next = hooks.waitFor("ping");
    await hooks.receive(delivery("ping", { zen: "1" }));
    off();
    await hooks.receive(delivery("ping", { zen: "2" }));
    expect(once).toHaveBeenCalledTimes(1);
    expect(on).toHaveBeenCalledTimes(1);
    expect((await next).payload.zen).toBe("1");
  });

  test("waitFor honours AbortSignal", async () => {
    const hooks = new Webhooks({ secret: SECRET });
    const ac = new AbortController();
    const p = hooks.waitFor("ping", {}, ac.signal);
    ac.abort(new Error("stop"));
    await expect(p).rejects.toThrow("stop");
  });

  test("handler errors: all handlers still run, onError fires, aggregate thrown", async () => {
    const hooks = new Webhooks({ secret: SECRET });
    const ok = mock();
    const onError = mock();
    hooks.on("ping", () => {
      throw new Error("boom");
    });
    hooks.on("ping", ok);
    hooks.onError(onError);
    const err = await hooks.receive(delivery("ping", {})).catch((e) => e);
    expect(err).toBeInstanceOf(WebhookHandlerError);
    expect(ok).toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe("filters", () => {
  async function run(filter: Parameters<Webhooks["on"]>[1], name: string, payload: object) {
    const hooks = new Webhooks({ secret: SECRET });
    const fn = mock();
    hooks.on("*", filter as never, fn);
    await hooks.receive(delivery(name, payload));
    return fn.mock.calls.length === 1;
  }

  test("repository / owner globs, case-insensitive", async () => {
    expect(await run({ repository: "acme/*" }, "push", pushPayload("refs/heads/main"))).toBe(true);
    expect(await run({ repository: "ACME/API" }, "push", pushPayload("refs/heads/main"))).toBe(true);
    expect(await run({ repository: ["other/*", /\/web$/] }, "push", pushPayload("refs/heads/main"))).toBe(false);
    expect(await run({ owner: "acme" }, "push", pushPayload("refs/heads/main"))).toBe(true);
  });

  test("branch resolution across events", async () => {
    expect(await run({ branch: "main" }, "push", pushPayload("refs/heads/main"))).toBe(true);
    expect(await run({ branch: "release/*" }, "push", pushPayload("refs/heads/release/1.2"))).toBe(true);
    expect(await run({ branch: "release/*" }, "push", pushPayload("refs/heads/release/1/2"))).toBe(false);
    expect(await run({ branch: "release/**" }, "push", pushPayload("refs/heads/release/1/2"))).toBe(true);
    expect(await run({ branch: "main" }, "push", pushPayload("refs/tags/main"))).toBe(false);
    expect(
      await run({ branch: "main" }, "pull_request", { action: "opened", pull_request: { base: { ref: "main" } } }),
    ).toBe(true);
    expect(await run({ branch: "dev" }, "workflow_run", { action: "completed", workflow_run: { head_branch: "dev" } })).toBe(
      true,
    );
    expect(await run({ branch: "x" }, "status", { branches: [{ name: "a" }, { name: "x" }] })).toBe(true);
    // undeterminable -> skipped
    expect(await run({ branch: "main" }, "issues", { action: "opened" })).toBe(false);
  });

  test("tags", async () => {
    expect(await run({ tag: "v*" }, "push", pushPayload("refs/tags/v1.0.0"))).toBe(true);
    expect(await run({ tag: /^v\d+$/ }, "release", { action: "published", release: { tag_name: "v2" } })).toBe(true);
    expect(await run({ tag: "v*" }, "create", { ref: "v1", ref_type: "branch" })).toBe(false);
  });

  test("sender, bots, installation, where", async () => {
    const bot = pushPayload("refs/heads/main", { sender: { login: "dependabot[bot]", type: "Bot" } });
    expect(await run({ ignoreBots: true }, "push", bot)).toBe(false);
    expect(await run({ ignoreBots: true }, "push", pushPayload("refs/heads/main"))).toBe(true);
    expect(await run({ sender: "Alice" }, "push", pushPayload("refs/heads/main"))).toBe(true);
    expect(await run({ installation: [1, 2] }, "push", pushPayload("x", { installation: { id: 2 } }))).toBe(true);
    expect(await run({ installation: 3 }, "push", pushPayload("x", { installation: { id: 2 } }))).toBe(false);
    expect(await run({ where: (e) => e.name === "push" }, "push", pushPayload("x"))).toBe(true);
  });

  test("scopes nest and combine with listener filters", async () => {
    const hooks = new Webhooks({ secret: SECRET });
    const fn = mock();
    hooks.scope({ repository: "acme/*" }).scope({ ignoreBots: true }).on("push", { branch: "main" }, fn);
    await hooks.receive(delivery("push", pushPayload("refs/heads/main")));
    await hooks.receive(delivery("push", pushPayload("refs/heads/dev")));
    await hooks.receive(delivery("push", pushPayload("refs/heads/main", { repository: repo("other/x") })));
    await hooks.receive(delivery("push", pushPayload("refs/heads/main", { sender: { login: "x[bot]" } })));
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("fetch", () => {
  test("Bun.serve integration", async () => {
    const hooks = new Webhooks({ secret: SECRET });
    const seen = mock();
    hooks.on("push", { branch: "main" }, (e) => seen(e.payload.ref));
    using server = Bun.serve({ port: 0, routes: { "/webhook": hooks.fetch } });
    const url = new URL("/webhook", server.url);

    const d = delivery("push", pushPayload("refs/heads/main"));
    const ok = await fetch(url, { method: "POST", headers: d.headers, body: d.body });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, event: "push", handled: 1 });
    expect(seen).toHaveBeenCalledWith("refs/heads/main");

    const bad = delivery("push", pushPayload("refs/heads/main"), { secret: "nope" });
    expect((await fetch(url, { method: "POST", headers: bad.headers, body: bad.body })).status).toBe(401);
    expect((await fetch(url)).status).toBe(405);
  });
});
