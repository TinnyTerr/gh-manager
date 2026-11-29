import type { AnyEvent } from "./types";

/**
 * A string glob or RegExp. Globs: `*` matches within a path segment,
 * `**` matches across `/`, `?` matches one character. Plain strings match exactly.
 */
export type Pattern = string | RegExp;
export type Matcher = Pattern | readonly Pattern[];

/**
 * Declarative filter. All set fields must match (AND); array values match any (OR).
 * Fields that can't be determined from an event's payload (e.g. `branch` on an
 * `issues` event) cause that event to be skipped.
 */
export interface Filter<Ev = AnyEvent> {
  /** `owner/repo` full name. Case-insensitive. e.g. `"acme/*"` */
  repository?: Matcher;
  /** Repository owner or organization login. Case-insensitive. */
  owner?: Matcher;
  /**
   * Branch name. Resolved smartly per event: `push`/`create`/`delete` ref,
   * pull request base branch, `workflow_run`/`workflow_job`/`check_*` head branch,
   * `deployment` ref, `status` branches, `merge_group` base ref.
   */
  branch?: Matcher;
  /** Tag name: `push`/`create`/`delete` tag refs and `release.tag_name`. */
  tag?: Matcher;
  /** Sender login. Case-insensitive. */
  sender?: Matcher;
  /** Skip events whose sender is a bot (`type: "Bot"` or `[bot]` login). */
  ignoreBots?: boolean;
  /** GitHub App installation id(s). */
  installation?: number | readonly number[];
  /** Arbitrary predicate, typed to the exact event you subscribed to. */
  where?: (event: Ev) => boolean;
}

export type CompiledFilter = (event: AnyEvent) => boolean;

// Internal helpers deliberately read payloads loosely: GitHub's shapes vary per event.
// biome-ignore lint: intentional
type Loose = Record<string, any>;

function globToRegExp(glob: string, flags: string): RegExp {
  let src = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      src += ".*";
      i++;
    } else if (c === "*") src += "[^/]*";
    else if (c === "?") src += "[^/]";
    else src += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${src}$`, flags);
}

function compileMatcher(m: Matcher, caseInsensitive: boolean): (values: readonly string[]) => boolean {
  const list: readonly Pattern[] = typeof m === "string" || m instanceof RegExp ? [m] : m;
  const res = list.map((p) =>
    typeof p === "string" ? globToRegExp(p, caseInsensitive ? "i" : "") : new RegExp(p.source, p.flags.replace(/[gy]/g, "")),
  );
  return (values) => values.some((v) => res.some((r) => r.test(v)));
}

const compact = (xs: unknown[]): string[] => xs.filter((x): x is string => typeof x === "string" && x !== "");

function branchFromRef(ref: unknown): string | undefined {
  if (typeof ref !== "string") return undefined;
  if (ref.startsWith("refs/heads/")) return ref.slice(11);
  return ref.startsWith("refs/") ? undefined : ref;
}

export function extractBranches({ name, payload }: AnyEvent): string[] {
  const p = payload as Loose;
  switch (name) {
    case "push":
      return p.ref?.startsWith("refs/heads/") ? [p.ref.slice(11)] : [];
    case "create":
    case "delete":
      return p.ref_type === "branch" ? compact([p.ref]) : [];
    case "pull_request":
    case "pull_request_review":
    case "pull_request_review_comment":
    case "pull_request_review_thread":
      return compact([p.pull_request?.base?.ref]);
    case "workflow_run":
      return compact([p.workflow_run?.head_branch]);
    case "workflow_job":
      return compact([p.workflow_job?.head_branch]);
    case "check_suite":
      return compact([p.check_suite?.head_branch]);
    case "check_run":
      return compact([p.check_run?.check_suite?.head_branch]);
    case "deployment":
    case "deployment_status":
      return compact([branchFromRef(p.deployment?.ref)]);
    case "status":
      return compact((p.branches ?? []).map((b: Loose) => b.name));
    case "merge_group":
      return compact([branchFromRef(p.merge_group?.base_ref)]);
    default:
      return [];
  }
}

export function extractTags({ name, payload }: AnyEvent): string[] {
  const p = payload as Loose;
  switch (name) {
    case "push":
      return p.ref?.startsWith("refs/tags/") ? [p.ref.slice(10)] : [];
    case "create":
    case "delete":
      return p.ref_type === "tag" ? compact([p.ref]) : [];
    case "release":
      return compact([p.release?.tag_name]);
    default:
      return [];
  }
}

function isBot(sender: Loose | undefined): boolean {
  return sender?.type === "Bot" || (typeof sender?.login === "string" && sender.login.endsWith("[bot]"));
}

/** Turns a declarative filter into a fast predicate (globs are compiled once). */
export function compileFilter(filter: Filter<never>): CompiledFilter {
  const checks: CompiledFilter[] = [];
  const add = (m: Matcher | undefined, ci: boolean, get: (e: AnyEvent) => string[]) => {
    if (m === undefined) return;
    const match = compileMatcher(m, ci);
    checks.push((e) => match(get(e)));
  };
  const p = (e: AnyEvent) => e.payload as Loose;

  add(filter.repository, true, (e) => compact([p(e).repository?.full_name]));
  add(filter.owner, true, (e) => compact([p(e).repository?.owner?.login, p(e).organization?.login]));
  add(filter.branch, false, extractBranches);
  add(filter.tag, false, extractTags);
  add(filter.sender, true, (e) => compact([p(e).sender?.login]));
  if (filter.ignoreBots) checks.push((e) => !isBot(p(e).sender));
  if (filter.installation !== undefined) {
    const ids = new Set(typeof filter.installation === "number" ? [filter.installation] : filter.installation);
    checks.push((e) => ids.has(p(e).installation?.id));
  }
  if (filter.where) {
    const where = filter.where as unknown as CompiledFilter;
    checks.push((e) => where(e));
  }
  return (e) => checks.every((check) => check(e));
}
