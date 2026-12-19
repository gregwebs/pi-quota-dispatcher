/**
 * pi-quota-dispatcher
 *
 * Keeps agent `model:` frontmatter in sync with subscription headroom, so you
 * stop hand-editing `~/.pi/agent/agents/*.md` every time a quota starts to run
 * out. It writes the `thinking:` line beside it when the configuration states a
 * level, because the model a budget can afford is often the model that should
 * think differently — see `upsertThinking` for the one guarantee it makes about
 * that line (there is only ever a forward one).
 *
 * Design notes
 * ------------
 * It writes frontmatter rather than injecting a `model` parameter into Agent
 * tool calls. Two reasons:
 *
 *   1. Coverage. Injecting only reaches the `Agent` tool. `SubagentWorkflow`'s
 *      `agent()` and `@agent` mentions spawn through the manager and bypass the
 *      tool, so they would silently keep a stale model. pi-subagents re-reads
 *      agent files on every spawn, so a written file is what every path sees.
 *   2. Failure mode. If this extension stops loading, the last-written model
 *      persists. An injector would leave frontmatter without a `model:` and
 *      agents would inherit the parent model — a reviewer quietly downgraded to
 *      the session model is worse than a stale-but-sane one.
 *
 * The policy is stateless: the target model, and any level that goes with it,
 * are pure functions of current rail headroom, so re-evaluating the same
 * readings is idempotent and the model cannot drift. The `thinking:` line is the
 * one thing a file does not converge on — a pass that resolves no level leaves
 * whatever is there — so which level an agent runs at can depend on the order of
 * past passes. See docs/adr/0004-thinking-levels.md.
 *
 * The configuration is revalidated before every pass rather than pinned for the
 * life of the process: the two config files are stamped, and an edit is loaded,
 * booted and activated before the pass decides anything. See
 * docs/adr/0025-a-config-edit-is-adopted-by-the-next-pass.md.
 *
 * Quota is read from two undocumented-but-stable endpoints the vendors' own
 * clients use. No credentials are ever logged, and every read is bounded and
 * retried before a rail is called unreadable — see `QuotaReadPacing`.
 *
 * The Claude credential is read from the file Claude Code writes, falling back
 * to the macOS login keychain — which is the store Claude Code actually
 * refreshes, and so the one that is current on a machine driven through a
 * bridge rather than through `claude` directly. See
 * docs/adr/0003-claude-credential-stores.md.
 */
