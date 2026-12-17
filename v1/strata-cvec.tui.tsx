/** @jsxImportSource @opentui/solid */
// strata-cvec.tui.tsx - TUI half of the Strata cvec toggle plugin.
// Opens a menu (like DCP's /dcp panel) from /cvec-menu: rows for ON / OFF / clear,
// showing the current per-session state. The server half (strata-cvec.ts) reads the
// same state file, so a toggle here takes effect on the next message.
//
// Also renders a status dot in the session prompt's right slot: green = projection ON,
// red = OFF, muted = no override (server default).
//
// Registered in ~/.config/opencode/tui.json as "./tui/strata-cvec.tui.tsx".
// IMPORTANT: this file must NOT live in ~/.config/opencode/plugins/ -- that directory is
// auto-discovered as SERVER plugins, and loading this TUI-only module there crashes startup
// ("plugin config hook failed ... O.config"). It lives in tui/ and loads only via tui.json.
// Quit and restart opencode after installing.

import type { TuiPlugin } from "@opencode-ai/plugin/tui";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createSignal } from "solid-js";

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
    /* best effort */
  }
}

const [tick, setTick] = createSignal(0);

function currentSessionID(api: any): string | null {
  // v1: api.route.current = {name:"session", params:{sessionID}}
  const r1 = api?.route?.current;
  const v1 = typeof r1 === "function" ? r1() : r1;
  const id1 = v1?.params?.sessionID ?? v1?.sessionID;
  if (id1) return String(id1);
  // v2: ctx.ui.router.current() = {type:"session", sessionID}
  const r2 = api?.ui?.router?.current?.();
  if (r2?.sessionID) return String(r2.sessionID);
  const s = api?.state?.session?.current;
  return s ? String(s) : null;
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

function sessionIsStrata(api: any, sid: string | null): boolean {
  if (!sid) return false;
  const sess: any = api?.state?.session?.get?.(sid);
  let pid = String(sess?.model?.providerID ?? sess?.providerID ?? "");
  let mid = String(sess?.model?.id ?? sess?.modelID ?? "");
  if (!pid && !mid) {
    const msgs: any[] = api?.state?.session?.messages?.(sid) ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const info: any = msgs[i]?.info;
      if (info?.role === "assistant" && (info.providerID || info.modelID)) {
        pid = String(info.providerID ?? "");
        mid = String(info.modelID ?? "");
        break;
      }
    }
  }
  return /strata/i.test(pid) || /strata|qwen/i.test(mid);
}

function effectiveFor(api: any): { sid: string | null; value: boolean | undefined } {
  const sid = currentSessionID(api);
  return { sid, value: effectiveValue(sid) };
}

function apply(api: any, sid: string | null, v: boolean | undefined, clearDialog: () => void, toast: (msg: string) => void): void {
  const f = readState();
  if (sid) {
    f.sessions[sid] = v === undefined ? null : v;
  } else {
    f.default = v ?? null;
  }
  writeState(f);
  setTick((n) => n + 1);
  const scope = sid ? "this session" : "default (no session open)";
  toast(
      v === undefined
        ? `Strata cvec: AUTO (${scope}); no injection unless a refusal auto-retries.`
      : v
        ? `Strata cvec: ON (${scope}, next message).`
        : `Strata cvec: OFF (${scope}, next message).`,
  );
  clearDialog();
}

function menuProps(api: any, clearDialog: () => void, toast: (msg: string) => void) {
  const { sid, value } = effectiveFor(api);
  const label = value === undefined ? "AUTO (off unless refused)" : value ? "ON" : "OFF";
  const scope = sid ? "this session" : "default";
  return {
    title: `Strata cvec — refusal projection (${scope})`,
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
        onSelect: () => apply(api, sid, true, clearDialog, toast),
      },
      {
        title: "Force OFF",
        value: "off",
        description: "stock model; auto-retry never fires (refusals intact)",
        onSelect: () => apply(api, sid, false, clearDialog, toast),
      },
      {
        title: "Auto — clear override",
        value: "clear",
        description: "off unless a refusal auto-retries for one turn, then back to auto",
        onSelect: () => apply(api, sid, undefined, clearDialog, toast),
      },
      {
        title: "Close",
        value: "close",
        description: "esc",
        onSelect: () => clearDialog(),
      },
    ],
  };
}

