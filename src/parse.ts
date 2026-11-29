import { createHmac, timingSafeEqual } from "node:crypto";
import type { AnyEvent, BodyLike, HeadersLike, WebhookRequest } from "./types";

/** Thrown for bad deliveries. `status` is a suitable HTTP response code. */
export class WebhookError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 401 | 500,
  ) {
    super(message);
    this.name = "WebhookError";
  }
}

/** Thrown by `receive` after all listeners settled, if any of them failed. */
export class WebhookHandlerError extends AggregateError {
  readonly status = 500 as const;
  constructor(
    errors: unknown[],
    readonly event: AnyEvent,
  ) {
    super(errors, `${errors.length} handler(s) failed for ${event.name} (${event.id})`);
    this.name = "WebhookHandlerError";
  }
}

export interface ParseOptions {
  /**
   * Webhook secret(s). Pass several to support rotation.
   * Pass `false` to explicitly skip signature verification (local dev only).
   */
  secret: string | readonly string[] | false;
}

/** Case-insensitive header lookup across all supported header shapes. */
export function getHeader(headers: HeadersLike, name: string): string | undefined {
  if (typeof (headers as { get?: unknown }).get === "function") {
    return (headers as { get(n: string): string | null }).get(name) ?? undefined;
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, string | readonly string[] | undefined>)) {
    if (key.toLowerCase() !== lower) continue;
    return typeof value === "string" ? value : value?.[0];
  }
  return undefined;
}

function toBytes(body: BodyLike): Uint8Array {
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
}

/** `sha256=<hex>` signature for a body, as GitHub sends in `X-Hub-Signature-256`. */
export function sign(body: BodyLike, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(toBytes(body)).digest("hex")}`;
}

/** Constant-time check of an `X-Hub-Signature-256` value against one or more secrets. */
export function verifySignature(
  body: BodyLike,
  signature: string | null | undefined,
  secret: string | readonly string[],
): boolean {
  if (!signature?.startsWith("sha256=")) return false;
  const given = Buffer.from(signature.slice(7), "hex");
  if (given.length !== 32) return false;
  const bytes = toBytes(body);
  const secrets = typeof secret === "string" ? [secret] : secret;
  // Check every secret (no early exit) to keep timing independent of which one matched.
  let ok = false;
  for (const s of secrets) {
    ok = timingSafeEqual(createHmac("sha256", s).update(bytes).digest(), given) || ok;
  }
  return ok;
}

/**
 * Consumes just the headers and raw body of a GitHub webhook delivery,
 * verifies its signature and returns a fully typed event.
 *
 * Headers read: `X-GitHub-Event`, `X-GitHub-Delivery`, `X-Hub-Signature-256`,
 * `Content-Type` and (optionally) `X-GitHub-Hook-ID`.
 */
export function parseWebhook({ headers, body }: WebhookRequest, { secret }: ParseOptions): AnyEvent {
  const name = getHeader(headers, "x-github-event");
  const id = getHeader(headers, "x-github-delivery");
  if (!name) throw new WebhookError("Missing X-GitHub-Event header", 400);
  if (!id) throw new WebhookError("Missing X-GitHub-Delivery header", 400);

  const bytes = toBytes(body);
  if (secret !== false && !verifySignature(bytes, getHeader(headers, "x-hub-signature-256"), secret)) {
    throw new WebhookError("Invalid or missing X-Hub-Signature-256", 401);
  }

  let text = new TextDecoder().decode(bytes);
  // GitHub can be configured to send `application/x-www-form-urlencoded` with a `payload` field.
  if (getHeader(headers, "content-type")?.includes("application/x-www-form-urlencoded")) {
    text = new URLSearchParams(text).get("payload") ?? "";
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new WebhookError("Body is not valid JSON", 400);
  }
  if (typeof payload !== "object" || payload === null) {
    throw new WebhookError("Payload must be a JSON object", 400);
  }

  const hookId = getHeader(headers, "x-github-hook-id");
  return { id, name, payload, ...(hookId ? { hookId } : {}) } as AnyEvent;
}