import { type Stats } from "node:fs";
import { open, readFile, readdir, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";

// The entry point imports the module that owns each concept and re-exports none
// of them: a name lives where it is defined, so what this file offers is what
// the extension itself does — the dispatcher's policy and report, the agent-file
// write path, and the pi wiring — rather than a namespace of everyone else's.
import {
  DEFAULT_CONFIG,
  type AgentRoute,
  type Candidate,
  type ConfigFile,
  type DispatcherConfig,
  type LoadedConfig,
  type ModelDefault,
  type ThinkingLevel,
  agentKey,
  configFilesFor,
  describeConfig,
  describeConfigLayers,
  describeConfigWarnings,
  errorText,
  globalConfigPath,
  loadConfig,
  projectConfigPath,
  thinkingFor,
  unusableConfigFileLines,
} from "./config.ts";

// Whether an edited config file is a new configuration is the stamp module's
// question, so "adopt the edit" and "re-read the file" cannot drift apart.
import { changedConfigPaths, readConfigStamp, type ConfigStamp } from "./config-stamp.ts";

// The rail vocabulary — identity, the guards over it, the model prefixes that
// imply one — lives in `rail.ts`, because a configuration names a rail and does
// not define what one is.
import {
  ANTIGRAVITY_RAILS,
  OTHER_BUDGET,
  RAIL_BUDGETS,
  RAILS,
  carries,
  isAntigravityRail,
  railFromModel,
  type AntigravityRail,
  type Budget,
  type Rail,
} from "./rail.ts";

// The reading is the policy's only evidence: its shape and the judgments about it
// live in one module, so the policy, the gauge, the readings file and the
// generator cannot disagree about what a reading is.
import {
  absentBudgets,
  budgetUsed,
  isTight,
  weekSpent,
  type AntigravityReadings,
  type GoodReading,
  type MeteredReading,
  type RailReading,
  type RailReadings,
  type RailWindow,
  type VendorRail,
  type VendorRailReadings,
  type VendorReading,
} from "./rail-reading.ts";

// The rail read is where a credential already in hand becomes a reading: the
// request, its deadline and retry, the parse, and the note a failure earns.
import {
  DEFAULT_QUOTA_READ,
  createRailRead,
  failedReading,
  poolFailure,
  readBoundMs,
  type QuotaReadPacing,
  type RailRead,
  type Transport,
} from "./rail-read.ts";

// The endpoints table is the one place the `urls` form and the requests agree.
import { describeOutboundRequests } from "./endpoints.ts";

// The generator module is where a declared command's output replaces one config
// layer. Its orchestration is a call the command handler makes, not a public
// surface: the tests import the module directly.
import { generateConfig } from "./generator.ts";

// The document a generator is fed is projected from readings alone, so it is a
// pure module of its own rather than a bridge this file has to hold.
import { generatorInput, type KnownReadings } from "./generator-input.ts";

// The identifier newtypes are produced only by their checked parsers, so a
// wrong-role value does not compile.
import type { AgentName, ModelId } from "./identifiers.ts";
import { parseAgentName, parseModelId } from "./identifiers.ts";
import { validatedEntries, validatedKeys } from "./validated-keys.ts";

// The models module resolves a config's model ids against the pi that is running.
import {
  checkModels,
  modelLookup,
  splitModelId,
  type DroppedAlternate,
  type ModelLookup,
  type ModelMiss,
  unknownModelNote,
} from "./models.ts";

// The coordination module is where a write to a shared agent file is made safe,
// and the only thing in this extension that takes a lock.
import {
  errnoIs,
  replaceFileAtomically,
  withFileLock,
  type Coordination,
  type FileWritePacing,
} from "./agent-file.ts";

// The readings module is where the rail cache lives and is shared with every
// other pi process under this OS user.
import {
  DEFAULT_SHARED_READINGS,
  createSharedReadings,
  type SharedReadingsPacing,
  type SingleFetchRail,
  type StickyHalt,
} from "./readings-file.ts";

// The skill-binding module is where an explicit `/skill:` invocation selects the
// session's model from the agent file it names.
import { applySkillBinding, explicitSkill, type AgentFileSelection } from "./skill-binding.ts";

// The refresh module owns the subprocess and the loopback listener, not the
// gates or the report.
import {
  CLAUDE_PING_COOLDOWN_MS,
  CLAUDE_PING_TIMEOUT_MS,
  claudePingEnv,
  isDefaultClaudeCredsPath,
  refreshPlan,
  type ClaudePing,
  type ClaudeRefresh,
} from "./refresh.ts";

// The Codex CLI refresh module owns the one run this extension delegates to
// another agent's own client, and the admission list that decides whether it may:
// the command's own check and the report's hint are the same eight facts.
import {
  CODEX_REFRESH_LAUNCH_NOTICE,
  codexExpiredHint,
  codexRefreshReadiness,
  createCodexRefresh,
  describeCodexRefresh,
  processCodexHost,
  type CodexHost,
} from "./codex-refresh.ts";

// The credentials module is where a store's text becomes a token, and where
// the Claude token, the Codex credential and the single-flight Antigravity
// refresh are acquired. It deliberately does not own every acquisition: the
// Claude gates and the paid ping need this dispatcher's state, so they stay in
// this entry point, which names the module's types in its deps and asks it for
// tokens.
import {
  CODEX_TOKEN_EXPIRED,
  PROVIDER_TOKEN_TIMEOUT_MS,
  claudeInstall,
  createAntigravityToken,
  keychainReader,
  readClaudeToken,
  readCodexCredential,
  type ClaudeIdentity,
  type KeychainRead,
} from "./credentials.ts";

// The rail-gauge module is where the footer line is rendered.
import {
  GAUGE_ORDER,
  renderRailGauge,
  type BudgetGauge,
  type GaugeEntry,
  type GaugeStyle,
  type StaleBudgetGauge,
} from "./rail-gauge.ts";

// ---------------------------------------------------------------- decisions

export type Outcome =
  | "written"
  | "would-write"
  | "unchanged"
  | "held"
  | "skipped (no file)"
  | "skipped (no frontmatter)";

/**
 * Either an instruction to assign a model, or an explicit refusal to have an
 * opinion.
 *
 * This used to be a bare `model` string, with "hold" represented by naming the
 * primary. That made "I have no reading, leave things alone" indistinguishable
 * from "this agent belongs on the primary", so an unreadable quota rewrote any
 * agent a previous evaluation had moved onto the alternate — dragging work back
 * onto the very rail that was under pressure. A hold has no model; the type now
 * says so, and callers cannot read one out by accident.
 *
 * `why` is human text, and it may span lines: the priority walk reports one note
 * per candidate it passed over, so a route with several alternates puts each on
 * its own line rather than joining them into one long sentence. Notes are never
 * dropped for brevity — the rendered layout is `describeDecisionLines`'s job.
 *
 * `thinking` rides along on an assign for the same reason `model` does: it is
 * part of the instruction to write, and it comes from the same pure resolution
 * over the chosen candidate. It is absent when nothing names a level, which is
 * not a level of "none" but the absence of an opinion — the file's `thinking:`
 * line is then left as it is, whether that is what the user wrote or what an
 * earlier pass wrote.
 *
 * A hold carries neither a model nor a file. An agent definition names the file
 * to write, and a hold writes nothing, so a file on it could only be wrong — the
 * same argument as for the model.
 */
export type Decision =
  | (AgentDefinition & {
      kind: "assign";
      model: ModelId;
      thinking?: ThinkingLevel;
      why: string;
    })
  | { agent: AgentName; kind: "hold"; why: string };

/**
 * One agent's decision and what the write for it did.
 *
 * A pass reports these rather than decisions alone because "what did you decide?"
 * and "did the file change?" are both answers the user needs, and a caller that
 * has to pair them up by index would be reconstructing this.
 */
export interface PassRow {
  readonly decision: Decision;
  readonly outcome: Outcome;
}

// ---------------------------------------------------------------- policy

function thresholdFor(budget: Budget, cfg: DispatcherConfig): number {
  return budget === "session" ? cfg.sessionSwitchAt : cfg.weeklySwitchAt;
}

/**
 * What a destination's reading must beat for the source reading that triggered
 * this pass. The two rules are mutually exclusive per pass: the override does
 * not widen the margin, so a destination at or above the override threshold is
 * rejected even where the margin would have passed it. README's "The policy"
 * has the worked rules.
 */
type Eligibility = { kind: "margin"; margin: number } | { kind: "override"; below: number };

function eligibilityFor(budget: Budget, used: number, cfg: DispatcherConfig): Eligibility {
  // Local invariant: the override is session-only. The weekly pass always weighs
  // the margin, so a spent week never inherits a session threshold that would
  // relax it.
  const alwaysAt = cfg.sessionAlwaysSwitchAt;
  return budget === "session" && alwaysAt !== undefined && used >= alwaysAt
    ? { kind: "override", below: alwaysAt }
    : { kind: "margin", margin: cfg.margin };
}

function qualifies(rule: Eligibility, readings: { used: number; altUsed: number }): boolean {
  switch (rule.kind) {
    case "margin":
      return readings.altUsed < readings.used - rule.margin;
    case "override":
      return readings.altUsed < rule.below;
  }
}

/** Why a destination failed `rule`, in the parenthetical a rejection note carries. */
function unqualifiedText(rule: Eligibility, budget: Budget, altUsed: number): string {
  switch (rule.kind) {
    case "margin":
      return `${budget} ${pct(altUsed)} is within margin`;
    case "override":
      // The candidate lost to the override, not to the margin, so this must not
      // say "within margin". Both numbers are printed exactly, because the
      // override boundary is strict: rounding the reading while printing the
      // threshold raw can read as a false statement (90% "is not below" 90.4%).
      return `${budget} ${pctExact(altUsed)} is not below sessionAlwaysSwitchAt ${pctExact(rule.below)}`;
  }
}

/**
 * A headline with one line per note.
 *
 * The priority walk can pass over several alternates — some rejected on a
 * reading, some never consulted because an earlier one won — and naming them all
 * in one sentence produced a single unreadably long line. The notes are kept in
 * full and separated by a newline; `describeDecisionLines` is what renders the
 * layout.
 */
function withNotes(headline: string, notes: string[]): string {
  return notes.length ? `${headline}\n${notes.join("\n")}` : headline;
}

/** Percentages arrive fractional and are only ever read to the point. */
function pct(n: number): string {
  return `${n.toFixed(0)}%`;
}

/**
 * Percentages in override-mode prose, where the fractional boundary is the whole
 * point: the override compares strictly against the configured threshold, so a
 * rounded reading can read as a false statement or hide which side of the
 * boundary a value sat on.
 *
 * Six decimals kill the noise a computed reading carries (`92.33333333333333`)
 * while staying truthful for any percentage this config can hold, and
 * `Number(...)` trims the trailing zeros `toFixed` would pad.
 */
function pctExact(n: number): string {
  return `${Number(n.toFixed(6))}%`;
}

/** The budgets the rail carries, for the decision's `why`. */
function budgetSummary(reading: RailReading): string {
  if (reading.metered) return reading.note ?? "metered";
  if (!reading.windows.length) return reading.note ?? "no windows";
  // Only the carried budgets are named: printing "session unreported" on a pool
  // that has no session cap would report a fault that does not exist.
  return RAIL_BUDGETS[reading.rail]
    .map((b) => {
      const used = budgetUsed(reading, b);
      return `${b} ${used === undefined ? "unreported" : pct(used)}`;
    })
    .join(", ");
}

/**
 * The rails some effective route names: primaries and every alternate.
 *
 * Both displays narrow by this set, so `report` and the gauge cannot disagree
 * about which rails this install routes on. A route's alternates count even
 * when the policy would not currently choose them: the reader may still be sent
 * there, and `models` entries no route names are deliberately absent — an inert
 * registration is not a route.
 */
function namedRails(cfg: DispatcherConfig): Set<Rail> {
  const named = new Set<Rail>();
  for (const [, route] of validatedEntries(cfg.agents)) {
    named.add(route.primary.rail);
    for (const candidate of route.alternates) named.add(candidate.rail);
  }
  return named;
}

/**
 * The rails some route names, in the report's order.
 *
 * A rail no route names is not part of "what is my state?": its number is one
 * the reader cannot spend, and the pools the routes have to make do with are the
 * ones that matter. The metered rail is kept when a route names it, because its
 * line states *that* it carries no budget rather than a figure.
 *
 * Empty when nothing is routed, which is the unconfigured install rather than a
 * report with nothing to say: `report` prints every rail there, so a table that
 * is not written yet can still be written from the numbers on screen.
 */
function routedRails(cfg: DispatcherConfig): Rail[] {
  const named = namedRails(cfg);
  return RAILS.filter((rail) => named.has(rail));
}

// ---------------------------------------------------------------- rail gauge

/**
 * The capped rails some route names, in the gauge's fixed order.
 *
 * The gauge shows what the dispatcher reads, and it reads a rail because a route
 * names it. A rail no route names would be a number the user cannot act on, and a
 * metered rail has no budgets to show at all — `GAUGE_ORDER` holds only capped
 * rails, so filtering it is the whole exclusion.
 */
function gaugedRails(cfg: DispatcherConfig): VendorRail[] {
  const named = namedRails(cfg);
  return GAUGE_ORDER.filter((rail) => named.has(rail));
}

/**
 * One budget of a fresh reading as the gauge draws it.
 *
 * Tightness is the judgment `isTight` makes — the same test the policy applies —
 * so a budget the policy calls tight cannot print as comfortable.
 *
 * Both arms carry a countdown, because the footer answers "how much" and "for
 * how long" for every figure it prints, not only the alarming ones. The two ask
 * different questions, though, which is why each selects its own windows: a
 * comfortable budget's countdown is when its figure *drops*, which is when the
 * window holding the maximum resets, while a tight budget's is when the budget
 * *stops being tight*, which is the latest reset among the windows that crossed
 * the threshold — a 92% window clearing in six days keeps the budget tight for
 * six days even when a 95% window above it clears in two.
 */
function freshBudget(
  reading: GoodReading,
  budget: Budget,
  context: { cfg: DispatcherConfig; now: number },
): BudgetGauge {
  if (budget === "session" && weekSpent(reading)) return { kind: "disabled" };
  const used = budgetUsed(reading, budget);
  if (used === undefined) return { kind: "unreported" };
  const threshold = thresholdFor(budget, context.cfg);
  const windows = reading.windows.filter((window) => window.budget === budget);
  if (!isTight(reading, budget, threshold)) {
    const holders = windows.filter((window) => window.used === used);
    return { kind: "used", used, resetInMs: latestResetIn(holders, context.now) };
  }
  // The budget stays tight until every window holding it at or past the
  // threshold has reset, so the latest such reset is the honest one — and one
  // tight window with no reset makes the whole budget's reset unknown: the other
  // windows' countdowns say nothing about when that one clears.
  const tight = windows.filter((window) => window.used >= threshold);
  return { kind: "tight", used, resetInMs: latestResetIn(tight, context.now) };
}

/**
 * The latest reset among `windows`, or `undefined` when that cannot be known.
 *
 * What the windows mean is the caller's business: this only answers "when is the
 * last of these done", and the two callers select different sets for their
 * different questions. One window with no reset instant makes the whole answer
 * unknown — the others' countdowns say nothing about when that one clears — and
 * an empty set is unknown too, since there is nothing to count down.
 */
function latestResetIn(windows: readonly RailWindow[], now: number): number | undefined {
  const resets = windows.map((window) => window.resetsAt);
  if (!resets.length || !resets.every((at): at is number => at !== undefined)) return undefined;
  return Math.max(...resets) - now;
}

/**
 * A stale reading's budget: a number, or the reason there is none. Never a judgment,
 * and never a countdown: `resetsAt` was read at a moment now past, so subtracting
 * the clock from it would print a duration for a window whose figure is already
 * old, and one that looks fresh. `?` says the reading is stale; a countdown would
 * argue with it.
 */
function staleBudget(reading: GoodReading, budget: Budget): StaleBudgetGauge {
  // The week the last good reading saw was spent, and the vendor's switch-off
  // came with it: a stale 0% session is as misleading as a fresh one.
  if (budget === "session" && weekSpent(reading)) return { kind: "disabled" };
  const used = budgetUsed(reading, budget);
  return used === undefined ? { kind: "unreported" } : { kind: "used", used };
}

/**
 * The readings an evaluation already holds, projected onto what the gauge draws.
 *
 * One entry per gauged rail. A rail whose latest read failed is drawn from its
 * last good reading when there is one, marked stale; the policy holds on that
 * rail, so the numbers are for the eye and decide nothing.
 *
 * `spent` is the same fact `freshBudget` turns into a `disabled` session slot,
 * stated at the rail so the sort can put a maxed rail last without knowing what
 * makes one maxed.
 */
export function railGaugeEntries(input: {
  readings: ReadonlyMap<Rail, RailReadings>;
  cfg: DispatcherConfig;
  now: number;
}): GaugeEntry[] {
  return gaugedRails(input.cfg).map((rail): GaugeEntry => {
    const held = input.readings.get(rail);
    const latest = held?.latest;
    // A missing entry cannot happen through `allReadings`, which returns one per
    // rail — but reading it as "no reading" is the honest answer, and it needs
    // no assertion to say so.
    if (latest === undefined || latest.metered) return { rail, kind: "unread" };
    if (latest.ok) {
      return {
        rail,
        kind: "fresh",
        spent: weekSpent(latest),
        session: freshBudget(latest, "session", input),
        weekly: freshBudget(latest, "weekly", input),
      };
    }
    const good = held?.lastGood;
    if (good === undefined) return { rail, kind: "unread" };
    return {
      rail,
      kind: "stale",
      spent: weekSpent(good),
      session: staleBudget(good, "session"),
      weekly: staleBudget(good, "weekly"),
    };
  });
}

/**
 * The footer's rail gauge, or `undefined` when no route names a capped rail.
 *
 * The one seam a caller needs: readings it already took, the config they were
 * decided under, a clock, and how to color. Nothing here can read a vendor.
 */
export function railGauge(input: {
  readings: ReadonlyMap<Rail, RailReadings>;
  cfg: DispatcherConfig;
  now: number;
  style: GaugeStyle;
}): string | undefined {
  return renderRailGauge(railGaugeEntries(input), input.style);
}

/**
 * Whether `file` (already formed by `join`) lies inside `dir`.
 *
 * A plain `file.startsWith(dir)` is not enough: an `agentDir` sibling such as
 * `<agentDir>-evil` shares the prefix without being inside. Comparing resolved
 * paths and requiring the separator is what makes `agentDir + "/x"` fail to
 * match it. `dir` is resolved too, so a relative or trailing-slash `agentDir`
 * compares the same way.
 */
function isInside({ dir, file }: { dir: string; file: string }): boolean {
  const root = resolve(dir);
  const target = resolve(file);
  return target === root || target.startsWith(root + sep);
}

/**
 * Pick the model for one agent from current rail headroom.
 *
 * The session and weekly budgets are weighed *separately*, session first. They
 * mean opposite things. Session is the acute cap: it blocks you mid-task but
 * clears within hours, so acting on it is reversible. Weekly rarely blocks you,
 * but when it does it does so for days, so it earns a vote only at a much higher
 * threshold. Folding the two into one "worst window" number let the weekly
 * figure set the policy on its own, because it is almost always the larger of
 * the two.
 *
 * Deliberate rule: an unreadable quota is *not* evidence of pressure, and it is
 * not evidence of room either — it is a missing reading. The policy holds when a
 * reading it does not have could have changed the answer, and otherwise proceeds
 * on the readings it does have:
 *
 *   - the primary's rail unreadable, or reporting nothing for a budget it should
 *     have reported, holds: that missing number is exactly the one that decides
 *     whether to move;
 *   - a primary that is readable and below every threshold is assigned even when
 *     an alternate is unreadable, because no alternate could have been chosen;
 *   - when the primary is tight, the alternates are walked in priority order and
 *     the first usable one wins — but an unreadable alternate that comes before
 *     the winner holds instead, and an unreadable alternate holds when nothing
 *     readable qualifies either, since the missing reading might have won.
 *
 * Substituting the primary whenever a read fails would move agents back onto a
 * constrained rail on the strength of a failed HTTP call; holding whenever any
 * read fails would drag work off a healthy primary for no reason. Both are
 * guesses about numbers nobody read, so the rule is stated as what the missing
 * number could have done.
 *
 * A destination is held to the same standard as a source. It must be strictly
 * healthier on the budget that triggered the move *and* not tight on its other
 * budget, because a rail that is tight there would block the work just as
 * surely. Without that, one agent can be moved onto the very rail another was
 * moved off in the same pass.
 *
 * The session pass has one opt-in exception, `sessionAlwaysSwitchAt`, which
 * replaces the margin rule rather than widening it and applies to the session
 * pass alone: the weekly pass always weighs the margin, so the override can
 * never relax the session eligibility of a weekly-triggered switch, and when
 * nothing qualifies the ordinary fallback restores the primary. A metered
 * destination is eligible only under that override: it carries no budget, so
 * its 0% reading cannot clear a margin and would otherwise win every margin
 * walk the moment the primary became tight. README's "The policy" has the
 * worked rules and boundaries.
 *
 * Containment is checked here even though the config seam validates names:
 * `decide` is handed a hand-built `AgentDefinition` and a `DispatcherConfig`
 * that need not have come through `mergeConfig`, so `definition.file` is not
 * trusted. The seam only guarantees that a name is a single path segment; this
 * path check is the guarantee that a write lands inside `agentDir`. A
 * definition that resolves outside holds rather than assigning, because a hold
 * writes nothing and the file stays as the user left it.
 *
 * `droppedAlternates` is the one fact `route` cannot carry: boot may have
 * removed alternates this pi cannot spawn, and the route it handed over is
 * indistinguishable from one the user wrote with no alternates. Absent means
 * nothing was dropped, so an empty `alternates` is the user's own `[]`.
 */
export function decide(
  definition: AgentDefinition,
  route: AgentRoute,
  rails: Map<Rail, RailReading>,
  cfg: DispatcherConfig,
  droppedAlternates: readonly DroppedAlternate[] = [],
): Decision {
  const { agent, file } = definition;
  if (!isInside({ dir: cfg.agentDir, file })) {
    return {
      agent,
      kind: "hold",
      why: `"${agent}" resolves outside the agents directory (${file}) — holding`,
    };
  }

  /**
   * An assign for `candidate`, carrying the level the three places that can
   * state one resolve to. Both fields come from the same pure resolution, so the
   * pair written to the file is always the pair the decision reported.
   */
  const assign = (candidate: Candidate, why: string): Decision => {
    const thinking = thinkingFor(cfg, route, candidate);
    return {
      agent,
      file,
      kind: "assign",
      model: candidate.model,
      ...(thinking !== undefined ? { thinking } : {}),
      why,
    };
  };

  // An empty list pins the agent to its primary. There is nothing else the
  // answer could be, so no reading is consulted and no hold is possible.
  if (!route.alternates.length) {
    return assign(route.primary, pinnedWhy(droppedAlternates));
  }

  // A state missing from the map is as unreadable as one with `ok: false`: we
  // have no reading either way. A missing reading is exactly what the hold rule
  // is about, so it is handled before any threshold is consulted.
  const primary = rails.get(route.primary.rail);
  if (!primary || !primary.ok) {
    return {
      agent,
      kind: "hold",
      why: `${route.primary.rail} unreadable (${primary?.note ?? "unknown"}) — holding`,
    };
  }

  // A rail that is readable but silent about a budget it should report is the
  // same danger: the missing number is the one that decides whether to move, so
  // it is unknown rather than idle. Guessing here is what let a rail that was
  // blocked outright read as the roomiest place to send work.
  const primaryAbsent = absentBudgets(primary);
  if (primaryAbsent.length) {
    return {
      agent,
      kind: "hold",
      why: `${primary.rail} did not report its ${primaryAbsent.join(" and ")} budget (${budgetSummary(primary)}) — holding`,
    };
  }

  // The positive half of the sensitivity rule: a primary below every threshold
  // is assigned whatever the alternates say, because no alternate could have
  // been chosen, so an unreadable one is no reason to hold. Only the budgets the
  // primary's pool actually carries can be tight — a pool with no session cap is
  // never tight on one, whatever the threshold says.
  const tightBudgets = RAIL_BUDGETS[primary.rail].filter((budget) =>
    isTight(primary, budget, thresholdFor(budget, cfg)),
  );
  if (!tightBudgets.length) {
    return assign(route.primary, `${primary.rail} ok (${budgetSummary(primary)})`);
  }

  const reasons: string[] = [];
  for (const budget of tightBudgets) {
    const used = budgetUsed(primary, budget)!;
    const threshold = thresholdFor(budget, cfg);

    const spare = OTHER_BUDGET[budget];
    const spareThreshold = thresholdFor(spare, cfg);
    const rule = eligibilityFor(budget, used, cfg);

    // The alternates are consulted in the priority order the user wrote, never
    // re-sorted by headroom: order is the only intent the numbers cannot
    // express, and a "healthiest" rule would add a second source of
    // oscillation to a policy that already swaps models near a threshold.
    const rejected: string[] = [];
    const missing: string[] = [];
    let winner: Candidate | undefined;
    let winnerUsed = 0;
    let winnerIndex = -1;
    for (let index = 0; index < route.alternates.length; index++) {
      const candidate = route.alternates[index];
      const state = rails.get(candidate.rail);
      // Named by model, not by rail alone: two alternates can share a rail, and
      // "codex unreadable" twice would not say which readings were missing.
      if (!state || !state.ok) {
        missing.push(
          `${candidate.model} on ${candidate.rail} unreadable (${state?.note ?? "unknown"})`,
        );
        continue;
      }
      const absent = absentBudgets(state);
      if (absent.length) {
        missing.push(
          `${candidate.model} on ${candidate.rail} did not report its ${absent.join(" and ")} budget (${budgetSummary(state)})`,
        );
        continue;
      }
      const altUsed = budgetUsed(state, budget)!;

      // A metered destination carries no budget to compare against, so its 0%
      // reading is not headroom and the margin cannot speak for it: letting it
      // win the margin sends work to the paid per-token rail the moment the
      // primary crosses `sessionSwitchAt`. It is a resting place, reached only
      // when `sessionAlwaysSwitchAt` sets the margin aside.
      if (state.metered && rule.kind === "margin") {
        // The weekly pass always uses the margin, so pointing a weekly
        // rejection at `sessionAlwaysSwitchAt` would offer an override that
        // cannot make the rail eligible there.
        const reach = budget === "session" ? "; eligible only under sessionAlwaysSwitchAt" : "";
        rejected.push(
          `rejected ${candidate.model} on ${candidate.rail} (metered rail, no budget to clear the margin${reach})`,
        );
        continue;
      }

      // A destination that is tight on its *other* budget would block this work
      // just as surely, so switching there trades one cap for another rather
      // than relieving anything. This is what stops an agent being moved onto
      // the very rail another agent was moved off in the same pass.
      //
      // Only a budget the destination carries can be tight: a metered rail
      // carries neither and so cannot be blocked there, so its effective usage
      // of 0 is never compared against `spareThreshold` — otherwise a configured
      // `sessionSwitchAt: 0` would reject every such destination for a cap it
      // does not have.
      if (carries(state.rail, spare)) {
        const altSpare = budgetUsed(state, spare)!;
        if (isTight(state, spare, spareThreshold)) {
          // Named by model, not just rail: two alternates can share a rail, and a
          // rail alone cannot say which one was passed over.
          rejected.push(
            `rejected ${candidate.model} on ${candidate.rail} (${spare} ${pct(altSpare)} is itself tight)`,
          );
          continue;
        }
      }
      if (qualifies(rule, { used, altUsed })) {
        winner = candidate;
        winnerUsed = altUsed;
        winnerIndex = index;
        break;
      }
      rejected.push(
        `rejected ${candidate.model} on ${candidate.rail} (${unqualifiedText(rule, budget, altUsed)})`,
      );
    }

    if (winner) {
      // Everything after the winner lost its place rather than losing on health,
      // and everything an earlier budget pass rejected is still part of the
      // story: the reader asked "why this model?", so the notes carry every
      // candidate the walk did not take, in the order it met them.
      const notConsulted = route.alternates
        .slice(winnerIndex + 1)
        .map((c) => `${c.model} on ${c.rail} not consulted (lower priority than the winner)`);
      const notes = [...reasons, ...rejected, ...notConsulted];

      // We stop at the first usable candidate, so one we could not read that
      // came earlier in order may have been that candidate. The missing reading
      // could have changed the answer, so we hold rather than guess past it.
      if (missing.length) {
        return {
          agent,
          kind: "hold",
          why: withNotes(
            `an unreadable candidate could have won before ${winner.model} on ${winner.rail} — holding`,
            [...missing, ...notes],
          ),
        };
      }
      // The trigger and the winner's own figure are worded differently in
      // override mode so the line says why the margin did not apply and never
      // reads as a winner sitting at the threshold; margin mode is the legacy
      // `>= <threshold>` phrasing, unchanged.
      const override = rule.kind === "override";
      const trigger = override
        ? `${pctExact(used)} >= sessionAlwaysSwitchAt ${pctExact(rule.below)}`
        : `${pct(used)} >= ${pct(threshold)}`;
      const winnerPct = override ? pctExact(winnerUsed) : pct(winnerUsed);
      return assign(
        winner,
        withNotes(
          `${primary.rail} ${budget} ${trigger}, choosing ${winner.model} on ${winner.rail} (${budget} ${winnerPct})`,
          notes,
        ),
      );
    }

    // Nothing readable qualified. If an alternate we could not read might have,
    // the missing reading could have been the answer, so we hold instead of
    // resting the agent back on a rail we know is tight.
    if (missing.length) {
      return {
        agent,
        kind: "hold",
        why: withNotes(
          `an unreadable candidate could have won on ${budget} (${primary.rail} ${pct(used)} >= ${pct(threshold)}) — holding`,
          [...missing, ...reasons, ...rejected],
        ),
      };
    }
    reasons.push(...rejected);
  }

  return assign(
    route.primary,
    reasons.length
      ? withNotes(
          `${primary.rail} tight on ${tightBudgets.join(" and ")} (${budgetSummary(primary)}) and no alternate won`,
          reasons,
        )
      : `${primary.rail} ok (${budgetSummary(primary)})`,
  );
}

/**
 * Why a route with no alternates to walk is pinned to its primary.
 *
 * Two different facts leave a route with an empty list, and reporting the first
 * for the second tells a user who did configure alternates that they configured
 * none — on the one line they read when asking why nothing is switching. So the
 * dropped models are named instead, in the warning's own words, one note each:
 * a route with three of them is not one unreadably long line, and the note names
 * the config key to go and fix.
 *
 * The pinning itself is unchanged either way. An unresolvable model is *known
 * bad*, so it was dropped rather than held, and with nothing left to move to the
 * primary is the only answer — no reading is consulted.
 *
 * See docs/adr/0008-dropped-alternates-explained.md.
 */
function pinnedWhy(droppedAlternates: readonly DroppedAlternate[]): string {
  if (!droppedAlternates.length) return "no alternate configured";
  return withNotes(
    "every alternate was dropped — pinned to the primary",
    droppedAlternates.map(unknownModelNote),
  );
}

/**
 * The decision for an agent whose primary this pi cannot spawn.
 *
 * A hold, and a different kind of hold from the ones `decide` returns. Those are
 * about a *reading* that is missing and could have changed the answer; this one
 * is about a model that is known bad, where no reading could change anything.
 * The distinction matters to a reader: an unreadable rail is a reading that
 * failed and may well succeed later, and an unknown model id needs the config
 * edited.
 *
 * Pure, and a decision like any other, so the report and the `apply` output
 * render it without a special case: `agent -> (left as is)  [held]  (...)`.
 *
 * The pair travels as a record because two bare strings in a row — an agent and
 * a model — read poorly at the call site, and naming the fields says which is
 * which. The brands now catch the swap too: an `AgentName` and a model string are
 * no longer interchangeable, so a swapped pair is a compile error rather than a
 * report that names a model by an agent's name.
 */
export function heldDecision(held: { agent: AgentName; model: string }): Decision {
  return {
    agent: held.agent,
    kind: "hold",
    // The primary's own key, so the reader gets the line to edit rather than
    // having to work out which of the agent's candidates this is. The wording is
    // the model check's, shared with the note a dropped alternate earns.
    why: `${unknownModelNote({ key: `${agentKey(held.agent)}.primary.model`, model: held.model })}; holding`,
  };
}

/**
 * The hold for a contested name: two or more files claim it, so pi spawns
 * whichever it loads last and writing either would be a guess about which one
 * that is. A `held` outcome writes nothing, which is exactly right when there is
 * no one file to write. The note is the boot warning's, so the reader meets one
 * sentence for one fact however they arrive at it.
 */
export function contestedDecision(contest: ContestedAgent): Decision {
  return { agent: contest.agent, kind: "hold", why: `${contestedNote(contest)} — holding` };
}

// ---------------------------------------------------------------- frontmatter

/**
 * The frontmatter block of `src` — everything before the closing `---` line —
 * or `undefined` when the file has no usable frontmatter.
 */
function frontmatter(src: string): string | undefined {
  if (!src.startsWith("---")) return undefined;
  const end = src.indexOf("\n---", 3);
  if (end === -1) return undefined;
  return src.slice(0, end);
}

/** The uncommented `model:` line, capturing everything after the colon. */
const MODEL_LINE = /^model:[ \t]*(.*?)[ \t]*$/m;

// Insertion anchors stop before `\r` so the bytes after them are the line-ending
// evidence. This keeps a CRLF insertion from doubling the carriage return.
const NAME_INSERTION_LINE = /^name:[^\r\n]*/m;
const MODEL_INSERTION_LINE = /^model:[^\r\n]*/m;

function insertAfterLine(head: string, anchor: RegExp, line: string): string {
  return head.replace(anchor, (anchoredLine, offset, source) => {
    const lineEnding = source.startsWith("\r\n", offset + anchoredLine.length) ? "\r\n" : "\n";
    return `${anchoredLine}${lineEnding}${line}`;
  });
}

/**
 * Strip one layer of quoting and any trailing comment, so the value read here is
 * the model the file actually declares rather than the bytes around it.
 *
 * The value is read in order to be *compared* with the model the policy chose,
 * and `model: X`, `model: "X"` and `model: X  # note` all name the same model.
 * Discovery reads it through the same function, so the startup snippet proposes
 * a model id rather than a model id with someone's comment glued to it.
 *
 * Anything ambiguous — an unterminated quote, an escape JSON does not accept —
 * falls back to the raw text, which then fails the comparison and the line gets
 * rewritten. Guessing the other way would be worse: it could report `unchanged`
 * for a model that is not the one on disk.
 */
function decodeScalar(text: string): string {
  const value = stripComment(text).trim();
  const quote = value[0];
  if (value.length >= 2 && value.endsWith(quote) && quote === '"') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Not a JSON string after all; the raw text cannot match a real model, so
      // the line is rewritten.
    }
    return value;
  }
  if (value.length >= 2 && value.endsWith(quote) && quote === "'") {
    // YAML escapes a single quote by doubling it, and has no other escapes.
    return value.slice(1, -1).replaceAll("''", "'");
  }
  return value;
}

/**
 * Drop a trailing YAML comment from a scalar. A `#` starts one only at the start
 * of a line or after whitespace, and not inside quotes, so `a#b` stays whole.
 */
function stripComment(text: string): string {
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(text[i - 1]))) return text.slice(0, i);
  }
  return text;
}

/**
 * The model the uncommented `model:` line declares, decoded, if any.
 */
function activeModel(head: string): string | undefined {
  const match = MODEL_LINE.exec(head);
  return match ? decodeScalar(match[1]) : undefined;
}

/**
 * Set the uncommented `model:` line inside the frontmatter block.
 *
 * Commented alternatives (`# model:`) and unrelated keys (`fallbackModels:`)
 * are left untouched. If no uncommented line exists, one is inserted after
 * `name:`. Returns null when the file has no usable frontmatter.
 *
 * A file that already names the model returns `src` byte-for-byte, so a pass
 * that changes nothing about where the agent points writes nothing and reports
 * `unchanged`. Canonicalising the punctuation instead would rewrite — and report
 * as `written` — a file whose effective model was already correct, which makes
 * every pass look like it did something. The comparison is on the decoded
 * value, so `model: X`, `model: "X"` and `model: X  # note` are all the same
 * model; an undecodable line is rewritten rather than assumed equal.
 */
export function upsertModel(src: string, model: ModelId): string | null {
  const head = frontmatter(src);
  if (head === undefined) return null;
  const tail = src.slice(head.length);
  const line = `model: ${JSON.stringify(model)}`;

  if (MODEL_LINE.test(head)) {
    if (activeModel(head) === model) return src;
    return head.replace(MODEL_LINE, line) + tail;
  }
  if (NAME_INSERTION_LINE.test(head)) {
    return insertAfterLine(head, NAME_INSERTION_LINE, line) + tail;
  }
  return null;
}

/** The uncommented `thinking:` line, capturing everything after the colon. */
const THINKING_LINE = /^thinking:[ \t]*(.*?)[ \t]*$/m;

/**
 * The thinking level the uncommented `thinking:` line declares, decoded, if any.
 */
