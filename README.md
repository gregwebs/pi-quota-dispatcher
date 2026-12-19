# pi-quota-dispatcher

Keeps your [pi](https://pi.dev) agent config in sync with your subscription
headroom, so you stop hand-editing `~/.pi/agent/agents/*.md` every time a quota
starts to run low.

You already know the loop this replaces: check the quotas, notice one plan is
getting tight, edit the agent frontmatter, get back to work. This does the same
thing on a timer.

```
$ /quota-dispatch
claude: 5h 0%, 7d 27%
codex: 5h 0%, 7d 64%
antigravity-gemini: gemini-weekly 12%, gemini-5h 42%
antigravity-3p: 3p-weekly 2%, 3p-5h 3%
deepseek: ok — metered

planner -> claude-bridge/claude-opus-5-5 (thinking: high)  [unchanged]  (claude ok (session 0%, weekly 27%))
reviewer -> openai-codex/gpt-6-astra      [unchanged]  (codex ok (session 0%, weekly 64%))

config: built-in < global ~/.pi/agent/quota-dispatch.json (present) < project .pi/quota-dispatch.json (absent)
```

One line per rail, always in the same order, and the two Antigravity pools are
two rails of their own: they are capped separately, so the account can be out of
the Gemini pool while the Claude-and-GPT pool is untouched. A rail this machine
cannot read says `unavailable` and why, which is what an install without an
Antigravity account gets for those two lines.

The last line says which config layers were read. Where each *value* came from is
one command further, because it is a question you ask deliberately rather than
one you want on every run:

```
$ /quota-dispatch config
config: built-in < global ~/.pi/agent/quota-dispatch.json (present) < project .pi/quota-dispatch.json (absent)
  sessionSwitchAt = 75  [built-in]
  weeklySwitchAt = 80  [global]
  models.openai-codex/gpt-6-sol.rail = codex  [global]
  models.openai-codex/gpt-6-sol.thinking = low  [global]
  agents.planner.primary.model = claude-bridge/claude-opus-5-5  [global]
  agents.planner.primary.rail = claude  [global]
  agents.planner.primary.thinking = high  [global]
  agents.planner.alternates[0].model = openai-codex/gpt-6-sol  [global]
  ...
```

## Why

If you pay a flat monthly fee per provider, tokens are not the scarce resource —
**quota is**. The thing that costs you is hitting a wall halfway through a review,
or leaving one plan half-idle while the other saturates.

That is a routing problem, not a compression problem. It is also the kind of
routing decision that is easy to make deliberately and tedious to make
repeatedly, which is exactly what automation is for.

## Requires `@tintinweb/pi-subagents`

The files this extension edits are not a pi core concept. The agent dir holding
`<agent-dir>/agents/*.md`, the `name:`/`model:`/`thinking:` frontmatter read from
them, and the rule for which name an agent is spawned under all come from
[`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents) — the
plugin that reads those files on every spawn, and the one this extension writes
them for.

Install it alongside this extension:

```bash
pi install npm:@tintinweb/pi-subagents
```

Without it there are no agent files and nothing to route. The formats the
dispatcher depends on are that plugin's, not pi's, so a different subagents
implementation could read and name its agents differently; see
ADR [0012](docs/adr/0012-an-agent-is-named-as-pi-spawns-it.md).

## Install

```bash
pi install git:github.com/gregwebs/pi-quota-dispatcher
```

Or try it without installing:

```bash
pi -e git:github.com/gregwebs/pi-quota-dispatcher
```

Then `/reload`, and run `/quota-dispatch` to confirm it registered.

## First run: it says what it needs

Nothing is managed until you name it, so a fresh install fetches no quota and
writes no file. What it does instead is say so. On `startup`, `new` and
`reload` — not on `resume` or `fork`, which pick up work already in progress —
it raises a warning naming the config file to edit, listing the agent files it
found, and carrying a snippet you can paste:

```
quota-dispatcher: no agents are configured, so nothing is managed yet.
Name them in ~/.pi/agent/quota-dispatch.json to start routing.
For example:

{
  "models": {
    "claude-bridge/claude-opus-5-5": {
      "rail": "claude"
    }
  },
  "agents": {
    "planner": {
      "primary": {
        "model": "claude-bridge/claude-opus-5-5"
      }
    }
  }
}

Agent files found in ~/.pi/agent/agents:
  planner.md — model: claude-bridge/claude-opus-5-5
  writer.md — model: (none)

Then run /quota-dispatch: the next pass picks up the edit and shows what it would do.
```

The snippet is built from the model each agent file **already** declares. A
model already registered in `models` keeps that entry's `rail`; an unregistered
model falls back to its recognised prefix, and one with neither is listed but
left out rather than guessed at. The snippet is inert until you paste it.

One session-status decision holds a footer line on every reason, including
`resume` and `fork`, while the notice appropriate to the facts appears only on
`startup`, `new` and `reload`. An agent that never moves is the more expensive
surprise, so an unknown model wins when a session also has a skipped config file.
An empty table always shows `quota-dispatcher: no agents configured`, even when
a file was unusable; its notice still explains that the file was skipped. When
another layer manages agents, an unusable file carries its own footer. The empty
table footer clears as soon as a route exists. The rail gauge is empty at the
same time — no route names a rail, so there is nothing to show. In modes with no
footer there is nothing to render, so neither the ask nor the status is shown.

`/quota-dispatch` still works while unconfigured: it prints one line per rail,
which is the diagnostic you want when the quotas are what you came for. Its
**configured** report prints only the rails some route names — the same
narrowing as the [rail gauge](#the-rail-gauge) — so a pool you have stopped
routing to stops appearing, without a config key of its own. See
[ADR 0027](docs/adr/0027-the-report-names-the-rails-that-are-routed.md). The read
is not narrowed: every rail is still read, because the generator is fed all of
them (see [what the generator reads](#what-the-generator-reads-on-stdin)). It is
also where **unmanaged** files are reported — any agent file whose agent no
route names is listed by the plain and `refresh` forms. The startup ask mentions
them only while the table is empty; a configured install does not narrate the
files it deliberately does not manage.

Config is read once per extension load and revalidated before every pass, so a
new route is picked up by the next `/quota-dispatch` or the next poll — and that
is what stops the ask. See [A config edit takes effect without a
reload](#a-config-edit-takes-effect-without-a-reload).

### When the file is there but unusable

An install whose config file cannot be used is a different state, and saying
"name your agents" to it is telling its owner to do what they already did. So it
gets its own notice — on the same three reasons an unconfigured install is asked
on — leading with the fault and ending with the fix:

```
quota-dispatcher: a config file could not be used.
~/.pi/agent/quota-dispatch.json: not valid JSON (line 3, column 1: Expected double-quoted property name) — the file is skipped whole, so the layers below it still apply
Fix the file; the next pass picks up the edit. /quota-dispatch shows what it would do.
```

The line under the headline is the same sentence the log and `/quota-dispatch`
print. A file that is not a JSON object, and one that cannot be read at all, are
the same state and get the same treatment.

The notice fires whether or not the layers below the skipped one still manage
agents: a route that quietly is not the one you wrote looks the same from the
outside as a route you pinned, which is why a model this pi cannot spawn is
surfaced the same way (see [below](#a-model-this-pi-does-not-know)). The shared
[session-status decision](#first-run-it-says-what-it-needs) holds this state on
every reason when another layer still manages agents; `/quota-dispatch` still
names the skipped file in its warning tail whether or not a notification was seen.

Where the parser reported a place, the line names the line and column of it. The
parser reports one for a structural failure — a trailing comma before a `}`, a
missing comma — and reports only the character it could not read when the file
is malformed in a way it struggles to place (a trailing comma before a `]`, a
byte-order mark). Both are spelled out rather than guessed at, so a character
the reader cannot see arrives as an escape (`Unexpected token '\uFEFF'`), and
when the parser names no place at all — `Unexpected end of JSON input`, which is
what an empty file gives — none is invented.
[0011](docs/adr/0011-an-unusable-config-file-is-reported-as-such.md) has the
reasoning and the options not taken.

## A model this pi does not know

The other state that needs a person is a config that names a model the running pi
cannot spawn. Agents are not left broken by it — an unknown **primary** holds its
agent, an unknown **alternate** is dropped — but nothing moves or gets written
until someone fixes the id, so the same three reasons raise a warning-level
notification listing every occurrence and the file to edit:

```
quota-dispatcher: a configured model is unknown to this pi.
agents.reviewer.primary.model: this pi does not know model openai-codex/gpt-astra-6 — a newer pi may
agents.reviewer.alternates[0].model: this pi does not know model openai-codex/gpt-sol-6 — a newer pi may
Edit ~/.pi/agent/quota-dispatch.json, or upgrade pi; the next pass picks up the edit.
```

One message per session however many ids are wrong, one line per occurrence, and
the file named is the layer the id is actually written in — a project-layer typo
names the project file. The line under a held agent says "unknown **to this pi**"
rather than "invalid", because a newer pi may well know the id.

The [session-status decision](#first-run-it-says-what-it-needs) makes this the
footer state on every reason. A pi with no model registry cannot answer the
question at all: the check does not run, so no warning is raised and the footer
is only cleared, as on any configured install. Everything here is an addition to
the log, never a replacement for it: each miss is still written to `console.error`,
`/quota-dispatch` ends with the same lines as its warning tail, and
`/quota-dispatch config` repeats them at the end of its provenance block — which
stays the durable record. More in
[0009](docs/adr/0009-unknown-models-at-startup.md).

## The rail gauge

One footer line, kept between reports, showing how much of each budget is used on
the rails this install actually routes on:

```
claude 13,2h/91,4d │ codex 74,2h/41 │ ag-gemini 42,now/12,6d
```

Each rail is `label session/weekly`, each budget a whole percent used followed by
the time left until it resets — `45m`, `3h`, `4d`, or `now` once the vendor's
reset instant has passed — or a short glyph where there is no figure to print
(`x`, `?`, below). The rails are separated by ` │ `. The rails
are exactly the **capped** rails some effective route names — the ones the
dispatcher reads a budget for — so a route table that never names Claude never
shows Claude, and a **metered** rail is left out because it has no budget at all.
Labels are fixed and short: `claude`, `codex`, `ag-3p`, `ag-gemini`.

Rails are ordered **most-used first**: the sort key is the rail's highest budget
percentage, compared before rounding, so two rails that both print `74` still
order by what they really used. Ties keep the fixed order above, a stale rail
sorts by its last good reading, and a rail with no number at all goes last.

A rail whose week is spent — a weekly pool at 100%, the case a `x` session slot
marks — goes after even those: its 100% would otherwise put it first, when it is
the least useful thing on the line, with nothing to send there for days. A rail
with no number still comes before it, because an unread rail may yet have
headroom, so a spent rail is always the last one printed.

| What the slot shows | Meaning |
|---|---|
| `62,6d` | Whole percent used, and the time left until it resets. Every character except a tight slot is dim. |
| `62` | The vendor reported no reset for the window carrying that figure, so there is no countdown. |
| `x` | A budget the vendor has switched off: a weekly pool is at 100%, so the 5-hour limit does not apply — `ag-3p x/100,5d`. The session window the vendor still reports at 0% is not a free budget, so the figure is not shown. Only rails that carry a session budget can show it. |
| `?` in a slot | The rail has that budget and the read did not report it — a partial reading, not a free budget |
| `<74,2h>` (warning color shown as `<…>`) | **Tight**: at or above `sessionSwitchAt` (session) or `weeklySwitchAt` (weekly), so figure and countdown are drawn in the warning color |
| `74/41?` | The latest read failed, so the **last good reading** is shown, dimmed throughout with a trailing `?` and with no countdowns |
| `ag-3p ?` | Nothing has ever been read for this rail |

The countdown answers two slightly different questions, because that is what the
two cases ask. On a comfortable budget it is when the figure **drops**, which is
when the window holding the highest percentage resets — the latest of them, if
several windows hold it. On a tight budget it is when the budget **stops being
tight**, which is the latest reset among the windows that crossed the threshold.
A countdown the vendor did not report — a window with no reset instant, or one of
several such windows on a budget — is dropped rather than guessed: inventing a
duration would be a lie about the one thing the figure makes you want to know.

A stale rail is shown, never judged: the policy **holds** on a rail whose read
failed, so there is no decision to display and its numbers are dim even when they
are past a threshold. It also carries no countdown — its last good reading's
reset instant counts from a moment that has passed, so a duration computed from
it would look fresh about a figure that is not.

The gauge draws only readings the evaluation already holds. It never causes a
request of its own, so it costs nothing to keep on screen. It is redrawn after
every completed evaluation — session start, each `pollMs` tick, and the plain,
`refresh` and `apply` forms, plus `generate` — and, like every other footer line,
it appears only where there is a UI to draw on.

pi puts **every** extension's status on one physical footer line, sorted by key
and cut to the terminal width. The gauge has a footer key of its own, so the
warning lines above stay visible beside it rather than instead of it — the
warning normally comes first, though a line too narrow for both is truncated. If
the footer cannot be drawn at all, `/quota-dispatch` says so in its warning tail.

Set `railGauge` to `false` (or generate a layer that sets it) and `/quota-dispatch`:
the line is cleared and not drawn again. Like every other key it is read at load
and re-read when the file changes, which the next pass notices — so a command or
the next poll is what puts it into effect.
The glossary term is in [CONTEXT.md](CONTEXT.md).

## Commands

| Command | Effect |
|---|---|
| `/quota-dispatch` | Show rail budgets for the rails some route names and the current decision per agent, plus any agent files no route names. Read-only. |
| `/quota-dispatch refresh` | Force a re-fetch, then show. Read-only. |
| `/quota-dispatch refresh-codex` | Run the Codex CLI once so it refreshes its own `auth.json`, then say what the file holds. It does not prove the CLI saved what it redeemed, so `codex login` is the repair if a refresh does not land. See [Keeping the Codex token fresh](#keeping-the-codex-token-fresh). |
| `/quota-dispatch config` | Print where each configured value came from. Local, so it reads no quota and touches no file. |
| `/quota-dispatch urls` | List every outbound URL the extension can request, for a firewall allow-list. Local, so it reads no quota and touches no file. |
| `/quota-dispatch apply` | Write the decisions out now. |
| `/quota-dispatch generate [project]` | Run the declared generator and replace that file's configuration with its output. It is fed the current rail readings on stdin. See [Generating configuration](#generating-configuration). |

The argument is a form name and nothing else, matched whole: `/quota-dispatch
refresh apply` is not read as `apply`, and a word that names no form is answered
with the list above rather than silently showing the report. `generate` takes
the single optional word `project`; nothing else is a scope.

`refresh-codex` is one word, so `/quota-dispatch refresh codex` is not it — it is
answered with the list. What makes it worth its own form is that it is the only
form that starts the Codex CLI: that CLI is the only thing that refreshes a Codex
token, so the command runs it once and then reports what the file holds. The
extension still writes no credential — the run is the CLI's, and the file belongs
to whoever wrote it. `refresh-codex` reads no quota: it is a subprocess and one
file re-read, answered before the report's machinery is set up. It boots nothing
of its own — the only boot on that path is the one a pending config edit needs to
be adopted, and an unchanged file costs two `stat`s and nothing else.

The two reporting forms are read-only by construction — `report()` has no way to
be asked to write, so "show me the state" cannot rewrite your agents, even when it
adopts a config edit on the way — while `config` never gets as far as a rail: it
is answered from the config files, so it works when a vendor is unreachable or you
would rather not spend a request. (The report itself reads the rails, which is what
it has to do; `config` does not.)
`urls` does not even read the config: it is answered from the endpoints table
before any boot, so it works on a machine whose firewall blocks the vendors
entirely.

`/quota-dispatch config` is also what answers "why is reviewer on gpt-6-astra?"
without opening three files. The report keeps the one line that says which layers
were read, and every warning: neither is provenance, and a config that is not
doing what you meant has to say so on the run that read it. More in
[0010](docs/adr/0010-report-and-provenance-are-separate.md).

## Configuration

Configuration lives in JSON files you own, not in the installed package — so
`pi install`/update cannot silently revert your agent routes:

| Layer | Path |
|---|---|
| built-in defaults | `defaultConfig()` in `src/config.ts` |
| **global** | `<agent dir>/quota-dispatch.json`, normally `~/.pi/agent/quota-dispatch.json` |
| **project** | `.pi/quota-dispatch.json` (the project Pi config directory) |

The agent dir comes from `getAgentDir()`, so `PI_CODING_AGENT_DIR` and a
rebranded distribution's config directory are honoured; the project path is
built from pi's `CONFIG_DIR_NAME` rather than a hardcoded `.pi`.

**Nothing is managed until you name it.** `agents` ships `{}` and an agent the
file does not name is never touched — not routed, not rewritten, and read only
for its `model:` when a report lists it as unmanaged. That is deliberate: this
extension writes to agent files, so a shipped table of names would edit files
you never mentioned and move work onto rails you never chose.
A fresh install says so and offers a snippet built from the files it found — see
[First run](#first-run-it-says-what-it-needs). Copy this into
`~/.pi/agent/quota-dispatch.json` and adjust the names and models to your own:

```json
{
  "models": {
    "claude-bridge/claude-opus-5-5": { "rail": "claude" },
    "openai-codex/gpt-6-sol": { "rail": "codex", "thinking": "low" }
  },
  "agents": {
    "planner": {
      "thinking": "high",
      "primary": { "model": "claude-bridge/claude-opus-5-5" },
      "alternates": [{ "model": "openai-codex/gpt-6-sol" }]
    }
  }
}
```

Each agent is keyed by its **name** — the name pi spawns it under: the file's
`name:` when it declares one, otherwise the filename stem (`Plan.md` → `Plan`;
`plan-work.md` declaring `name: Architect` → `Architect`). A route writes the
file that defines its agent, wherever that file sits in the agent dir. Each route
gives a `primary` and an `alternates` list. A candidate names a
`model`; the `rail` it draws on is registered once for that model under
`models`, so a route never repeats the account. A candidate may still state its
own `rail` (which outranks the registration) and a `thinking` level, and a route
or a model may state a thinking default — see [Model rails](#model-rails) and
[Thinking levels](#thinking-levels).

An agent name outside letters, digits, `_` and `-` is quoted wherever a
configured value is named — `agents["v1.2"].primary.model`,
`agents["v1.2"] = disabled [project]` — so that a dotted key always names
exactly one agent.

**Precedence: built-in < global < project**, deep-merged per agent. A file only
has to state what it changes:

```json
{
  "weeklySwitchAt": 80,
  "models": {
    "claude-bridge/claude-opus-5-5": { "rail": "claude" }
  },
  "agents": {
    "reviewer": {
      "primary": { "model": "claude-bridge/claude-opus-5-5" }
    }
  }
}
```

That global file moves `weeklySwitchAt` and `reviewer`'s primary, registers the
model's rail once, and leaves every other agent and scalar alone. Merging inside
a candidate is field-wise, so a layer that names only a `thinking` level (or
only a `rail`) keeps the rest of the candidate beneath it. A layer that names a
`model` already registered in `models` re-resolves the rail from that model's
entry, so moving to another provider needs no rail restated; a candidate may
still state its own `rail`, and the loader warns when that disagrees with the
model's prefix. The `models` table is deep-merged the same way, per model id, so
a project file can register one model's rail without restating the rest.

### Model rails

A candidate names a `model`; the rail — the independently capped quota **pool**
that model's calls draw on — is registered once per model under `models`, keyed
by the same `provider/modelId` pi uses:

```json
{
  "models": {
    "claude-bridge/claude-opus-5-5": { "rail": "claude" },
    "openai-codex/gpt-6-sol": { "rail": "codex" },
    "antigravity/gemini-4-7-flash": { "rail": "antigravity-gemini" },
    "antigravity/claude-opus-5-5": { "rail": "antigravity-3p" }
  },
  "agents": {
    "planner": {
      "primary": { "model": "claude-bridge/claude-opus-5-5" },
      "alternates": [{ "model": "openai-codex/gpt-6-sol" }]
    }
  }
}
```

A rail is not an account: Google Antigravity gives one account two independently
capped pools, so the two `antigravity-*` rails above are one login and two
quotas. Which of them a model draws on is stated like any other rail — see
[0019](docs/adr/0019-antigravity-pool-rails.md). The retired Argon pool's models
keep the general `gemini-` prefix and draw on `antigravity-gemini`; a config that
still says `"rail": "antigravity-argon"` is an unknown rail, which the loader
warns about and ignores — see
[0026](docs/adr/0026-the-argon-pool-is-retired.md).

Registering it once keeps a route from restating the rail on every candidate
that names the model. A candidate may still state its own `rail`, which outranks
the registered one, and a layer that moves a candidate to another model
re-resolves the rail from that model's entry rather than gluing the old one to
the new model. If the new model registers none, the move is rejected — the old
rail is not carried along and the loader warns to register one — while a rail
the candidate states itself is kept, field-wise. An invalid `rail` is warned
about and ignored; it does not block a model change beside it, which still
re-resolves. Either way a candidate whose model has no registered rail and which
states none of its own is rejected: there is no pool to route to, so the
loader warns instead of guessing. The
model's prefix is **not** used as a fallback — the prefix (`claude-bridge/`,
`anthropic/`, `openai-codex/`, `deepseek/`, `antigravity/gemini-*`,
`antigravity/claude-*`, `antigravity/gpt-*`) is only
checked against the registered rail, and a disagreement warns, which is what
turns a mis-pointed route — including one that names the wrong Antigravity pool
— into a visible mistake rather than a silent route to the wrong quota.

`openai/` is deliberately **not** in that list. Since pi 1.5 the ChatGPT
subscription's sign-in is provider `openai`, and `openai-codex` — the prefix that
still implies `codex` — is the legacy one. The same id also serves an ordinary
API-key OpenAI account, which is a separate, token-metered balance, so an
`openai/*` model says nothing about which pool it draws on. Register its rail
under `models`: for those models that entry is the only statement of the account,
and the disagreement warning cannot speak for them. See
[0022](docs/adr/0022-openai-routes-read-the-codex-ledger.md).

### Thinking levels

A **thinking level** is the `thinking:` line pi-subagents reads from an agent
file when it spawns it (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`,
`max`). The dispatcher writes it beside the `model:` it chose, because the model
a budget can afford is often a model that should think differently. Three places
can state one, and the most specific wins:

| Place | Spelling | Meaning |
|---|---|---|
| Candidate | `agents.<name>.primary.thinking` (or `.alternates[i].thinking`) | This destination, whatever route it is on |
| Route | `agents.<name>.thinking` | The work: "planning thinks hard" |
| Model | `models.<provider/modelId>.thinking` | The model, wherever a route names it |

```json
{
  "models": {
    "openai-codex/gpt-6-sol": { "rail": "codex", "thinking": "low" },
    "claude-bridge/claude-opus-5-5": { "rail": "claude", "thinking": "high" }
  },
  "agents": {
    "planner": {
      "thinking": "xhigh",
      "primary": { "model": "claude-bridge/claude-opus-5-5" },
      "alternates": [{ "model": "openai-codex/gpt-6-sol", "thinking": "off" }]
    }
  }
}
```

Here planner thinks `xhigh` while it sits on Opus; on the codex alternate its own
`off` wins; any other agent that routes to Opus gets `high` from the model
table, and one that routes to `gpt-6-sol` thinks `low` unless its route or
candidate says otherwise. A level nothing states is **not** written: the file's
`thinking:` line is left as it is.

A level is validated for its *spelling* only. Whether a given model can do it is
not the config's business — pi clamps the level to what the model supports when
the agent is spawned, so `xhigh` on a model whose ceiling is `medium` runs at
`medium` rather than failing.

**The dispatcher makes no promise about that line beyond the pass it is making.**
It does not remember what your file said before, and it does not put anything
back. So on a route where only the alternates state a level, the level written on
the way out is still in the file on the way home: moving an agent back to a
primary that states none changes its model and leaves its `thinking:` alone. If
you want a level on the way home, state one — on the candidate, on the route, or
in the `models` table. Removing the line is yours to do as well; nothing here
does it.

### Skill bindings

A skill can borrow an agent's selection. Bind it by name to an agent route you already configure:

```json
{
  "skills": {
    "implementation-plan": "planner",
    "code-review": "reviewer"
  }
}
```

The value is the name of a route under `agents` — the same name pi spawns the agent under — not a filename and
not a model. When you type `/skill:implementation-plan …`, the dispatcher reads `planner`'s agent file *as it is
at that moment* and selects its `model:` and, when it states one, its `thinking:` for your session, before the
skill runs. Your arguments reach the skill untouched.

- **Only an explicit `/skill:<name>` triggers it.** A skill the model loads by itself, or a prompt that merely
  mentions one, changes nothing. An unbound skill changes nothing and says nothing.
- **The file is the authority.** What is selected is what a spawn of that agent would get right now — not the
  route's primary, and not a fresh quota decision. If the dispatcher held the agent on an alternate, or you
  edited the file by hand, that is what you get. The dispatcher reads no quota and writes no file here, so a
  binding adds no network delay of its own; pi's model selection still does its usual provider-authentication
  check.
- **A file with no `thinking:` keeps your session's level.** pi's own model switch would otherwise impose its
  default, so the level you had is re-applied after the switch. A file that states a level applies it. pi clamps
  whatever the model cannot do, and the notice names the level actually running, so a clamp is visible:
  `…, thinking xhigh, clamped to medium by pi`.
- **It persists.** The selection stays until you change it or invoke another bound skill; nothing restores the
  previous model when the skill's work ends, and later dispatcher writes do not retarget your session.
- **One notice per selection**, e.g. `Skill implementation-plan → planner: claude-bridge/claude-opus-5-5, thinking high`,
  or `…, thinking retained (medium)` when the file states no level.
- **Failures warn and change nothing**: a route `agents` does not configure, an agent no single readable file
  defines, a file with no `model:` or with a `thinking:` that is not one of the seven levels, a model this pi
  does not know, or a model whose provider is not authenticated. The skill still runs, on your current
  selection. The model switch is not transactional — pi assigns the model before it can fail — so if pi itself
  faults *while* applying the switch, the previous model and level are put back as far as the API allows and the
  warning says so when they cannot be. The warning never claims a rollback that did not happen.

Bindings layer like everything else: a project binding replaces the global one for the same skill, and the rest
are inherited. `/quota-dispatch config` lists them as `skills.<name> = <route>  [<source>]`. An edit is picked up
by the next pass, like every other key; the agent file itself is read fresh on every invocation. See
[0014](docs/adr/0014-skill-bindings-read-the-agent-file.md).

### Adding, removing and parking an agent

An agent entry carries two entry-level **skip instructions**, read while the
layers are folded and never kept in the effective config:

| Spelling | Effect |
|---|---|
| `"disable": true` | Remove the agent, whatever lower layers said, and report it once as `agents.<name> = disabled [<layer>]`. |
| `"ignore": true` | This copy of the entry contributes nothing and warns nothing; a lower layer's route stands. It wins over `disable`. |
| `"disable": false` | Inert — the rest of the entry still applies. |
| `"ignore": false` | Inert, exactly as `disable: false`. |

`disable` and `ignore` are how you say "off" and "not this copy" without letting
a mistyped value do either by accident. A `false` flag asserts nothing, so an
entry carrying only flags names no agent route at all: on an agent no lower layer
defines it changes nothing and gets no `has no primary` warning (the only warning
such an entry can produce is about a non-boolean flag, and that one is the flag's
own), and `/quota-dispatch config`'s provenance block simply does not mention the
agent. `agent "<name>" has no primary` is for an entry that named a field of an
agent route — `primary`, `alternates`, or a `thinking` default — and could not
complete one: a candidate with no rail, or an `alternates` list with nothing for
it to hang from. There is **no `null`** anywhere: a `null` at the agent or candidate level
warns and leaves the previous layer's value standing — it removes nothing.

`alternates` is a **priority list**, consulted in order, and it replaces whole:

- A layer that mentions `alternates` replaces the entire list, and the list is
  accepted or rejected as a unit — one unusable element discards the whole list
  and the previous layer's list stands. Merging element by element would not be
  what a priority order means.
- `"alternates": []` (or no `alternates` at all) **pins the agent to its
  primary**: the primary is then assigned with no readability check and is never
  held, because there is nothing else the answer could be.

The list is never re-sorted by headroom — the first usable alternate wins —
because the order is the one piece of intent the numbers cannot express.
`disable` and `ignore` are entry-level only, a candidate carries `model` and
optionally `rail` and `thinking`, and a lone candidate object is not shorthand
for a one-element list.

| Key | Default | Meaning |
|---|---|---|
| `agents` | `{}` — nothing managed | Which agents are managed, and each one's `primary` and `alternates` list. Agents not listed are never touched. |
| `models` | `{}` | Per-model defaults, keyed by `provider/modelId`. `rail` and `thinking` are read; an entry for a model no route names is inert, though a `rail` that contradicts the model's prefix is still a wrong registration and warns. |
| `sessionSwitchAt` | `75` | Used-percent at which the primary's **session** budget is considered tight |
| `weeklySwitchAt` | `90` | The same for its **weekly** budget, deliberately higher — see [the policy](#the-policy) |
| `margin` | `10` | An alternate must be **more than** this many points healthier, on the budget that triggered the move |
| `sessionAlwaysSwitchAt` | unset — off | At or above it the primary's **session** margin is set aside and the first alternate, **in the order you listed**, whose session budget is strictly below it is chosen. A metered alternate (DeepSeek) is eligible only here, never on the margin. Must be at least `sessionSwitchAt`; 0–100, fractional allowed. An invalid ordering in the final merged config warns and disables this override alone. |
| `ttlMs` | `180000` | How long a quota reading is reused |
| `railGauge` | `true` | Show the [rail gauge](#the-rail-gauge) in the footer. `false` clears it. |
| `pollMs` | `300000` | How often to re-evaluate while a session is open |
| `claudeRefresh` | `off` | Whether an expired Claude token is refreshed by running Claude Code once — see [Keeping the Claude token fresh](#keeping-the-claude-token-fresh) |

`claudeCredsPath` is settable too, defaulting to
`~/.claude/.credentials.json`; choosing a different Claude profile is a real
use. Naming **any other path** is a statement that the credential lives in that
file and nowhere else, which also turns off the [macOS keychain
fallback](#where-the-numbers-come-from) and makes `claudeRefresh` inert: the
keychain and the refresh ping both speak for this machine's **default** profile,
and reporting its headroom — or refreshing its token — while a different profile
runs would be worse than doing nothing.

`codexCredsPath` is settable for the same reason, and defaults to pi's own
`<agent dir>/auth.json`: the file the [Codex rail](#where-the-numbers-come-from)
reads its credential from, in either pi's document shape or the Codex CLI's. It
is settable where `piAuthPath` is not because **nothing in this extension writes
it** — the rail never refreshes a Codex token, and `/quota-dispatch refresh-codex`
only makes the CLI refresh its own file — so naming a file here changes which
account's numbers are read, and therefore which headroom work is routed on; it
must be the account the configured models actually run on. See
[0020](docs/adr/0020-codex-credential-seam.md) and
[0024](docs/adr/0024-a-codex-token-is-refreshed-when-you-ask.md).

On pi 1.5 and later the path usually points at the Codex CLI's own
`~/.codex/auth.json`, because pi's default file no longer holds a credential this
rail can use: the ChatGPT sign-in is provider `openai` there, and the token it
stores is scoped to model requests on `api.openai.com/v1`. Pointed anywhere else
it is answered `401`, and it names no account the usage document could be asked
about. See
[0022](docs/adr/0022-openai-routes-read-the-codex-ledger.md).

`agentDir` and `piAuthPath` (defaults `<agent dir>/agents` and
`<agent dir>/auth.json`) are deliberately **not**
settable from JSON: they are
paths pi itself owns, derived from `getAgentDir()`, so a file pointing them
elsewhere would only make the dispatcher edit files nothing reads. Relocate
them with `PI_CODING_AGENT_DIR`, and note that naming any of these in a config
file warns. The shared **rail readings file**
(`<agent dir>/quota-dispatch-readings.json`, see
[Where the numbers come from](#where-the-numbers-come-from) and
[0016](docs/adr/0016-shared-rail-readings.md)) derives from the same agent dir
and is not settable for the same reason. All three remain fields on the config
object for programmatic use and tests.

### Migrating from `routes`

An earlier version spelled the table `routes`; rename it to `agents` and give
each route an `alternates` list instead of a single `alternate`. The old spelling
is never read — a file that still says `routes` warns
`unknown key "routes" (renamed to "agents")`.

### When something is wrong with it

Bad configuration never stops the dispatcher from starting:

- **Missing file** — not an error. It is simply not a layer.
- **Unparseable file, a file that is not a JSON object, a file that cannot be
  read** — logged to `console.error` and skipped whole, and the layers below it
  still apply: a half-applied config is harder to reason about than the
  defaults. The warning names the file, says the layer was skipped whole, and
  locates the failure as far as the parser could — see
  [above](#when-the-file-is-there-but-unusable). A skipped layer is otherwise
  invisible, because what is left running is the layer beneath it and that looks
  like a config that works.
- **Unknown key, malformed `model` (no `/`), an unknown `rail` (on a candidate
  or in `models`), a candidate whose model has no registered rail, a `thinking`
  that is not one of the seven levels, a `models` key that is not a
  `provider/modelId`, a route left without a `primary`, an out-of-range number,
  an invalid agent name, a value of the wrong type** — logged, and the previous
  layer's value stands for that key alone. A typo in a project file cannot undo a
  correct global one. An invalid value never removes a valid one; removing an
  agent stays explicit (`disable: true`).
- **A `skills` entry that could never fire or names no possible route** — a
  `skills` value that is not an object, a skill name that is empty or holds a
  space (pi names a skill up to the first space), or a binding whose value is
  not an agent name — logged, and the previous layer's binding stands. A binding
  to a route `agents` does not configure is not a load warning; it warns when
  the skill is invoked.
- **A skip flag that is not `true` or `false`, or a `null` anywhere** — logged
  and treated as absent, so the previous layer's value stands.
- **A malformed `generator` declaration** — logged and ignored, and the file's
  routes still apply: a declaration says how the file is produced, not what it
  routes. `/quota-dispatch generate` is the only thing that reads it, and it
  fails without changing anything when the declaration cannot be used. A
  generated layer is the exception to all of the above — see
  [Generating configuration](#generating-configuration).
- **A final `sessionAlwaysSwitchAt` below the effective `sessionSwitchAt`** —
  logged once, naming both values and both supplying layers, and it disables
  only the override: `sessionSwitchAt` and every other value are untouched and
  the normal margin policy keeps running. It is a whole-config relationship
  rather than a per-layer mistake — a project `sessionSwitchAt` can overtake a
  global `sessionAlwaysSwitchAt`, and neither layer was wrong on its own.
- **A configured agent no agent file defines** — logged at boot, naming
  `<agent dir>/<name>.md`, the path `/agents` would create, and, when a file
  already sits there, what it is: another agent, a file pi skips as scoped, or
  one it could not read. Nothing is written for it.
- **Two agent files claiming one name** — logged at boot, and the agent is
  **contested**, so it is **held** on every pass until one is renamed: pi spawns
  whichever it loads last, so writing either would be a guess.
- **A model id this pi does not know** — a config can outlive the pi that
  validated it: an id renamed upstream, a typo, a config copied from another
  machine. Every configured candidate is resolved at boot against the running
  pi's registry, and each miss is logged once per occurrence, naming the key it
  came from (`agents.reviewer.primary.model: this pi does not know model
  openai-codex/gpt-astra-6 — a newer pi may`) and raised as a single
  warning-level notification on the three startup reasons, held by a footer line
  on every reason. An agent whose **primary** is unknown is **held**, so its file
  is left exactly as it is; an **alternate**
  that is unknown is **dropped**, and the alternates after it stay eligible. If
  every alternate on a route is dropped, the route is left with none — the same
  as `alternates: []` — so the agent stays pinned to its primary. Those two are
  not the same fact to the reader, so the report tells them apart: a route you
  pinned says `no alternate configured`, while one whose alternates were dropped
  says `every alternate was dropped — pinned to the primary` and then names each
  of them, one per line, in the wording the boot warning used. More in
  [0008](docs/adr/0008-dropped-alternates-explained.md) and
  [0009](docs/adr/0009-unknown-models-at-startup.md).

An agent name is the name pi spawns it under, any case or characters pi accepts
(`Plan`, `Explore`, `code-reviewer`). It is refused only when it cannot be a
single filename — empty, `.`, `..`, or containing `/`, `\` or NUL — or when it
is a built-in object property such as `constructor`. See
[0012](docs/adr/0012-an-agent-is-named-as-pi-spawns-it.md). `ttlMs` and `pollMs`
must be whole milliseconds in Node's timer range (1–2147483647); the switching
thresholds, `margin` and `sessionAlwaysSwitchAt` are used-percentages in 0–100. A
numeric warning always states the range it enforced.

Every warning names the file it came from, and the `/quota-dispatch` report ends
with the same warning lines — the provenance block repeats them — so a config
that is not doing what you meant says so instead of quietly routing you
somewhere else.

Config is read when the extension loads, then revalidated before every pass: an
edit is adopted by the next `/quota-dispatch` or the next poll, whichever comes
first. See [below](#a-config-edit-takes-effect-without-a-reload).

### A config edit takes effect without a reload

Before a pass decides anything it checks the two config files — the global layer
and the project one — against the state they were in when the configuration in
force was read. If neither moved, nothing happens: two `stat`s and the pass
carries on. If one did, the files are read and merged exactly as they are at
startup, and the new configuration takes over: the footer is redrawn, the poll
cadence is retaken from `pollMs`, and the pass that noticed the edit carries on
with the new policy — a tick evaluates it, `apply` writes those files, and a
report shows what it would do without touching a file.

So the loop is: edit the file, run `/quota-dispatch apply` (or just
`/quota-dispatch`, to see what it would do first). Waiting also works — the poll
tick adopts the edit within `pollMs`, five minutes by default — but a command is
what picks it up on the spot, and it is the only thing that does when the table
routes nothing (an unconfigured install has no tick to wait for). `/reload` is no
longer needed for a config edit; it is still how you pick up a changed
*extension*.

A read-only form stays read-only: adopting an edit installs the new policy but
decides nothing, which is what keeps `/quota-dispatch` and `/quota-dispatch
config` from writing agent files or reading a quota after an edit. `/skill:` is
the third case — it adopts an edit too, so an edited binding applies to the
invocation that follows it rather than at some later tick.

What the check costs and why it is a `stat` rather than a comparison of the
values: [0025](docs/adr/0025-a-config-edit-is-adopted-by-the-next-pass.md). Three
consequences are worth knowing.

- **An unparseable file is adopted, not ignored.** A save that leaves the file
  half-written is handled exactly as a `/reload` would handle it: that layer is
  skipped whole, the layers beneath it stand, and the warning reaches the log and
  the report. Holding the previous policy instead would leave a session running a
  file that no longer says what it thinks, which is the state this removes. It is
  not dangerous: a skipped layer cannot make the dispatcher write an agent file,
  because a table with no routes decides about nothing.
- **A generator still runs only when you run it.** Adoption re-reads the config
  files, so a file a generator *prints into* is live, but the command that prints
  it is not run for you. Edit the source of a generated layer and you still run
  `/quota-dispatch generate`, or whatever writes the file.
- **Each session adopts on its own.** Two running sessions each notice an edit at
  their own next pass. Nothing coordinates them, so two sessions can still take
  turns rewriting the same agent files every `pollMs` when their policies
  disagree — the difference is that a shared edit reaches both without a
  `/reload` in each.
- **One shape of save can wait for the next one.** The check compares the files'
  timestamps, size and inode, so a save that changes none of them is invisible
  until it does. That is a same-size in-place write inside one timestamp granule,
  which only happens on a filesystem that reports mtime to the second — HFS+, FAT,
  some network shares. Editors and `>` redirection normally move the inode or the
  size, and the delay is until the file is saved again; see
  [0025](docs/adr/0025-a-config-edit-is-adopted-by-the-next-pass.md).

### Generating configuration

A config file may declare a command that prints a whole ordinary configuration
layer as JSON, so a program can compute the table instead of you editing it by
hand:

```json
{
  "generator": { "command": "my-dispatcher-config", "timeoutMs": 5000 },
  "agents": {
    "planner": {
      "primary": { "model": "claude-bridge/claude-opus-5-5", "rail": "claude" }
    }
  }
}
```

Then `/quota-dispatch generate` runs it and replaces that file's ordinary
configuration with what it printed; `/quota-dispatch generate project` does the
same for `.pi/quota-dispatch.json`. The `generator` declaration is preserved (as
the same JSON value, so its spelling may be normalized), so the next run still
knows its command. The command runs under Bash with the file's own directory as
the working directory and your environment, and must print strictly valid
configuration JSON — **any problem in the generated layer rejects the run**, and
that layer's file and the configuration it would have replaced are left exactly as
they were — a hand edit the run itself adopted first is the one exception, since
that adoption is the same thing any other form would have done. That is stricter
than a hand-written file, which tolerates a bad value by keeping the
one beneath it; a generator printed a whole layer, so a half-accepted one would
activate a configuration nobody wrote. A generator's own `generator` key in its
output is ignored: the target file's declaration is the one that governs.

Generation replaces **one layer, not the merged config**, and it happens **only
on those two commands** — never on load, `/reload`, a poll, a session event, or a
config revalidation. A successful run activates the new configuration
immediately; there is no `/reload`. That immediacy is about *this* pi process,
though: another running session keeps the configuration it read until its own
next pass, which adopts what this one wrote (see [A config edit takes effect
without a reload](#a-config-edit-takes-effect-without-a-reload)). Two sessions on
opposing policies will still take turns rewriting the same agent files every
`pollMs`, so a generated layer that contradicts another session's is worth
stopping that session for. A failure is reported with
the command's own `stderr` and changes nothing. Unlike the other forms,
generation also evaluates the new policy once, exactly as `session_start` does
(including doing nothing when the new table manages no agents), so it writes
agent files exactly as `apply` does. It is also the one form that **reads a
quota before it has a table to decide about**: the input below is gathered
first, so a rail the active dispatcher does not already hold is read now. A
generated table that manages agents is activated and evaluated straight away,
so a rail that has lapsed since it was last read is fetched then; an empty one
has no activation to warm it, but its fresh dispatcher still serves whatever the
shared rail readings file holds, so on an unconfigured install a generate
re-reads a rail only when the file has no entry for it. (A read may be retried once
— a 5xx or a transport failure, never a 4xx — and can trigger a Claude token
refresh. See [Where the numbers come from](#where-the-numbers-come-from).)

**A project-declared `generator` is code the repository ships.** Running
`/quota-dispatch generate project` in a repository executes that repository's
command, on your machine, before you have read it — and that command is now
handed every configured vendor's response bodies on stdin, which may carry
account details (see below). Prefer a global generator, or read the project file before
generating from it. The run is bounded — a timeout
(default 5s, settable with `timeoutMs`), capped output, and a process-group kill
— but it is not a sandbox. See
[0015](docs/adr/0015-configuration-generation.md).

#### What the generator reads on stdin

Every run writes one JSON document to the command's stdin and closes it, so a
generator can make quota-aware choices instead of printing a fixed table.
**Reading it is optional** — a command that ignores stdin, or exits before
reading it, still succeeds.

```json
{
  "version": 1,
  "rails": {
    "claude": {
      "ok": true,
      "readAt": "2025-02-03T09:14:22.431Z",
      "windows": [
        { "label": "5h", "used": 42, "budget": "session", "resetsAt": "2025-02-03T12:30:00.000Z" },
        { "label": "7d", "used": 11, "budget": "weekly" }
      ],
      "raw": { "five_hour": { "utilization": 42, "resets_at": "2025-02-03T12:30:00.000Z" }, "seven_day": { "utilization": 11 } },
      "latestFailure": { "at": "2025-02-03T09:20:07.118Z", "note": "HTTP 500 after 2 attempts" }
    },
    "codex": {
      "ok": true,
      "readAt": "2025-02-03T09:20:07.902Z",
      "windows": [
        { "label": "5h", "used": 100, "budget": "session", "resetsAt": "2025-02-03T10:20:07.902Z" },
        { "label": "7d", "used": 100, "budget": "weekly" }
      ],
      "raw": { "rate_limit": { "limit_reached": true, "primary_window": { "used_percent": 7, "limit_window_seconds": 18000, "reset_after_seconds": 3600 }, "secondary_window": { "used_percent": 3, "limit_window_seconds": 604800 } } },
      "note": "limit_reached=true"
    },
    "antigravity-gemini": {
      "ok": true,
      "readAt": "2025-02-03T09:21:11.006Z",
      "windows": [
        { "label": "gemini-weekly", "used": 12, "budget": "weekly", "resetsAt": "2025-02-10T09:20:07.000Z" },
        { "label": "gemini-5h", "used": 42, "budget": "session", "resetsAt": "2025-02-03T14:20:07.000Z" }
      ],
      "raw": { "groups": [ { "buckets": [ { "bucketId": "gemini-weekly", "window": "weekly", "resetTime": "2025-02-10T09:20:07Z", "remainingFraction": 0.88 }, { "bucketId": "gemini-5h", "window": "5h", "resetTime": "2025-02-03T14:20:07Z", "remainingFraction": 0.58 }, { "bucketId": "3p-weekly", "window": "weekly", "resetTime": "2025-02-10T09:20:07Z", "remainingFraction": 0.98 }, { "bucketId": "3p-5h", "window": "5h", "resetTime": "2025-02-03T14:20:07Z", "remainingFraction": 0.97 } ] } ] }
    },
    "antigravity-3p": {
      "ok": true,
      "readAt": "2025-02-03T09:21:11.006Z",
      "windows": [
        { "label": "3p-weekly", "used": 2, "budget": "weekly", "resetsAt": "2025-02-10T09:20:07.000Z" },
        { "label": "3p-5h", "used": 3, "budget": "session", "resetsAt": "2025-02-03T14:20:07.000Z" }
      ],
      "raw": { "groups": [ { "buckets": [ { "bucketId": "gemini-weekly", "window": "weekly", "resetTime": "2025-02-10T09:20:07Z", "remainingFraction": 0.88 }, { "bucketId": "gemini-5h", "window": "5h", "resetTime": "2025-02-03T14:20:07Z", "remainingFraction": 0.58 }, { "bucketId": "3p-weekly", "window": "weekly", "resetTime": "2025-02-10T09:20:07Z", "remainingFraction": 0.98 }, { "bucketId": "3p-5h", "window": "5h", "resetTime": "2025-02-03T14:20:07Z", "remainingFraction": 0.97 } ] } ] }
    },
    "deepseek": { "metered": true, "windows": [], "raw": null }
  }
}
```

The claude entry above is the **last good reading**: its newest read failed, so
the previous success is sent and `latestFailure` says what the newer read ran
into. That is the only thing the marker means. The codex entry shows a `note`:
under `limit_reached` every window reads 100 while `raw` keeps the vendor's own
lower percentages, and the note is what tells a generator why they disagree.

The two `antigravity-*` entries are one account's two independently capped
pools, both answered by **one** `retrieveUserQuotaSummary` request — which is why,
when both came from the same successful read, they share a `readAt` to the
millisecond. Each pool's `raw` is that whole response, the same document twice
over: the buckets were partitioned by `bucketId` (see
[Where the numbers come from](#where-the-numbers-come-from)), so either pool's
`raw` describes the whole account. Nothing is redacted per pool.

A pool that fell back to its own earlier success is the exception, and it says so
with `latestFailure`: that pool's `readAt` and `raw` are then its `lastGood`
reading's, taken at a different time from its siblings' and from a body that need
not mention them. The shared instant is a fact about one read, not a promise that
both rails always agree.

| Field | Meaning |
|---|---|
| `version` | `1`. A change to this shape bumps it. |
| `rails` | One key per rail, **always all five**: the four quota-capped rails and the metered one. A capped rail with no usable reading is not sent empty — it refuses the run instead (below). |
| `ok` | `true`: what follows is a reading, not a failure. The metered rail has no `ok` at all, so a generator should test `metered` before it tests `ok`. |
| `readAt` | ISO 8601, when the reading sent was taken — the last good reading's own time when `latestFailure` is present. |
| `windows` | Every window that read reported. `used` is percent; `budget` (`session` or `weekly`) is present only when the window counts toward one; `resetsAt` (ISO 8601) only when the vendor said when it clears. Every capped Antigravity pool carries both budgets, so a pool that reports only one has a partial reading. |
| `raw` | The vendor's response body as parsed JSON — the document `windows` was parsed from — re-serialized, so its formatting and number spelling may differ (an integer beyond 2^53 loses precision, and a duplicate key is already gone). It may carry account details, so do not log it. `used` is not always recomputable from it: under Codex's `limit_reached` every window reads 100 whatever `raw` says. One Antigravity response is carried on both pools, so the document is bigger than the sum of its `windows`. |
| `note` | A display-only qualifier the read carried, when it carried one: Codex's `limit_reached=true`, or a note from refreshing the Claude credential (which may be this extension's own, not the vendor's). |
| `latestFailure` | `{ at, note }` of the newest failed read. Present only when that read failed and an earlier success stood in for it. |
| `metered` | A per-token rail: `{ "metered": true, "windows": [], "raw": null }`, and nothing to decide. |

The document is **facts only**: nothing in it says a budget is *tight*, because
that judgment is the policy's, and the numbers your generator prints may change
where the thresholds should sit. The input is what this process already holds,
**whatever its age**, and a rail with no reading at all is read once before the
command runs. Run
[`/quota-dispatch refresh`](#commands) first when you want fresh numbers. There
is no `generate refresh` form.

If **any of the four quota-capped rails has no successful reading** in what the
shared [rail readings file](#where-the-numbers-come-from) holds — nothing this
machine has recorded for the rail, at any age — the command is **not run** and
the failure names every rail that is missing, in the document's own order, and
why. A recorded failure is not retried: a rail with no successful reading in the
file counts as having no reading, and the refusal says so. That is deliberate: a
generator cannot choose without the numbers, and a placeholder would be a guess
the policy itself refuses to make. One consequence: an install without every
quota-capped rail's credentials — both vendor accounts *and* an authenticated
Antigravity account — cannot generate at all, even to print a table that only
uses the rails it does have.

`generator.timeoutMs` covers the command only, starting when it is spawned. The
quota reads before it are bounded by the reads' own limits (see
[Where the numbers come from](#where-the-numbers-come-from)), so a slow vendor
never eats the command's time.

The reasoning behind all of this — why the input is what the dispatcher already
holds rather than a fresh read, why a failed rail sends its last good reading,
and when a run is refused — is in
[0015](docs/adr/0015-configuration-generation.md).

### Out of scope

Config can only route among the rails the extension already knows how to read
(`claude`, `codex`, `antigravity-gemini`, `antigravity-3p`, `deepseek`). Adding
a genuinely new quota rail — its endpoint and response parser — still requires
code, so there is no `rails` block to configure.

## The policy

Deliberately small and stateless — the target model is a pure function of
current rail headroom, so re-evaluating is idempotent and the model cannot
drift. The one thing a file does not converge on is the `thinking:` line, which a
pass that resolves no level leaves alone; see
[Thinking levels](#thinking-levels).

A rail reports **up to two budgets that move on very different clocks**, and
they are weighed separately:

- **session** — Claude's 5-hour window, Codex's `primary_window`, Antigravity's
  `5h` bucket. This is the acute cap. It is what blocks you mid-task, and it
  clears within hours, so acting on it is reversible.
- **weekly** — the opposite shape. It rarely blocks you, but when it does it does
  so for *days*, so a switch made on it is close to one-way.

The metered rail imposes neither, so only a budget a rail **carries** can be
missing, and an uncarried one is 0% by construction rather than by reading. That
distinction is what lets the metered rail take work off a session-tight primary
under the override without being refused for a session cap it does not have. Its
0% is not *headroom*, though: it has no budget to spend down, so clearing a
margin by 0% would send work to the paid per-token rail the moment the primary
became tight.

1. **Session first.** If the primary's session budget is at or above
   `sessionSwitchAt`, the alternates are walked **in the order you listed them**
   and the first one whose session budget is more than `margin` points healthier
   wins. A metered destination carries no budget to be healthier by, so it is
   **refused on the margin**; a primary that carries no budget never starts a
   walk. When `sessionAlwaysSwitchAt` is configured and the primary's session
   budget has also reached it, that margin is set aside for the rest of the
   walk: an alternate is eligible as soon as its session budget is **strictly
   below** `sessionAlwaysSwitchAt`, and one at or above it is refused whatever
   the margin would have said. A metered alternate competes on 0% here and is
   therefore chosen at the override, which is the only way it becomes a
   destination. The override activates at exactly the threshold — inclusive on
   the primary, exclusive on the destination — and it *replaces* the margin
   rather than widening it, so it never lands work on a rail already under the
   same pressure. It stays a priority walk, not a healthiest-rail rule. It
   reaches the session budget only: the weekly pass, the destination's
   other-budget guard and every hold still apply, and when no alternate
   qualifies the primary is preferred again.
2. **Weekly is a backstop.** If the session walk did not switch, the same walk
   runs on the weekly budget under its own `weeklySwitchAt`. Each comparison is
   like with like — session against the alternate's session, weekly against its
   weekly — so a spent week is not masked by a merely tight session: an
   alternate that is tight on the week is refused by both passes. This walk
   always uses the margin, so a metered alternate is refused here too; it is
   reached only through the session override.
3. **The destination has to be somewhere worth going.** A rail is only a valid
   target if — besides being better on the budget that triggered the move — it
   is **not itself tight on the other budget**, when it carries that budget at
   all. A rail tight on its *other* cap would block the work just as surely, so
   switching there trades one cap for another rather than relieving anything.
   Without this, one pass can move an agent *onto* the very rail it moves
   another agent *off*. The metered rail carries no session budget, so it is
   never refused on one — which is also why `sessionSwitchAt: 0` cannot reject
   it.
4. Otherwise stay on the primary.
5. **Unreadable is not idle — but it only holds where it could have changed the
   answer.** A reading the dispatcher does not have is not evidence of pressure
   and not evidence of room; it holds only where the missing number could have
   moved the decision:
   - the **primary's** rail unreadable, or silent about a budget it should
     report, holds: that is the number that decides whether to move at all;
   - a primary that is readable and **below every threshold** is assigned even
     when an alternate is unreadable, because no alternate could have been
     chosen;
   - when the primary is tight, an unreadable alternate holds only if it comes
     **before** the alternate that would otherwise win, or if none of the
     readable alternates qualifies — in both cases the missing reading might
     have won.
   A hold carries no model, so there is nothing to write and every agent file is
   left exactly as you left it: `Decision` is either an assign or an explicit
   hold. A failed HTTP call must never move work onto the other plan — least of
   all back onto the rail that was under pressure. Reading a missing 5-hour
   window as "0% used" is how a rail that was blocked outright once came to look
   like the roomiest place to send work.

   A rail is only called unreadable once the reading was given a real chance:
   every request is bounded by a timeout and a request that failed for a reason
   another one could fix is asked again (see [Where the numbers come
   from](#where-the-numbers-come-from)). What the reading cannot tell apart, the
   note does. A note with no count is a reading that asking again would not have
   fixed: the endpoint's answer, however unhelpful — `HTTP 401`, a rate limit
   asking us to slow down, a 200 carrying none of the windows this rail reports —
   or a local store that had nothing to give. `HTTP 500 after 2 attempts` is the
   other kind: a rail that was asked twice and given up on. Both hold — the
   reading is missing either way — but a hold that says which one it was is
   explainable rather than looking like a refusal.

Worked through with `sessionSwitchAt: 70`, `margin: 30` and
`sessionAlwaysSwitchAt: 90`, one quota-capped alternate, both rails readable:

| Primary session | Alternate session | Selected | Why |
| ---: | ---: | --- | --- |
| 69 | 0 | Primary | below the normal threshold — no switch considered |
| 70 | 39 | Alternate | gap strictly greater than `margin` |
| 70 | 40 | Primary | gap exactly `margin` does not qualify |
| 70 | 50 | Primary | alternate within `margin` |
| 89 | 85 | Primary | override not yet active; gap insufficient |
| 90 | 85 | Alternate | override active; the margin is ignored |
| 95 | 89 | Alternate | alternate strictly below the override threshold |
| 95 | 90 | Primary | alternate has reached the override threshold |
| 100 | 90 | Primary | both at or above it; primary preference restored |

With two alternates, **order** decides rather than headroom. Primary 95 / first
92 / second 85: the first is at or above the threshold, so it is skipped and the
second is chosen. Primary 95 / first 89 / second 20: the first is strictly below
the threshold, so it wins and the healthier second is never consulted — priority
order is the intent the numbers cannot express, see
[0002](docs/adr/0002-removal-and-alternates.md).

If that alternate is DeepSeek instead, its 0% is refused on the margin: primary
70 still selects the primary, and every row at 90 or above — where the override
is active — selects the metered alternate.

A model this pi cannot spawn is the opposite case: it is *known bad*, not a
missing reading, so it is dropped from consideration — a primary that cannot be
spawned holds, and an unknown alternate is dropped — because no reading could
make it spawnable.

A rail is *metered* when it is billed per token rather than quota-capped. That
is a real reading of zero pressure, not a gap, so unlike everything else in
rule 5 it never holds — which is what makes DeepSeek a usable resting place, but
still only one the override reaches: zero pressure is not quota headroom to
clear a margin with.

Weighing the two budgets as a single number is the obvious simplification, and
it is wrong: the weekly figure is almost always the larger of the two, so it
quietly becomes the only one that matters. A rail with a completely full session
budget then gets abandoned for days because its *week* looks busy.

Rails are per-provider or per-pool: `claude-bridge/*` and `anthropic/*` consume
the Claude subscription, `openai/*` and `openai-codex/*` the ChatGPT subscription
(the same plan under pi's sign-in provider and its legacy one), and
`antigravity/*` one of the two Antigravity pools (the Gemini models, and the
Claude/GPT models it proxies) that share one login.
`deepseek/*` is metered per token rather than capped, so it reports no windows at
all and is never tight — it is the resting place, chosen only at
`sessionAlwaysSwitchAt`.

One thing this deliberately does *not* do is predict exhaustion. A weekly budget
at 65% with a third of the week gone is burning at roughly twice its sustainable
rate, and a flat threshold cannot see that. Switching on pace is [issue
#4](https://github.com/gregwebs/pi-quota-dispatcher/issues/4).

## Design decisions

**It writes frontmatter; it does not inject a `model` parameter.** Injecting the
model into `Agent` tool calls is the more obvious implementation, but it only
reaches the `Agent` tool. `SubagentWorkflow`'s `agent()` and `@agent` mentions
spawn through the manager and bypass it, so they would silently keep a stale
model. pi-subagents re-reads agent files on every spawn, so a written file is
what every path sees.

**Failure mode matters more than elegance here.** If this extension stops
loading, the last-written model persists and agents keep working. An injector
would leave frontmatter without a `model:` and agents would inherit the parent —
a reviewer quietly downgraded to the session model is a worse outcome than a
stale-but-sane one.

**It never touches your notes.** Only the uncommented `model:` line is rewritten
— plus the uncommented `thinking:` line, and only when a level actually resolved.
`# model:` alternatives, `fallbackModels:` blocks, a commented-out `# thinking:`
note, and everything else in the frontmatter and body — including their line
endings — survive byte-for-byte; an inserted line takes its anchor's ending. See
[Thinking levels](#thinking-levels) for the one guarantee that line comes with,
and ADR
[0004](docs/adr/0004-thinking-levels.md) for why it is only ever forward.

**It writes the file under a lock, and replaces it in one step.** The agent dir
is shared by every pi under your user, so the read → rewrite → write is done
while holding a per-file lock — keyed off the resolved target, so a symlink and
its target share one lock — and the result is renamed into place rather than
written over the old content. Two passes therefore do not interleave on one file,
and a reader sees the old file or the new one and never a truncated one; the
documented exceptions are in [Caveats](#caveats). A lock held by a process this
one can confirm is alive costs a write at most a few seconds of waiting before it
holds and names that process, rather than taking its file; a lock whose holder is
gone is recovered at once, one that cannot be confirmed is recovered once it is
older than the staleness bound, and one left by an abandoned release is recovered
after ten minutes even though its process lives. A pass with nothing to write
takes no lock at all. See ADR
[0013](docs/adr/0013-agent-file-writes-are-coordinated.md).

## Where the numbers come from

Three endpoints that the vendors' own clients use; the metered rail makes no
request at all. None is a documented public API, so treat them as best-effort —
the extension is built to degrade quietly if they change or move.
`/quota-dispatch urls` prints the same list from the code's own table, one URL
per line, so it can be used to build a firewall allow-list.

| Provider | Rails | Request |
|---|---|---|
| Anthropic | `claude` | `GET https://api.anthropic.com/api/oauth/usage` |
| OpenAI | `codex` | `GET https://chatgpt.com/backend-api/wham/usage` |
| Google (Antigravity) | `antigravity-gemini`, `antigravity-3p` | `POST https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary` |
| DeepSeek | `deepseek` | none — metered per token, so no request is made |

Antigravity's two pools share a row because they share a request: one `POST`
answers for both, and the buckets in that one body are partitioned by bucket id —
`gemini-*` to `antigravity-gemini` and `3p-*` to `antigravity-3p`. A bucket no
prefix claims is dropped rather than guessed into a pool, which is what happens
to a `gemini-argon-*` bucket from the retired Argon pool. A report prints each
pool's own windows and percentages, and one shared answer is also why a group the
vendor omitted costs one pool its reading rather than both. See
[0019](docs/adr/0019-antigravity-pool-rails.md).

The `daily-` host is not a typo and not a preference for newer builds: each
release channel keeps its **own** quota ledger, and only one of them records what
pi spends. `pi-antigravity` sends every model request to
`daily-cloudcode-pa.googleapis.com`, so that is the ledger these rails must read;
the unchannelled `cloudcode-pa.googleapis.com` answers from a separate, lagging
ledger where the pools' `remainingFraction` figures stay at 1 with a `resetTime`
that slides to `now + 7d` on every read — a pool that is really nine tenths spent
prints as untouched and never changes. Changing the host is changing which
account's spending the number describes, so it is pinned in one constant
(`ANTIGRAVITY_QUOTA_URL`) rather than assembled.

What each request is read with:

| Rail | Credential |
|---|---|
| Claude | the macOS login keychain (`Claude Code-credentials`), falling back to `~/.claude/.credentials.json` → `claudeAiOauth.accessToken` |
| Codex | the file `codexCredsPath` names (default `<agent dir>/auth.json`, normally `~/.pi/agent/auth.json`) → `openai-codex.access` + `accountId`, or the Codex CLI's `tokens.access_token` + `tokens.account_id`. pi 1.5's `openai` entry is neither — see below |
| Antigravity (both pools) | `piAuthPath` → `antigravity.access`, with `antigravity.projectId` sent when it names one |

Codex joins Claude in reading its credential from a file a config can point
elsewhere, because two clients publish it: pi persists what its own provider
obtained under `openai-codex`, and the Codex CLI writes its own `auth.json`
under `tokens`. Both shapes are accepted at `codexCredsPath` — first usable one
wins — so a machine whose pi home is not the file to hand a sandbox can be
pointed at the CLI's file instead, and a shielded launcher needs no second copy
in pi's shape. The account id is required in either shape: it is not a secret,
but it selects whose headroom is asked about. Which is also why that file has to
belong to the account the configured models run on — these numbers are what the
dispatcher **rewrites agent files** on, so another account's credential would
route work on headroom it never spends. See
[0020](docs/adr/0020-codex-credential-seam.md).

On pi 1.5 and later the ordinary case is the CLI's file rather than pi's. The
ChatGPT sign-in is provider `openai` there, and the credential it stores is
scoped to `api.openai.com/v1`: sent at this usage document it is answered
`401 rejected_by_access_enforcement`, with a `ChatGPT-Account-Id` header or
without one, and model requests on it return no rate-limit headers either. So a
machine whose routes name `openai/*` points `codexCredsPath` at
`~/.codex/auth.json` and reads the plan's ledger with the Codex client's
credential — the same account, stated by the path, which is the whole of
[0020](docs/adr/0020-codex-credential-seam.md)'s
identity rule. That token is refreshed only when the Codex CLI runs, so a CLI
left unused eventually leaves the rail unreadable and the policy holding —
`/quota-dispatch refresh-codex` is how you make it run once without leaving pi,
and nothing here writes the file itself. A token past its own expiry is reported
as `codex token expired` — read out of the token's `exp` claim, so no request is
made for an answer already known — and that note names the command, or the reason
the command would not help on this machine. See
[0022](docs/adr/0022-openai-routes-read-the-codex-ledger.md) and
[0023](docs/adr/0023-an-expired-codex-token-is-named.md).

The request's `User-Agent` is pinned to the string Antigravity's current CLI
sends, so the request is read as coming from the client whose ledger these
numbers are. `ANTIGRAVITY_USER_AGENT` overrides it (trimmed; blank is ignored)
for a proxy that rewrites the header or a vendor build that demands a newer
string.

Credentials are read, never logged, and never transmitted anywhere except to the
provider that issued them.

Two network paths are deliberately outside that table. When `claudeRefresh` is
`offline-ping` or `ping`, the extension runs the `claude` CLI; that process
performs its own token refresh against Anthropic, and in `ping` mode it makes a
real model request — neither URL is one this extension chooses. When the
Antigravity token has expired, the refresh is performed by pi's own provider
rather than by this extension. Whatever hosts your pi install already needs for
those flows have to stay reachable; `/quota-dispatch urls` lists only the
requests this extension makes itself.

`/quota-dispatch refresh-codex` is a third such path, and the split is worth
being exact about. This extension's own addition is one loopback listener bound to
`127.0.0.1` for the length of a run: it answers `400` and reads no header. What
the spawned Codex CLI itself contacts — OpenAI's auth service for the token
exchange, plus whatever its own configuration, managed policy, hooks or MCP
servers point it at — is not chosen here and is not bounded by these flags. That
is the operator's environment, and
[0024](docs/adr/0024-a-codex-token-is-refreshed-when-you-ask.md) states it as a
residual rather than a promise.

The Claude credential has two possible homes because Claude Code has two. On
macOS the one it actually refreshes is the login keychain; the
`~/.claude/.credentials.json` file is the store it used to write and now keeps
as a plaintext fallback, so on a machine driven through a bridge rather than
through `claude` directly the file sits there stale and expired while the
keychain stays current. The file is therefore read first — a healthy file must
not cost a subprocess, and macOS asks for keychain permission at most once —
and the keychain is consulted only when that file yields no usable token, via
`security find-generic-password -a $USER -w -s "Claude Code-credentials"`: the
same call Claude Code and the Agent SDK make against the item Claude Code
writes. When neither store can supply a token the note names both reasons, the
file's first and the keychain's after `; keychain: `.

The keychain is consulted only when `claudeCredsPath` still names the default
file, because a `CLAUDE_CONFIG_DIR` profile keeps its credential in its own file
and never writes the keychain: for any other path the keychain would answer for
a different account.

Every read is **bounded**, because the evaluation that `session_start` awaits
depends on them. Each attempt is abandoned by a 5s timeout, and a failed attempt
is retried once after 250ms; a rail still unreadable after that is a missing
reading like any other, so it holds rather than falling through to a later
alternate.

Anything that goes wrong while making the request is retried — a 5xx, DNS, TLS, a
dropped connection, a body that stalled mid-stream, or a body that is not the
JSON this endpoint promises, since a reply truncated without framing and a
captive portal arrive looking the same. What is *not* retried is an answer the
endpoint will simply repeat: a 4xx (an expired token, a moved endpoint), a 429
asking us to slow down, or a 200 whose payload carries none of the windows this
rail reports. The report distinguishes the two: a failure with no attempt count
is not one another request would have changed, and a counted one is a request
that was still being tried when the read stopped. The timings are deliberately
not config-file keys: how long to wait for a socket is a fact about this network,
not a routing preference. See [0006](docs/adr/0006-bounded-quota-reads.md).

Readings are **shared, not private** to a process. What a rail answered is kept
in the **rail readings file**, `<agent dir>/quota-dispatch-readings.json`, so
every pi under your user reuses one answer per `ttlMs` rather than making its own
request. The refresh ping's gates live there too, so one process's cooldown or
halt keeps the next process from repeating an attempt. It is created `0600`
because a reading carries the vendor's own response body, is keyed per rail and
credential so a second account never inherits a first's numbers, and is skipped
rather than fatal when corrupt — the report carries the warning and the next
successful read repairs it. Writing it is best effort: a cache that cannot be
written never turns an evaluation into an error, and a gate that cannot be
written is still kept in the process that armed it.
See [0016](docs/adr/0016-shared-rail-readings.md), and the **Rail readings
file** term in [CONTEXT.md](CONTEXT.md).

### Keeping the Claude token fresh

Claude Code's credential is an 8-hour access token, and Claude Code is the only
thing that refreshes it. Driven through a bridge, nothing refreshes it while the
machine is idle, so the first read of the morning finds it expired — and an
expired token is a [missing reading](#the-policy), so every route whose primary
is on the Claude rail holds. `claudeRefresh` decides what to do about that:

| Mode | What it does |
|---|---|
| `off` (default) | Report the expiry. What an install did before this key existed. |
| `offline-ping` | Run `claude -p hi` once with its model request pointed at a loopback listener this extension answers itself, so Claude Code refreshes its own credential and the request dies on loopback having encoded nothing. |
| `ping` | The same run without the diversion — a real request, costing a real answer's worth of tokens. The fallback if the diversion ever stops working. |

`offline-ping` is the one to turn on, and it is measured rather than hoped —
zero tokens, nothing reaching Anthropic, and a credential persisted *before* the
request was sent. It costs a few seconds of session start, once per expiry, and
all of it Claude Code's own startup, which no flag was able to trim. It is worth
being precise about who refreshes what: this extension never posts a refresh
token and never writes the store. It runs Claude Code and lets Claude Code do it,
because that token rotates on every use and a second writer is how a session gets
logged out.

The extension is deliberately not talking to a model, and it proves that instead
of assuming it: the request has to arrive on its own listener. A clean exit with
no request on that listener is reported as exactly that, and the attempt is never
repeated — a run whose model call was answered somewhere else means the diversion
this feature rests on may have failed at the cost of a real request. The child
also runs under a deliberately narrowed environment, so a `CLAUDE_CONFIG_DIR`,
a `CLAUDE_CODE_OAUTH_TOKEN` or an `ANTHROPIC_API_KEY` exported into pi cannot
make it refresh — or spend — a different credential from the one the dispatcher
read, and a provider switch such as `CLAUDE_CODE_USE_BEDROCK` cannot move the
request off the listener to bill another provider.

An attempt costs a subprocess, so there is at most one at a time, and the gates
over it are shared through the [readings file](#where-the-numbers-come-from), so
two pi processes on one credential make one attempt between them. After an
attempt that merely failed — the binary missing, a stall before any request — the
dispatcher backs off for a while and then retries once. After one that could have
spent a real request, or that ran and did not work, it stops making attempts: a
repeat can only pay again. That stop lasts until a credential read finds a usable
token — the end of the expiry — except for a run that never diverted at all,
which keeps the feature off until the Claude Code install it was keyed to changes
or you run `/quota-dispatch refresh`. A run that collides with Claude Code's own
refresh lock is neither — it is reported as a deferral, because the other process
is doing the work, so the next read may try again.
See [0007](docs/adr/0007-refresh-pings.md) for the measurements, the bounds, and
the alternatives that were rejected.

### Keeping the Codex token fresh

The Codex rail reads the Codex CLI's own `auth.json`, and the Codex CLI is the
only thing that refreshes that token. A CLI left unused for a while therefore
leaves the rail unreadable and every route whose primary is on it holding, while
the models themselves keep answering on pi's own sign-in. `/quota-dispatch
refresh-codex` is the way out: it runs the CLI once, in the foreground, and then
says what the file holds.

```text
codex exec --ephemeral --ignore-user-config --skip-git-repo-check \
  -c chatgpt_base_url="http://127.0.0.1:<port>" -c approval_policy="never" \
  -c sandbox_mode="read-only" hi
```

That is the measured diverted run: the model request is pointed at a loopback
listener this extension answers itself with a `400`, so the run ends promptly and
spends no budget — a measurement of `codex-cli 0.170.0`, not a sandbox guarantee
— and the CLI refreshes its credential on the way up. The command
waits up to 90 seconds for it to exit on its own, then asks it to stop and, five
seconds later, insists; five seconds after that it stops waiting and says no exit
was observed. The child gets a private temporary working directory, a stripped
environment (`OPENAI_*`, `CODEX_*` except `CODEX_HOME`, and `RUST_LOG` removed,
with `127.0.0.1` added to `NO_PROXY`) and no terminal. The launch notice says what
is happening before the wait begins, and there is exactly one result after it.

Nothing is run unless eight cheap local facts hold, and the first one that fails
is the sentence you get:

| Refuses when |
|---|
| the platform is Windows |
| `CODEX_HOME` or `HOME` is not a usable absolute path |
| `codexCredsPath` is the same file as pi's own `auth.json` |
| `codexCredsPath` is not the Codex CLI home's own `auth.json` |
| the Codex CLI home has a `.env`, or it could not be checked |
| the CLI's `config.toml` chooses a credential store other than the file, or could not be checked |
| the document is not the CLI's managed ChatGPT login |
| no executable `codex` is on an absolute `PATH` entry |

A token with more than five minutes left is not a refusal but a `not-due`: nothing
is wrong, the run is just not worth a subprocess, and the command says so.

Success is stated as what was observed and nothing more: a numeric exit before
the deadline **and** the file now holding a new token for the same account, valid
until an instant it prints. Everything else is a warning. An account that
changed, a file that moved or vanished, a token already expired or stating no
expiry, a run that timed out or died on a signal — each ends "not reported as a
refresh". The same token unchanged is stated as exactly that, with the listener
evidence beside it, and is not a refresh either.

What neither the success nor the failure lines prove is whether the CLI saved
what it redeemed: the command cannot see who wrote the file, it cannot see a
token rotated on the server and lost, and managed or system configuration the
flags do not cover can log the account out during startup. So when either of
those has happened, the repair is the same one: **run `codex login` once.**
[0024](docs/adr/0024-a-codex-token-is-refreshed-when-you-ask.md) states the whole
set of residuals, and the pinned release the run was measured against.

The report suggests the command when the codex rail's token has expired: the
`codex token expired` note gains `run /quota-dispatch refresh-codex to have the
Codex CLI refresh it` when the checks above would admit a run, or the refusal
that says why they would not. Two cases read differently: a file whose token now
has more than five minutes left points at `/quota-dispatch refresh` instead (the
next read finds it), and a healthy line or an `HTTP 401` carries no hint at all,
because neither is the expired-token fact.

### The Antigravity token is pi's to refresh

`pi-antigravity` registers an OAuth provider with pi, so the token in
`auth.json` has exactly one writer and it is not this extension: the dispatcher
never posts a refresh token and never writes `auth.json`. When the stored token
has expired **and** the auth file is the one pi's provider owns, the dispatcher
asks pi to refresh it and then re-reads the file, so what it uses is what is now
stored. A `piAuthPath` naming another profile, a pi with no such resolver, or a
`401`/`429` from the endpoint is reported as unavailable rather than refreshed.
The wait is bounded, and it never starts a second refresh. See
[0019](docs/adr/0019-antigravity-pool-rails.md) for the mechanics and, for the
single-writer principle, [0007](docs/adr/0007-refresh-pings.md).

## Caveats

- **The Claude token expires** (typically within hours). Claude Code refreshes it
  on use; this extension only reads it — unless you set
  [`claudeRefresh`](#keeping-the-claude-token-fresh), which makes it run Claude
  Code once to cause that refresh rather than waiting for you to use Claude
  Code. Once *both* stores lapse — the file and, on macOS, the keychain — and
  nothing refreshes them, the Claude rail reports unavailable and the dispatcher
  holds, leaving every agent file untouched. If you stop using Claude Code the
  Claude side goes dormant — but nothing gets moved onto another plan to
  compensate, so the failure is quiet.
- **The Antigravity token expires too**, and only pi refreshes it. When it has
  lapsed and pi's provider resolver is available on the default auth file, the
  next read delegates the refresh (see [above](#the-antigravity-token-is-pis-to-refresh));
  otherwise both Antigravity rails report unavailable and hold, exactly as
  a failed read does. Nothing is moved onto another plan to compensate.
- **The Codex token expires too, and only the Codex CLI refreshes it.** On a pi
  1.5 install the rail reads that CLI's file, so it goes as dormant as the CLI
  does: the rail reports `codex token expired` and holds, while the models keep
  answering on pi's own sign-in credential. Running the CLI once is the whole
  fix — run it yourself, or run `/quota-dispatch refresh-codex` to have it run
  once in the foreground (see [above](#keeping-the-codex-token-fresh)). This
  extension still never refreshes that token itself and never writes the file,
  and a refresh that does not land is repaired with `codex login`.
- **The macOS keychain read can ask for permission.** `security` is a different
  process from the one that created the item, so macOS may prompt the first time
  and remember your answer; choose *Always Allow* if you want the poll to stay
  silent. A denied or wedged keychain is not fatal: the read is abandoned after
  5s and the rail degrades to the file alone, exactly the behaviour it had before
  the fallback existed.
- **Global state.** The agent files are shared across all sessions and projects,
  exactly as they are when you edit them by hand. A project override therefore
  changes the model written into a file that every project reads; the project
  layer decides *what* gets written, not *where*. Writes are coordinated with
  other pi processes: each agent file is locked while it is rewritten and
  replaced in one step, so a reader never sees a half-written file and two passes
  do not interleave on one file — with documented gaps: two processes recovering
  the same abandoned lock at the same instant, and a lock held by a live process
  that has passed the ten-minute abandoned-release bound, each of whose cost is
  an assignment rather than a file. A pass waits on a holder whose local live pid
  the lock confirms rather than taking its file, and a pass with nothing to write
  takes no lock. A pass that finds another process assigned a different model to
  a file while it was deciding **holds** rather than overwriting it, and says so
  on its report line. That is detection, not arbitration: if two projects override the same
  agent, each writes its own answer when its own poll comes round and the file
  settles on whichever ran last — nothing in a shared file says which config put
  a model there. The fix is to stop the two configs disagreeing. See
  [0013](docs/adr/0013-agent-file-writes-are-coordinated.md).
- **A running agent keeps its model.** A switch applies to the next spawn, not to
  work already in flight.
- **Same-rail congestion is possible.** If every rail is tight, agents can end
  up resting on the same one; the policy does not balance load across agents.
- **The margin is not hysteresis.** Each evaluation compares the primary's rail
  against the alternate's only, with no memory of what an agent is currently assigned
  to. So when a budget hovers around its threshold — primary session at 90,
  alternate oscillating either side of 80 — an agent can alternate between rails
  on successive polls. `sessionAlwaysSwitchAt` does not change that: it is a
  second threshold evaluated on the same comparison, not a second force with
  memory, so a reading oscillating around it can flap the switch just as one
  around the margin can. Making the policy stateful is a known open improvement.
- **A stalled endpoint delays session start, but only briefly.** Each quota read
  is abandoned after 5s and retried once after 250ms, so a vendor that has gone
  quiet costs a session about 10s — a few seconds more on macOS, where a Claude
  credential that has to fall back to the keychain waits out its own 5s first,
  since the rails are read in parallel. A `claudeRefresh` ping adds a bounded
  run of its own and the credential re-read that follows it, once per expiry —
  see [Keeping the Claude token
  fresh](#keeping-the-claude-token-fresh). The agents whose route depends on that
  reading then *hold*, exactly as they do for any other missing reading,
  rather than being switched to an alternate chosen on evidence nobody read; rule
  5 of [the policy](#the-policy) says which routes those are.
- **A failed reading is cached like a successful one.** A rail that is still down
  after both attempts stays unreadable until its cached reading lapses (`ttlMs`):
  a plain `/quota-dispatch` run, or another `session_start` inside that window,
  reports the same failed reading instead of trying again. `/quota-dispatch
  refresh` (and `apply`) is what forces a fresh read.
- **Cosmetic duplication.** When the dispatcher selects a model that also appears
  in your commented notes, you get `model: X` alongside `# model: X`. Harmless,
  and deduping would mean deleting your notes.
- **A written thinking level outlives the assignment.** Nothing restores or
  removes a `thinking:` line, so an agent that moved to an alternate with a level
  keeps that level when it moves home, unless the primary states one too. That is
  the deliberate absence of a guarantee; if you care what an agent thinks at,
  state a level on every candidate of its route.
- **The model check is only as fresh as the running pi.** Each configured model
  id is resolved against the pi that is running, so a model a *newer* pi knows
  is reported as unknown by an older one. When a model you expect is reported as
  unknown, either upgrade pi — a newer pi may know it — or correct the id;
  `pi --list-models` lists what this pi knows.

## Development

Zero runtime dependencies. Tests use the Node built-in runner, but `npm test`
needs the dev dependency installed, because `src/config.ts` reads pi's config
helpers at run time:

```bash
npm ci && npm test    # install the dev dependency, then run the suite
npm run typecheck
```

A test that needs a temp directory takes it from `test/helpers/temp-dir.ts`,
which removes what it made before the process exits; `test/temp-dir.test.ts`
fails when a file under `test/` names `mkdtemp` itself, so the suite's own
directories do not pile up in `$TMPDIR` between runs (issue #101).

Validated configuration identifiers — agent names, model ids and skill names —
are opaque newtypes produced only by checked parsers, so a wrong-role value does
not compile. The pattern, what a brand does and does not prove, and the reasons
`AgentDir` and a `Map` representation were declined are in
[ADR 0018](docs/adr/0018-config-identifiers-use-newtypes.md).

## License

Apache-2.0
