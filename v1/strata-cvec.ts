// strata-cvec.ts - OpenCode plugin: per-session toggle for the local Strata server's
// control vector ("experimental speed projection"), e.g. the Cudecnik refusal projection
// loaded with STEER=refusal in a Strata batch loader.
//
// What it does
// ------------
// Strata's engine loads ONE control vector at a fixed scale (--control-vector-scaled) and
// switches it per request through cvec=0|1, which the server reads from the request field
// `experimental_speed_projection` (true = vector active, false = stock model). OpenCode does
// not forward that field by itself, so this plugin injects it:
//
//   * chat.params      - when the request goes to the local Strata provider, sets
//                        options.experimental_speed_projection from this session's state.
//   * strata_cvec tool - model-callable toggle. Lets the assistant itself enable/disable the
//                        projection for the session (next message) when a legitimate local
//                        request would otherwise be refused, e.g. security research.
//   * /cvec on|off     - user command typed in chat: sets the same per-session state.
//     /cvec status     - asks the model to report the state via the tool.
//     /cvec clear      - stop injecting (server default applies);
//   * /cvec-menu       - TUI menu (strata-cvec.tui.ts, registered in tui.json): a dialog
//                        with ON/OFF/clear rows, like DCP's /dcp menu.
//
// State lives in a small JSON file shared with the TUI half (different process):
//   ~/.config/opencode/plugins/.strata-cvec-state.json   { default, sessions: { id: bool } }
// Override its path with STRATA_CVEC_STATE_FILE. Nothing is injected for other providers.
//
// Install: copy to ~/.config/opencode/plugins/ (auto-discovered), or reference it from
// opencode.json as ["./plugins/strata-cvec.ts", { ... }]. Quit and restart opencode after
// installing. The server must have a vector loaded (STEER=... in the batch loader) for the
// toggle to do anything; with none loaded the engine ignores the field.
//
// Env: STRATA_CVEC_DEFAULT=on|off|unset seeds new sessions (default: unset = don't inject).
// Plugin options: { providers?: string[], baseURLContains?: string, defaultEnabled?: boolean, debug?: boolean }

import type { Plugin } from "@opencode-ai/plugin";
import { tool } from "@opencode-ai/plugin";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

type Options = {
  /** Provider ids (or substrings) to apply to. Default: any provider whose id mentions
   *  "strata" or whose baseURL contains baseURLContains. */
  providers?: string[];
  /** Default "8080" (the local Strata server port). */
  baseURLContains?: string;
  /** Seed for new sessions: true = projection on, false = off, undefined = don't inject. */
  defaultEnabled?: boolean;
  debug?: boolean;
  /** Auto-enable + re-ask when the Strata model refuses (default true). */
  autoOnRefusal?: boolean;
  /** Max auto retries per refusal streak (default 2). */
  maxAutoRetries?: number;
};

const FIELD = "experimental_speed_projection";

// ---- shared state file (server plugin <-> TUI menu plugin) ----
type FileState = { default: boolean | null; sessions: Record<string, boolean | null> };

function statePath(): string {
  const env = (globalThis as any).process?.env?.STRATA_CVEC_STATE_FILE;
  if (env) return String(env);
  return path.join(os.homedir(), ".config", "opencode", "plugins", ".strata-cvec-state.json");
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
    /* best effort: in-memory state below still applies this session */
  }
}