function activeThinking(head: string): string | undefined {
  const match = THINKING_LINE.exec(head);
  return match ? decodeScalar(match[1]) : undefined;
}

/**
 * Set the uncommented `thinking:` line inside the frontmatter block, beside the
 * model it applies to.
 *
 * `undefined` writes nothing at all, and that is a deliberate absence rather
 * than a default: a level no layer named is not a level of "none", so the
 * file's line is left as it is — whether the user put it there or an earlier
 * pass did — and `src` comes back byte-for-byte, which is what keeps the pass
 * reporting `unchanged`.
 *
 * There is **no removal and no restore**. The dispatcher does not remember what
 * a file said before it wrote a level, and does not put anything back when an
 * agent moves to a candidate that names none — so on a route where only the
 * alternates state a level, the level written on the way out is still there on
 * the way home. That is the honest consequence of treating this line as the
 * dispatcher's to write: the guarantee is only ever forward (`what this pass
 * resolved`), never a promise about what the file used to hold, and it is also
 * why `model:` converges on the decision while this line need not. A candidate
 * that wants its own level back states one.
 *
 * Unlike `model`, the value is written unquoted — `thinking: high` — which is
 * how pi's own agent files and the subagents plugin's editor spell it. A line
 * that is already correct is left byte-for-byte, so `thinking: "high"` is not
 * rewritten to `thinking: high`; only a value that differs is replaced.
 *
 * Returns `src` unchanged when the file has no usable frontmatter, and also when
 * its frontmatter carries neither a `model:` nor a `name:` line to hang the
 * level beside. That is unreachable from `applyDecision`, which has already
 * refused a file `upsertModel` could not rewrite, and it is the honest answer
 * for a direct call: there is nothing to write.
 */
export function upsertThinking(src: string, thinking: ThinkingLevel | undefined): string {
  if (thinking === undefined) return src;
  const head = frontmatter(src);
  if (head === undefined) return src;
  const tail = src.slice(head.length);
  const line = `thinking: ${thinking}`;

  if (THINKING_LINE.test(head)) {
    if (activeThinking(head) === thinking) return src;
    return head.replace(THINKING_LINE, line) + tail;
  }
  // Beside the model it qualifies where there is one, and after `name:`, where
  // `upsertModel` puts a model line it has to insert.
  if (MODEL_INSERTION_LINE.test(head)) {
    return insertAfterLine(head, MODEL_INSERTION_LINE, line) + tail;
  }
  if (NAME_INSERTION_LINE.test(head)) {
    return insertAfterLine(head, NAME_INSERTION_LINE, line) + tail;
  }
  return src;
}

/** One `.md` file in the agent dir. */
export type AgentFile = NamedAgentFile | ScopedNameFile;

/** A file pi registers an agent for, named as pi names it (see `AgentFile.name`). */
export interface NamedAgentFile {
  kind: "agent";
  /** The pi-visible name: declared `name:` trimmed when non-empty, else the filename stem. */
  name: string;
  /** Absolute path, `<agentDir>/<filename>`. */
  file: string;
  model?: string;
  /**
   * The uncommented `thinking:` value, decoded but deliberately not validated: a
   * skill binding has to tell a malformed level from an absent one and warn,
   * which it cannot do if a bad value is dropped here.
   */
  thinking?: string;
  /** The file is there but its frontmatter could not be read; it names no agent either. */
  unreadable?: boolean;
}

/**
 * A file pi registers no agent for, because its declared `name:` contains `:`,
 * which the subagents plugin reserves for its own scoped ids — it skips such a
 * file whole. Still listed, and it can still occupy the path a route's file
 * would be created at, but it names no agent, contests none, and no route can
 * target it.
 */
export interface ScopedNameFile {
  kind: "scoped";
  /** The declared name, as pi read it. */
  declared: string;
  file: string;
}

/**
 * Only the frontmatter is ever read, and it sits at the top of the file, so a
 * bounded prefix is enough. Reading whole files would make every session start
 * and every `/quota-dispatch` wait on the largest markdown file someone happens
 * to keep in their agent directory.
 */
const FRONTMATTER_LIMIT = 64 * 1024;

/** The first `FRONTMATTER_LIMIT` bytes of `file`, as text. */
async function readPrefix(file: string): Promise<string> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(FRONTMATTER_LIMIT);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** The uncommented `name:` line, capturing everything after the colon. */
const NAME_LINE = /^name:[ \t]*(.*?)[ \t]*$/m;

/**
 * The pi-visible name an agent file declares, or `undefined` when it declares
 * none.
 *
 * `decodeScalar` strips a trailing comment and one layer of quotes, and the
 * trim that follows it is pi-subagents' own: `name: "  Plan  "` is the agent
 * `Plan`, and a route keyed `Plan` has to reach it. A value that is empty or
 * only whitespace declares nothing, so the caller falls back to the stem, the
 * way `declared || filenameType` does in the plugin.
 */
function declaredName(head: string): string | undefined {
  const match = NAME_LINE.exec(head);
  return match ? decodeScalar(match[1]).trim() : undefined;
}

/**
 * Every agent file in `agentDir`, sorted by filename. Each named file carries
 * the `model:` and `thinking:` values it states, decoded.
 *
 * The name is the pi-visible one (see `AgentFile`), so a route keyed by a
 * declared name reaches the file that declares it. A declared name containing
 * `:` is pi's one refusal — it reserves that for plugin-scoped ids — so such a
 * file names no agent, is not proposed, and no route can target it; it is still
 * listed, because it is a file in the dir and can occupy the path a route's
 * file would be created at. The sort is by filename and not by name because two
 * files can claim one name, and a stable, order-independent list is what keeps
 * every report of that state the same whichever way `readdir` ordered them.
 *
 * A directory that is not there reads as no files: on a fresh install it usually
 * is not there yet, and that is the state the ask is for. Reading never throws,
 * and every name found is listed — a file we cannot read is still a file the
 * user has, and "which of my files does this ignore?" is a question about what
 * is on disk.
 *
 * Discovery is deliberately not a directory listing. `stat` is used rather than
 * `readdir`'s file type because it follows symlinks (an agent file may well be
 * one) and, unlike opening the file, cannot block on a FIFO; a file that is not
 * a regular file is not an agent definition and is skipped.
 */
export async function readAgentFiles(agentDir: string): Promise<AgentFile[]> {
  let entries: string[];
  try {
    entries = await readdir(agentDir);
  } catch {
    return [];
  }

  const files: AgentFile[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".md")) continue;
    const file = join(agentDir, entry);

    let info: Stats;
    try {
      info = await stat(file);
    } catch {
      // A dangling symlink resolves to nothing, so there is no file to report.
      continue;
    }
    if (!info.isFile()) continue;

    let name = entry.slice(0, -".md".length);
    let model: string | undefined;
    let thinking: string | undefined;
    let unreadable = false;
    try {
      const head = frontmatter(await readPrefix(file));
      if (head !== undefined) {
        const declared = declaredName(head);
        // pi refuses a declared `:` and skips the file whole, so it names no
        // agent — but the file is still there, and it can still occupy the path
        // another route's file would be created at, so it is listed as the file
        // it is.
        if (declared?.includes(":")) {
          files.push({ kind: "scoped", declared, file });
          continue;
        }
        if (declared) name = declared;
        model = activeModel(head);
        thinking = activeThinking(head);
      }
    } catch {
      unreadable = true;
    }
    files.push({
      kind: "agent",
      name,
      file,
      ...(model !== undefined ? { model } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
      ...(unreadable ? { unreadable } : {}),
    });
  }

  return files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/** An agent as pi spawns it: its name, and the file a write for it lands in. */
export interface AgentDefinition {
  /** The pi-visible name, which is also the route key. */
  agent: AgentName;
  /**
   * The `.md` file a write for this agent lands in — for a `missing`
   * resolution, the path `/agents` would create, which is never written.
   */
  file: string;
}

/** The agent dir as read once, for one pass or one boot. */
export interface AgentDirectory {
  /** The agent dir itself (`cfg.agentDir`). */
  dir: string;
  /** `readAgentFiles(dir)`. */
  files: readonly AgentFile[];
}

/** The one read of the agent dir a pass or a boot needs. */
export async function readAgentDirectory(dir: string): Promise<AgentDirectory> {
  return { dir, files: await readAgentFiles(dir) };
}

/** More than one readable file claims the same name. */
export interface ContestedAgent {
  kind: "contested";
  agent: AgentName;
  /** Every readable file whose `name` is `agent`, in filename order; always ≥ 2. */
  files: readonly AgentFile[];
}

export type AgentResolution =
  /** Exactly one readable file claims the name: a route for it writes that file. */
  | { kind: "defined"; definition: AgentDefinition }
  /**
   * No readable file claims the name. `definition.file` is
   * `join(dir, `${agent}.md`)`, the path `/agents` would create. It is never
   * written. `occupant` is the `AgentFile` already at that exact path, if any:
   * a file that is some other agent, a scoped file, or an unreadable one.
   */
  | { kind: "missing"; definition: AgentDefinition; occupant?: AgentFile }
  | ContestedAgent;

/**
 * Resolve a route key against the dir. Pure and sync.
 *
 * Only a readable file that names an agent can define or contest a name: a
 * scoped file names no agent, and an unreadable file could name anything — pi
 * cannot read it either — so neither can be the agent a route reaches. Both can
 * still be the `occupant` of the path `/agents` would create, which is why the
 * occupant lookup asks for a file at that exact path whatever kind it is.
 * Matching is exact and case-sensitive: the name is the one pi spawns, and pi
 * does not fold case for us.
 */
export function resolveAgent(directory: AgentDirectory, agent: AgentName): AgentResolution {
  const claimants = directory.files.filter(
    (file): file is NamedAgentFile =>
      file.kind === "agent" && !file.unreadable && file.name === agent,
  );
  if (claimants.length === 1) {
    return { kind: "defined", definition: { agent, file: claimants[0].file } };
  }
  // `directory.files` is in filename order, so the claimants are too, and the
  // outcome does not depend on which way `readdir` listed them.
  if (claimants.length > 1) return { kind: "contested", agent, files: claimants };
  const file = join(directory.dir, `${agent}.md`);
  const occupant = directory.files.find((candidate) => candidate.file === file);
  return { kind: "missing", definition: { agent, file }, ...(occupant ? { occupant } : {}) };
}

/**
 * The `model:` a pass read out of `file`, from the one directory read it made.
 *
 * This is the write's `base`: the line a decision is allowed to replace. Reading
 * it from the pass's own listing rather than from the file at write time is what
 * makes a concurrent assignment detectable at all — a fresh read would already
 * have the other process's model in it and would look like the state the
 * decision had always been made against.
 */
function passModel(directory: AgentDirectory, file: string): string | undefined {
  for (const candidate of directory.files) {
    if (candidate.kind === "agent" && candidate.file === file) return candidate.model;
  }
  return undefined;
}

/** One sentence for a contested name, shared by the boot warning and the `held` line. */
function contestedNote(contest: ContestedAgent): string {
  const claimants = contest.files.map((file) => basename(file.file)).join(", ");
  return `${contest.files.length} agent files claim the name "${contest.agent}" (${claimants}) and pi spawns whichever it loads last`;
}

/** What to do about a contested name, wherever one is reported. */
const CONTESTED_REMEDY = "give each file its own name";

/**
 * What to say about the file already sitting at the path `/agents` would
 * create, and what to do about it.
 *
 * The remedy has to change with the occupant. `/agents` creates
 * `<agentDir>/<name>.md` and offers to overwrite what is there, so telling
 * someone to run it at an occupied path is telling them to destroy the file
 * this same line just named.
 */
function occupantNote(occupant: AgentFile | undefined): { why: string; remedy: string } {
  if (occupant === undefined) {
    return { why: "", remedy: "run the /agents command to create a new agent" };
  }
  switch (occupant.kind) {
    case "scoped":
      return {
        why: ` (the file there is not an agent: its declared name "${occupant.declared}" is scoped)`,
        remedy: "give that file a name pi registers, or drop this route",
      };
    case "agent":
      if (occupant.unreadable) {
        return {
          why: " (the file there could not be read)",
          remedy: "make that file readable, or remove it",
        };
      }
      return {
        why: ` (the file there is agent "${occupant.name}")`,
        remedy: "name the route after that agent, or rename that file",
      };
  }
}

/**
 * The boot check: one warning per configured agent that resolves `missing` or
 * `contested`, in sorted name order, and nothing for `defined`.
 *
 * Beside `checkModels`, and for the same reason: the question needs something
 * `config.ts` cannot know — the agent files, whose frontmatter parser lives in
 * this module — so it is asked once at boot and its lines join
 * `loaded.warnings`, which is what feeds the log, the report's warning tail and
 * `describeConfig`. A throwing sink is swallowed, as in `checkModels`.
 */
export function checkAgentFiles(
  config: DispatcherConfig,
  directory: AgentDirectory,
  warn: (message: string) => void = console.error,
): string[] {
  const warnings: string[] = [];
  for (const agent of validatedKeys(config.agents).sort()) {
    const resolution = resolveAgent(directory, agent);
    let line: string;
    if (resolution.kind === "contested") {
      line = `${directory.dir}: configured agent "${agent}" is contested: ${contestedNote(resolution)} — ${CONTESTED_REMEDY}`;
    } else if (resolution.kind === "missing") {
      const { why, remedy } = occupantNote(resolution.occupant);
      line = `${resolution.definition.file}: configured agent "${agent}" has no file${why} — ${remedy}`;
    } else {
      continue;
    }
    warnings.push(line);
    try {
      warn(line);
    } catch {
      // Warning sinks are callers' code; a throwing one must not sink a boot.
    }
  }
  return warnings;
}

/**
 * A reader for the file that names `agent` right now, or why there is nothing to
 * read — for a skill binding, which selects whatever that file says.
 *
 * A factory rather than a two-string function: the agent dir is fixed for the
 * reader's life and the bound route varies per call, so each call names one thing
 * and no signature carries two adjacent strings.
 *
 * The read is fresh on every call and resolved by pi-visible name exactly as a
 * spawn is (`resolveAgent`), so a dispatcher write or a hand edit since the last
 * invocation is what the session gets. Nothing is cached and nothing is written.
 *
 * `why` is a finished clause built from the boot check's own accounts of the same
 * states (`contestedNote`, `occupantNote`), so one state reads the same wherever
 * the reader meets it. An empty `model:` or `thinking:` states nothing, the way
 * an empty `name:` declares nothing, so it comes back absent.
 */
export function agentSelectionReader(agentDir: string): (agent: AgentName) => Promise<AgentFileSelection> {
  return async (agent) => {
    const directory = await readAgentDirectory(agentDir);
    const resolution = resolveAgent(directory, agent);
    switch (resolution.kind) {
      case "contested":
        return { kind: "unavailable", why: `${contestedNote(resolution)} — ${CONTESTED_REMEDY}` };
      case "missing": {
        const { why, remedy } = occupantNote(resolution.occupant);
        return { kind: "unavailable", why: `it has no file at ${resolution.definition.file}${why} — ${remedy}` };
      }
      case "defined": {
        const file = directory.files.find(
          (candidate): candidate is NamedAgentFile =>
            candidate.kind === "agent" && candidate.file === resolution.definition.file,
        );
        const model = file?.model;
        const thinking = file?.thinking;
        return { kind: "file", ...(model ? { model } : {}), ...(thinking ? { thinking } : {}) };
      }
    }
  };
}

/**
 * The candidates a startup snippet can derive from `files`, keyed by agent name.
 *
 * Shared by the snippet and the check for whether there is anything to paste, so
 * the two cannot disagree about what counts as derivable. A file is left out —
 * not guessed at — when it names no agent (a scoped file, which no route can
 * target), when a second readable file claims its name, when it declares no
 * model, when neither its registration nor its prefix names a rail, or when the
 * config seam would reject its name. Every one of those would produce a table
 * that warns the moment it was pasted: a contested name would be held, not
 * dispatched.
 */
function derivableCandidates(
  files: AgentFile[],
  modelDefaults?: Record<ModelId, ModelDefault>,
  modelAvailability?: ModelLookup,
): Array<[AgentName, Candidate]> {
  const claims = new Map<string, number>();
  for (const file of files) {
    if (file.kind !== "agent" || file.unreadable) continue;
    claims.set(file.name, (claims.get(file.name) ?? 0) + 1);
  }

  const candidates: Array<[AgentName, Candidate]> = [];
  for (const file of files) {
    if (file.kind !== "agent") continue;
    if (file.model === undefined) continue;
    if ((claims.get(file.name) ?? 0) > 1) continue;
    const name = parseAgentName(file.name);
    if ("rejection" in name) continue;
    const model = parseModelId(file.model);
    if ("rejection" in model) continue;
    const registration = modelDefaults !== undefined && Object.hasOwn(modelDefaults, model.value)
      ? modelDefaults[model.value]
      : undefined;
    // A registration is newly enough evidence to make an otherwise unknown
    // prefix proposable, so preserve `checkModels`' known-bad rule when pi can
    // answer: an unspawnable registered model is not resurrected as a proposal.
    if (registration !== undefined && modelAvailability !== undefined) {
      const split = splitModelId(model.value);
      if (split === undefined || !modelAvailability(split.provider, split.modelId)) continue;
    }
    // Registration wins even if it contradicts the prefix: it is the user's
    // statement of which account draws the work, while a prefix is only a
    // default for a model nobody registered. A rail-less registration therefore
    // does not fall through to the prefix and cannot turn an incomplete table
    // entry into a guess.
    const rail = registration === undefined ? railFromModel(model.value) : registration.rail;
    if (rail === undefined) continue;
    candidates.push([name.value, { model: model.value, rail }]);
  }
  return candidates;
}

/**
 * A paste-ready config fragment built from the agent files found: each file's
 * current `model:` becomes one primary, and its registered rail — or, for an
 * unregistered model, the rail its prefix implies — is registered once in the
 * `models` table, so the candidates themselves name only a model.
 *
 * A file whose model has neither registration nor recognised prefix contributes
 * nothing — inventing a rail would be a guess the user then pastes and the
 * loader then warns about — and neither does a file that declares no model at
 * all. Returns the lines of a JSON object, so the caller can indent it into a
 * message.
 */
export function agentTableSnippet(
  files: AgentFile[],
  modelDefaults?: Record<ModelId, ModelDefault>,
  modelAvailability?: ModelLookup,
): string[] {
  const models: Record<string, ModelDefault> = {};
  const agents: Record<string, { primary: { model: string } }> = {};
  for (const [name, candidate] of derivableCandidates(files, modelDefaults, modelAvailability)) {
    models[candidate.model] = { rail: candidate.rail };
    agents[name] = { primary: { model: candidate.model } };
  }
  return JSON.stringify({ models, agents }, null, 2).split("\n");
}

/**
 * One line per agent file found, with the model it declares, so a reader can
 * see which names exist and which of them are already pinned somewhere.
 *
 * The filename leads, because that is the thing to open; when the agent's pi
 * name differs from the filename stem — a file that declares `name:` — the name
 * is named as well, otherwise the line would suggest the file's agent is called
 * something it is not. A file pi registers no agent for says so, because a
 * reader asking "which of my files does this ignore?" is owed that answer.
 */
export function describeAgentFiles(files: AgentFile[]): string[] {
  return files.map((file) => {
    const filename = basename(file.file);
    if (file.kind === "scoped") {
      return `  ${filename} — not an agent: its declared name "${file.declared}" is scoped`;
    }
    const label =
      file.name === filename.slice(0, -".md".length)
        ? filename
        : `${filename} (name: ${file.name})`;
    return file.unreadable
      ? `  ${label} — unreadable`
      : `  ${label} — model: ${file.model ?? "(none)"}`;
  });
}

/**
 * What a fresh, unconfigured install has to say for itself: which file to
 * configure, a paste-ready snippet built from the agent files it found and its
 * existing model registrations, and the list of those files.
 *
 * Pure, and separate from the UI call, so the wording is testable without a
 * terminal. Unlike `describeAgentFiles` this is not a report — it exists to be
 * read once, by someone who has just installed the extension.
 */
