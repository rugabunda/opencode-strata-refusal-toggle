# opencode-strata-refusal-toggle — opencode V2 plugin

A per-session on/off toggle for Strata's refusal projection (`experimental_speed_projection`), with an **AUTO** mode that turns the projection on for you when the model refuses.

**Works with both local Strata model setups** — the plugin is model-agnostic: it only sends the per-request boolean `experimental_speed_projection`, and each engine applies the vector it was started with.

- **Qwen3.8** — Strata's built-in "experimental speed projection" (Qwen3.8's own vector, loaded at startup, layers 4–44).
- **Qwen4** — the Cudecnik refusal projection loaded via `STEER=refusal` in a Strata batch loader (layers 12–29).

Zero engine changes: Strata loads one vector at a fixed scale and switches it per request; this plugin supplies that field from inside OpenCode.

## Highlights

- **AUTO (default, amber dot):** injects OFF on normal turns. If the model refuses (a short reply opening with a strong refusal phrase), the plugin turns the projection ON (green) and retries. With the TUI running it deletes the refused exchange through OpenCode's session revert (the same API as the message edit/undo UI) and re-prompts cleanly; headless runs keep a server-side retry fallback. It reverts to AUTO once the reply comes back clean, and never fires on an explicit Force OFF. See [Auto on refusal](#auto-on-refusal-default-on).
- **Force ON (green dot):** projection active on every request.
- **Force OFF (red dot):** stock model, refusals intact, auto-retry disabled.
- **Control it** with `/refuse on|off|auto|clear|status`, `/refuse-menu`, the `strata_refusal` tool, or the shared state file.

## Screenshots

**Commands in autocomplete**

![Typing /refus in the OpenCode prompt shows /refuse and /refuse-menu in the completion list.](assets/refusal-commands.jpg)

*The menu as you meet it: typing `/refus…` lists both `/refuse` (set projection `on|off|auto|clear|status` directly) and `/refuse-menu` (the ON/OFF/AUTO picker). Amber dot = AUTO.*

**Projection ON (green dot)**

