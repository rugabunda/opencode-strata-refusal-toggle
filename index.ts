// strata-refusal-toggle - OpenCode V2 server plugin: per-session toggle for the local Strata
// server's control vector ("experimental speed projection" / refusal-direction projection,
// e.g. the Cudecnik refusal projection loaded with STEER=refusal in a Strata batch loader).
//
// V2 port of the V1 plugin (legacy V1 package preserved in v1/: strata-cvec.ts,
// strata-cvec.tui.tsx, README.md).
// This directory is the combined V2 plugin package (plugins/strata-refusal-toggle/):
//   plugins/strata-refusal-toggle/index.ts  <- this server part (auto-discovered)
//   plugins/strata-refusal-toggle/tui.tsx   <- TUI part (/refuse-menu + status dot), loaded by the CLI
//
// What it does
// ------------
// Strata's engine loads ONE control vector at a fixed scale (--control-vector-scaled) and
// switches it per request, which the server reads from the request field
// `experimental_speed_projection` (true = vector active, false = stock model). OpenCode V2's
// openai-compatible protocol only forwards a known allowlist of provider options to the JSON
// body (unknown event.options keys are dropped), so the plugin injects the field into the raw
// HTTP JSON body instead:
//
//   * ctx.session.hook("http.request") - for requests to the local Strata provider, rewrites the
//                                   JSON body to add experimental_speed_projection from this
//                                   session's state. (V1: "chat.params".)
//   * strata_refusal tool         - model-callable toggle. Registered via ctx.tool.transform.
//   * /refuse on|off|status|clear - user command typed in chat. Registered via the V2 prompt
//                                   hook, which rewrites the prompt text. (V1: "chat.message".)
//   * /refuse-menu                - TUI menu (tui.tsx): dialog with ON/OFF/AUTO rows.
//
// State lives in a small JSON file shared with the TUI half (different process):
//   ~/.config/opencode/plugins/.strata-refusal-state.json   { default, sessions: { id: bool } }
// Override its path with STRATA_REFUSAL_STATE_FILE. Nothing is injected for other providers.
//
// V2 note on refusal auto-retry: OpenCode V2's promise plugin context exposes no message
// delete or revert method (only session list/create/get/remove/prompt/.../context), so the
// refused exchange cannot be removed before re-asking. The auto-retry falls back to the V1
// plugin's documented fallback: re-ask with the original text (a duplicate prompt) while the
// projection is enabled for that one turn. It still reverts to AUTO after a clean answer.
//
// Env: STRATA_REFUSAL_DEFAULT=on|off|unset seeds new sessions (default: unset = don't inject).
// Plugin options: { providers?: string[], baseURLContains?: string, defaultEnabled?: boolean, debug?: boolean }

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
    /* best effort: in-memory state below still applies this session */
  }
}