export function unconfiguredNotice(
  configPath: string,
  agentDir: string,
  files: AgentFile[],
  modelDefaults?: Record<ModelId, ModelDefault>,
  modelAvailability?: ModelLookup,
): string[] {
  const lines = [
    "quota-dispatcher: no agents are configured, so nothing is managed yet.",
    `Name them in ${configPath} to start routing.`,
  ];

  if (derivableCandidates(files, modelDefaults, modelAvailability).length) {
    lines.push("For example:", "", ...agentTableSnippet(files, modelDefaults, modelAvailability));
  } else if (files.length) {
    // A snippet of `{"agents": {}}` would configure nothing, so say why there
    // is nothing to paste rather than print it.
    lines.push(
      "None of the files below is an agent that declares a model whose rail can be derived, so there is no snippet to paste yet.",
    );
  }

  if (files.length) {
    lines.push("", `Agent files found in ${agentDir}:`, ...describeAgentFiles(files));
  } else {
    lines.push("", `No agent files were found in ${agentDir}.`);
  }

  lines.push("", "Then run /quota-dispatch: the next pass picks up the edit and shows what it would do.");
  return lines;
}

/**
 * The one line for a config file the dispatcher could not use: the notify's
 * headline, so the interruption names the state this install is in.
 *
 * "A config file" rather than "your config" because the notice may be about
 * either layer, and the fault lines under it name which.
 */
const UNUSABLE_CONFIG_SUMMARY = "quota-dispatcher: a config file could not be used.";

/**
 * What an install with a config file that is there and unusable has to say for
 * itself: every fault, then the fix.
 *
 * `unconfiguredNotice` is the wrong answer for this install: its file names
 * agents, so "no agents are configured — name them in <path>" tells the reader
 * to do what they already did, and buries the one fact that explains the empty
 * table. Taking the files rather than a rendered sentence is what keeps the
 * headline honest — nothing but a `ConfigFile` can be handed to a notice that
 * says a config file could not be used. The fault lines are
 * `unusableConfigFileLines`', verbatim, so the reader meets the sentence they
 * will find in the log and the report rather than a third telling of it.
 */
export function unusableConfigNotice(files: ConfigFile[]): string[] {
  return [
    UNUSABLE_CONFIG_SUMMARY,
    ...unusableConfigFileLines(files),
    "Fix the file; the next pass picks up the edit. /quota-dispatch shows what it would do.",
  ];
}

/**
 * The one line for a config that names a model this pi cannot spawn: the
 * notify's headline and the footer status that holds the state between asks, so
 * the interruption and the standing fact are the same words.
 *
 * "Unknown to this pi" rather than "invalid" is #14's wording, and the reason
 * this warning exists at all: the id may be perfectly good on a newer pi, and a
 * user who reads "invalid" goes hunting for a typo that is not there.
 */
const UNKNOWN_MODEL_SUMMARY = "quota-dispatcher: a configured model is unknown to this pi.";

/**
 * What an install whose config names models this pi cannot spawn has to say for
 * itself: every occurrence, at the dotted key it came from, and the files to
 * edit.
 *
 * The miss lines are `unknownModelNote`'s, verbatim, so the reader meets the
 * same sentence here as in the log and in the report's warning tail — the
 * startup warning is a shortcut to that record, not a third telling of the same
 * fact. Pure, and separate from the UI call, for the same reason
 * `unconfiguredNotice` is.
 */
export function unknownModelsNotice(misses: ModelMiss[], configPaths: string[]): string[] {
  return [
    UNKNOWN_MODEL_SUMMARY,
    ...misses.map(unknownModelNote),
    // The action last, so the occurrences above it read as the evidence for it
    // rather than as a list trailing off an instruction.
    `Edit ${configPaths.join(" or ")}, or upgrade pi; the next pass picks up the edit.`,
  ];
}

/**
 * One agent file's write, as a pass decided it.
 *
 * `base` is the `model:` the pass read out of the file when it listed the agent
 * dir, and it is what makes a conflicting assignment detectable: a write may
 * only replace the line the decision was made against, so a model that appeared
 * between the pass's read and the write is somebody else's answer rather than
 * this pass's to overwrite. It is required rather than optional for that reason
 * — a caller that has not read the file has not made a decision that can be
 * checked, and an omitted base would silently turn every write into "overwrite
 * whatever is there", which is the behaviour this exists to remove.
 */
export interface AgentWrite {
  file: string;
  model: ModelId;
  /** The level the pass resolved; absent when nothing stated one. */
  thinking?: ThinkingLevel;
  /** The model the pass read out of `file`; `undefined` when it read none. */
  base: string | undefined;
  /** Report what a write would do, and write nothing. */
  dry: boolean;
}

/** Every outcome a write reaches on its own; the rest is a hold, which needs a reason. */
export type WriteOutcome = Exclude<Outcome, "held">;

/**
 * What one coordinated write did, or why it declined to write at all.
 *
 * A refusal is a hold and not a failure: the file is left exactly as it was,
 * which is the vocabulary this extension already uses for "I have no opinion I
 * can act on". The caller renders `why` into the hold it reports, so a refusal
 * reads on the report line the same way every other hold does.
 */
export type WriteResult = { kind: WriteOutcome } | { kind: "held"; why: string };

export async function applyDecision(write: AgentWrite, coordination: Coordination = {}): Promise<WriteResult> {
  // Decided first as a dry pass, which writes nothing by construction: this is a
  // probe, and a probe that can write is how the write below would come to
  // happen outside the lock it is meant to be inside.
  //
  // A pass with nothing to write needs no coordination at all — the file already
  // says what was decided, which is most passes. The lock exists to serialize
  // writes, and reading the file is what this extension did before any of this,
  // so two things follow, both wanted: a poll does not create and delete a lock
  // file per agent for no write, and an agent dir that cannot hold a new file is
  // still reportable rather than failing every pass.
  const read = await applyWrite({ ...write, dry: true });
  if (write.dry || read.kind !== "would-write") return read;

  // A write is needed, so it is decided again from inside the lock: between the
  // read above and this one another process may have assigned something, and the
  // text that gets written has to be composed from the bytes on disk now —
  // otherwise that process's edit is lost to a write that never saw it.
  const attempt = await withFileLock(write.file, coordination, (target) =>
    applyWrite({ ...write, file: target }),
  );
  if (attempt.ok) return attempt.value;
  // The target vanished before the lock could be keyed off it: nothing to write
  // to, which is the same skip the missing-file pre-check reports rather than a
  // hold on a file that is not there.
  if (attempt.reason === "gone") return { kind: "skipped (no file)" };
  const pid = attempt.holder?.pid;
  return {
    kind: "held",
    why:
      pid === undefined
        ? "another pi process holds this file's lock — holding"
        : `another pi process holds this file's lock (pid ${pid}) — holding`,
  };
}

/**
 * The one place a decision becomes text.
 *
 * Shared by the locked real write and the unlocked dry probe on purpose, so the
 * two cannot disagree about `unchanged` or about the conflict rule and report a
 * write the real pass then refuses. It works from the bytes on disk at this
 * moment, which is what lets an edit that landed earlier survive.
 */
async function applyWrite(write: AgentWrite): Promise<WriteResult> {
  let src: string;
  try {
    src = await readFile(write.file, "utf8");
  } catch (err) {
    if (errnoIs(err, "ENOENT")) return { kind: "skipped (no file)" };
    throw err;
  }

  // Everything below works from the same immutable `src`, though `upsertModel`
  // and `upsertThinking` each parse the frontmatter again themselves. What
  // matters is that the conflict check reads the *same* text the write was
  // composed from, or it would be checking a model that is not the one on disk.
  const head = frontmatter(src);
  const withModel = upsertModel(src, write.model);
  if (head === undefined || withModel === null) return { kind: "skipped (no frontmatter)" };
  const next = upsertThinking(withModel, write.thinking);
  // `unchanged` is decided against what is on disk now rather than against the
  // pass's read: two passes that agree converge, and a `model:` line the user
  // re-quoted to the same value is left alone.
  if (next === src) return { kind: "unchanged" };

  // Both transformations read the fresh text, so an edit that landed before this
  // read — a body change, a new key, a `model:` the user re-quoted — survives
  // byte-for-byte and only the lines the dispatcher owns move. An edit landing
  // in the instant between this read and the rename is the one thing a
  // read-modify-write cannot keep; the lock is what keeps another *pass* out of
  // that instant, which is the part that can be arranged.
  //
  // The decision was made against `base`, and the file may have moved since. If
  // its decoded model is neither what the pass decided against nor what it wants
  // to write, another process answered first, and overwriting would discard that
  // answer — so this pass holds and names both models instead.
  const freshModel = activeModel(head);
  if (freshModel !== write.base && freshModel !== write.model) {
    // A file left with no model line at all is the same refusal: the line this
    // pass was going to replace is gone, and whatever removed it did so under
    // this pass. It gets its own sentence because `undefined` is not a model,
    // and a note that names one would send the reader hunting for it.
    const change =
      freshModel === undefined
        ? "another pi process removed the model line from this file mid-pass"
        : `another pi process wrote "${freshModel}" into this file mid-pass`;
    return {
      kind: "held",
      why: `${change}, so "${write.model}" was not written — holding`,
    };
  }

  if (write.dry) return { kind: "would-write" };
  try {
    await replaceFileAtomically(write.file, next);
  } catch (err) {
    // The file, or its directory, was removed while this pass held the lock:
    // there is nothing left to land on, which is the same skip a missing file
    // gets rather than a failure the caller cannot act on.
    if (errnoIs(err, "ENOENT")) return { kind: "skipped (no file)" };
    throw err;
  }
  return { kind: "written" };
}

/**
 * One-line rendering of a decision, for reports and command output.
 *
 * A resolved thinking level is named on the line because it is part of what the
 * write does: the model is already reported in full, and "what will this agent be
 * running at" is the other half of the same answer.
 */
export function describeDecision(decision: Decision): string {
  if (decision.kind === "hold") return `${decision.agent} -> (left as is)`;
  const thinking = decision.thinking === undefined ? "" : ` (thinking: ${decision.thinking})`;
  return `${decision.agent} -> ${decision.model}${thinking}`;
}

/**
 * One decision as the lines a report prints: the decision and its outcome, then
 * the reasoning — one indented line per note.
 *
 * `why` already carries a newline between notes, because a route with several
 * alternates names one rejected or never-consulted candidate each and joining
 * them into a sentence produces a single unreadably long line. Splitting here
 * keeps the note text itself untouched and puts the layout in one place, shared
 * by the report and the `apply` output.
 */
export function describeDecisionLines(decision: Decision, outcome: Outcome): string[] {
  const [headline, ...notes] = decision.why.split("\n");
  return [
    `${describeDecision(decision)}  [${outcome}]  (${headline})`,
    ...notes.map((note) => `  ${note}`),
  ];
}

// ---------------------------------------------------------------- readings

// The two readings the policy itself builds: the metered rail's, which no
// request produces, and the projection that drops last-good history before a
// decision sees it. Everything else a rail reads comes from `rail-read.ts`.

/**
 * DeepSeek is metered per token rather than quota-capped, so it never blocks a
 * switch. Reported with no windows — "uncapped" rather than "unknown" — so the
 * policy can rest there without evidence to the contrary. `budgetUsed` reads
 * that as 0.
 */
function deepseekReading(): MeteredReading {
  return { rail: "deepseek", ok: true, windows: [], metered: true, note: "metered" };
}

/**
 * The policy's view of the readings: each rail's latest and nothing else. A
 * last good reading never reaches `decide` — see `RailReadings`.
 */
function latestReadings(readings: ReadonlyMap<Rail, RailReadings>): Map<Rail, RailReading> {
  return new Map([...readings].map(([rail, r]) => [rail, r.latest]));
}

// The line a refresh verdict, or the absence of one, adds to the Claude rail's
// note. They stay in this file rather than in `credentials.ts` because each is a
// statement about what was *decided* — a ping skipped, a halt armed, a verdict
// read back — and the gates that decide are still here, until they have a module
// of their own.

/** Why no ping was run, in the shape an expired rail's note carries it. */
function skippedNote(reason: string): string {
  return `no refresh ping was run (${reason})`;
}

/**
 * The rail's note for an expired credential: the credential layer's own message
 * — the fact, naming both stores when both were tried — then what was decided
 * about it. The decision is appended rather than substituted so that a keychain
 * which could not be read is not lost behind a ping's verdict.
 */
function expiredNote(fact: string, decision: string): string {
  return `${fact}; ${decision}`;
}

/** The suffix a halted note carries, so the rail says no further attempt is coming. */
const HALT_SUFFIX = "no further attempt will be made";

/**
 * The suffix the sticky halt carries. It is the one difference from the
 * per-episode halt — that one ends with the expiry, this one outlives it — so
 * the rail has to name what does end it.
 *
 * The two things that end it are both outside this process, and neither is
 * obvious from the rail line alone; without them the still-off feature reads as
 * a bug. A process that dies does *not* end it: the halt is a fact about the
 * machine's claude install, which is why it outlives a token and why another pi
 * process on this host inherits it.
 */
const STICKY_HALT_SUFFIX =
  "no further attempt will be made until the resolved claude changes or /quota-dispatch refresh";

function haltNote(note: string): string {
  return `${note}; ${HALT_SUFFIX}`;
}

function stickyHaltNote(note: string): string {
  return `${note}; ${STICKY_HALT_SUFFIX}`;
}

/**
 * The line one attempt adds to the rail's note. `pinged`'s line is only known
 * after the re-read, so it is stated here as what a still-unusable store makes
 * of it rather than as the verdict itself; the re-read's own failure — expired
 * or a locked keychain — is the fact the note is built around.
 */
function describePing(result: ClaudePing): string {
  if (result.outcome === "pinged") return "refresh ping ran but the credential is still not usable";
  return `refresh ping ${result.outcome}: ${result.note}`;
}

export interface DispatcherDeps {
  /**
   * The three reads, by credential shape, or `undefined` for the real ones.
   *
   * The seam every test above a request crosses: a policy, report or gauge test
   * hands back a reading and never learns a vendor's URL, its document shape,
   * or how many attempts a failure is worth. Left unset, the dispatcher builds
   * `createRailRead` over `transport`.
   */
  read?: RailRead;
  /**
   * The one network seam, used only to build the default reads. A test that
   * wants the real classification — the retry, the notes, a 429 — injects here;
   * one that wants a reading injects `read`.
   */
  transport?: Transport;
  now?: () => number;
  /**
   * Seam: the environment and platform the Codex CLI refresh is admitted from.
   * Defaults to `processCodexHost()`.
   *
   * A seam because the admission list is a pure function of it: a report test
   * that wants a Windows host, another `CODEX_HOME`, or a `PATH` with no `codex`
   * on it states one instead of arranging this process's environment. It reaches
   * only the report's hint — the command itself reads the live process, so a
   * test can never make a command act on a machine it invented.
   */
  codexHost?: CodexHost;
  /**
   * Seam: the claude install the sticky halt is keyed to. Defaults to
   * claudeInstall().
   */
  claudeIdentity?: () => Promise<ClaudeIdentity | undefined>;
  /**
   * Agents whose primary this pi cannot spawn, by agent name, each carrying the
   * model id it did not recognise — the `held` record `checkModels` returns.
   *
   * They are held rather than evaluated: a model that cannot be spawned is known
   * bad, so no quota reading could change the answer, and the agent's file is
   * left exactly as the user left it. Absent or empty, every configured agent is
   * decided the ordinary way.
   */
  held?: Readonly<Record<AgentName, string>>;
  /**
   * The alternates `checkModels` dropped, by agent name — the
   * `droppedAlternates` record of the same result.
   *
   * Needed because the config that comes back from the check cannot say whether
   * a route with no alternates started that way or lost them. Absent or empty,
   * an empty `alternates` list reads as the user's own `[]`.
   */
  droppedAlternates?: Readonly<Record<AgentName, readonly DroppedAlternate[]>>;
  /**
   * Fallback credential store for the Claude rail. Left unset, production takes
   * whichever one this platform has; tests inject a fake so that they never
   * read, or prompt for, the keychain of the machine they run on. An injected
   * reader is used whatever `claudeCredsPath` names — the default-path
   * restriction is about which profile the *platform's* keychain belongs to,
   * and an injected reader is a statement about that already.
   */
  readKeychain?: KeychainRead;
  /**
   * The refresh ping for an expired Claude credential, or `undefined` when
   * nothing may be run — which is what `claudeRefresh: "off"` compiles to.
   * Left unset, production takes it from `claudeRefresh`, and only for the
   * default credential path: the ping refreshes this machine's default Claude
   * Code profile and can say nothing about another one. Tests inject a ping so
   * that no `claude` is ever spawned, and an injected ping is used whatever
   * `claudeRefresh` and `claudeCredsPath` say, for the same reason an injected
   * keychain reader is.
   */
  refreshClaude?: ClaudeRefresh;
  /**
   * Timings for the two bounded quota reads, overriding `DEFAULT_QUOTA_READ`
   * field by field. Tests inject small ones so the timeout and retry paths can
   * be exercised without waiting out the shipped timings, which is also why
   * they are a seam here rather than config-file keys — see `QuotaReadPacing`.
   */
  quotaRead?: Partial<QuotaReadPacing>;
  /**
   * Timings for the per-file lock a write to a shared agent file takes,
   * overriding `DEFAULT_FILE_WRITE` field by field. A seam for the same reason
   * `quotaRead` is one: how long a lock may sit before it is a crash, and how
   * long a writer waits for one, are facts about the machine and the tests, not
   * routing preferences, and the numbers only mean anything together.
   */
  fileWrite?: Partial<FileWritePacing>;
  /**
   * Timings for the two locks the shared readings file takes, overriding
   * `DEFAULT_SHARED_READINGS` and the computed fetch bound field by field. A
   * seam for the same reason `fileWrite` is one: a test that wants to watch a
   * waiter reach its bound must not wait out the shipped seconds, which depend
   * on how long a real vendor read may take.
   */
  readings?: Partial<SharedReadingsPacing>;
  /**
   * How the readings store waits between lock attempts. Injected alongside
   * `now` so a test that holds a fetch lock can advance the clock instead of
   * spending real time; the production default is `setTimeout`.
   */
  sleep?: (ms: number) => Promise<void>;
  /**
   * pi's own provider-token resolver for the one provider this extension has to
   * delegate to.
   *
   * The Antigravity credential is pi's to refresh: `pi-antigravity` registers an
   * OAuth provider, and `modelRegistry.getApiKeyForProvider("antigravity")` runs
   * pi's refresh — under pi's own lock, writing pi's own stores. This extension
   * never posts a refresh token and never writes `auth.json`, for the reason
   * ADR 0007 gives about Claude: a rotated refresh token plus a second writer is
   * a way to end the user's session.
   *
   * The returned string is opaque provider output — not a bearer token this
   * dispatcher sends. It is used only as the signal that a refresh was
   * attempted, after which the credential file is read again; see
   * `createAntigravityToken`.
   *
   * Left unset, nothing is delegated and an expired credential is simply
   * unavailable. Production wires it from the extension context; a test injects
   * a fake so that no real OAuth provider is ever consulted.
   */
  resolveProviderToken?: (provider: "antigravity") => Promise<string | undefined>;
  /**
   * How long to wait for that delegated refresh before giving up on it.
   *
   * A testing seam, not a configuration key: the registry offers no cancellation,
   * so the wait is bounded and the refresh is left to finish, and how long that
   * is worth waiting is a fact about the machine rather than a routing
   * preference.
   */
  providerTokenTimeoutMs?: number;
  /**
   * An observer of each pass: handed every rail's readings once per `evaluate`
   * and `report` — the same map the pass decided on, `lastGood` included — so a
   * display such as the footer's rail gauge draws what this pass read rather
   * than reading again.
   *
   * Called last, after every decision and agent-file write of the pass has
   * settled, and not awaited: an observer can neither hold up nor veto the
   * policy. It must not throw — the extension's `publishGauge` is the display's
   * own top-level handler — so a throw here is a bug, and it surfaces as the
   * pass's rejection only after its writes are made.
   */
  onReadings?: (pass: PassReadings) => void;
}