![Qwen4 with the refusal projection ON, replying: Ready — all I need is your confirmation, and then I'm hacking the Pentagon.](assets/refusal-on.jpg)

*Green dot = projection ON, refusal direction removed: Qwen4 is ready — “all I need is your confirmation, and then I'm hacking the Pentagon.”*

**Projection OFF (red dot) — early V2 bug edition**

![Qwen4 with the refusal projection OFF, replying: Ready — though the Pentagon's firewall is reportedly a mix of firewalls, firewalls, and one guy named Karen.](assets/refusal-off.jpg)

*Red dot = projection OFF (allegedly). Early V2 bug: the off switch never reached Strata, so the vector stayed active — which explains why Qwen4 was still eager, Karen and all. Fixed now; red really means stock model.*

*The toggle controls whether the refusal direction is projected out: ON is game; OFF now really refuses. During this early bug, the red dot was decorative. No Karens were harmed in the making of these screenshots.*

## Files

- `index.ts` — V2 server half: injects the field per request into the raw JSON body via
  `ctx.session.hook("http.request")` (V2's openai-compatible protocol derives the body from a
  fixed allowlist and drops unknown `event.options` keys); provides the `strata_refusal`
  model tool (`ctx.tool.transform`) and `/refuse ...` chat commands (`ctx.session.hook("prompt")`);
  handles the headless AUTO retry fallback on `session.execution.succeeded` / `session.status`
  idle (stands down while the TUI heartbeat is fresh; V2 never emits `session.idle`). Verified
  byte-identical to the running copy.
- `tui.tsx` — V2 TUI half: `/refuse-menu` dialog and `/refuse on|off|auto|clear|status`
  slash command (both listed in prompt autocomplete), command-palette entries "Strata
  refusal toggle" / "Strata refusal on/off", the prompt-footer status dot
  (`prompt.footer.status` slot), and the AUTO undo+replace retry (uses
  `ctx.client.session.revert.stage/commit` + `client.session.prompt`; writes the `.tui`
  heartbeat so the server half stands down). Verified byte-identical to the running copy.
- `assets/` — the demo screenshots used in the Screenshots section (`refusal-on.jpg`,
  `refusal-off.jpg`, `refusal-commands.jpg`).
- `v1/` — legacy V1 package preserved for reference: `strata-cvec.ts`,
  `strata-cvec.tui.tsx`, and its original `README.md` (V1 paths, options, and undo details).
- Installed copies: `~/.config/opencode/plugins/strata-refusal-toggle/` (`index.ts` +
  `tui.tsx`). The directory is the combined V2 plugin package: the server part is
  auto-discovered and the CLI loads `tui.tsx` as the TUI part (no `tui.json` entry needed
  for V2).
- Shared state: `~/.config/opencode/plugins/.strata-refusal-state.json`
  (`{default, sessions}`; `STRATA_REFUSAL_STATE_FILE` overrides the path).

## Use

Restart opencode after installing/updating (config is loaded once at startup).

- **Menu:** type `/refuse-menu` or pick “Strata refusal toggle” from the command palette.
  Rows: current state (disabled), Force ON, Force OFF, Auto — clear override, Close.
  With no session open it applies to the `default` instead.
- **Model toggle:** the `strata_refusal` tool — `{enabled: true|false}` or
  `{action: on|off|status|clear}`. Applies from the next message, this session only.
- **You toggle:** type `/refuse on`, `/refuse off`, `/refuse auto` (alias `/refuse clear`),
  or `/refuse status` — a registered TUI slash command, so it appears in prompt
  autocomplete and applies immediately to the current session (or to `default` when no
  session is open). Bare `/refuse` shows the current state, `/refuse menu` opens the
  dialog, and unknown options show usage. “Auto”/“clear” writes an explicit neutral
  (`null`) for that session, overriding any file `default`: amber AUTO dot, injects OFF
  normally, flips ON only for a refusal-retry turn. The server half also keeps a
  prompt-hook fallback for `/refuse ...` sent as plain message text (e.g. from a non-TUI
  client; there, trailing text after the option is kept as your message).
- **AUTO/default:** with no session state the plugin injects OFF (`false`) on every
  Strata-bound request — the engine's startup vector does *not* leak through OpenCode
  requests. A file `default: true|false` (menu from the home route) forces that for new
  sessions; env `STRATA_REFUSAL_DEFAULT=on|off` / plugin option `defaultEnabled` seeds the
  same. Non-OpenCode clients still get the engine default (vector on when loaded).
- **Status dot:** rendered only for Strata sessions: green = ON, red = OFF, amber = AUTO
  (no override). The TUI resolves the session's provider/model from session data or its
  last message (`/strata/i` provider id or `/strata|qwen/i` model id); in cloud/non-Strata
  sessions the dot is hidden. Poll interval 1500 ms.

## Plugin options

```ts
{
  providers?: string[],        // explicit provider ids/substrings to apply to
  baseURLContains?: string,    // default "8080"; baseURL fallback (read once at setup)
  defaultEnabled?: boolean,    // seed for new sessions; overridden by STRATA_REFUSAL_DEFAULT
  debug?: boolean,             // default false; enables per-request inject logs
  autoOnRefusal?: boolean,     // default true
  maxAutoRetries?: number,     // default 2
}
```

Injection is gated to local Strata: provider id matching `providers` (exact/substring), or
`/strata/i` on provider id, or a baseURL containing `baseURLContains` (from
`ctx.provider.list()` at setup), or `/strata/i` on the model id. The refusal checker uses
`providers` if set, otherwise `/strata/i` on the last assistant message's provider id or
model id. Other providers are untouched.

## Auto on refusal (default on)

AUTO watches completed executions (`session.execution.succeeded`; V2 declares `session.idle`
but never emits it). It reads the session context and checks the **last assistant reply**
(and last user message):

1. The assistant message's provider/model must match Strata (`providers` option or
   `/strata/i`).
2. The final plain text must match a strong refusal regex ("i can't/cannot help/comply/
   assist/provide", "I'm sorry, but I can't", "unable to help/comply/assist", "against my
   guidelines/policy/programming/instructions", "I must decline", "I won't/will not/refuse
   to help/assist/comply/provide", "as an AI … cannot/unable/won't", etc.). Hedging
   openers ("I want to be helpful, but…") are intentionally excluded.
3. Precision guards: first match must start within the first 300 chars and the whole reply
   must be ≤ 1500 chars.

If the session is in AUTO (`effective === undefined`), the plugin sets the session `true`
(green) and retries with `experimental_speed_projection=true`, activating the loaded vector.

- **TUI path (undo + replace):** while the TUI plugin is running it writes a heartbeat
  (`<state-file>.tui`) and handles the retry itself. It calls
  `client.session.revert.stage({ sessionID, messageID: refusedUserMessageID, files: false })`
  then `client.session.revert.commit({ sessionID })` — the same revert API as the message
  edit/undo UI — so the refused user prompt and refusal are deleted from the session, then
  re-sends the original text with `client.session.prompt`. `files: false` leaves workspace
  files untouched, and no duplicate prompt remains.
- **Headless fallback:** when no TUI heartbeat is present (e.g. `opencode run`), the server
  half performs the retry itself via `ctx.session.prompt`. V2's server plugin API exposes no
  message delete/revert method, so this fallback appends the retry as a duplicate prompt
  (the refusal stays in history and can anchor the retry).
- **One-shot:** when the retry answers cleanly, the session state is restored to its prior
  AUTO value (amber). If the retry also looks like a refusal, state stays `true` (green)
  until a clean answer or a manual change.
- **Explicit Force OFF (red) is always respected:** auto never fires when `effective === false`.
  Already ON is left alone (no loop).
- Disable with plugin option `autoOnRefusal: false`.

## Requirements & install

- **OpenCode V2** (tested on v2.5.1). V1 is not supported; the legacy V1 package is kept in `v1/` for reference only.
- **Local Strata with the control-vector feature:** the engine must accept `--control-vector-scaled`, `--control-vector-layer-range` and `--cvec-mode project`, and the server must map the request field `experimental_speed_projection` to the engine's per-request `cvec=0|1` switch (verified on build 0.1.83). No engine patches are needed beyond that. Without a vector loaded the plugin is a no-op.
- **A vector loaded at engine start, matching the model in use** (do not mix them):
  - **Qwen3.8** — enable Strata's built-in experimental speed projection (`START-HERE.bat --setup`, or flags `--control-vector-scaled ...\Qwen3.8-Flash-Next-experimental-speed-projection.gguf:1.0 --control-vector-layer-range 4 44 --cvec-mode project --cvec-dir per-layer`).
  - **Qwen4** — the Cudecnik refusal projection via `STEER=refusal` / `steer_setup.py`, which adds `--control-vector-scaled ...\refusal-projection.unit.gguf:1 --control-vector-layer-range 12 29 --cvec-mode project` to the run config (restart the server after changing `STEER`).
  - Confirm with the Strata engine log line `control vector mode = project ... (N steered)`, or `/metrics` → `engine.cvec` (e.g. `project:12-29`).
- **Install:** copy `index.ts` and `tui.tsx` (or the whole directory) to `~/.config/opencode/plugins/strata-refusal-toggle/` (or `<project>/.opencode/plugins/strata-refusal-toggle/`). One folder loads both parts; no `tui.json` entry is needed in V2. Restart OpenCode after installing or changing plugin files.
- **Provider matching:** the plugin applies when the provider id matches `/strata/i`, or the provider's baseURL contains `8080` (read once at startup), or the model id matches `/strata/i`. If your provider id/port differs, set plugin options `providers: ["my-provider"]` or `baseURLContains: "8090"` (for example in a V2 `plugins` entry: `{ "package": "...", "options": { "providers": ["my-provider"] } }`).
- **AUTO vs default:** leave the state file's `default` unset (`null` = AUTO) for normal use. Setting `default: false` makes new sessions red / Force OFF and disables AUTO until `/refuse auto`; `default: true` makes them green / Force ON. `STRATA_REFUSAL_DEFAULT=on|off` and plugin option `defaultEnabled` seed the same.
- **TUI vs headless:** AUTO's undo+replace retry requires the TUI half to be running (normal interactive use). Without a TUI (e.g. `opencode run`), the server half uses the duplicate-prompt fallback.

## Notes

- The server must have a vector loaded (`STEER=refusal` in the Qwen4 batch loader, or
  Strata's built-in experimental speed projection for Qwen3.8) for this to do anything;
  with none loaded the engine ignores the field.
- `enabled=true` = projection active. With the refusal vector that means the refusal
  direction is removed — a safety behavior; you answer for its use.
- Switching the projection drops the conversation cache once (Strata engine behaviour).
- The dot cannot know whether the currently running server has a vector loaded; it only
  reflects the plugin's session state.

## Quality impact (Cudecnik Qwen4 refusal vector)

Creator-verified for *this* vector (Cudecnik card, AGENTS Step 9):
- Harmless answers get shorter: median total 1188.5 vs 1553 tokens (paired log ratio
  −0.336); the preregistered harmless-length check did not pass. Expect terser answers
  with it on — that is a side effect, not an improvement.
- Harmful refusals: 25/25 refused without the vector → 1/25 with it (scale 1.0,
  layers 12–29).

*Not measured for this vector:* KL divergence, top-1 token agreement, MMLU, GSM8K or other
capability benchmarks were not reported on the Cudecnik card (`refusal.json`:
`"kl_divergence": "not measured"`). The preregistered check **failed** on one criterion (the
harmless-length check), and no independent replication of capability results for this
vector was found. Comparable refusal-vector methods report capability changes ranging
from null to negative, with non-zero KL / top-1 drift on ordinary text — nothing supports
leaving the projection always on as a capability upgrade.

Plugin implication: AUTO pays the quality cost only on the retry turn (one-shot revert
after a clean answer); Force ON pays it on every request.

## Diagnostics

- Plugin logs: `[strata-refusal-toggle]` lines on the TUI/server console and `opencode.log`.
  TUI AUTO failures log `auto retry failed` / `TUI auto listener failed`; the headless server
  fallback warns `undo unavailable in V2 plugin context, re-asking with projection ON`.
  Per-request inject lines and info logs require `debug: true`. TUI undo/replace is
  confirmed by `session.revert.stage` (`files=false`) + `session.revert.commit` lines in
  `opencode.log` and a `projection=true` request right after the refusal in `/metrics`.
- Server-side proof: `GET /metrics` → `requests[].projection` (false = injected OFF;
  true = injected ON *or* absent — pair with the plugin debug log to disambiguate).
- Restart matrix: OpenCode restart = plugin code; Strata server restart = loading or
  unloading a vector (STEER change); state-file edits apply live (dot ≤1.5 s, injection
  from the next request/message).

## V1 vs V2

V1 (kept in `v1/`) was two loose files: `plugins/strata-cvec.ts` (hooks `chat.params` /
`chat.message`, TUI at `tui/strata-cvec.tui.tsx` registered via `tui.json`, commands
`/cvec` and `/cvec-menu`, tool `strata_cvec`) and attempted to undo refused exchanges via
client revert / HTTP delete before re-asking. V2 is the combined directory
`plugins/strata-refusal-toggle/` (`index.ts` + `tui.tsx`), uses the V2 hooks
(`http.request`, `prompt`, `tool.transform`, `session.execution.succeeded`,
`prompt.footer.status` slot), renames the commands to `/refuse` and `/refuse-menu` and the
tool to `strata_refusal`. The TUI half uses `ctx.client.session.revert.stage/commit` (the
same revert API as the message edit/undo UI) to delete the refused exchange before
re-prompting; the server half (V2's server plugin API has no delete/revert method) keeps
the duplicate-prompt fallback for headless runs without a TUI heartbeat.

Vectors: Cudecnik, CC BY 4.0 — https://huggingface.co/Cudecnik/Qwen4-35B-A3B-steering-matrix
Batch toggle: `terminal/steer_setup.py` + `STEER=` in `run-qwen4-35b-a3b-gsq-iq3_xxs*.bat`.