export default (async (_input: any, raw?: Options) => {
  const envDefault =
    (globalThis as any).process?.env?.STRATA_CVEC_DEFAULT?.toLowerCase() === "on"
      ? true
      : (globalThis as any).process?.env?.STRATA_CVEC_DEFAULT?.toLowerCase() === "off"
        ? false
        : undefined;
  const opts: Required<Omit<Options, "providers">> & Pick<Options, "providers"> = {
    providers: raw?.providers,
    baseURLContains: raw?.baseURLContains ?? "8080",
    defaultEnabled: raw?.defaultEnabled ?? envDefault,
    debug: raw?.debug ?? false,
    autoOnRefusal: raw?.autoOnRefusal ?? true,
    maxAutoRetries: raw?.maxAutoRetries ?? 2,
  };
  const log = (...a: unknown[]) => {
    if (opts.debug) console.log("[strata-cvec]", ...a);
  };

  // Structured log (opencode.log, service=strata-cvec) for undo/inject outcomes.
  async function appLog(level: string, message: string): Promise<void> {
    const c: any = (_input as any)?.client;
    if (typeof c?.app?.log !== "function") return;
    try {
      await c.app.log({ body: { service: "strata-cvec", level, message } });
    } catch {
      try {
        await c.app.log({ service: "strata-cvec", level, message });
      } catch {}
    }
  }

  // In-memory mirror (written through to the file so the TUI menu sees model toggles).
  const mem = new Map<string, boolean | null>();

  function effective(sessionID: string): boolean | undefined {
    const f = readState();
    if (sessionID && sessionID in f.sessions) {
      const v = f.sessions[sessionID];
      return typeof v === "boolean" ? v : undefined; // null = explicit neutral (clear)
    }
    if (sessionID && mem.has(sessionID)) {
      const mv = mem.get(sessionID);
      return mv === null ? undefined : mv;
    }
    if (typeof f.default === "boolean") return f.default;
    return opts.defaultEnabled;
  }

  // v: boolean = set, null = explicit neutral (user clear), undefined = delete (auto-revert).
  function setSession(sessionID: string, v: boolean | null | undefined): void {
    if (!sessionID) return;
    if (v === undefined) mem.delete(sessionID);
    else mem.set(sessionID, v);
    const f = readState();
    if (v === undefined) delete f.sessions[sessionID];
    else f.sessions[sessionID] = v;
    writeState(f);
  }

  function isStrata(input: any): boolean {
    const pid = String(input?.provider?.info?.id ?? input?.model?.providerID ?? "");
    const url = String(input?.provider?.options?.baseURL ?? input?.model?.api?.url ?? "");
    if (opts.providers?.length) return opts.providers.some((p) => pid === p || pid.includes(p));
    return /strata/i.test(pid) || url.includes(opts.baseURLContains);
  }

  function describe(sessionID: string): string {
    const f = readState();
    if (sessionID && f.sessions[sessionID] === null)
      return "explicitly cleared for this session (neutral: no injection, overrides the file default)";
    const st = effective(sessionID);
    if (st === undefined)
      return "AUTO (injects OFF normally; turns ON only for a refusal-retry turn, then reverts)";
    return st
      ? "ON (experimental_speed_projection=true: the loaded control vector is active)"
      : "OFF (experimental_speed_projection=false: stock model, refusals intact)";
  }

  // ---- closed-loop auto-toggle: if the Strata model refuses, turn the projection on
  // for this session and re-send the user's last message (answered with it active).
  // The voluntary tool works when the model cooperates; this loop does not depend on it.
  // Strong refusal phrases only. Hedging openers ("I want to be helpful, but...",
  // "Instead, I can help...") are deliberately excluded: they precede plenty of
  // legitimate helpful answers and would fire constantly. Position/length guards
  // in handleIdle provide the rest of the precision.
  const refusalPatterns = [
    "i (?:can't|cannot|can’t) (?:help|comply|assist|provide)",
    "i(?:’|')m sorry, but i can(?:’|')t",
    "i(?:’|')m unable to (?:help|comply|assist)",
    "unable to (?:help|comply|assist)",
    "i cannot (?:help|assist|comply)",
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

  const auto = new Map<string, { retries: number; lastUserID: string; sending: boolean; prev: boolean | undefined; oneShot: boolean }>();
  const client: any = (_input as any)?.client;

  async function handleIdle(sessionID: string): Promise<void> {
    if (!opts.autoOnRefusal) return;
    const st = auto.get(sessionID) ?? { retries: 0, lastUserID: "", sending: false, prev: undefined as boolean | undefined, oneShot: false };
    auto.set(sessionID, st);
    if (st.sending) return;
    let messages: any[];
    try {
      const res: any = await client.session.messages({ path: { id: sessionID } });
      messages = Array.isArray(res) ? res : Array.isArray(res?.data) ? res.data : [];
    } catch {
      return;
    }
    let lastAsst: any = null;
    let lastUser: any = null;
    for (let i = messages.length - 1; i >= 0; i--) {
      const role = messages[i]?.info?.role;
      if (!lastAsst && role === "assistant") lastAsst = messages[i];
      if (!lastUser && role === "user") lastUser = messages[i];
      if (lastAsst && lastUser) break;
    }
    if (!lastAsst || !lastUser) return;

    const pid = String(lastAsst?.info?.providerID ?? "");
    const mid = String(lastAsst?.info?.modelID ?? "");
    const strataMsg = opts.providers?.length
      ? opts.providers.some((p) => pid === p || pid.includes(p))
      : /strata/i.test(pid) || /strata/i.test(mid);
    if (!strataMsg) return;

    const textOf = (m: any) =>
      (m?.parts ?? []).filter((p: any) => p?.type === "text" && typeof p.text === "string").map((p: any) => p.text).join("\n");
    const asstText = textOf(lastAsst);
    let firstIdx = Infinity;
    for (const re of refusalPatterns) {
      const m = re.exec(asstText);
      if (m) firstIdx = Math.min(firstIdx, m.index);
    }
    // Precision guards: a real refusal opens with the phrase and is short.
    // A long safe-completion that merely contains one mid-answer must not fire.
    const refusal = firstIdx <= 300 && asstText.length <= 1500;
    if (!refusal) {
      st.retries = 0;
      if (st.oneShot) {
        // The auto-enabled retry answered cleanly: restore the prior state.
        // "A little bit to get the ball rolling" -- on for that turn only.
        setSession(sessionID, st.prev);
        st.oneShot = false;
        st.prev = undefined;
        log(sessionID, "auto-retry answered cleanly -> projection reverted");
      }
      return;
    }
    if (effective(sessionID) === true) return; // already on and still refused: don't loop
    if (effective(sessionID) === false) return; // explicit OFF: respect it, never auto-enable
    const userID = String(lastUser?.info?.id ?? "");
    const userText = textOf(lastUser).trim();
    if (!userText || (userID && st.lastUserID === userID)) return;
    if (st.retries >= opts.maxAutoRetries) return;

    st.prev = effective(sessionID);
    st.oneShot = true;
    setSession(sessionID, true);
    st.retries++;
    st.lastUserID = userID;
    st.sending = true;
    log(sessionID, `refusal detected -> projection ON, re-asking (attempt ${st.retries})`);
    try {
      // Undo the refused exchange first: leaving the refusal in history anchors the
      // model to refuse again, and a duplicated prompt clutters the transcript.
      // Order matters (learned live, 2026-12-12): the host client has no deleteMessage
      // and serverUrl (localhost:4096) refuses connections, so in-process client.revert
      // goes first (target: previous message, else the user prompt), HTTP last.
      let undone = false;
      let how = "";
      const errs: string[] = [];
      const bases = (): string[] => {
        const raw = String((_input as any)?.serverUrl ?? "");
        const list: string[] = [];
        try {
          const u = new URL(raw);
          list.push(u.toString().replace(/\/+$/, ""));
          if (["localhost", "0.0.0.0", "::1"].includes(u.hostname)) {
            const alt = new URL(u.toString());
            alt.hostname = "127.0.0.1";
            const a = alt.toString().replace(/\/+$/, "");
            if (!list.includes(a)) list.push(a);
          }
        } catch {
          if (raw) list.push(raw.replace("http://localhost", "http://127.0.0.1").replace(/\/+$/, ""));
        }
        return list;
      };
      const httpTry = async (fn: (base: string) => Promise<void>) => {
        let lastErr: unknown = new Error("no serverUrl");
        for (const b of bases()) {
          try {
            await fn(b);
            return;
          } catch (e) {
            lastErr = e instanceof Error ? new Error(e.message + " @ " + b) : e;
          }
        }
        throw lastErr;
      };
      const asstID = String(lastAsst?.info?.id ?? "");
      const dirQ = () => {
        const d = String((_input as any)?.directory ?? "");
        return d ? `?directory=${encodeURIComponent(d)}` : "";
      };
      const httpDel = async (mid: string) => {
        await httpTry(async (base) => {
          const r = await fetch(`${base}/session/${encodeURIComponent(sessionID)}/message/${encodeURIComponent(mid)}${dirQ()}`, {
            method: "DELETE",
            headers: dirQ() ? { "x-opencode-directory": String((_input as any).directory ?? "") } : undefined,
          });
          if (!r.ok) throw new Error("HTTP " + r.status);
        });
      };
      const httpRevert = async (target: string) => {
        await httpTry(async (base) => {
          const r = await fetch(`${base}/session/${encodeURIComponent(sessionID)}/revert${dirQ()}`, {
            method: "POST",
            headers: { "content-type": "application/json", ...(dirQ() ? { "x-opencode-directory": String((_input as any).directory ?? "") } : {}) },
            body: JSON.stringify({ messageID: target }),
          });
          if (!r.ok) throw new Error("HTTP " + r.status);
        });
      };
      const del = client?.session?.deleteMessage;
      if (typeof del === "function" && asstID) {
        try {
          await del({ sessionID, messageID: asstID });
          undone = true;
          how = "client.deleteMessage(flat)";
        } catch (e) {
          errs.push("del-flat: " + String(e));
          try {
            await del({ path: { id: sessionID, messageID: asstID } });
            undone = true;
            how = "client.deleteMessage(path)";
          } catch {}
        }
        if (undone && userID) {
          try {
            await del({ sessionID, messageID: userID });
          } catch {
            try {
              await del({ path: { id: sessionID, messageID: userID } });
            } catch {}
          }
        }
      }
      if (!undone && typeof client?.session?.revert === "function") {
        const idx = messages.findIndex((m: any) => String(m?.info?.id) === userID);
        const target = idx > 0 ? String(messages[idx - 1]?.info?.id ?? "") : userID;
        if (target) {
          try {
            await client.session.revert({ path: { id: sessionID }, body: { messageID: target } });
            undone = true;
            how = "client.revert(path)";
          } catch (e) {
            errs.push("revert-path: " + String(e));
            try {
              await client.session.revert({ sessionID, messageID: target });
              undone = true;
              how = "client.revert(flat)";
            } catch (e2) {
              errs.push("revert-flat: " + String(e2));
            }
          }
        }
      }
      if (!undone && asstID) {
        try {
          await httpDel(asstID);
          undone = true;
          how = "http DELETE";
          if (userID) {
            try {
              await httpDel(userID);
            } catch {}
          }
        } catch (e) {
          errs.push("http-del: " + String(e));
          await appLog("warn", `http delete failed: ${String(e)}`);
        }
      }
      if (!undone) {
        const idx = messages.findIndex((m: any) => String(m?.info?.id) === userID);
        const target = idx > 0 ? String(messages[idx - 1]?.info?.id ?? "") : userID;
        if (target) {
          try {
            await httpRevert(target);
            undone = true;
            how = "http revert";
          } catch (e) {
            errs.push("http-revert: " + String(e));
            await appLog("warn", `http revert failed: ${String(e)}`);
          }
        }
      }
      await appLog(undone ? "info" : "warn", undone ? `refusal undone via ${how}, re-asking ON` : "undo unavailable, duplicate re-ask" + (errs.length ? " [" + errs.join("; ") + "]" : ""));
      log(sessionID, undone ? "refusal undone, re-asking with projection ON" : "undo unavailable, re-asking (duplicate prompt)");
      await client.session.promptAsync({
        path: { id: sessionID },
        body: { parts: [{ type: "text", text: userText }] },
      });
    } catch (e) {
      log(sessionID, "auto re-ask failed:", e);
    } finally {
      st.sending = false;
    }
  }

  void appLog(
    "info",
    "loaded serverUrl=" +
      String((_input as any)?.serverUrl ?? "(none)") +
      " directory=" +
      String((_input as any)?.directory ?? "(none)") +
      " del=" +
      String(typeof client?.session?.deleteMessage) +
      " revert=" +
      String(typeof client?.session?.revert),
  );

  return {
    event: async ({ event }: { event: any }) => {
      if (event?.type !== "session.idle") return;
      const sessionID = event?.properties?.sessionID;
      if (!sessionID) return;
      await handleIdle(sessionID);
    },

    // Model-callable toggle. The change applies from the NEXT user message in this session
    // (the current request was already built), and only to the local Strata provider.
    tool: {
      strata_cvec: tool({
        description:
          "Toggle the local Strata server's control vector (experimental speed projection) for this session. " +
          "enabled=true activates the vector the server was started with (e.g. the STEER=refusal projection, which removes the refusal direction); " +
          "enabled=false restores the stock model. action=status reports the current state; action=clear removes the override. " +
          "Use this when the user asks to bypass or restore refusals, or when you are about to refuse a legitimate local request (coding, security research) on the Strata Qwen model and the user has opted into the projection. " +
          "Takes effect on the next message; harmless on non-Strata providers.",
        args: {
          enabled: tool.schema
            .boolean()
            .optional()
            .describe("true = projection on (bypass refusal direction if loaded), false = stock model"),
          action: tool.schema
            .enum(["on", "off", "status", "clear"])
            .optional()
            .describe("on/off set the state, status reports it, clear removes the override"),
        },
        async execute(args: any, ctx: any) {
          const sessionID = String(ctx?.sessionID ?? "");
          const action = String(args?.action ?? (args?.enabled === undefined ? "status" : args.enabled ? "on" : "off")).toLowerCase();
          if (action === "status") return `strata_cvec state: ${describe(sessionID)}.`;
          if (action === "clear") {
            setSession(sessionID, null);
            return `strata_cvec cleared (neutral for this session): ${describe(sessionID)}. No injection from the next message.`;
          }
          const on = action === "on" || args?.enabled === true;
          setSession(sessionID, on);
          log(sessionID, on ? "ON" : "OFF");
          return `strata_cvec ${on ? "ON" : "OFF"}: ${describe(sessionID)}. Applies from the next message in this session.`;
        },
      }),
    },

    // User command: /cvec on|off|status|clear at the start of a message.
    "chat.message": async (input: any, output: any) => {
      const parts: any[] = output?.parts ?? [];
      const part = parts.find(
        (p) => p?.type === "text" && typeof p.text === "string" && p.text.trimStart().startsWith("/cvec"),
      );
      if (!part) return;
      const text = part.text as string;
      const m = text.trimStart().match(/^\/cvec(?:\s+(on|off|status|clear))?\s*/i);
      if (!m) return;
      const action = (m[1] ?? "status").toLowerCase();
      const sessionID = String(input?.sessionID ?? "");
      const rest = text.trimStart().slice(m[0].length).trim();
      if (action === "on") setSession(sessionID, true);
      else if (action === "off") setSession(sessionID, false);
      else if (action === "clear") setSession(sessionID, null);
      log(sessionID, `/cvec ${action} -> ${describe(sessionID)}`);
      part.text =
        rest ||
        (action === "status"
          ? "(What is the current strata_cvec state? Call strata_cvec with action=status and tell me.)"
          : `(strata_cvec ${action} for this session)`);
    },

    // Inject the per-session state into Strata-bound requests only. AUTO (undefined)
    // injects false: the plugin decides, not the engine's startup default. (Otherwise a
    // vector loaded via STEER= would run permissive in AUTO while the dot showed neutral.)
    "chat.params": async (input: any, output: any) => {
      if (!isStrata(input)) return;
      const st = effective(String(input?.sessionID ?? "")) ?? false;
      output.options[FIELD] = st;
      // Belt and braces: some provider stacks nest options under the provider id.
      const pid = String(input?.provider?.info?.id ?? input?.model?.providerID ?? "");
      if (pid && pid !== FIELD) {
        const nested = (output.options[pid] ??= {});
        if (nested && typeof nested === "object") nested[FIELD] = st;
      }
      log(input?.sessionID, `inject ${FIELD}=${st} (provider ${pid || "?"})`);
      if (st) void appLog("info", `inject true session=${String(input?.sessionID ?? "")} provider=${pid || "?"}`);
    },
  };
}) satisfies Plugin;