/**
 * One pass's readings as an observer sees them.
 *
 * `seq` rises by one per pass and is taken when the pass's readings are in hand,
 * so it orders the passes by when their readings completed rather than by when
 * the pass finishes: a poll that waited on an agent-file lock finishes after a
 * forced refresh it read before, and must not repaint the footer with older
 * numbers. `now` is this dispatcher's clock, sampled as the pass hands over, so
 * an observer never needs a second clock to say how long a reset has left.
 */
export interface PassReadings {
  readonly readings: ReadonlyMap<Rail, RailReadings>;
  readonly seq: number;
  readonly now: number;
}

export interface Dispatcher {
  /**
   * One rail's readings, read again only when its latest is older than `ttlMs`
   * or `force` is set.
   *
   * This and `allReadings` are the one way out of the reading cache, so a reader
   * outside the policy depends on this shape and not on what backs it.
   */
  railReadings(rail: Rail, force?: boolean): Promise<RailReadings>;
  /**
   * Every rail's readings, one entry per rail. Worth a second method over
   * `railReadings` because the policy and the report need the whole picture at
   * once. Each rail receives the same `force` flag, but each applies its own
   * TTL, so a pass deliberately mixes a still-warm cached rail with a lapsed one
   * that was just read.
   *
   * A caller can rely on exactly one entry per rail, and on each entry being the
   * same shape `railReadings` gives: `deepseek` is the metered variant, the
   * others carry their latest reading and, when a failure left one behind, the
   * last good reading. The returned `Map` is a snapshot — adding to or clearing
   * it does not touch the cache — not a synchronized sample of the rails.
   */
  allReadings(force?: boolean): Promise<Map<Rail, RailReadings>>;
  /**
   * Every rail's readings, whatever their age: an entry the store already holds
   * is returned without consulting its TTL, and only a rail with no entry at all
   * is read, once, unforced. A rail whose newest read failed is returned as it
   * stands — its `latest` failure beside the last good reading, when one was
   * left behind — rather than retried. The reading may come from the shared
   * file, so it is not necessarily one this process took.
   *
   * The one seam a reader outside the policy uses for "what is already known",
   * and the seam the generator path reads through.
   */
  knownReadings(): Promise<KnownReadings>;
  evaluate(opts?: { force?: boolean; dry?: boolean }): Promise<PassRow[]>;
  report(opts?: { force?: boolean }): Promise<string[]>;
  /** Clear the machine-wide sticky halt; `/quota-dispatch refresh` calls this. */
  clearStickyHalt(): Promise<void>;
}

/**
 * The one thing this extension needs from pi's model registry that `modelLookup`
 * does not cover: the provider token resolver a registered OAuth provider is
 * refreshed through.
 *
 * Structural rather than pi's own `ModelRegistry`, for the same reasons
 * `ModelRegistryLike` is — a test can drive it with a fake, and a pi that grew
 * the method late still type-checks — and deliberately separate from the
 * model-lookup seam, so a registry that can resolve a model but not refresh a
 * credential simply leaves an expired Antigravity token unavailable.
 */
export interface ProviderTokenRegistryLike {
  getApiKeyForProvider(provider: string): Promise<string | undefined>;
}

/**
 * pi's own provider token resolver, bound to the registry it belongs to.
 *
 * The method is called **through** `registry` rather than unbound: a method
 * captured off an object and called alone has no receiver, and the registry's
 * implementation reads its own state. Feature-detected rather than assumed — an
 * older pi, or a context assembled without a registry, has no resolver and no
 * Antigravity refresh, which is a smaller problem than calling into nothing.
 *
 * Nothing is called here; the returned function is what a read uses, once, and
 * only when a stored token has expired.
 */
export function providerTokenResolver(ctx: {
  modelRegistry?: ProviderTokenRegistryLike;
}): ((provider: "antigravity") => Promise<string | undefined>) | undefined {
  const registry = ctx.modelRegistry;
  if (registry === undefined || typeof registry.getApiKeyForProvider !== "function") return undefined;
  return (provider) => registry.getApiKeyForProvider(provider);
}

export function createDispatcher(
  cfg: DispatcherConfig = DEFAULT_CONFIG,
  deps: DispatcherDeps = {},
): Dispatcher {
  const now = deps.now ?? (() => Date.now());
  // Read once, like the clock: a report asks one machine what it can do about an
  // expired Codex token, and a host that changed mid-report could answer twice
  // with two different machines.
  const codexHost = deps.codexHost ?? processCodexHost();
  // Merged field by field rather than spread, so an injected `undefined` reads
  // as "not stated" instead of replacing a shipped timing with one that has no
  // value at all.
  const pacing: QuotaReadPacing = {
    timeoutMs: deps.quotaRead?.timeoutMs ?? DEFAULT_QUOTA_READ.timeoutMs,
    attempts: deps.quotaRead?.attempts ?? DEFAULT_QUOTA_READ.attempts,
    backoffMs: deps.quotaRead?.backoffMs ?? DEFAULT_QUOTA_READ.backoffMs,
  };
  // One coordination per dispatcher, so every write a dispatcher makes takes its
  // lock on the same clock, and the injected `now` stays the only clock a test
  // has to know about. The timings are handed over as they were stated — the
  // module owns their defaults, and merging them here as well would be a second
  // copy of that rule to keep in step.
  const fileWrite: Coordination = { pacing: deps.fileWrite, now };
  // The longest a single vendor read can honestly take: every attempt timing
  // out, every backoff between them, and the local work a read may do inside one
  // of them — a Claude refresh ping, or the delegated provider-token refresh an
  // expired Antigravity credential waits on. A waiter for another process's
  // fetch lock is given this much before it gives up and fetches for itself, so
  // the bound can never cut short a read that is still working — and can never
  // hang past one that is not. A test may state it directly. As ADR 0016 says,
  // writer lock and file overhead can still exceed it: this bounds a read, not
  // the machine it runs on.
  const providerTokenTimeoutMs = deps.providerTokenTimeoutMs ?? PROVIDER_TOKEN_TIMEOUT_MS;
  const fetchWaitMs =
    deps.readings?.fetchWaitMs ??
    readBoundMs(pacing) + Math.max(CLAUDE_PING_TIMEOUT_MS, providerTokenTimeoutMs);
  const readings = createSharedReadings({
    path: cfg.readingsPath,
    now,
    ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
    pacing: { ...DEFAULT_SHARED_READINGS, ...deps.readings, fetchWaitMs },
  });
  // A failed read, stamped with the dispatcher's own clock at the moment it gave
  // up. That is `readAt` — when the read gave up — not the TTL origin: the TTL
  // counts from the cache entry's `at`, stamped at insertion after this returns.
  const unavailable = (rail: VendorRail, note: string) => failedReading(rail, note, now());

  // The reads are the one thing a test above a request replaces. Built from the
  // same pacing the store's waiter bound is derived from, so the numbers a
  // caller can see cannot disagree about how long a read may take.
  const railRead: RailRead =
    deps.read ??
    createRailRead({
      pacing,
      now,
      ...(deps.transport === undefined ? {} : { transport: deps.transport }),
    });
  // A `claudeCredsPath` naming anything but the default file belongs to another
  // profile, whose credential the login keychain never holds — so the fallback
  // is not offered to it.
  const keychain =
    deps.readKeychain ??
    (isDefaultClaudeCredsPath(cfg.claudeCredsPath) ? keychainReader() : undefined);
  // The ping and its sticky-halt identity share one captured environment: a
  // later PATH change must not make a halt stale or live for a different binary.
  // Running a resolved path instead would change the deliberately name-based
  // ping command, so the capture keeps both sides on its existing lookup.
  const claudePingEnvironment = claudePingEnv(process.env);
  // The mode and the default-path rule are resolved once, here, so the read that
  // skips a ping and the plan that would run one cannot disagree about why.
  const plan = refreshPlan(cfg, deps.refreshClaude, claudePingEnvironment);
  // The Antigravity credential reads its file and, when that token is expired,
  // asks pi to renew it. Built here rather than per read so the delegated
  // refresh is single-flight for this dispatcher, and handed the paths and the
  // resolver the rest of this closure would otherwise have had to supply.
  const antigravity = createAntigravityToken({
    path: cfg.piAuthPath,
    defaultPath: cfg.piAuthPath === DEFAULT_CONFIG.piAuthPath,
    now,
    ...(deps.resolveProviderToken === undefined ? {} : { resolver: deps.resolveProviderToken }),
    ...(deps.providerTokenTimeoutMs === undefined ? {} : { timeoutMs: deps.providerTokenTimeoutMs }),
  });

  // One ping in flight at a time, however many callers race `railReadings`.
  let inFlight: Promise<ClaudePing> | undefined;
  // The gates over the next attempt live in the shared readings store, not in
  // this closure: they are facts about the credential and the machine's claude
  // install, so every pi process under this OS user must obey the same ones.
  // A gate hit never re-arms: `pollMs` ships at five minutes and the cooldown at
  // fifteen, so a hit that re-armed would push the retry out forever and the
  // ping would never be tried again after a transient failure.
  //
  // The install the sticky halt is keyed to. The injected seam remains lazy so
  // a test can observe the read that needs it; the default resolves from the
  // ping's captured environment for the same reason. Not tied to expiry: a
  // usable-token read validates an existing halt too.
  const claudeIdentity = deps.claudeIdentity ?? (() => claudeInstall(claudePingEnvironment));

  /**
   * The line one verdict earns, and the gate it arms. `undefined` for a verdict
   * whose meaning is only known after the re-read — `pinged`.
   *
   * A `failed` attempt in the mode that spends budget, or an `undiverted` one,
   * can only be repeated by paying again or by running again without effect, so
   * both halt — but the two halts differ in lifespan. `undiverted` is sticky: a
   * usable token does not clear it, because the next expiry would fail to divert
   * the same way and pay again, so it is keyed to the install it was armed from
   * and shared machine-wide. The spending mode's halt is per-episode, like the
   * `pinged`-without-a-token halt set below. A `deferred` attempt is reported but
   * arms nothing: another process is doing the work, so the next read may try
   * again.
   *
   * `identity` is the install resolved before the ping ran, so the sticky halt
   * an `undiverted` verdict arms names the executable that actually ran rather
   * than one resolved after it finished and perhaps changed underneath it. A
   * machine where nothing resolves records `null`/`null` rather than a guess —
   * the halt still stands, and only an explicit clear removes it.
   */
  async function recordVerdict(
    credential: string,
    verdict: ClaudePing,
    spends: boolean,
    identity: ClaudeIdentity | undefined,
  ): Promise<string | undefined> {
    if (verdict.outcome === "pinged") return undefined;
    const note = describePing(verdict);
    if (verdict.outcome === "deferred") return note;
    if (verdict.outcome === "undiverted") {
      const sticky = stickyHaltNote(note);
      await readings.setStickyHalt(
        identity === undefined
          ? { note: sticky, claudePath: null, claudeMtimeMs: null }
          : { note: sticky, claudePath: identity.path, claudeMtimeMs: identity.mtimeMs },
      );
      return sticky;
    }
    if (spends) {
      const halted = haltNote(note);
      await readings.setGates(credential, { halt: halted });
      return halted;
    }
    await readings.setGates(credential, { cooldown: { at: now(), note } });
    return note;
  }

  /**
   * The Claude rail's token, or the note the rail is unreadable for.
   *
   * One operation because its parts are not separable: the gate must be
   * consulted before an attempt, the attempt's verdict arms the next gate, and
   * the re-read is what decides whether the attempt worked — the refresh is
   * written *before* the request is dispatched, so even a run that failed
   * afterwards can have left a fresh token behind.
   *
   * A caller that arrives while an attempt is in flight awaits that same
   * attempt, so concurrent evaluations spawn one `claude`. Only an expiry earns
   * one: a 401 is an answer about a token just read, and a 429 is the usage
   * endpoint asking us to slow down (ADR 0006).
   *
   * A usable token carries the sticky anomaly back out with it rather than
   * swallowing it: `undiverted` is the case that most likely paid for a real
   * request, and reporting it — in the successful rail's own line — is the whole
   * reason the halt exists.
   */
  async function claudeToken(): Promise<{ token: string; note?: string } | { note: string }> {
    // The resolved credential path, which is also the shared store's key for
    // this rail: two configs that name one file through different spellings read
    // and arm one set of gates.
    const credential = credentialFor("claude");
    // Read before the credential, because the answer decides whether an attempt
    // may be made at all.
    const gates = await readings.gates(credential);

    // Resolved at most once per read, and only by the two callers that need it.
    let resolved: ClaudeIdentity | undefined;
    let resolvedOnce = false;
    const install = async (): Promise<ClaudeIdentity | undefined> => {
      if (!resolvedOnce) {
        resolvedOnce = true;
        resolved = await claudeIdentity();
      }
      return resolved;
    };

    // The sticky halt that still names this machine's install, or `undefined`.
    // The identity is what gives the halt its lifespan: an install that changed
    // is an install the halt says nothing about, so the halt goes — cleared
    // conditionally, so a peer's halt armed from some other install meanwhile is
    // not erased. A halt armed with no resolved install (`null`/`null`) is kept:
    // an unresolvable install is not evidence that the executable changed.
    //
    // The conditional clear is only conditionally effective: if a peer publishes
    // a different halt while the clear waits for the lock, the store keeps that
    // replacement, and this dispatcher must judge the survivor rather than ping
    // past it. So after each clear the survivor is re-read and re-judged, up to
    // a small bound — each turn only continues while peers keep arming halts
    // this install does not match. Past the bound the survivor is returned and
    // honoured, never discarded, because pinging past a live halt is the costlier
    // error.
    const liveSticky = async (sticky: StickyHalt | undefined): Promise<StickyHalt | undefined> => {
      let current = sticky;
      for (let turn = 0; turn < 3; turn++) {
        if (current === undefined || current.claudePath === null) return current;
        const found = await install();
        if (found === undefined) return current;
        if (found.path === current.claudePath && found.mtimeMs === current.claudeMtimeMs) return current;
        await readings.setStickyHalt(undefined, current);
        const survivor = (await readings.gates(credential)).sticky;
        if (survivor === undefined) return undefined;
        current = survivor;
      }
      return current;
    };

    const first = await readClaudeToken(cfg.claudeCredsPath, { keychain, now: now() });
    if ("token" in first) {
      // A usable token is the end of the expiry episode, so the per-episode halt
      // it armed is cleared here and nowhere else. The sticky one is not: it is
      // a property of the environment, not of this expiry.
      if (gates.halt !== undefined) await readings.setGates(credential, { clearHalt: true });
      const sticky = await liveSticky(gates.sticky);
      return sticky === undefined ? { token: first.token } : { token: first.token, note: sticky.note };
    }
    if (first.reason !== "expired") return { note: first.error };
    if ("skip" in plan) return { note: expiredNote(first.error, skippedNote(plan.skip)) };

    // A gate hit returns the note its attempt earned, without re-arming. The
    // sticky halt outranks the per-episode one: once the environment has failed
    // to divert, no attempt is worth making whatever else is armed.
    const sticky = await liveSticky(gates.sticky);
    if (sticky !== undefined) return { note: expiredNote(first.error, sticky.note) };
    if (gates.halt !== undefined) return { note: expiredNote(first.error, gates.halt) };
    if (gates.cooldown !== undefined && now() - gates.cooldown.at < CLAUDE_PING_COOLDOWN_MS) {
      return { note: expiredNote(first.error, gates.cooldown.note) };
    }

    // Resolved before the ping runs, not after, so an `undiverted` verdict is
    // keyed to the install that actually ran; an install that changes while the
    // ping runs must not be the one a halt is armed against.
    const identity = await install();
    const verdict = await (inFlight ??= plan.ping().finally(() => { inFlight = undefined; }));
    const decision = await recordVerdict(credential, verdict, plan.spends, identity);

    const reread = await readClaudeToken(cfg.claudeCredsPath, { keychain, now: now() });
    if ("token" in reread) {
      // The halt goes with the episode, including one this very attempt armed: a
      // spending-mode `failed` halts only until the store yields a token again.
      const after = await readings.gates(credential);
      if (after.halt !== undefined) await readings.setGates(credential, { clearHalt: true });
      const live = await liveSticky(after.sticky);
      return live === undefined ? { token: reread.token } : { token: reread.token, note: live.note };
    }
    // `pinged` but still nothing usable: the run dispatched a request and the
    // store gained nothing, so another one would not either.
    if (decision === undefined) {
      const halted = haltNote(describePing(verdict));
      await readings.setGates(credential, { halt: halted });
      return { note: expiredNote(reread.error, halted) };
    }
    return { note: expiredNote(reread.error, decision) };
  }

  async function fetchCodex(): Promise<VendorReading> {
    const credential = await readCodexCredential(cfg.codexCredsPath, now());
    if ("error" in credential) return unavailable("codex", credential.error);
    return railRead.codex(credential);
  }

  /**
   * The one vendor request that answers for both Antigravity pools. The
   * credential is acquired first — including pi's delegated refresh, which is
   * why it is not the read's job — and the read is handed the result so a
   * credential failure is one group-wide failure rather than two.
   */
  async function fetchAntigravity(): Promise<AntigravityReadings> {
    return railRead.antigravity(await antigravity.read());
  }

  async function fetchClaude(): Promise<VendorReading> {
    const outcome = await claudeToken();
    if (!("token" in outcome)) return unavailable("claude", outcome.note);
    const reading = await railRead.claude(outcome.token);
    if (outcome.note === undefined) return reading;
    return { ...reading, note: reading.note === undefined ? outcome.note : `${reading.note}; ${outcome.note}` };
  }

  /**
   * The credential a rail's shared entry is keyed by.
   *
   * Resolved, not the raw config string: two configs can name one file through
   * different spellings, and they must share the entry they both mean. Two
   * genuinely different credentials — another Claude profile, another pi auth
   * file — get different keys and therefore never see each other's readings,
   * which is the one thing a shared cache must not do.
   *
   * The two Antigravity pools resolve to one key, which is the credential the
   * group is fetched under — not a per-pool key, because they are not per-pool
   * credentials.
   *
   * Codex keys on `codexCredsPath` and the pools on `piAuthPath`, which are the
   * same file by default and different files the moment a layer names one. That
   * is the point: two Codex sources are two accounts, and an entry one fetched
   * must never be served for the other.
   */
  function credentialFor(rail: VendorRail): string {
    if (rail === "claude") return resolve(cfg.claudeCredsPath);
    if (rail === "codex") return resolve(cfg.codexCredsPath);
    return resolve(cfg.piAuthPath);
  }

  /**
   * One single-rail vendor read, as the store asks for it. The store is
   * deliberately not told which rail it is fetching — it keys on the credential
   * the caller named — so the throw-to-failure translation stays here, where the
   * note it builds is the one the report has always printed.
   *
   * Narrowed to the rails that really have a request of their own: the
   * Antigravity pools are fetched as one group by `antigravityFetch`, and making
   * that unrepresentable here is what stops a pool from ever reaching Codex's
   * endpoint by falling through a selector.
   */
  function fetchFor(rail: SingleFetchRail): () => Promise<VendorReading> {
    return async () => {
      try {
        return rail === "claude" ? await fetchClaude() : await fetchCodex();
      } catch (err) {
        return unavailable(rail, (err as Error).message);
      }
    };
  }

  /**
   * The grouped Antigravity read, as the store asks for it.
   *
   * A throw becomes one failure for both pools rather than propagating: the
   * store re-raises a body that threw, and a caller asking for a quota reading
   * should get a reading that failed, not an exception. The note is fixed because
   * whatever was thrown may quote the response.
   */
  function antigravityFetch(): () => Promise<AntigravityReadings> {
    return async () => {
      try {
        return await fetchAntigravity();
      } catch {
        return poolFailure("antigravity read failed", now());
      }
    };
  }

  async function vendorRailReadings(rail: VendorRail, force: boolean): Promise<VendorRailReadings> {
    const credential = credentialFor(rail);
    const ttlMs = cfg.ttlMs;
    if (isAntigravityRail(rail)) {
      return readings.readAntigravity(rail, credential, { ttlMs, force, fetch: antigravityFetch() });
    }
    return readings.read(rail, credential, { ttlMs, force, fetch: fetchFor(rail) });
  }

  async function railReadings(rail: Rail, force = false): Promise<RailReadings> {
    // The metered rail has no endpoint to ask and no cache entry to hold: its
    // reading is a fact about the account, so there is nothing that could go
    // stale or fail.
    if (rail === "deepseek") return { latest: deepseekReading() };
    return vendorRailReadings(rail, force);
  }

  async function allReadings(force = false): Promise<Map<Rail, RailReadings>> {
    // Every rail is asked for, in canonical order, and the grouped store is what
    // turns the two Antigravity asks into one request. DeepSeek is unpersisted
    // and unfetched, so it costs nothing to include.
    const entries = await Promise.all(RAILS.map((rail) => railReadings(rail, force)));
    return new Map(entries.map((r) => [r.latest.rail, r]));
  }

  /**
   * One capped rail for the generator input: an entry the store already holds is
   * returned whatever its age, and only the absence of one costs a read.
   * Deliberately not `railReadings(rail)`, whose TTL is the policy's freshness
   * rule for routing — a reader asking what is already known is not asking what
   * is fresh. The store answers from the file as well as this process, so a
   * reading another pi took is "already known" here too.
   */
  async function knownVendorRailReadings(rail: VendorRail): Promise<VendorRailReadings> {
    return (await readings.known(rail, credentialFor(rail))) ?? vendorRailReadings(rail, false);
  }

  /**
   * The Antigravity pools as one consistent picture.
   *
   * Asking the store for each pool on its own is not that picture: a pool with no
   * entry makes the store fetch the group — and that fetch answers for both — so
   * a sibling whose `known` call resolved first would report the state before
   * it. Warming the group once and then reading both back is what keeps one
   * generation's two pool readings from disagreeing about which read they came
   * from.
   */
  async function knownAntigravityReadings(): Promise<Record<AntigravityRail, VendorRailReadings>> {
    const held = await Promise.all(
      ANTIGRAVITY_RAILS.map((rail) => readings.known(rail, credentialFor(rail))),
    );
    const [gemini, threeParty] = held;
    if (gemini !== undefined && threeParty !== undefined) {
      return { "antigravity-gemini": gemini, "antigravity-3p": threeParty };
    }
    // Either pool reaches the same grouped read, so one is enough to warm both.
    await vendorRailReadings("antigravity-gemini", false);
    const [warmGemini, warmThreeParty] = await Promise.all(
      ANTIGRAVITY_RAILS.map((rail) => knownVendorRailReadings(rail)),
    );
    return {
      "antigravity-gemini": warmGemini,
      "antigravity-3p": warmThreeParty,
    };
  }

  async function knownReadings(): Promise<KnownReadings> {
    // Every capped rail in flight together: a sequential walk would make
    // generation wait out one vendor latency per rail, and the store's grouped
    // read is what turns the two pool asks into one request.
    const [claude, codex, antigravity] = await Promise.all([
      knownVendorRailReadings("claude"),
      knownVendorRailReadings("codex"),
      knownAntigravityReadings(),
    ]);
    return {
      claude,
      codex,
      ...antigravity,
      deepseek: { latest: deepseekReading() },
    };
  }

  /**
   * The number of the pass now being made, taken once it has its readings.
   *
   * A number, not a timestamp: two passes can read within the same millisecond,
   * and only the order of the reads matters here.
   */
  let pass = 0;

  /**
   * Hand one pass's readings to the observer, numbered and clocked.
   *
   * The number is stamped here rather than at the call site so no pass can be
   * published without one, which is what lets the display drop a snapshot that
   * is older than the one already on screen.
   */
  function observe(all: ReadonlyMap<Rail, RailReadings>, seq: number): void {
    deps.onReadings?.({ readings: all, seq, now: now() });
  }

  async function decideAll(
    rails: Map<Rail, RailReading>,
    dry: boolean,
    directory: AgentDirectory,
  ): Promise<Array<{ decision: Decision; outcome: Outcome }>> {
    // One directory per pass, shared by the decisions and — in `report` — the
    // unmanaged list, so the two cannot disagree about which file defines which
    // agent. Reading per pass rather than once at boot is deliberate: a file
    // created with `/agents` after the boot warning is picked up on the next
    // pass, and so is a `name:` edited mid-session.
    return Promise.all(
      validatedEntries(cfg.agents).map(async ([agent, route]) => {
        const resolution = resolveAgent(directory, agent);
        // A contested name has no single file to write, and no reading could
        // change which file that is, so it is answered before the model check.
        if (resolution.kind === "contested") {
          return { decision: contestedDecision(resolution), outcome: "held" as const };
        }
        if (deps.held && Object.hasOwn(deps.held, agent)) {
          return {
            decision: heldDecision({ agent, model: deps.held[agent] }),
            outcome: "held" as const,
          };
        }
        const decision = decide(
          resolution.definition,
          route,
          rails,
          cfg,
          deps.droppedAlternates?.[agent] ?? [],
        );
        // A hold writes nothing, whether it came from a reading or from a
        // definition `decide` refused.
        if (decision.kind === "hold") return { decision, outcome: "held" as const };
        // The path `/agents` would create is not the agent's file, so it is
        // never written: the write is refused here rather than by
        // `applyDecision` finding no file.
        if (resolution.kind === "missing") {
          return { decision, outcome: "skipped (no file)" as const };
        }
        const written = await applyDecision(
          {
            file: decision.file,
            model: decision.model,
            thinking: decision.thinking,
            // The pass's own read of the file, not a fresh one: this is the
            // line the decision is allowed to replace, and the whole of what
            // makes another process's assignment mid-pass detectable.
            base: passModel(directory, decision.file),
            dry,
          },
          fileWrite,
        );
        if (written.kind === "held") {
          // A refused write is a hold, and it is reported as one: the model the
          // pass wanted rides in the reason, because "left as is" on its own
          // would not say that this pass had an answer it declined to write.
          return { decision: { agent, kind: "hold", why: written.why }, outcome: "held" as const };
        }
        return { decision, outcome: written.kind };
      }),
    );
  }

  async function evaluate(
    opts: { force?: boolean; dry?: boolean } = {},
  ): Promise<Array<{ decision: Decision; outcome: Outcome }>> {
    const directory = await readAgentDirectory(cfg.agentDir);
    const all = await allReadings(opts.force);
    // Taken before the decisions: this is the moment the pass knows what it is
    // speaking about, and the order of those moments is the order a display may
    // follow it in.
    const seq = ++pass;
    const rows = await decideAll(latestReadings(all), opts.dry ?? false, directory);
    // After the writes, so an observer of the readings cannot affect or hold up
    // the policy this pass just applied.
    observe(all, seq);
    return rows;
  }

  /**
   * Read-only by construction: there is deliberately no way to ask `report` to
   * write.
   *
   * It previously forwarded a `dry` flag straight into `evaluate`, which meant
   * the plain `/quota-dispatch` "show me the state" command silently rewrote
   * agent files whenever a switch happened to be due. A function called
   * `report` should not be able to mutate, so the option is gone rather than
   * defaulted correctly — a default is something a caller can override by
   * accident.
   *
   * Rails are also fetched once and shared with the decisions, so the numbers
   * on screen are the numbers the decisions were made from, and `refresh` costs
   * three vendor requests rather than six: one per source, with the two
   * Antigravity pools answered by a single request.
   *
   * The read is every rail — the generator's contract is every rail's reading —
   * while the lines printed are the rails some route names: a number no route
   * can spend is not part of this answer. A table with no routes is the
   * exception, since there the rail lines are the diagnostic.
   */
  async function report(opts: { force?: boolean } = {}): Promise<string[]> {
    const all = await allReadings(opts.force);
    // Stamped at the same point as `evaluate`'s: both are passes over the same
    // readings, and the display orders them the same way.
    const seq = ++pass;
    const rails = latestReadings(all);
    // Read before the decisions, and shared with them and with the unmanaged
    // list below, so the pass makes one read of the agent dir rather than two
    // that could disagree.
    const directory = await readAgentDirectory(cfg.agentDir);
    const lines: string[] = [];
    // The clock and the host the hint is computed from, sampled once: the hint is
    // a statement about *now*, and two rails or two hints read against different
    // instants could contradict each other.
    const hintAt = now();
    const codexTarget = { credsPath: cfg.codexCredsPath, piAuthPath: cfg.piAuthPath, host: codexHost };
    const routed = routedRails(cfg);
    // No routes at all is the unconfigured install, and there every rail line is
    // the diagnostic rather than a number no route names.
    for (const rail of routed.length ? routed : RAILS) {
      const s = rails.get(rail)!;
      if (!s.ok) {
        // An expired Codex token is the one failure with a fix outside this
        // extension, so the note names it — computed here, from the same admission
        // list `/quota-dispatch refresh-codex` runs, so the report cannot suggest a
        // run that would refuse. Nothing is stored: the hint is what to do next
        // about this reading, not part of it.
        const hint =
          rail === "codex" && s.note === CODEX_TOKEN_EXPIRED
            ? expiredNote(s.note, codexExpiredHint(await codexRefreshReadiness(codexTarget, hintAt)))
            : s.note;
        lines.push(`${rail}: unavailable — ${hint}`);
      } else if (!s.windows.length) lines.push(`${rail}: ok — ${s.note ?? "no windows"}`);
      else {
        const windows = s.windows.map((w) => `${w.label} ${w.used.toFixed(0)}%`).join(", ");
        // A note on an otherwise healthy rail — the sticky refresh anomaly, or
        // Codex's `limit_reached=true` — is a note the reader needs; dropping it
        // here is what would make "an anomaly to report" report nothing.
        lines.push(`${rail}: ${windows}${s.note === undefined ? "" : ` — ${s.note}`}`);
      }
    }
    const decisions = await decideAll(rails, true, directory);
    // The same observer `evaluate` hands its readings to, called at the same
    // point: after the policy work, never before it. The decisions here are a
    // dry run, but the ordering is what a display may rely on.
    observe(all, seq);
    // No separator without decisions: an unconfigured install has nothing
    // between the rail lines and whatever the caller appends.
    if (decisions.length) lines.push("");
    for (const { decision, outcome } of decisions) {
      lines.push(...describeDecisionLines(decision, outcome));
    }

    // Unlike the startup ask, this form reports unmanaged files whenever there
    // are any. It is the diagnostic, and "which of my files is this ignoring?"
    // is a question a configured install asks too; the ask stays quiet about
    // them because a configured install deliberately does not manage them. A
    // scoped file names no agent, so no route can name it and it is always
    // listed.
    const unmanaged = directory.files.filter(
      (file) => file.kind !== "agent" || !Object.hasOwn(cfg.agents, file.name),
    );
    if (unmanaged.length) {
      lines.push(
        "",
        `unmanaged agent files in ${cfg.agentDir} (no route names them):`,
        ...describeAgentFiles(unmanaged),
      );
    }
    // A warning the store recorded while the rails were read: a corrupt shared
    // file is not a reason to fail a report, but it is why the numbers above may
    // come from a vendor rather than from a peer process — and it is the only
    // place a user learns a file in their agent dir needs attention.
    const warnings = readings.warnings();
    if (warnings.length) lines.push("", ...warnings);
    return lines;
  }

  /**
   * Clear the machine-wide sticky halt.
   *
   * Unconditional, unlike the clear the expired-credential path makes: this is
   * the user's own lever (`/quota-dispatch refresh`), a deliberate statement
   * about the machine rather than a reader's stale observation, so there is
   * nothing to compare against.
   */
  async function clearStickyHalt(): Promise<void> {
    await readings.setStickyHalt(undefined);
  }

  return { railReadings, allReadings, knownReadings, evaluate, report, clearStickyHalt };
}

