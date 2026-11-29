/**
 * Compile-time type tests. Checked by `bun check`; also executed (trivially) by `bun test`.
 */
import { test } from "bun:test";
import { Webhooks, type EventFor, type PayloadOf } from "../src/index";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};

const hooks = new Webhooks({ secret: "s" });

test("types", () => {
  hooks.on("push", (e) => {
    assert<Equal<typeof e.name, "push">>();
    assert<Equal<typeof e.payload.ref, string>>();
  });

  hooks.on("issues.opened", (e) => {
    assert<Equal<typeof e.name, "issues">>();
    assert<Equal<typeof e.payload.action, "opened">>();
  });

  hooks.on("issues", (e) => {
    // bare name keeps the full action union
    const action: "opened" | "closed" = e.payload.action as "opened";
    void action;
    if (e.payload.action === "labeled") e.payload.label;
  });

  hooks.on(["pull_request.opened", "pull_request.synchronize"], (e) => {
    assert<Equal<typeof e.payload.action, "opened" | "synchronize">>();
    e.payload.pull_request.head.sha satisfies string;
  });

  hooks.on(["push", "release.published"], (e) => {
    if (e.name === "push") e.payload.ref satisfies string;
    else e.payload.release.tag_name satisfies string;
  });

  hooks.on("*", (e) => {
    if (e.name === "workflow_run") e.payload.workflow_run.conclusion;
  });

  hooks.on(
    "pull_request.closed",
    { branch: "main", where: (e) => e.payload.pull_request.merged === true },
    (e) => assert<Equal<typeof e.payload.action, "closed">>(),
  );

  hooks.scope({ repository: "acme/*" }).on("workflow_run.completed", (e) => {
    e.payload.workflow_run.conclusion;
  });

  const p: Promise<EventFor<"ping">> = hooks.waitFor("ping");
  void p.catch(() => {});

  assert<Equal<PayloadOf<"check_run.completed">["action"], "completed">>();

  // @ts-expect-error push has no actions
  hooks.on("push.opened", () => {});
  // @ts-expect-error unknown event
  hooks.on("not_an_event", () => {});
  // @ts-expect-error unknown action
  hooks.on("issues.exploded", () => {});
  // @ts-expect-error `where` is typed to the subscribed event
  hooks.on("push", { where: (e) => e.payload.pull_request }, () => {});

  hooks.removeAllListeners();
});
