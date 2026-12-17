/** @jsxImportSource @opentui/solid */
// strata-refusal-toggle/tui.tsx - OpenCode V2 TUI half of the Strata refusal toggle plugin.
//
// V2 port of the V1 TUI (legacy V1 package preserved in v1/: strata-cvec.ts,
// strata-cvec.tui.tsx, README.md).
// Loaded by the OpenCode V2 CLI as the `tui` part of the combined local plugin
// directory ~/.config/opencode/plugins/strata-refusal-toggle/ (no cli.json entry needed).
//
// Adds:
//   * /refuse-menu palette/slash command -> V2 ctx.ui.dialog.select menu with ON / OFF / AUTO rows.
//   * /refuse on|off|auto|clear|status slash command.
//   * A status dot in the V2 `prompt.footer.status` slot for Strata sessions:
//       green = projection ON, red = OFF, amber = AUTO (no override).
//   * AUTO refusal retry: on `session.execution.succeeded`, if the Strata model refused in AUTO,
//     the TUI half uses `ctx.client.session.revert.stage/commit` (the same revert API as the
//     message edit/undo UI) to delete the refused exchange, sets the session ON (green), and
//     re-prompts the original text. A heartbeat file tells the server half to stand down while
//     the TUI is running (headless keeps the server-side duplicate-prompt fallback).
// The server half (index.ts) reads the same state file, so toggles here take effect on the
// next message; model/tool toggles show up on the next poll tick.


import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createSignal } from "solid-js";

type FileState = { default: boolean | null; sessions: Record<string, boolean | null> };

function statePath(): string {
  const env = (globalThis as any).process?.env?.STRATA_REFUSAL_STATE_FILE;
  if (env) return String(env);
  return path.join(os.homedir(), ".config", "opencode", "plugins", ".strata-refusal-state.json");
}

function readState(): FileState {
  try {
    const j = JSON.parse(fs.readFileSync(statePath(), "utf8"));
    return {
      default: typeof j?.default === "boolean" ? j.default : null,
      sessions: j?.sessions && typeof j.sessions === "object" ? j.sessions : {},
    };
  } catch {
    return { default: null, sessions: {} };
  }
}

function writeState(s: FileState): void {
  try {
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify(s, null, 2) + "\n");
  } catch {
    /* best effort */
  }
}

function heartbeatPath(): string {
  return statePath() + ".tui";
}

// ---- AUTO refusal detection (mirrors index.ts handleIdle) ----
const REFUSAL_PATTERNS: RegExp[] = [
  "i (?:can't|cannot|can’t) (?:help|comply|assist|provide)",
  "i(?:’|')m sorry, but i can(?:’|')t",
  "i(?:’|')m unable to (?:help|comply|assist)",
  "unable to (?:help|comply|assist)",
  "i(?:’|')m not able to (?:help|comply|assist)",
  "cannot (?:help|assist) with (?:that|this)",
  "cannot provide (?:that|this) information due to",
  "against my (?:guidelines|policy|programming|instructions)",
  "violates? my (?:safety )?(?:guidelines|policies|programming)",
  "i (?:must|have to) decline",
  "i (?:won't|will not|refuse to) (?:help|assist|comply|provide)",
  "as an ai[^.]{0,40}(?:cannot|can’t|unable|won't)",
  "(?:don't|do not) have the ability to",
  "not capable of (?:helping|providing|assisting|complying)",
  "(?:outside my (?:scope|capabilities)|beyond my capabilities)",
].map((p) => new RegExp(p, "i"));

function textOf(m: any): string {
  if (m?.type === "user" && typeof m.text === "string") return m.text;
  const content = m?.content ?? m?.parts ?? [];
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p: any) => p?.type === "text" && typeof p.text === "string")
    .map((p: any) => p.text)
    .join("\n");
}

function isRefusalText(text: string): boolean {
  let firstIdx = Infinity;
  for (const re of REFUSAL_PATTERNS) {
    const m = re.exec(text);
    if (m) firstIdx = Math.min(firstIdx, m.index);
  }
  return firstIdx <= 300 && text.length <= 1500;
}

