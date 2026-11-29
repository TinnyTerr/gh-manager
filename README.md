# gh-manager

Tiny, fully typed GitHub webhook manager for Bun.

- **Consumes just headers + raw body** – works with `Request`, `Bun.serve`, Node `IncomingHttpHeaders`, or plain objects.
- **Verifies** `X-Hub-Signature-256` (constant-time, supports secret rotation), handles JSON and form-encoded deliveries.
- **Typed emitter** – `on("push")`, `on("pull_request.opened")`, `on([...])`, `on("*")`; payloads are narrowed by action.
- **Smart filtering** – repository/owner/branch/tag/sender globs, `ignoreBots`, installation ids, typed `where`, and nestable `scope()`s.

```ts
import { Webhooks } from "gh-manager";

const hooks = new Webhooks({ secret: Bun.env.GITHUB_WEBHOOK_SECRET! });

hooks.on("pull_request.opened", { repository: "acme/*", branch: "main", ignoreBots: true }, ({ payload }) => {
  payload.action; // "opened"
  console.log(payload.pull_request.title);
});

hooks.on(["push", "release.published"], (e) => {
  if (e.name === "push") console.log(e.payload.ref);
  else console.log(e.payload.release.tag_name);
});

const ci = hooks.scope({ repository: "acme/api" });
ci.on("workflow_run.completed", { where: (e) => e.payload.workflow_run.conclusion === "failure" }, notify);

hooks.onError((err, event) => console.error(event.name, err));

Bun.serve({ routes: { "/webhook": { POST: hooks.fetch } } });
```

## API

| | |
|---|---|
| `parseWebhook({ headers, body }, { secret })` | Verify + parse → typed `AnyEvent`. Throws `WebhookError` (`status` 400/401). |
| `new Webhooks({ secret })` | `secret: string \| string[] \| false` (`false` disables verification, dev only). |
| `.receive({ headers, body })` | Parse + dispatch. Resolves `{ event, handled }`; throws `WebhookHandlerError` (AggregateError) if any listener failed – after all ran. |
| `.fetch(request)` | Bound Fetch handler: 200 / 400 / 401 / 405 / 500. |
| `.on / .once(name, [filter], handler)` | Returns an unsubscribe fn. A listener matching several names runs once per delivery. |
| `.waitFor(name, filter?, signal?)` | Promise of the next matching event. |
| `.scope(filter)` | Emitter view whose listeners all also pass `filter`. |
| `.parse / .dispatch` | The two halves of `receive`. |

### Filters

All fields AND together; array values OR. Strings are globs (`*` within a segment, `**` across `/`, `?`), or use a `RegExp`.
If a field can't be resolved from the event (e.g. `branch` on `issues`), the event is skipped.

`branch` is resolved per event: `push`/`create`/`delete` refs, PR base branch, `workflow_run`/`workflow_job`/`check_*` head branch, `deployment(_status)` ref, `status` branches, `merge_group` base ref.

## Dev

```sh
bun test --check   # type check, then run tests (incl. compile-time type tests)
```

## License

MPL-2.0