// ---- v1 API: api.ui.dialog.replace + DialogSelect; commands via keymap.registerLayer ----
function openMenuV1(api: any): void {
  const clear = () => api.ui?.dialog?.clear?.();
  const toast = (message: string) => api.ui?.toast?.({ variant: "success", title: "Strata cvec", message });
  if (!api?.ui?.DialogSelect) return;
  api.ui?.dialog?.setSize?.("large");
  api.ui?.dialog?.replace?.(() => api.ui.DialogSelect(menuProps(api, clear, toast)));
}

export const tui: TuiPlugin = async (api: any) => {
  // Guard: if a server-plugin loader ever invokes this with server input (no ui/keymap),
  // return {} hooks instead of undefined -- undefined crashes the loader on O.config.
  if (!api?.ui && !api?.keymap) return {} as any;

  // Status dot (green ON / red OFF / muted no-override) in the session prompt's right
  // slot, beside the context counter. Polls the shared state file so toggles made by
  // the server-side tool/auto-loop repaint within a couple of seconds.
  try {
    api.slots?.register?.({
      slots: {
        session_prompt_right: (ctx: any, props: any) => {
          tick();
          const sid = props?.session_id ?? props?.sessionID ?? currentSessionID(api);
          if (!sessionIsStrata(api, sid ? String(sid) : null)) return null;
          const v = effectiveValue(sid ? String(sid) : null);
          const theme = ctx?.theme?.current ?? api.theme?.current;
          const fg =
            v === true
              ? (theme?.success ?? "#3fb950")
              : v === false
                ? (theme?.error ?? "#f85149")
                : (theme?.warning ?? "#d29922");
          return <text fg={fg}>●</text>;
        },
      },
    } as any);
    const timer = setInterval(() => setTick((n) => n + 1), 1500);
    api.lifecycle?.onDispose?.(() => clearInterval(timer));
  } catch {
    /* slot unavailable in this build: menu + commands still work */
  }

  const command = {
    name: "strata-cvec.menu",
    title: "Strata cvec toggle",
    description: "Toggle the Strata refusal projection (experimental speed projection)",
    slashName: "cvec-menu",
    slashAliases: ["strata-cvec", "cvec-toggle"],
    run: () => openMenuV1(api),
  };

  const keymap = api?.keymap;
  if (keymap?.registerLayer) {
    keymap.registerLayer({
      commands: [
        {
          namespace: "palette",
          name: command.name,
          title: command.title,
          desc: command.description,
          category: "Strata",
          slashName: command.slashName,
          slashAliases: command.slashAliases,
          run: command.run,
        },
      ],
    });
    return;
  }

  // Legacy fallback (v1 plugins).
  api?.command?.register?.(() => [
    {
      title: command.title,
      value: command.name,
      description: command.description,
      category: "Strata",
      slash: { name: command.slashName, aliases: command.slashAliases },
      onSelect: command.run,
    },
  ]);
};

// ---- v2 API: ctx.ui.slot render registers ctx.keymap.layer; dialog via ctx.ui.dialog ----
function openMenuV2(ctx: any): void {
  const DialogSelect = ctx?.ui?.DialogSelect;
  if (!DialogSelect) {
    ctx?.ui?.toast?.({ variant: "warning", title: "Strata cvec", message: "Menu unavailable in this UI; use /cvec on|off|clear." });
    return;
  }
  const clear = () => ctx.ui?.dialog?.clear?.();
  const toast = (message: string) => ctx.ui?.toast?.({ variant: "success", title: "Strata cvec", message });
  ctx.ui?.dialog?.set?.({ size: "large" });
  ctx.ui?.dialog?.show?.(() => DialogSelect(menuProps(ctx, clear, toast)));
}

export async function setup(ctx: any): Promise<void> {
  // Guard against being invoked in a non-TUI (server) context.
  if (!ctx?.ui?.slot || !ctx?.keymap?.layer) return;
  ctx.ui.slot({
    append: "app",
    render() {
      ctx.keymap.layer(() => ({
        mode: "global",
        commands: [
          {
            id: "strata-cvec.menu",
            title: "Strata cvec toggle",
            description: "Toggle the Strata refusal projection (experimental speed projection)",
            group: "Strata",
            palette: true,
            slash: { name: "cvec-menu", arguments: true },
            run: async () => openMenuV2(ctx),
          },
        ],
      }));
      return null;
    },
  });
}

// Loader entry (mirrors DCP): default-exported definition carrying both halves.
export default {
  id: "strata-cvec",
  setup,
  tui,
};