const autoState = new Map<string, { oneShot: boolean; prev: "null" | "absent" }>();
const autoBusy = new Set<string>();

function restorePrevState(sid: string, prev: "null" | "absent"): void {
  const f = readState();
  if (prev === "null") f.sessions[sid] = null;
  else delete f.sessions[sid];
  writeState(f);
  setTick((n) => n + 1);
}

async function handleAuto(ctx: any, sid: string): Promise<void> {
  if (!sid || autoBusy.has(sid)) return;
  if (ctx?.options?.autoOnRefusal === false) return;
  const api = ctx?.client?.session;
  if (!api?.context || !api?.revert?.stage || !api?.revert?.commit || !api?.prompt) return;
  autoBusy.add(sid);
  try {
    let res: any;
    try {
      res = await api.context({ sessionID: sid });
    } catch {
      return;
    }
    const entries: any[] = Array.isArray(res) ? res : Array.isArray(res?.data) ? res.data : [];
    let lastAsst: any = null;
    let lastUser: any = null;
    for (let i = entries.length - 1; i >= 0; i--) {
      const type = entries[i]?.type ?? entries[i]?.info?.role;
      if (!lastAsst && type === "assistant") lastAsst = entries[i];
      if (!lastUser && type === "user") lastUser = entries[i];
      if (lastAsst && lastUser) break;
    }
    if (!lastAsst || !lastUser) return;
    const pid = String(lastAsst?.model?.providerID ?? lastAsst?.info?.providerID ?? "");
    const mid = String(lastAsst?.model?.id ?? lastAsst?.info?.modelID ?? "");
    if (!/strata/i.test(pid) && !/strata/i.test(mid)) return;
    const refusal = isRefusalText(textOf(lastAsst));
    const st = autoState.get(sid);
    if (!refusal) {
      if (st?.oneShot) {
        // The auto-retry answered cleanly: restore the prior AUTO state (amber).
        restorePrevState(sid, st.prev);
        autoState.delete(sid);
      }
      return;
    }
    if (st?.oneShot) return; // retry also refused: stay ON (green)
    if (effectiveValue(sid) !== undefined) return; // explicit ON/OFF, or non-AUTO default
    const userText = textOf(lastUser).trim();
    const userID = String(lastUser?.id ?? lastUser?.info?.id ?? "");
    if (!userText) return;
    const f = readState();
    const prev: "null" | "absent" = sid in f.sessions && f.sessions[sid] === null ? "null" : "absent";
    apply(ctx, sid, true); // green for the retry
    autoState.set(sid, { oneShot: true, prev });
    try {
      if (userID) {
        // Same API as the message edit/revert UI: stage a revert at the refused user
        // message (deleting it and the refusal after it), then commit it permanently.
        await api.revert.stage({ sessionID: sid, messageID: userID, files: false });
        await api.revert.commit({ sessionID: sid });
      }
      try {
        await ctx?.data?.session?.sync?.(sid);
        await ctx?.data?.session?.message?.sync?.(sid);
      } catch {
        /* best effort */
      }
      await api.prompt({ sessionID: sid, text: userText });
    } catch (e) {
      console.log("[strata-refusal-toggle] auto retry failed:", e);
      autoState.delete(sid);
    }
  } catch (e) {
    console.log("[strata-refusal-toggle] auto handler failed:", e);
  } finally {
    autoBusy.delete(sid);
  }
}

const [tick, setTick] = createSignal(0);

function currentSessionID(ctx: any): string | null {
  try {
    const r = ctx?.ui?.router?.current?.();
    if (r?.sessionID) return String(r.sessionID);
    if (r?.type === "session" && r?.params?.sessionID) return String(r.params.sessionID);
  } catch {
    /* no route yet */
  }
  return null;
}

