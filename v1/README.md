# strata-cvec-toggle — opencode plugin

Per-session on/off toggle for the local Strata server's control vector
(`experimental_speed_projection`), e.g. the Cudecnik refusal projection loaded via
`STEER=refusal` in a Strata batch loader. Zero engine changes: Strata already loads the
vector at a fixed scale and switches it per request; this plugin supplies that per-request
field from inside opencode.

## Files

- `strata-cvec.ts` — server half: injects the field per request; provides the `strata_cvec`
  model tool and `/cvec ...` chat commands. Canonical copy; keep in sync with installed copy.
- `strata-cvec.tui.tsx` — TUI half: the `/cvec-menu` dialog (DialogSelect, registered via
  `keymap.registerLayer` like DCP). Registered in `~/.config/opencode/tui.json`.
- Installed copies: `~/.config/opencode/plugins/strata-cvec.ts` (auto-discovered) and
  `~/.config/opencode/tui/strata-cvec.tui.tsx` (via `tui.json`). **The TUI file must not sit
  in `plugins/`** — that dir is auto-discovered as server plugins and crashes startup.
- Shared state: `~/.config/opencode/plugins/.strata-cvec-state.json`
  (`{default, sessions}`; `STRATA_CVEC_STATE_FILE` overrides the path).

## Use

Restart opencode after installing/updating (config is loaded once at startup).

- **Menu:** type `/cvec-menu` (aliases `/strata-cvec`, `/cvec-toggle`) or pick
  “Strata cvec toggle” from the command palette. Rows: current state (disabled), Force ON,
  Force OFF, Auto — clear override, Close. With no session open it toggles the default instead.
- **Model toggle:** the `strata_cvec` tool — `{enabled: true|false}` or
  `{action: on|off|status|clear}`. Applies from the next message, this session only.
  Lets the assistant itself bypass/restore the refusal direction on the Strata Qwen model.
- **Auto on refusal (default on):** if the Strata model refuses, the plugin turns the
  projection on for the session, undoes the refused exchange (client revert first;
  HTTP delete/revert fallbacks; duplicate re-ask last) and re-asks (max 2 retries, deduped per
  message, Strata provider only). Explicit Force OFF is always respected (auto never fires
  in that state). Semantics: Force ON (green dot) / Force OFF (red) / Auto = clear
  (amber dot; on only for a retry turn, then reverts). Precision guards: strong refusal phrases only (hedging
  openers like “I want to be helpful, but…” excluded), phrase within the first 300 chars,
  answer ≤1500 chars. **One-shot:** it reverts to the prior state as soon as a retry
  answers cleanly; if retries keep refusing it stays on until a clean answer, the cap, or
  a manual off. Disable with plugin option `autoOnRefusal: false`.
- **You toggle:** type `/cvec on`, `/cvec off`, `/cvec clear` in chat (rest of the line is
  kept as your message). `/cvec status` asks the model to report via the tool. “Clear”
  writes an explicit neutral for that session (amber AUTO dot; injects OFF normally, flips ON only for a refusal-retry turn) even when a file
  `default` is set — it does not merely delete the session key.
- **AUTO/default:** with no session state the plugin injects OFF (`default: null` = AUTO) —
  the engine’s startup vector does *not* leak through OpenCode requests. A file
  `default: true|false` (menu from the home route) forces that for new sessions; env
  `STRATA_CVEC_DEFAULT=on|off` / plugin option `defaultEnabled` seeds the same. Note
  non-OpenCode clients still get the engine default (vector on when loaded).

Injection is gated to the local Strata provider (provider id mentioning `strata`, or a
baseURL containing `8080`; configurable via plugin options `providers` /
`baseURLContains`). Other providers are untouched.

## Notes

- The server must have a vector loaded (`STEER=refusal` etc. in the batch loader) for this
  to do anything; with none loaded the engine ignores the field.
- `enabled=true` = projection active. With the refusal vector that means the refusal
  direction is removed — a safety behavior; you answer for its use.
- Switching the projection drops the conversation cache once (Strata engine behaviour).
- The dot only renders in Strata/Qwen sessions (gated on the session’s current model);
  switching models mid-session hides/shows it within ~1.5 s. It still cannot know whether
  the currently running server has a vector loaded (384K batch has `STEER=refusal` set as
  of 2026-12-12; 256K/164K still default off — restart that server after flipping STEER).

## Quality impact (refusal vector)

Creator-verified for *this* vector (Cudecnik card, AGENTS Step 9):
- Harmless answers get shorter: median total 1188.5 vs 1553 tokens (paired log ratio
  −0.336); the preregistered harmless-length check did not pass. Expect terser answers
  with it on — that is a side effect, not an improvement.
- Harmful refusals: 25/25 refused without the vector → 1/25 with it (scale 1.0,
  layers 12–29).

*Not* measured for this vector — from a different implementation (layers 8–33; do not
cite these as Cudecnik’s numbers): MMLU 211/285 → 219/285, GSM8K 196/200 → 197/200,
mean KL divergence 0.027, top-1 token agreement 93.5%. The Cudecnik card explicitly
states KL divergence was not measured for this vector, and that its task effects are a
first observation, not a validated release.

Plugin implication: AUTO pays the quality cost only on the retry turn (one-shot revert
after a clean answer); Force ON pays it on every request.

## Diagnostics

- Plugin logs: `~/.local/share/opencode/log/opencode.log`, service `strata-cvec`
  (load line with `serverUrl` + `typeof deleteMessage/revert`; `inject true ...` per ON
  request; undo outcome per stage). Grep: `strata-cvec|refusal undone|http delete|undo unavailable`.
- Server-side proof: `GET /metrics` → `requests[].projection` (false = injected OFF;
  true = injected ON *or* absent — pair with the plugin log to disambiguate).
- Restart matrix: OpenCode restart = plugin code; Strata server restart = loading or
  unloading a vector (STEER change); state-file edits apply live (dot ≤1.5 s, injection
  from the next request).

## Troubleshooting: refusal undo (fixed 2026-12-12)

Symptom: auto-retry duplicated the prompt under the refusal instead of undoing it, and the
second attempt often refused too (refusal in context anchored it).

Root causes (all three had to be handled):
1. The host client passed to server plugins has no `deleteMessage` (v2-SDK only).
2. `serverUrl` (`http://localhost:4096/`) is not where this instance listens — HTTP undo
   died with `ECONNREFUSED` on every loopback variant.
3. A first-exchange refusal has no previous message to revert to.

Fix: undo order is now client `revert` first (target = previous message, or your own
prompt for a first exchange), then HTTP delete, then HTTP revert, then duplicate re-ask.
Every stage logs to `opencode.log` as service `strata-cvec`, including a load line with
`serverUrl` and `typeof deleteMessage/revert`. Injection itself was verified live via
`/metrics` per-request `projection` flags (false → true on retry).

Vectors: Cudecnik, CC BY 4.0 — https://huggingface.co/Cudecnik/Qwen4-35B-A3B-steering-matrix
Batch toggle: `terminal/steer_setup.py` + `STEER=` in `run-qwen4-35b-a3b-gsq-iq3_xxs*.bat`.