// ---------------------------------------------------------------- extension

/** Footer status key, so the line can be replaced and later cleared. */
const STATUS_KEY = "quota-dispatch";

/**
 * The rail gauge's own footer key. Separate from STATUS_KEY so the standing
 * warnings and the gauge are both visible: pi joins every key's text on one
 * line sorted by key, and this key sorts after STATUS_KEY — so the warning
 * normally comes first, though another extension's key may sort between them.
 */
const GAUGE_STATUS_KEY = "quota-dispatch-gauge";

/** The footer line an unconfigured install carries until its table is filled. */
const STATUS_TEXT = "quota-dispatcher: no agents configured";

/**
 * The session reasons a fresh, unconfigured install asks for configuration on.
 *
 * `resume` and `fork` are deliberately not among them: they continue work the
 * user is already in the middle of, and a setup warning is noise at that moment.
 * The footer status still reports the state on those reasons, because that is a
 * standing fact rather than an interruption.
 */
const ASK_REASONS: ReadonlySet<SessionStartEvent["reason"]> = new Set(["startup", "new", "reload"]);

/**
 * Nothing is managed until the table names something. An empty table means no
 * quota request, no poll interval and no evaluation — the extension has no
 * opinion about files the user never named, and must not spend an HTTP call
 * discovering that.
 */
function managesNothing(cfg: DispatcherConfig): boolean {
  return Object.keys(cfg.agents).length === 0;
}

/**
 * Footer status is a rendering, so it obeys `hasUI` exactly as the notify does:
 * in print and JSON modes there is no footer to hold a line.
 */
function setFooterStatus(ctx: ExtensionContext, text: string | undefined): void {
  if (!ctx.hasUI) return;
  ctx.ui.setStatus(STATUS_KEY, text);
}

/**
 * The gauge's two tones, taken from pi's theme.
 *
 * Read only through a context that has a UI: a headless context has no theme to
 * ask, and the gauge is never drawn for one.
 */
function themeStyle(theme: ExtensionContext["ui"]["theme"]): GaugeStyle {
  return {
    dim: (text) => theme.fg("dim", text),
    warning: (text) => theme.fg("warning", text),
  };
}

/** A footer line that could not be drawn, and which line it was. */
interface DisplayFault {
  /** The sink that failed, in the words the report uses. */
  readonly what: string;
  readonly message: string;
}

/**
 * A display failure, in the words the log and the report's warning tail use.
 *
 * A footer is a drawing, so a line that cannot be drawn is not a failure of the
 * pass that read the numbers, nor of the configuration it just installed — but
 * staying silent about it would leave a missing line unexplained. `what` is the
 * thing that could not be drawn, so the report names the sink that failed rather
 * than blaming the gauge for a warning line.
 */
function displayFaultText(fault: DisplayFault): string {
  return `quota-dispatcher: ${fault.what} could not be drawn (${fault.message})`;
}

/**
 * Report a config file that is there and was not used, on the reasons that ask
 * for setup, and say whether there was one to report.
 *
 * The answer is what the unconfigured branch needs: an install whose file names
 * routes that were thrown away is not asking to be configured from scratch.
 */
function announceUnusableConfig(
  loaded: LoadedConfig,
  ctx: ExtensionContext,
  reason: SessionStartEvent["reason"],
): boolean {
  if (!ctx.hasUI || !ASK_REASONS.has(reason)) return false;
  if (!loaded.files.some((file) => file.state.kind === "unusable")) return false;

  ctx.ui.notify(unusableConfigNotice(loaded.files).join("\n"), "warning");
  return true;
}

/**
 * The ask. It cannot coexist with the unusable-file notice above: an install is
 * unconfigured *or* it has a file that names routes, and one of those two things
 * is the answer to "why is nothing managed?".
 */
async function announceUnconfigured(
  loaded: LoadedConfig,
  ctx: ExtensionContext,
  reason: SessionStartEvent["reason"],
): Promise<void> {
  // An empty table is an empty table whether or not a file fed it, and
  // "unconfigured" is the standing fact between asks either way.
  setFooterStatus(ctx, STATUS_TEXT);
  if (announceUnusableConfig(loaded, ctx, reason)) return;
  if (!ctx.hasUI || !ASK_REASONS.has(reason)) return;

  const { agentDir } = loaded.config;
  const configPath =
    loaded.files.find((file) => file.source === "global")?.path ?? globalConfigPath();
  const files = await readAgentFiles(agentDir);
  ctx.ui.notify(
    unconfiguredNotice(configPath, agentDir, files, loaded.config.models, modelLookup(ctx)).join("\n"),
    "warning",
  );
}

/**
 * The config file to edit for each unknown model id.
 *
 * The fallback names the file a user would create: a miss names a candidate of
 * the effective table, and every candidate there was written by some layer, so
 * the fallback is unreachable — a better failure than naming none.
 */
function unknownModelConfigPaths(misses: ModelMiss[], loaded: LoadedConfig): string[] {
  const paths = configFilesFor(loaded, misses.map((miss) => miss.key));
  return paths.length ? paths : [globalConfigPath()];
}

/**
 * The warning for a config this pi cannot fully use, and the footer line that
 * holds the state between warnings.
 *
 * The footer is set on every reason and the notify fires only on the three that
 * ask for setup. That split is #13's, and it earns its keep most on `resume`,
 * where no notify ever fires: without the footer the only trace of a model the
 * dispatcher is quietly stepping over would be the console line, which scrolls
 * past at session start.
 */
function announceUnknownModels(
  misses: ModelMiss[],
  loaded: LoadedConfig,
  ctx: ExtensionContext,
  reason: SessionStartEvent["reason"],
): void {
  if (misses.length === 0) {
    setFooterStatus(ctx, undefined);
    return;
  }

  setFooterStatus(ctx, UNKNOWN_MODEL_SUMMARY);
  if (!ctx.hasUI || !ASK_REASONS.has(reason)) return;
  ctx.ui.notify(unknownModelsNotice(misses, unknownModelConfigPaths(misses, loaded)).join("\n"), "warning");
}

/**
 * Which form `/quota-dispatch` was invoked in.
 *
 * `report` carries its own `force` rather than being two variants because the
 * plain and `refresh` forms differ in that one boolean and in nothing else.
 */
export type Invocation =
  | { form: "report"; force: boolean }
  | { form: "refresh-codex" }
  | { form: "config" }
  | { form: "urls" }
  | { form: "apply" }
  | { form: "generate"; scope: "global" | "project" }
  | { form: "unknown"; arg: string };

/**
 * What the command's argument asks for.
 *
 * The argument is a form name and nothing else: the whole trimmed argument is
 * matched, not a substring of it. The `includes` test this replaces had two
 * failures worth naming. `refresh apply` read as `apply` — a word that could
 * have meant "just look" selected the one form that writes. And any typo fell
 * through to the plain report without saying so, which is the quiet-wrong-answer
 * shape the rest of this extension works to avoid. An argument naming no form is
 * now `unknown`, and the caller answers it with the list of forms rather than a
 * guess.
 */
export function parseInvocation(args: string): Invocation {
  const arg = args.trim();
  if (arg === "") return { form: "report", force: false };
  if (arg === "refresh") return { form: "report", force: true };
  // One word, like every other form: `refresh codex` is not this form, because
  // the forms are a closed set and a guess here would be a subprocess.
  if (arg === "refresh-codex") return { form: "refresh-codex" };
  if (arg === "config") return { form: "config" };
  if (arg === "urls") return { form: "urls" };
  if (arg === "apply") return { form: "apply" };
  // `generate` takes exactly one optional word, `project`; ordinary whitespace
  // between and around the words is allowed. Anything else — `generate global`,
  // a second word — is unknown, and answered with the catalogue rather than
  // guessed at. The scope is not a path and not a layer name to search: it
  // selects which of the two known files the declared command replaces.
  const words = arg.split(/\s+/);
  if (words[0] === "generate") {
    if (words.length === 1) return { form: "generate", scope: "global" };
    if (words.length === 2 && words[1] === "project") return { form: "generate", scope: "project" };
  }
  return { form: "unknown", arg };
}