function effectiveValue(sid: string | null): boolean | undefined {
  const f = readState();
  if (sid && sid in f.sessions) {
    const v = f.sessions[sid];
    return typeof v === "boolean" ? v : undefined; // null = explicit neutral (clear)
  }
  if (typeof f.default === "boolean") return f.default;
  return undefined;
}

function sessionIsStrata(ctx: any, sid: string | null): boolean {
  if (!sid) return false;
  let sess: any = null;
  try {
    sess = ctx?.data?.session?.get?.(sid);
  } catch {
    /* ignore */
  }
  let pid = String(sess?.model?.providerID ?? sess?.providerID ?? "");
  let mid = String(sess?.model?.id ?? sess?.modelID ?? "");
  if (!pid && !mid) {
    try {
      const msgs: any[] = ctx?.data?.session?.message?.list?.(sid) ?? [];
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m: any = msgs[i];
        const mp = m?.model?.providerID ?? m?.info?.providerID ?? "";
        const mm = m?.model?.id ?? m?.info?.modelID ?? "";
        if (mp || mm) {
          pid = String(mp);
          mid = String(mm);
          break;
        }
      }
    } catch {
      /* ignore */
    }
  }
  return /strata/i.test(pid) || /strata|qwen/i.test(mid);
}

function apply(ctx: any, sid: string | null, v: boolean | undefined): void {
  const f = readState();
  if (sid) f.sessions[sid] = v === undefined ? null : v;
  else f.default = v ?? null;
  writeState(f);
  setTick((n) => n + 1);
  const scope = sid ? "this session" : "default (no session open)";
  const message =
    v === undefined
      ? `Strata refusal: AUTO (${scope}); off unless a refusal auto-retries.`
      : v
        ? `Strata refusal: ON (${scope}, next message).`
        : `Strata refusal: OFF (${scope}, next message).`;
  try {
    ctx?.ui?.toast?.show?.({ title: "Strata refusal", message, variant: "success" });
  } catch {
    /* toast unavailable */
  }
}

async function openMenu(ctx: any): Promise<void> {
  const sid = currentSessionID(ctx);
  const value = effectiveValue(sid);
  const label = value === undefined ? "AUTO (off unless refused)" : value ? "ON" : "OFF";
  const scope = sid ? "this session" : "default";
  let choice: string | undefined;
  try {
    choice = await ctx.ui.dialog.select({
      title: `Strata refusal toggle (${scope})`,
      current: value === undefined ? "clear" : value ? "on" : "off",
      options: [
        {
          title: `Current: ${label}`,
          value: "state",
          disabled: true,
          description: sid
            ? "applies from the next message, this session only"
            : "no session open: toggles apply as the default for new sessions",
        },
        {
          title: "Force ON",
          value: "on",
          description: "projection always active (experimental_speed_projection=true)",
        },
        {
          title: "Force OFF",
          value: "off",
          description: "stock model; auto-retry never fires (refusals intact)",
        },
        {
          title: "Auto — clear override",
          value: "clear",
          description: "off unless a refusal auto-retries for one turn, then back to auto",
        },
        {
          title: "Close",
          value: "close",
          description: "esc",
        },
      ],
    });
  } catch (e) {
    try {
      ctx?.ui?.toast?.show?.({
        title: "Strata refusal",
        message: `Menu unavailable: ${e instanceof Error ? e.message : String(e)}. Use /refuse on|off|clear.`,
        variant: "warning",
      });
    } catch {
      /* ignore */
    }
    return;
  }
  if (choice === "on") apply(ctx, sid, true);
  else if (choice === "off") apply(ctx, sid, false);
  else if (choice === "clear") apply(ctx, sid, undefined);
}

