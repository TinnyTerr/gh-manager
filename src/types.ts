import type { WebhookEventMap, WebhookEventName } from "@octokit/webhooks-types";

export type { WebhookEventMap, WebhookEventName };

/** Distributes over a payload union and collects every literal `action` value. */
type ActionOf<P> = P extends { action: infer A extends string } ? A : never;

/** All `action` values a given event can carry (never for action-less events like `push`). */
export type EventAction<E extends WebhookEventName> = ActionOf<WebhookEventMap[E]>;

/**
 * Every name you can subscribe to: bare events (`"issues"`) plus
 * action-qualified events (`"issues.opened"`).
 */
export type EmitterEventName = {
  [E in WebhookEventName]: E | `${E}.${EventAction<E>}`;
}[WebhookEventName];

/** Subscribable names including the `"*"` wildcard. */
export type ListenerName = EmitterEventName | "*";

/** `"issues.opened"` -> `"issues"` */
export type BaseEventName<N extends EmitterEventName> =
  N extends `${infer E extends WebhookEventName}.${string}` ? E : N extends WebhookEventName ? N : never;

/** The payload type for a (possibly action-qualified) name, narrowed by action. */
export type PayloadOf<N extends EmitterEventName> =
  N extends `${infer E extends WebhookEventName}.${infer A}`
    ? Extract<WebhookEventMap[E], { action: A }>
    : N extends WebhookEventName
      ? WebhookEventMap[N]
      : never;

/** A parsed, verified webhook delivery. */
export interface WebhookEvent<E extends WebhookEventName = WebhookEventName, P = WebhookEventMap[E]> {
  /** `X-GitHub-Delivery` GUID. */
  readonly id: string;
  /** `X-GitHub-Event` name. */
  readonly name: E;
  readonly payload: P;
  /** `X-GitHub-Hook-ID`, when present. */
  readonly hookId?: string;
}

/** Discriminated union (on `name`) of every possible event. */
export type AnyEvent = { [E in WebhookEventName]: WebhookEvent<E> }[WebhookEventName];

/** The event object a listener for `N` receives. Distributes over unions of names. */
export type EventFor<N extends ListenerName> = N extends "*"
  ? AnyEvent
  : N extends EmitterEventName
    ? WebhookEvent<BaseEventName<N>, PayloadOf<N>>
    : never;

export type Handler<Ev> = (event: Ev) => unknown;
export type Unsubscribe = () => void;

/** Anything header-shaped: Fetch `Headers`, Node's `IncomingHttpHeaders`, or a plain object. */
export type HeadersLike =
  | { get(name: string): string | null }
  | Record<string, string | readonly string[] | undefined>;

/** The raw, unparsed request body. Must be the exact bytes GitHub sent for signatures to verify. */
export type BodyLike = string | ArrayBuffer | ArrayBufferView;

export interface WebhookRequest {
  headers: HeadersLike;
  body: BodyLike;
}