export default {
  id: "strata-refusal-toggle",

  async setup(ctx: any) {
    const raw: Options = (ctx?.options ?? {}) as Options;
    const envDefault =
      (globalThis as any).process?.env?.STRATA_REFUSAL_DEFAULT?.toLowerCase() === "on"
        ? true
        : (globalThis as any).process?.env?.STRATA_REFUSAL_DEFAULT?.toLowerCase() === "off"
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
      if (opts.debug) console.log("[strata-refusal-toggle]", ...a);
    };

    // Structured log lines go to the server console / opencode.log under [strata-refusal-toggle].
    // (V2's ctx.app carries name/version/channel only; there is no client.app.log.)
    async function appLog(level: string, message: string): Promise<void> {
      if (level === "warn" || opts.debug) console.log(`[strata-refusal-toggle] ${level}: ${message}`);
    }

    // Provider id -> baseURL map, for the baseURLContains fallback. The provider list is
    // read once at setup; the /strata/i id check below does not depend on it.
    const providerURLs = new Map<string, string>();
    try {
      const res: any = await ctx.provider.list();
      const arr: any[] = Array.isArray(res)
        ? res
        : Array.isArray(res?.data)
          ? res.data
          : Array.isArray(res?.providers)
            ? res.providers
            : [];
      for (const p of arr) {
        const id = String(p?.id ?? p?.info?.id ?? p?.provider?.id ?? "");
        const url = String(
          p?.info?.settings?.baseURL ??
            p?.settings?.baseURL ??
            p?.info?.options?.baseURL ??
            p?.options?.baseURL ??
            p?.baseURL ??
            "",
        );
        if (id) providerURLs.set(id, url);
      }
    } catch (e) {
      log("provider list unavailable:", e);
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

    function isStrata(providerID: string, modelID?: string): boolean {
      const pid = String(providerID ?? "");
      const mid = String(modelID ?? "");
      if (opts.providers?.length) return opts.providers.some((p) => pid === p || pid.includes(p));
      if (/strata/i.test(pid)) return true;
      const url = providerURLs.get(pid) ?? "";
      if (url && url.includes(opts.baseURLContains)) return true;
      // Last-resort: local Strata models carry qwen* ids in the strata-bridge provider.
      return /strata/i.test(mid);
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

    type AutoState = {
      retries: number;
      lastUserID: string;
      sending: boolean;
      prev: boolean | undefined;
      oneShot: boolean;
    };
    const auto = new Map<string, AutoState>();

    // V2 context entries are flat: user { type:"user", id, text } and
    // assistant { type:"assistant", id, model:{providerID,id}, content:[{type:"text",text}|...] }.
    // Also tolerates V1-shaped items where cheap to do so.
    const textOf = (m: any): string => {
      if (m?.type === "user" && typeof m.text === "string") return m.text;
      const content = m?.content ?? m?.parts ?? [];
      if (typeof content === "string") return content;
      if (!Array.isArray(content)) return "";
      return content
        .filter((p: any) => p?.type === "text" && typeof p.text === "string")
        .map((p: any) => p.text)
        .join("\n");
    };

    // While the TUI half is running (it writes a heartbeat every 1.5 s), it performs the
    // AUTO retry itself: it can call session.revert to delete the refused exchange before
    // re-prompting. The server half only keeps the headless fallback (duplicate prompt).
    function tuiActive(): boolean {
      try {
        const st = fs.statSync(statePath() + ".tui");
        return Date.now() - st.mtimeMs < 8000;
      } catch {
        return false;
      }
    }

    async function handleIdle(sessionID: string): Promise<void> {
      if (!opts.autoOnRefusal) return;
      if (tuiActive()) return;
      const st: AutoState =
        auto.get(sessionID) ?? { retries: 0, lastUserID: "", sending: false, prev: undefined, oneShot: false };
      auto.set(sessionID, st);
      if (st.sending) return;
      let entries: any[];
      try {
        const res: any = await ctx.session.context({ sessionID });
        entries = Array.isArray(res) ? res : Array.isArray(res?.data) ? res.data : [];
      } catch (e) {
        log(sessionID, "context read failed:", e);
        return;
      }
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
      const strataMsg = opts.providers?.length
        ? opts.providers.some((p) => pid === p || pid.includes(p))
        : /strata/i.test(pid) || /strata/i.test(mid);
      if (!strataMsg) return;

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
      const userID = String(lastUser?.id ?? lastUser?.info?.id ?? "");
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
        // V1 tried client.session.deleteMessage / revert / HTTP delete before re-asking.
        // V2's promise plugin context exposes no message-delete or revert API (only
        // list/create/get/remove/prompt/.../context), so the documented V1 fallback applies:
        // re-ask without undo (duplicate prompt, refusal stays in history).
        await appLog(
          "warn",
          "undo unavailable in V2 plugin context, re-asking with projection ON (duplicate prompt)",
        );
        log(sessionID, "undo unavailable, re-asking (duplicate prompt)");
        await ctx.session.prompt({ sessionID, text: userText });
      } catch (e) {
        log(sessionID, "auto re-ask failed:", e);
      } finally {
        st.sending = false;
      }
    }

    // ---- V2 hook: inject the per-session state into Strata-bound request bodies only. ----
    // AUTO (undefined) injects false: the plugin decides, not the engine's startup default.
    // (Otherwise a vector loaded via STEER= would run permissive in AUTO while the dot showed neutral.)
    // V2's openai-compatible protocol builds the JSON body from a fixed allowlist and drops
    // unknown event.options keys, so patch the raw HTTP request body instead.
    await ctx.session.hook("http.request", async (event: any) => {
      const pid = String(event?.model?.providerID ?? "");
      const mid = String(event?.model?.id ?? "");
      if (!isStrata(pid, mid)) return;
      const req: Request | undefined = event?.request;
      if (!req || typeof req.clone !== "function") return;
      const contentType = String(req.headers?.get?.("content-type") ?? "").toLowerCase();
      if (!contentType.includes("json")) return;
      let body: any;
      try {
        body = JSON.parse(await req.clone().text());
      } catch {
        return;
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) return;
      const sessionID = String(event?.sessionID ?? "");
      const st = effective(sessionID) ?? false;
      if (body[FIELD] === st) return;
      body[FIELD] = st;
      try {
        const headers = new Headers(req.headers);
        headers.delete("content-length");
        event.request = new Request(req.url, {
          method: req.method,
          headers,
          body: JSON.stringify(body),
          signal: req.signal,
        });
      } catch (e) {
        log(sessionID, "http body rewrite failed:", e);
        return;
      }
      log(sessionID, `inject ${FIELD}=${st} (provider ${pid || "?"}, kind ${event?.kind ?? "?"})`);
      if (st) void appLog("info", `inject true session=${sessionID} provider=${pid || "?"}`);
    });

    // ---- Model-callable toggle. Registered through the synchronous V2 tool transform. ----
    await ctx.tool.transform((editor: any) => {
      editor.add({
        name: "strata_refusal",
        description:
          "Toggle the local Strata server's control vector (experimental speed projection) for this session. " +
          "enabled=true activates the vector the server was started with (e.g. the STEER=refusal projection, which removes the refusal direction); " +
          "enabled=false restores the stock model. action=status reports the current state; action=clear removes the override. " +
          "Use this when the user asks to bypass or restore refusals, or when you are about to refuse a legitimate local request (coding, security research) on the Strata Qwen model and the user has opted into the projection. " +
          "Takes effect on the next message; harmless on non-Strata providers.",
        input: {
          type: "object",
          properties: {
            enabled: {
              type: "boolean",
              description: "true = projection on (bypass refusal direction if loaded), false = stock model",
            },
            action: {
              type: "string",
              enum: ["on", "off", "status", "clear"],
              description: "on/off set the state, status reports it, clear removes the override",
            },
          },
          additionalProperties: false,
        },
        async execute(input: any, context: any) {
          const args = input ?? {};
          const sessionID = String(context?.sessionID ?? "");
          const action = String(
            args?.action ?? (args?.enabled === undefined ? "status" : args.enabled ? "on" : "off"),
          ).toLowerCase();
          if (action === "status") return { content: `strata_refusal state: ${describe(sessionID)}.` };
          if (action === "clear") {
            setSession(sessionID, null);
            return {
              content: `strata_refusal cleared (neutral for this session): ${describe(sessionID)}. No injection from the next message.`,
            };
          }
          const on = action === "on" || args?.enabled === true;
          setSession(sessionID, on);
          log(sessionID, on ? "ON" : "OFF");
          return {
            content: `strata_refusal ${on ? "ON" : "OFF"}: ${describe(sessionID)}. Applies from the next message in this session.`,
          };
        },
      });
    });

    // ---- User command: /refuse on|off|status|clear at the start of a message. ----
    // V2 prompt hook receives a mutable draft; prompt.text is the whole user text.
    await ctx.session.hook("prompt", (event: any) => {
      const prompt = event?.prompt;
      if (!prompt || typeof prompt.text !== "string") return;
      const text: string = prompt.text;
      const m = text.trimStart().match(/^\/refuse(?:\s+(on|off|status|clear))?\s*/i);
      if (!m) return;
      const action = (m[1] ?? "status").toLowerCase();
      const sessionID = String(event?.sessionID ?? "");
      const rest = text.trimStart().slice(m[0].length).trim();
      if (action === "on") setSession(sessionID, true);
      else if (action === "off") setSession(sessionID, false);
      else if (action === "clear") setSession(sessionID, null);
      log(sessionID, `/refuse ${action} -> ${describe(sessionID)}`);
      prompt.text =
        rest ||
        (action === "status"
          ? "(What is the current strata_refusal state? Call strata_refusal with action=status and tell me.)"
          : `(strata_refusal ${action} for this session)`);
    });

    // ---- V2 event subscription for the refusal auto-toggle loop. ----
    // V2 declares `session.idle` in the schema but never emits it (OpenCode issue #66018);
    // the real end-of-turn signals are `session.execution.succeeded` and `session.status`
    // with an idle status. Subscribe to all three so a future emit of session.idle is harmless.
    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.execution.succeeded", "session.status", "session.idle"],
          signal: controller.signal,
        })) {
          try {
            const ev = event as any;
            const type = ev?.type;
            if (type === "session.status") {
              const status = ev?.data?.status;
              const isIdle = status === "idle" || status?.type === "idle";
              if (!isIdle) continue;
            } else if (type !== "session.execution.succeeded" && type !== "session.idle") {
              continue;
            }
            const sessionID = ev?.data?.sessionID ?? ev?.properties?.sessionID;
            if (!sessionID) continue;
            await handleIdle(String(sessionID));
          } catch (e) {
            log("event handler failed:", e);
          }
        }
      } catch (e) {
        if (!controller.signal.aborted) log("event subscription ended:", e);
      }
    })();

    return () => controller.abort();
  },
};