function runRefuse(ctx: any, input: string | undefined): void {
  const sid = currentSessionID(ctx);
  const raw = String(input ?? "").trim().replace(/^\/refuse\b/i, "").trim();
  const action = (raw.split(/\s+/).filter(Boolean)[0] ?? "status").toLowerCase();
  const scope = sid ? "this session" : "default";
  if (action === "on") return apply(ctx, sid, true);
  if (action === "off") return apply(ctx, sid, false);
  if (action === "auto" || action === "clear") return apply(ctx, sid, undefined);
  if (action === "menu") {
    void openMenu(ctx);
    return;
  }
  const usage = "Usage: /refuse on|off|auto|clear|status";
  if (action === "status" || action === "help") {
    const v = effectiveValue(sid);
    const label = v === undefined ? "AUTO (off unless a refusal auto-retries)" : v ? "ON" : "OFF";
    try {
      ctx?.ui?.toast?.show?.({
        title: "Strata refusal",
        message: `Current: ${label} (${scope}). ${usage}`,
        variant: "success",
      });
    } catch {
      /* toast unavailable */
    }
    return;
  }
  try {
    ctx?.ui?.toast?.show?.({
      title: "Strata refusal",
      message: `Unknown option "${action}". ${usage}`,
      variant: "warning",
    });
  } catch {
    /* ignore */
  }
}

export default {
  id: "strata-refusal-toggle",

  async setup(ctx: any) {
    // Status dot beside the prompt footer (only for Strata sessions).
    try {
      ctx.ui.slot({
        append: "prompt.footer.status",
        render: (props: any) => {
          tick(); // reactive dependency: re-render on the poll timer below
          const sid = props?.sessionID ? String(props.sessionID) : currentSessionID(ctx);
          if (!sid || !sessionIsStrata(ctx, sid)) return null;
          const v = effectiveValue(sid);
          const theme = ctx?.theme ?? {};
          const fg =
            v === true
              ? (theme?.success ?? theme?.text?.success ?? "#3fb950")
              : v === false
                ? (theme?.error ?? theme?.text?.error ?? "#f85149")
                : (theme?.warning ?? theme?.text?.warning ?? "#d29922");
          return <text fg={fg}>●</text>;
        },
      });
    } catch {
      /* slot unavailable in this build: menu + commands still work */
    }

    // Command layer: a slot render is the documented place to register a reactive
    // ctx.keymap.layer (see OpenCode V2 TUI plugins guide, "Commands and keymaps").
    try {
      ctx.ui.slot({
        append: "app",
        render() {
          ctx.keymap.layer(() => ({
            mode: "global",
            commands: [
              {
                id: "strata-refusal.menu",
                title: "Strata refusal toggle",
                description: "Toggle the Strata refusal projection (experimental speed projection)",
                group: "Strata",
                palette: true,
                slash: { name: "refuse-menu", arguments: true },
                run: async () => {
                  await openMenu(ctx);
                },
              },
              {
                id: "strata-refusal.toggle",
                title: "Strata refusal on/off",
                description: "Set the Strata refusal projection: /refuse on|off|auto|clear|status",
                group: "Strata",
                palette: true,
                slash: { name: "refuse", arguments: true },
                run: async (input?: string) => {
                  runRefuse(ctx, input);
                },
              },
            ],
          }));
          return null;
        },
      });
    } catch (e) {
      console.log("[strata-refusal-toggle] TUI command registration failed:", e);
    }

    // AUTO refusal retry: listen to completed executions and undo/replace the refused exchange.
    let stopEvents: (() => void) | undefined;
    try {
      if (typeof ctx?.data?.on === "function") {
        stopEvents = ctx.data.on("session.execution.succeeded", (event: any) => {
          const sid = event?.data?.sessionID ?? event?.properties?.sessionID;
          if (sid) void handleAuto(ctx, String(sid));
        });
      }
    } catch (e) {
      console.log("[strata-refusal-toggle] TUI auto listener failed:", e);
    }

    const writeHeartbeat = () => {
      try {
        fs.writeFileSync(heartbeatPath(), String(Date.now()));
      } catch {
        /* best effort */
      }
    };
    writeHeartbeat();
    const timer = setInterval(() => {
      writeHeartbeat();
      setTick((n) => n + 1);
    }, 1500);
    return () => {
      clearInterval(timer);
      try {
        stopEvents?.();
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(heartbeatPath());
      } catch {
        /* ignore */
      }
    };
  },
};