/**
 * What an argument that names no form is told: the offending text, then the
 * forms. Listing them is the point — the failure being fixed is a form the user
 * could not discover, so the answer to a typo is the catalogue.
 */
export function unknownFormNotice(arg: string): string[] {
  return [
    `quota-dispatcher: "${arg}" is not a form.`,
    "Forms: /quota-dispatch, /quota-dispatch refresh, /quota-dispatch refresh-codex, /quota-dispatch config, /quota-dispatch urls, /quota-dispatch apply, /quota-dispatch generate [project].",
  ];
}

/**
 * The mutual exclusion between same-extension evaluations and every activation
 * of a new configuration.
 *
 * An evaluation reads the current configuration and writes agent files. An
 * activation changes the configuration and then that caller evaluates once.
 * Without this, an evaluation that started on the *old* configuration could
 * finish its writes after the new one, leaving an agent on a model the new policy
 * would not pick. `acquire` refuses new evaluations and waits for running ones to
 * drain; its release lets them through again. It is deliberately tiny — no
 * cancellation, no arbitration between processes — because it only has to close
 * the instant between publication and cache swap.
 */
export interface EvaluationFence {
  /**
   * Run one evaluation, or `undefined` while the fence is up.
   *
   * `wait` is for the one caller whose result is a promise to the session: it
   * waits for the holder to release the fence and then runs, instead of being
   * refused. A refusal stays the default for a poll tick (the next one catches
   * up) and for `apply` (the user can try again).
   */
  run<T>(body: () => Promise<T>, options?: { wait?: boolean }): Promise<T | undefined>;
  /**
   * Raise the fence, wait for running evaluations, and return its release.
   *
   * One holder at a time: a call made while the fence is up waits for the holder
   * before it to release. Two activation paths acquire this — a generation
   * across its file publish, and a revalidation across its read — and a flag
   * that two callers could raise was not exclusion: the first release lifted it
   * for both, so each could activate over the other's configuration.
   */
  acquire(): Promise<() => void>;
}

export function evaluationFence(): EvaluationFence {
  let fenced = false;
  let running = 0;
  const idle: Array<() => void> = [];
  const cleared: Array<() => void> = [];
  /** The tail of the acquisition queue, absent when nothing is held or waiting. */
  let holding: Promise<void> | undefined;
  return {
    async run<T>(body: () => Promise<T>, options: { wait?: boolean } = {}): Promise<T | undefined> {
      // The loop is not for a queue. One release wakes every waiter at once, so
      // the re-check is only for another holder that took the fence in the same
      // instant.
      while (fenced) {
        if (!options.wait) return undefined;
        await new Promise<void>((done) => cleared.push(done));
      }
      running += 1;
      try {
        return await body();
      } finally {
        running -= 1;
        if (running === 0) for (const done of idle.splice(0)) done();
      }
    },
    async acquire(): Promise<() => void> {
      let released = false;
      let handOver!: () => void;
      const mine = new Promise<void>((done) => (handOver = done));
      const previous = holding;
      holding = mine;
      // Queued behind a holder: not holding yet, so waiting here must not refuse
      // the evaluations that holder is still ordering. Uncontended, there is no
      // `await` before the flag goes up, so a `run` started in the same tick as
      // the acquire is still refused.
      if (previous !== undefined) await previous;
      fenced = true;
      if (running > 0) await new Promise<void>((done) => idle.push(done));
      const release = (): void => {
        if (released) return;
        released = true;
        // Ownership passes with the fence still up when someone is queued behind
        // us, so no evaluation can slip between two holders — the whole reason
        // `acquire` is exclusive. Only the last holder lowers it.
        if (holding !== mine) {
          handOver();
          return;
        }
        fenced = false;
        for (const done of cleared.splice(0)) done();
        // Forget an empty queue, so the next uncontended acquire raises the flag
        // synchronously rather than on a microtask turn.
        holding = undefined;
        handOver();
      };
      return release;
    },
  };
}

/**
 * Run one policy evaluation under the fence, reading the boot it evaluates only
 * once the fenced body has been entered.
 *
 * The indirection is the point. A `session_start` can await a boot that a
 * generation then supersedes: had it captured that boot's dispatcher before the
 * wait, it would evaluate the old policy *after* the generation had evaluated
 * the new one. Reading the boot inside the body puts the read in the same step
 * as the fence check, so a body that starts at all starts against the policy the
 * generation left, and one that would have started stale is refused instead —
 * or, with `wait`, released once the generation is done and then started
 * against the policy it left.
 */
export function fencedEvaluation<T, R>(
  fence: EvaluationFence,
  current: () => Promise<T> | undefined,
  evaluate: (value: T) => Promise<R>,
  options?: { wait?: boolean },
): Promise<R | undefined> {
  return fence.run(async () => {
    const pending = current();
    if (pending === undefined) return undefined;
    return evaluate(await pending);
  }, options);
}

/**
 * One configuration's live handles: what it loaded, the dispatcher that
 * evaluates it, the model occurrences it could not use, and the token that says
 * whether it is still the configuration speaking for the session.
 *
 * `bootFrom` builds one; `bootOnce` and every activation swap the whole thing at
 * once, so the active config and the active owner cannot disagree.
 */
interface Runtime {
  readonly loaded: LoadedConfig;
  readonly dispatcher: Dispatcher;
  readonly misses: ModelMiss[];
  /** Identity only: never printed, never compared for anything but "is this still the active one". */
  readonly owner: symbol;
}

/**
 * The configuration in force, and the files as they looked just before the read
 * that produced it.
 *
 * One value rather than two caches, because the stamp is only meaningful beside
 * the config it was taken for: a stamp from one load next to the config of
 * another would answer "has this file changed since we read it?" with a lie.
 *
 * `stamp` is absent when this process did not read the configuration at all — an
 * activation of a file a generator wrote. There is no stamp to be honest about
 * there, so the next pass re-reads and settles instead of trusting one taken
 * across the generator's own run.
 */
interface ActiveConfig {
  readonly loaded: LoadedConfig;
  readonly stamp: ConfigStamp | undefined;
}

/** What `activate` needs, named rather than positional: two of its four values are configurations. */
interface Activation {
  /** The configuration to make active. */
  readonly next: ActiveConfig;
  /** The runtime booted from `next`. */
  readonly runtime: Runtime;
  /** The configuration being replaced, for deciding whether the footer's drawing still applies. */
  readonly previous: DispatcherConfig | undefined;
  /** The session to draw the footer on. */
  readonly ctx: ExtensionContext;
}

