import { compileFilter, type CompiledFilter, type Filter } from "./filter";
import { parseWebhook, WebhookError, WebhookHandlerError, type ParseOptions } from "./parse";
import type { AnyEvent, EventFor, Handler, ListenerName, Unsubscribe, WebhookRequest } from "./types";

interface Listener {
  handler: Handler<AnyEvent>;
  filters: readonly CompiledFilter[];
  once: boolean;
}

interface Registry {
  listeners: Map<string, Set<Listener>>;
  errorHandlers: Set<(error: unknown, event: AnyEvent) => unknown>;
}

export interface ReceiveResult {
  event: AnyEvent;
  /** How many listeners matched (after filtering) and ran. */
  handled: number;
}

/**
 * Typed event emitter for GitHub webhook events.
 * Subscribe to `"push"`, `"issues.opened"`, arrays of names, or `"*"`,
 * optionally with a {@link Filter}.
 */
export class WebhookEmitter {
  /** @internal */
  protected constructor(
    protected readonly registry: Registry,
    private readonly filters: readonly CompiledFilter[],
  ) {}

  on<N extends ListenerName>(name: N | readonly N[], handler: Handler<EventFor<N>>): Unsubscribe;
  on<N extends ListenerName>(name: N | readonly N[], filter: Filter<EventFor<N>>, handler: Handler<EventFor<N>>): Unsubscribe;
  on(name: ListenerName | readonly ListenerName[], a: unknown, b?: unknown): Unsubscribe {
    return this.add(name, a, b, false);
  }

  /** Like `on`, but removes itself after the first matching event. */
  once<N extends ListenerName>(name: N | readonly N[], handler: Handler<EventFor<N>>): Unsubscribe;
  once<N extends ListenerName>(name: N | readonly N[], filter: Filter<EventFor<N>>, handler: Handler<EventFor<N>>): Unsubscribe;
  once(name: ListenerName | readonly ListenerName[], a: unknown, b?: unknown): Unsubscribe {
    return this.add(name, a, b, true);
  }

  /** Resolves with the next matching event. Rejects if `signal` aborts first. */
  waitFor<N extends ListenerName>(
    name: N | readonly N[],
    filter: Filter<EventFor<N>> = {},
    signal?: AbortSignal,
  ): Promise<EventFor<N>> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      // Erase generics here; the public signature above carries the types.
      const off = this.add(name, filter, resolve, true);
      signal?.addEventListener("abort", () => (off(), reject(signal.reason)), { once: true });
    });
  }

  /**
   * Returns an emitter view whose listeners all additionally pass `filter`.
   * Scopes nest: `hooks.scope({ repository: "acme/*" }).scope({ ignoreBots: true })`.
   */
  scope(filter: Filter): WebhookEmitter {
    return new WebhookEmitter(this.registry, [...this.filters, compileFilter(filter)]);
  }

  /** Called for every listener that throws/rejects. */
  onError(handler: (error: unknown, event: AnyEvent) => unknown): Unsubscribe {
    this.registry.errorHandlers.add(handler);
    return () => void this.registry.errorHandlers.delete(handler);
  }

  private add(name: ListenerName | readonly ListenerName[], a: unknown, b: unknown, once: boolean): Unsubscribe {
    const [filter, handler] = (typeof a === "function" ? [undefined, a] : [a, b]) as [
      Filter<never> | undefined,
      Handler<AnyEvent>,
    ];
    if (typeof handler !== "function") throw new TypeError("handler must be a function");

    const listener: Listener = {
      handler,
      filters: filter ? [...this.filters, compileFilter(filter)] : this.filters,
      once,
    };
    const names = typeof name === "string" ? [name] : name;
    for (const n of names) {
      let set = this.registry.listeners.get(n);
      if (!set) this.registry.listeners.set(n, (set = new Set()));
      set.add(listener);
    }
    return () => {
      for (const n of names) this.registry.listeners.get(n)?.delete(listener);
    };
  }

  /** Remove all listeners for the given name(s), or every listener. */
  removeAllListeners(name?: ListenerName | readonly ListenerName[]): void {
    if (name === undefined) return this.registry.listeners.clear();
    for (const n of typeof name === "string" ? [name] : name) this.registry.listeners.delete(n);
  }
}

export type WebhooksOptions = ParseOptions;

/**
 * GitHub webhook manager: verifies + parses deliveries and dispatches them
 * to typed, filterable listeners.
 *
 * ```ts
 * const hooks = new Webhooks({ secret: Bun.env.GITHUB_WEBHOOK_SECRET! });
 * hooks.on("pull_request.opened", { branch: "main", ignoreBots: true }, ({ payload }) => {
 *   console.log(payload.pull_request.title);
 * });
 * Bun.serve({ routes: { "/webhook": { POST: hooks.fetch } } });
 * ```
 */
export class Webhooks extends WebhookEmitter {
  constructor(private readonly options: WebhooksOptions) {
    super({ listeners: new Map(), errorHandlers: new Set() }, []);
  }

  /** Verify + parse without dispatching. */
  parse(request: WebhookRequest): AnyEvent {
    return parseWebhook(request, this.options);
  }

  /** Dispatch an already-parsed event to matching listeners. */
  async dispatch(event: AnyEvent): Promise<ReceiveResult> {
    const action = (event.payload as { action?: unknown }).action;
    const keys = ["*", event.name, ...(typeof action === "string" ? [`${event.name}.${action}`] : [])];

    // Dedupe: a listener registered for both "issues" and "issues.opened" runs once.
    const matched = new Set<Listener>();
    for (const key of keys) {
      for (const l of this.registry.listeners.get(key) ?? []) {
        if (matched.has(l)) continue;
        let pass: boolean;
        try {
          pass = l.filters.every((f) => f(event));
        } catch (error) {
          // A throwing `where` predicate is treated like a failing handler.
          matched.add({ ...l, handler: () => Promise.reject(error) });
          continue;
        }
        if (pass) matched.add(l);
      }
    }

    for (const l of matched) if (l.once) for (const set of this.registry.listeners.values()) set.delete(l);

    const results = await Promise.allSettled([...matched].map(async (l) => l.handler(event)));
    const errors = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    for (const error of errors) {
      for (const h of this.registry.errorHandlers) {
        try {
          await h(error, event);
        } catch {
          /* error handlers must not break dispatch */
        }
      }
    }
    if (errors.length) throw new WebhookHandlerError(errors, event);
    return { event, handled: matched.size };
  }

  /** Verify, parse and dispatch a delivery from just its headers and raw body. */
  async receive(request: WebhookRequest): Promise<ReceiveResult> {
    return this.dispatch(this.parse(request));
  }

  /**
   * Fetch-style handler for `Bun.serve` (or any Fetch API server). Bound, so it
   * can be passed directly: `routes: { "/webhook": { POST: hooks.fetch } }`.
   */
  readonly fetch = async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
    }
    try {
      const body = new Uint8Array(await request.arrayBuffer());
      const { event, handled } = await this.receive({ headers: request.headers, body });
      return Response.json({ ok: true, id: event.id, event: event.name, handled });
    } catch (error) {
      if (error instanceof WebhookError || error instanceof WebhookHandlerError) {
        return Response.json({ ok: false, error: error.message }, { status: error.status });
      }
      return Response.json({ ok: false, error: "Internal Server Error" }, { status: 500 });
    }
  };
}