export default function (pi: ExtensionAPI) {
  /**
   * The configuration is loaded once per extension load and then *revalidated*,
   * not re-read on every use: a pass stamps the two config files and adopts an
   * edit, so a route saved mid-session is what the next pass decides on. See
   * `docs/adr/0025-a-config-edit-is-adopted-by-the-next-pass.md`; `/reload`
   * remains the way to pick up a changed *extension*.
   *
   * Loading is separate from booting because the model check needs the
   * `ExtensionContext`, and the module-load timer below is the one caller with
   * none. Every caller that needs the checks and the dispatcher goes through
   * `bootOnce`; the input handler is the deliberate exception, because a skill
   * binding needs neither.
   */
  let active: Promise<ActiveConfig> | undefined;
  /** The one revalidation in flight, so two callers share a read instead of racing. */
  let revalidating: Promise<void> | undefined;

  /** The two paths every load consults, in layer order. */
  const configPaths = (): string[] => [globalConfigPath(), projectConfigPath()];

  // The stamp is taken before the read on purpose — see `config-stamp.ts`.
  const loadActive = async (): Promise<ActiveConfig> => {
    const stamp = await readConfigStamp(configPaths());
    return { loaded: await loadConfig(), stamp };
  };

  const activeOnce = (): Promise<ActiveConfig> => (active ??= loadActive());

  const loadedOnce = (): Promise<LoadedConfig> => activeOnce().then((current) => current.loaded);

  /**
   * The one Codex CLI refresh, with its own `busy` flag.
   *
   * One instance per extension load, not per invocation: the flag is what stops a
   * second keystroke from starting a second CLI against one credential, and a
   * fresh instance per invocation would arrive with a fresh flag and exclude
   * nothing.
   */
  const refreshCodex = createCodexRefresh();

  /**
   * Boot the extension against a context, once per configuration.
   *
   * Booting is where the two checks that need more than the config file run.
   * `checkModels` consults the running pi's model registry and drops candidates
   * this pi cannot spawn before any decision is made; `checkAgentFiles` reads
   * the agent dir and reports every configured agent no single file defines.
   * Their warnings both ride along with the load warnings, so `/quota-dispatch`
   * prints them whichever form was run, and the model check's `held` record is
   * what makes an unresolvable primary hold rather than be written.
   *
   * This is why a boot needs the context, and why the timer reads the cached
   * `boot` rather than starting one of its own: a boot without a registry skips
   * the model check silently, which would pin agents to models this pi cannot
   * spawn. `session_start` precedes the first tick, and an activation boots the
   * same way, so the cache is warm by then; a tick with no cached boot at all is
   * a no-op rather than a ctx-less boot.
   */
  let boot: Promise<Runtime> | undefined;

  /**
   * The context the gauge draws on. A poll tick has none of its own, so the
   * session's is held from `session_start` (or the latest command) until
   * `session_shutdown` — after which pi invalidates it. Read at publish time,
   * never captured by a pass, so a pass still running across a shutdown draws
   * nothing.
   */
  let footer: ExtensionContext | undefined;

  /**
   * The runtime allowed to publish. `report` runs outside the evaluation fence,
   * so a pass begun on a runtime a generation has since replaced can finish
   * late; its readings and config describe a policy that no longer applies, and
   * the footer is the one piece of shared state such a pass would otherwise move.
   */
  let activeOwner: symbol | undefined;

  /**
   * The newest pass that has published, and the runtime it belongs to.
   *
   * The owner token separates configurations; it does not order the passes of
   * one of them. `report` and a poll tick overlap on the same dispatcher, and the
   * one that read first is not the one that finishes first: a poll waiting on an
   * agent-file lock can publish after a forced refresh whose read failed, and
   * erase the `?` that failure earned. Every pass carries its own number, so a
   * snapshot older than the one on screen is dropped.
   */
  let published: { readonly owner: symbol; readonly seq: number } | undefined;

  /** The last display failure, held for the report until a draw succeeds. */
  let displayFault: DisplayFault | undefined;

  /**
   * The gauge's one write on a live context, and its error boundary.
   *
   * The text is a thunk because reading the theme is fallible too: pi throws
   * from a context's getters once its session has been replaced, and a clear
   * must not have to ask. Every call site is inside this handler — a pass's
   * redraw, and the explicit clears at session start, on a generation and at
   * shutdown — so a footer sink that throws is recorded where warnings go (the
   * log and the report's warning tail) instead of becoming the failure of the
   * pass or the lifecycle event that happened to draw.
   */
  const drawGauge = (ctx: ExtensionContext, text: () => string | undefined): void => {
    try {
      // `hasUI` first: a headless context's `ui` and `theme` are never touched.
      if (!ctx.hasUI) return;
      ctx.ui.setStatus(GAUGE_STATUS_KEY, text());
      displayFault = undefined;
    } catch (err) {
      displayFault = { what: "the rail gauge", message: errorText(err) };
      console.error(displayFaultText(displayFault));
    }
  };

  /** A clear is a drawing of nothing, so it is guarded exactly like one. */
  const clearGauge = (ctx: ExtensionContext): void => drawGauge(ctx, () => undefined);

  /**
   * Clear the gauge through the context passes draw on, not through the context
   * of the command that asked for it.
   *
   * A generation outlives the command that started it, so it can finish after a
   * `session_shutdown`. Drawing the clear on that command's context would ask pi
   * for a session it has already dropped, and log a fault for a line that is
   * already gone.
   */
  const clearLiveGauge = (): void => {
    const ctx = footer;
    if (ctx !== undefined) clearGauge(ctx);
  };

  /**
   * Draw the footer's rail gauge from a pass's readings, or drop the attempt.
   *
   * Three guards, each for a way the footer could otherwise be written by
   * something that no longer speaks for the session: only the active runtime may
   * publish, only a snapshot newer than the one on screen, and only while a live
   * context exists.
   */
  const publishGauge = (owner: symbol, cfg: DispatcherConfig, pass: PassReadings): void => {
    if (owner !== activeOwner) return;
    if (published !== undefined && published.owner === owner && pass.seq < published.seq) return;
    published = { owner, seq: pass.seq };
    const ctx = footer;
    if (ctx === undefined) return;
    drawGauge(ctx, () =>
      cfg.railGauge
        ? railGauge({ readings: pass.readings, cfg, now: pass.now, style: themeStyle(ctx.ui.theme) })
        : undefined,
    );
  };

  /**
   * Build the runtime a validated configuration implies: read the agent dir,
   * run the two checks that need pi, and create the dispatcher.
   *
   * Split out of `bootOnce` because generation needs it before it publishes: a
   * configuration that cannot be booted must fail before it reaches the disk,
   * so the prepared runtime is built from the generated layer and handed back
   * for the caches to swap in once the file has moved. It writes neither the
   * config file nor an agent file.
   */
  const bootFrom = async (base: LoadedConfig, ctx: ExtensionContext): Promise<Runtime> => {
    // Each runtime draws with its own config's routes, thresholds and switch —
    // but only while its owner is the active one, so a pass that outlived a
    // generation cannot repaint the footer with a policy that no longer applies.
    const owner = Symbol("runtime");
    const directory = await readAgentDirectory(base.config.agentDir);
    // Both checks join the load warnings, so the log, the report's warning
    // tail and `describeConfig` carry them: the agent-file check first, in the
    // place its warning used to sit when `loadConfig` still made it.
    const agentFileWarnings = checkAgentFiles(base.config, directory);
    const checked = checkModels(base.config, modelLookup(ctx));
    const tokenResolver = providerTokenResolver(ctx);
    return {
      // The checked config is the effective one; `sources` still describe the
      // config that resulted, because the check only drops candidates it
      // cannot spawn.
      loaded: {
        ...base,
        config: checked.config,
        warnings: [...base.warnings, ...agentFileWarnings, ...checked.warnings],
      },
      dispatcher: createDispatcher(checked.config, {
        held: checked.held,
        droppedAlternates: checked.droppedAlternates,
        // The one place a pass's readings reach the footer. Handed after the
        // pass's decisions and writes, so the gauge observes the policy rather
        // than taking part in it.
        onReadings: (pass) => publishGauge(owner, checked.config, pass),
        // Feature-detected, and never called at boot: an expired Antigravity
        // token is the only thing that reaches it. Both the initial dispatcher
        // and one built after a generation are made here, so both get it.
        ...(tokenResolver === undefined ? {} : { resolveProviderToken: tokenResolver }),
      }),
      // The occurrences the same check warned about, for `session_start` to
      // surface. Rendered lines would have to be read back apart to be listed
      // as a warning, which is the work `checkModels` already did.
      misses: checked.misses,
      owner,
    };
  };

  const bootOnce = (ctx: ExtensionContext) => {
    if (boot === undefined) {
      const pending = loadedOnce()
        .then((base) => bootFrom(base, ctx))
        .then((runtime) => {
          // A revalidation builds its own boot and then activates that same
          // runtime, so a boot can still land after a *later* activation has
          // replaced the caches — only the boot that is still current may own the
          // footer.
          if (boot === pending) activeOwner = runtime.owner;
          return runtime;
        });
      boot = pending;
    }
    return boot;
  };

  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  // Whether a configuration has been activated. The first load's scheduling runs
  // from a callback registered before any command could run, so this only matters
  // if an activation somehow settles first — and then the activated cadence must
  // not be overwritten by the older one.
  let activated = false;
  // One generation at a time. Overlap is refused rather than queued: two runs
  // would both read the file, run a script and race to publish, and the second
  // would either lose its work to the compare-and-swap or clobber a change the
  // first had just made.
  let generating = false;

  // ------------------------------------------------------------- evaluation fence
  //
  // An evaluation reads the current config and writes agent files. An activation
  // changes the config and then that caller evaluates once. Without a fence an
  // evaluation that started on the *old* config could finish its writes after the
  // new one, leaving an agent on a model the new policy would not pick. The fence
  // is deliberately tiny: new evaluations are refused while a configuration is
  // being published or swapped in, and already-running ones are drained first. It
  // is not a scheduler and does not arbitrate across processes.
  const fence = evaluationFence();
  const acquireFence = () => fence.acquire();

  /**
   * (Re)schedule the periodic evaluation for `cfg`.
   *
   * The one place a cadence is chosen, so an activation whose config changed
   * `pollMs` reschedules here rather than leaving the old interval running. A
   * stopped extension or an empty table gets no timer.
   *
   * The tick revalidates first, so a config edited with no command run is adopted
   * within this cadence rather than at the next `/reload`. The evaluation half is
   * refused by the fence while a generation publishes or a revalidation activates,
   * and dropped — the next tick catches up. A tick that arrives while one is
   * already waiting for an adoption is dropped too, so a slow wait cannot end in a
   * burst of stale ticks from an interval that has since been replaced.
   */
  function scheduleTimer(cfg: DispatcherConfig): void {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    if (stopped || managesNothing(cfg)) return;
    timer = setInterval(() => {
      // One tick at a time. A tick that arrives while one is waiting for a
      // revalidation (which can wait on the fence, and behind another process's
      // agent-file lock) is dropped rather than piling a second evaluation onto
      // the same adoption — otherwise a long wait ends in a burst of stale ticks
      // contending for the same writes, from an interval an activation has
      // already replaced.
      if (stopped || revalidating !== undefined) return;
      void (async () => {
        // The footer's context is the session's own; a tick has none of its own.
        // Read here rather than captured, so a tick after `session_shutdown` finds
        // none and adopts nothing.
        //
        // Caught separately: a revalidation that throws — an unreadable config
        // directory, a footer sink that refuses — must not cost this tick the
        // evaluation of the configuration still in force. The stamp still differs,
        // so the next tick tries the adoption again.
        try {
          await revalidate(footer);
        } catch (err) {
          console.error(`quota-dispatcher: a config edit could not be adopted (${errorText(err)})`);
        }
        // Shutdown may have happened during that wait. PI invalidates the context
        // of a replaced session, and a tick that started after it would be work
        // for a session that no longer exists.
        if (stopped) return;
        await fencedEvaluation(fence, () => boot, ({ dispatcher }) => dispatcher.evaluate());
      })().catch(() => {});
    }, cfg.pollMs);
    timer.unref?.();
  }

  /**
   * Make a configuration the active one: exchange the cached handles together,
   * redraw the footer for the new policy, and re-time the poll.
   *
   * It evaluates nothing. What a new policy should now *do* belongs to whoever
   * asked for it: a generation writes because that is what `generate` is for, a
   * poll tick evaluates right after, `apply` forces a pass, and a report must not
   * write at all. Evaluating here made every one of them write, and made the
   * read-only forms write — so `/quota-dispatch` after an edit rewrote the agent
   * files before showing what it would do.
   *
   * The caller holds the fence. Both entry points need the exchange to be atomic
   * against a running pass, and each takes the fence at a different point in its
   * own work — a generation across its file publish, a revalidation around the
   * read that detected the edit — so taking it here would either queue behind
   * itself or move that publish into a window it must not be in.
   *
   * `previous` is the configuration being replaced, and it is only read to decide
   * whether the drawing on screen still describes the policy: no part of it is
   * carried forward.
   */
  function activate(req: Activation): void {
    const { next, runtime, previous, ctx } = req;
    // The two handles exchange together, so the active configuration cannot
    // disagree with itself. The file was published (or read) a moment earlier, so
    // a reader in that instant can still see the new file beside the old cached
    // config — harmless, because the fence's job is to order evaluations, not
    // readers. The caller keeps it held until its own pass has started, so no
    // poll tick can evaluate the superseded policy in between.
    active = Promise.resolve(next);
    boot = Promise.resolve(runtime);
    // Activated before that pass, so that pass — and only it — is what draws the
    // footer from here on.
    activeOwner = runtime.owner;
    activated = true;

    const { config } = next.loaded;
    // The gauge is a drawing of what the configuration in force reads, so it goes
    // when the new configuration cannot or may not draw the same shape: the gauge
    // off, a table that evaluates nothing, or routes that name a different set of
    // rails. Leaving that last one is the case a non-evaluating activation would
    // otherwise leave on screen — a rail no route names any more, drawn from a
    // reading nobody is going to refresh.
    if (!config.railGauge || managesNothing(config) || railsDrawn(previous) !== railsDrawn(config)) {
      clearLiveGauge();
    }
    scheduleTimer(config);
    // The footer is a statement about the install, and an activation can change
    // it: the table may now be configured, or a model this pi does not know may
    // have appeared. "resume" sets the line without a fresh notify — a generation
    // reports in its own words, and a background adoption must not interrupt.
    //
    // Wrapped, because this is display: the configuration is already in force, and
    // a footer sink that refuses — a context pi has replaced, a themed getter that
    // throws — must not make the caller believe the adoption failed and skip the
    // pass that would use it.
    try {
      if (managesNothing(config)) setFooterStatus(ctx, STATUS_TEXT);
      else announceUnknownModels(runtime.misses, next.loaded, ctx, "resume");
    } catch (err) {
      displayFault = { what: "the footer", message: errorText(err) };
      console.error(displayFaultText(displayFault));
    }
  }

  /**
   * The rails a configuration's routes name, as one comparable key.
   *
   * Only used to decide whether a drawing on screen still describes the policy in
   * force, so the order and the separator are the gauge's own: two configurations
   * that draw the same rails must compare equal.
   */
  function railsDrawn(cfg: DispatcherConfig | undefined): string {
    return cfg === undefined ? "" : gaugedRails(cfg).join(",");
  }

  /**
   * Adopt a config file that changed since the active configuration was read, and
   * do nothing at all when none did.
   *
   * One `stat` of each file is the whole cost of "no change", which is what makes
   * this affordable before every pass. A change is then loaded, booted and
   * activated exactly as a generation's is, and the pass that follows decides on
   * the edited table. See
   * `docs/adr/0025-a-config-edit-is-adopted-by-the-next-pass.md`.
   *
   * `ctx` is the session to boot and draw on. A poll tick has none of its own and
   * passes the footer's; a tick before any session started has nothing to adopt
   * for, and is skipped rather than booted without the model check.
   */
  async function revalidate(ctx: ExtensionContext | undefined): Promise<void> {
    if (ctx === undefined || stopped) return;
    // Serialized, not shared. A caller that joins an in-flight *check* inherits a
    // sample taken before it arrived — and a save in that window would be invisible
    // to it even though its pass started after the save. So each caller waits for
    // the one before it to finish and then asks the disk itself; the second answer
    // is usually "nothing moved", which costs two `stat`s and no boot.
    const previous = revalidating;
    const mine = (async () => {
      if (previous !== undefined) await previous.catch(() => {});
      if (stopped) return;
      await adoptChangedConfig(ctx);
    })();
    revalidating = mine;
    try {
      await mine;
    } finally {
      if (revalidating === mine) revalidating = undefined;
    }
  }

  async function adoptChangedConfig(ctx: ExtensionContext): Promise<void> {
    const current = await activeOnce();
    // A configuration with no stamp is one this process did not read: a generation
    // activated the file it wrote, so the next pass reads the pair once and settles
    // rather than trusting a stamp taken across the generator's own run. That single
    // re-read is what closes the window in which an edit to the *other* layer lands
    // after generation read it but before it published.
    if (current.stamp !== undefined) {
      const moved = changedConfigPaths(current.stamp, await readConfigStamp(configPaths()));
      // The check costs a `stat` per file and comes before the fence, because
      // taking the fence to *ask* would park every command behind a pass already
      // in flight — a pass that may itself be waiting minutes on another process's
      // agent-file lock — for a question one `stat` answers.
      if (!moved.length) return;
    }

    const release = await fence.acquire();
    try {
      // Shutdown may have happened while this waited. Swapping the handles and
      // drawing on the context of a session pi has replaced would be work for a
      // configuration nothing is going to evaluate.
      if (stopped) return;

      // Asked again inside the fence: a generation may have published this same
      // edit while this pass waited, and re-reading both sides is what makes the
      // answer "what is active now" rather than "what was active then".
      const held = await activeOnce();
      let moved: string[] = [];
      if (held.stamp !== undefined) {
        moved = changedConfigPaths(held.stamp, await readConfigStamp(configPaths()));
        if (!moved.length) return;
      }

      const next = await loadActive();
      // The read above is the last await before the swap, and shutdown can land
      // during it: installing a configuration no session will evaluate is work
      // against a context pi has already replaced.
      if (stopped) return;

      activate({ next, runtime: await bootFrom(next.loaded, ctx), previous: held.loaded.config, ctx });
      if (moved.length) {
        // One line, because a policy that changed under a running session is the
        // kind of state a reader of the log has to be able to account for. It names
        // the files that moved: "why did nothing happen?" and "what changed?" are
        // the two questions this answers without a `/quota-dispatch` in hand. A
        // settling read after a generation logs nothing — it is bookkeeping, not an
        // edit someone made.
        console.error(`quota-dispatcher: configuration re-read (${moved.join(", ")})`);
      }
    } finally {
      release();
    }
  }

  /**
   * Run the explicit generation form for one scope.
   *
   * The subprocess, the strict check and the atomic publication all live in
   * `generateConfig`; what happens here is the part that only the extension can
   * do — gather the readings the command is fed, prepare a runtime, activate it,
   * choose the cadence and evaluate the new policy once. A failure is reported and
   * changes nothing: no cache, no cadence, no footer.
   *
   * The readings come from the runtime of the configuration in force, so an edit
   * is adopted before the run rather than fed to the generator from paths the user
   * has already replaced. That boot is the same cached one a session start or a
   * report uses, it writes nothing, and it happens lazily inside the `input`
   * callback: a file that declares no generator, or declares one badly, still
   * costs neither a boot nor a quota request.
   */
  async function runGenerate(scope: "global" | "project", ctx: ExtensionContext): Promise<void> {
    if (generating) {
      ctx.ui.notify("quota-dispatcher: a configuration generation is already running.", "warning");
      return;
    }
    generating = true;
    try {
      // An edited config is adopted first: the generator's input is the active
      // dispatcher's own readings, and those come from the credential paths in
      // force — including one the user just changed.
      await revalidate(ctx);
      // The initial load is awaited before committing anything, so the generator
      // input is gathered from a configuration that has settled rather than from
      // one that is still being read.
      await loadedOnce();
      // The configuration this run replaces, used to decide whether the drawing on
      // screen still describes the policy.
      const previousConfig = (await activeOnce()).loaded.config;
      const path = scope === "global" ? globalConfigPath() : projectConfigPath();
      const result = await generateConfig({
        source: scope,
        path,
        // The active configuration's own readings, not the generated one's: a
        // generator is told what this install knows as it is being asked, and it
        // is about to change what that is.
        input: async () => {
          const booted = await bootOnce(ctx);
          return generatorInput(await booted.dispatcher.knownReadings());
        },
        prepare: (loaded) => bootFrom(loaded, ctx),
        acquireFence,
      });
      if (result.kind === "failed") {
        ctx.ui.notify(result.lines.join("\n"), "warning");
        return;
      }

      // Published. The fence — taken before the file lock — stays held through
      // the activation and the pass that follows it, so no poll tick can evaluate
      // the new policy in between, and it is released once that work is done, or
      // once it fails.
      //
      // No stamp: this activation's configuration was not read off the pair of
      // files by this process. The generated layer came from the command's stdout
      // and the other layer was read before the fence wait, so a stamp taken here
      // would record anything that changed during the run as already adopted. The
      // next pass reads both files once and settles.
      const next: ActiveConfig = { loaded: result.loaded, stamp: undefined };
      try {
        // Checked before the swap, not after it: a shutdown during the run leaves a
        // published file for the next session to adopt, and activating it here
        // would only make a dead context the thing that has to draw it.
        if (stopped) return;

        activate({ next, runtime: result.prepared, previous: previousConfig, ctx });

        const lines: string[] = [`[generated] ${result.path}`];
        let note: string | undefined = result.cleanupNote;
        try {
          // The same evaluation `session_start` runs: skipped when the new table
          // manages nothing (an empty table has no files to decide, and asking
          // two vendors for quota to decide about none is a request the user
          // never asked for), and unforced so it reads through the shared store
          // rather than forcing a fetch — another process, or this one's
          // predecessor before the activation, may already have answered the rail.
          const rows = managesNothing(result.prepared.loaded.config)
            ? []
            : await result.prepared.dispatcher.evaluate();
          lines.push(...rows.flatMap((r) => describeDecisionLines(r.decision, r.outcome)));
        } catch (err) {
          // A failed pass publishes nothing, so the superseded drawing is still
          // there with nothing coming to replace it: retract it. Unless the new
          // runtime has already published — an unfenced `report` under the new
          // owner can draw a line this layer does describe.
          if (published?.owner !== result.prepared.owner) clearLiveGauge();
          // The file moved and the caches swapped; a failure here cannot undo
          // that, so it is reported as a note rather than as an unchanged state.
          note = `the configuration was activated, but evaluating it once failed (${errorText(err)})`;
        }
        lines.push(
          "",
          describeConfigLayers(result.prepared.loaded),
          ...describeConfigWarnings(result.prepared.loaded),
        );
        if (note !== undefined) lines.push(`  note: ${note}`);
        ctx.ui.notify(lines.join("\n"), "info");
      } finally {
        result.release();
      }
    } finally {
      generating = false;
    }
  }

  pi.registerCommand("quota-dispatch", {
    // The forms are named here because this is the only place pi shows them:
    // a user who never opens the README would not otherwise learn that the
    // provenance form exists.
    description:
      "Show subscription headroom and each agent's model; forms: refresh, refresh-codex, config, urls, apply, generate",
    handler: async (args, ctx) => {
      const invocation = parseInvocation(args ?? "");

      // Answered before the boot, so a typo costs no config read, no model check
      // and no quota request — and cannot reach a write.
      if (invocation.form === "unknown") {
        ctx.ui.notify(unknownFormNotice(invocation.arg).join("\n"), "warning");
        return;
      }

      // Answered from the code's own table, before any boot: an allow-list is a
      // question about what this software can request, not about this install's
      // routes, so it costs no config read and no quota request.
      if (invocation.form === "urls") {
        ctx.ui.notify(describeOutboundRequests().join("\n"), "info");
        return;
      }

      // The Codex CLI refresh is answered from the active configuration and
      // nothing else: it reads no quota and never touches the gauge. It is a
      // subprocess and a re-read of one file, so it is answered before the boot,
      // the way `urls` is answered before it — but an edit is adopted first, so
      // the run targets the credential path the file now names rather than the one
      // this session booted with.
      if (invocation.form === "refresh-codex") {
        await revalidate(ctx);
        const { config } = await loadedOnce();
        const result = await refreshCodex(
          { credsPath: config.codexCredsPath, piAuthPath: config.piAuthPath, host: processCodexHost() },
          // The one notice before the wait, so the silence that follows is
          // explained rather than suspicious.
          { onLaunch: () => ctx.ui.notify(CODEX_REFRESH_LAUNCH_NOTICE, "info") },
        );
        const { level, lines: outcome } = describeCodexRefresh(result);
        ctx.ui.notify(outcome.join("\n"), level);
        return;
      }

      // The context the gauge draws on for every form below. Set after the forms
      // that answer themselves: a typo and an allow-list read no config at all, so
      // nothing is set up for a form that never draws.
      footer = ctx;

      // Generation runs the declared command and replaces one file, so it is
      // answered before the ordinary boot: it prepares its *own* runtime from the
      // generated layer, and the current runtime is booted separately inside the
      // run, only for the readings its command is fed.
      if (invocation.form === "generate") {
        await runGenerate(invocation.scope, ctx);
        return;
      }

      // An edited config is adopted before the form decides anything, so `apply`
      // after a save acts on what was saved rather than on what the session booted
      // with — the form is a no-op when no file moved.
      await revalidate(ctx);
      const { loaded, dispatcher } = await bootOnce(ctx);

      // Only `apply` and `generate` write, and only `config` skips the quota
      // read: it is about the files on this machine, so it answers without
      // costing a request.
      let lines: string[];
      if (invocation.form === "apply") {
        const rows = await fencedEvaluation(
          fence,
          () => bootOnce(ctx),
          ({ dispatcher }) => dispatcher.evaluate({ force: true }),
        );
        if (rows === undefined) {
          ctx.ui.notify("quota-dispatcher: a configuration generation is finishing; try again.", "warning");
          return;
        }
        lines = [
          "[applied]",
          ...rows.flatMap((r) => describeDecisionLines(r.decision, r.outcome)),
        ];
      } else if (invocation.form === "config") {
        lines = describeConfig(loaded);
      } else {
        // `refresh` is the user's one lever on the machine-wide sticky halt: the
        // halt outlives a token and a process, so without this a machine whose
        // diversion had failed once would have no way back short of editing the
        // shared file. Cleared before the report, so the forced read the report
        // makes is one that may actually ping.
        if (invocation.force) await dispatcher.clearStickyHalt();
        // The report carries the install's shape and its warnings, not where
        // each value came from: provenance is a question asked deliberately,
        // and `config` is the form that answers it. The warnings stay because a
        // config that is not doing what the user meant has to say so on the run
        // that read it, whichever form that was.
        const report = await dispatcher.report({ force: invocation.force });
        lines = [
          ...report,
          "",
          describeConfigLayers(loaded),
          ...describeConfigWarnings(loaded),
          // The report's own pass published first, so this reflects the latest
          // drawing attempt; a successful one clears the fault again.
          ...(displayFault === undefined ? [] : [`  warning: ${displayFaultText(displayFault)}`]),
        ];
      }

      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  // Awaited on purpose, so the first spawn of the session already sees current
  // frontmatter. Each quota request is bounded and retried, so the worst a
  // stalled endpoint can cost is `DEFAULT_QUOTA_READ`'s two attempts; an expired
  // Claude credential that triggers a refresh ping adds that run's own bound and
  // the credential re-read which follows it, once per expiry episode — see the
  // README caveats.
  //
  // An unconfigured install evaluates nothing: with no agents there is nothing
  // to write, and asking two vendors for quota to then decide about no files is
  // a request the user never asked for. It says so instead.
  //
  // The whole body — the gate, the announcements and the evaluation — runs on
  // one boot read *inside* the fence. Reading it here, before the fence, would
  // let a generation commit while this boot was pending and leave the gate and
  // the footer describing a superseded table; the generation has its own
  // announcement, so the cost is a stale footer plus a quota request the new
  // empty table did not ask for. Waiting (rather than being refused) is also
  // what keeps this handler's promise: unlike a poll tick, the session's first
  // spawn is held on this evaluation.
  pi.on("session_start", async (event, ctx) => {
    footer = ctx;
    // An edit adopted before the session's own read, so the boot this handler
    // evaluates is built from the file that is there now. A fresh extension load
    // makes this two `stat`s and no adoption.
    await revalidate(ctx);
    // The wait above can outlast this session: pi replaces the extension instance
    // on the next session, and evaluating on the old one would be work nothing is
    // waiting for.
    if (stopped) return;
    await fencedEvaluation(
      fence,
      () => bootOnce(ctx),
      async ({ loaded, misses, dispatcher }) => {
        if (managesNothing(loaded.config)) {
          // Nothing is routed, so no capped rail is named and the gauge is empty.
          await announceUnconfigured(loaded, ctx, event.reason);
          clearGauge(ctx);
          return;
        }

        // Before the evaluation, so the warning is on screen while the quota
        // reads that follow it are still in flight. It also replaces the footer
        // line an unconfigured install left: the footer states the install, so the
        // state has to change here or nowhere.
        //
        // A config file that could not be used is reported here too, not only
        // when it leaves the table empty: the layer it lost is not the whole
        // config, so the other symptom is a route that is quietly not the one
        // the reader wrote — the same invisible-from-the-outside state ADR 0009
        // raised for a model this pi cannot spawn.
        announceUnusableConfig(loaded, ctx, event.reason);
        announceUnknownModels(misses, loaded, ctx, event.reason);
        await dispatcher.evaluate().catch(() => {});
      },
      { wait: true },
    );
  });

  // Periodic re-evaluation so workflow and mention spawns, which bypass the
  // Agent tool, still see current frontmatter. Starts only once the config has
  // been read, because the cadence is one of the things it configures, and only
  // when there is something to evaluate.
  //
  // This reads the config directly and does not boot: a boot needs a context to
  // run the model check, and this is the one caller without one. Each tick
  // therefore reuses the cached boot a session has already built, and does
  // nothing at all if no session has started yet. Starting a boot here would
  // skip the check silently, which is the failure this whole change is about.
  //
  // A cadence an activation has already chosen is not overwritten by this first
  // callback, which was registered before any command could run.
  void activeOnce().then((current) => {
    if (activated) return;
    scheduleTimer(current.loaded.config);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    stopped = true;
    if (timer) clearInterval(timer);
    // Dropped before any fallible UI call: pi throws from a context's getters
    // once the session it belongs to has been replaced, so a pass still in
    // flight must find no context to draw on whatever the sinks below do.
    footer = undefined;
    try {
      setFooterStatus(ctx, undefined);
    } finally {
      // In a `finally`, so a warning sink that throws still clears the gauge.
      clearGauge(ctx);
    }
  });

  // An explicit `/skill:<name>` applies its binding before pi expands the skill:
  // input handlers run first and are awaited. The path touches the config and the
  // agent dir — no quota request, no credential, no write — and returns nothing,
  // so the text reaches pi exactly as typed and the skill runs whatever happened
  // here. See docs/adr/0014-skill-bindings-read-the-agent-file.md.
  //
  // `loadedOnce` rather than `bootOnce`: a binding needs no dispatcher, so it does
  // not build one. An edit is adopted first, though, because a binding is one of
  // the values an edit changes and the next `/skill:` is exactly when the user
  // expects the new one to apply — a no-change check is two `stat`s, and only a
  // real edit pays for the boot it takes to honour it.
  pi.on("input", async (event, ctx) => {
    // Answered before the config is read, so ordinary input costs nothing.
    if (explicitSkill(event.text) === undefined) return;
    await revalidate(ctx);
    const { config } = await loadedOnce();
    await applySkillBinding(
      {
        config,
        readSelection: agentSelectionReader(config.agentDir),
        selection: {
          // `ctx.model` is a live getter over the session's current model, so
          // reading it before the switch gives the pre-switch model, and reading
          // it after a fault says whether the session moved.
          getModel: () => ctx.model,
          // Feature-detected like `modelLookup`: a context whose registry lacks
          // `find` is no registry, so the binding warns "does not know model"
          // rather than throwing into the catch-all.
          findModel: (provider, modelId) =>
            typeof ctx.modelRegistry?.find === "function"
              ? ctx.modelRegistry.find(provider, modelId)
              : undefined,
          setModel: (model) => pi.setModel(model),
          getThinkingLevel: () => pi.getThinkingLevel(),
          setThinkingLevel: (level) => pi.setThinkingLevel(level),
        },
        // A binding's notice is a UI affordance like every other one here; a
        // headless context has nowhere to show it and no one watching.
        notify: (message, type) => {
          if (ctx.hasUI) ctx.ui.notify(message, type);
        },
      },
      event.text,
    );
  });
}
