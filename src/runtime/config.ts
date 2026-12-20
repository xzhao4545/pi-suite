import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { Key, type KeyId } from "@earendil-works/pi-tui";
import { mergePresets, presetsSchema, type Preset } from "../jobs/launch/config.ts";
import { thinkingSchema } from "../agents/schema.ts";
import type { AgentTypeSettings } from "../agents/types.ts";

const keyNames = Object.values(Key).flatMap(key => typeof key === "string"
  ? [key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")] : []);
const keyPattern = `^(?:(?:ctrl|alt|shift|super)\\+)*(?:[a-z0-9]|${keyNames.join("|")})$`;

const display = Type.String({ enum: ["status", "dock", "hidden"] });
export const configSchema = Type.Object({
  commands: Type.Optional(Type.Object({ exit: Type.Optional(Type.Boolean()) }, { additionalProperties: false })),
  modules: Type.Optional(Type.Object({
    ask: Type.Optional(Type.Boolean()), tasks: Type.Optional(Type.Boolean()),
    jobs: Type.Optional(Type.Boolean()), goal: Type.Optional(Type.Boolean()),
    agents: Type.Optional(Type.Boolean()),
  }, { additionalProperties: false })),
  runtime: Type.Optional(Type.Object({
    retryOnEmptyEnter: Type.Optional(Type.Boolean({ description: "Retry a failed request on Enter in an empty editor." })),
    fallbackRetry: Type.Optional(Type.Boolean({ description: "Retry model errors Pi does not retry." })),
    openAIResponsesAutoRecovery: Type.Optional(Type.Boolean({ description: "Responses history ID recovery." })),
  }, { additionalProperties: false })),
  ui: Type.Optional(Type.Object({ maxRows: Type.Optional(Type.Integer({ minimum: 1, maximum: 30,
    description: "Idle Dock rows: 1–30 (default 12)." })),
    timeZone: Type.Optional(Type.String({ description: "IANA display time zone, e.g. Asia/Kathmandu. Defaults to Pi's local zone." })),
    highlightBuiltinCommands: Type.Optional(Type.Boolean({ description: "Built-in Bash and PowerShell highlighting." })) }, { additionalProperties: false })),
  ask: Type.Optional(Type.Object({
    timeout: Type.Optional(Type.Integer({ minimum: 0, maximum: 2147483647 })),
    historyKey: Type.Optional(Type.String({ pattern: keyPattern })),
  }, { additionalProperties: false })),
  goal: Type.Optional(Type.Object({ display: Type.Optional(display),
    disableAutoStop: Type.Optional(Type.Boolean({ description: "Retry Goal failures indefinitely and allow idle or repeated work. May increase costs." })),
  }, { additionalProperties: false })),
  tasks: Type.Optional(Type.Object({ reminders: Type.Optional(Type.Boolean()) }, { additionalProperties: false })),
  notify: Type.Optional(Type.Object({
    enabled: Type.Optional(Type.Boolean()),
  }, { additionalProperties: false })),
  agents: Type.Optional(Type.Object({
    display: Type.Optional(display), maxConcurrent: Type.Optional(Type.Integer({ minimum: 1 })),
    maxConcurrentForeground: Type.Optional(Type.Integer({ minimum: 0 })),
    maxDepth: Type.Optional(Type.Integer({ minimum: 1 })), persistSessions: Type.Optional(Type.Boolean()),
    defaultModel: Type.Optional(Type.String({ minLength: 1 })),
    types: Type.Optional(Type.Record(Type.String(), Type.Object({ model: Type.Optional(Type.String({ minLength: 1 })),
      thinking: Type.Optional(thinkingSchema), enabled: Type.Optional(Type.Boolean()) }, { additionalProperties: false }))),
    packageAgents: Type.Optional(Type.Union([Type.Boolean(), Type.Array(Type.String({ minLength: 1 }))])),
    mentions: Type.Optional(Type.Boolean()),
    scheduling: Type.Optional(Type.Boolean()),
    workflows: Type.Optional(Type.Boolean()),
    packageWorkflows: Type.Optional(Type.Union([Type.Boolean(), Type.Array(Type.String({ minLength: 1 }))])),
  }, { additionalProperties: false })),
  jobs: Type.Optional(Type.Object({
    display: Type.Optional(display),
    detachKey: Type.Optional(Type.String({ pattern: keyPattern })),
    returnKey: Type.Optional(Type.String({ pattern: keyPattern })),
    transferKey: Type.Optional(Type.String({ pattern: keyPattern })),
    agents: Type.Optional(presetsSchema),
  }, { additionalProperties: false })),
}, { additionalProperties: false });

export type DisplayMode = "status" | "dock" | "hidden";
export interface SuiteConfig {
  commands: { exit: boolean };
  modules: Record<"ask" | "tasks" | "jobs" | "goal" | "agents", boolean>;
  runtime: { fallbackRetry: boolean; retryOnEmptyEnter: boolean; openAIResponsesAutoRecovery: boolean };
  ui: { maxRows: number; timeZone?: string; highlightBuiltinCommands: boolean };
  ask: { timeout: number; historyKey: KeyId };
  goal: { display: DisplayMode; disableAutoStop: boolean };
  tasks: { reminders: boolean };
  notify: { enabled: boolean };
  agents: { display: DisplayMode; maxConcurrent: number; maxConcurrentForeground: number;
    maxDepth: number; persistSessions: boolean; defaultModel?: string;
    types: Record<string, AgentTypeSettings>; packageAgents?: boolean | string[];
    mentions: boolean; scheduling: boolean; workflows: boolean; packageWorkflows?: boolean | string[] };
  /** Terminal view keys: leave the view, hand input back to the model, send the screen to the model. */
  jobs: { display: DisplayMode; detachKey: KeyId; returnKey: KeyId; transferKey: KeyId;
    agents: Record<string, Preset> };
}
export const defaults: SuiteConfig = {
  commands: { exit: true },
  modules: { ask: true, tasks: true, jobs: true, goal: true, agents: true },
  runtime: { fallbackRetry: true, retryOnEmptyEnter: false, openAIResponsesAutoRecovery: false },
  ui: { maxRows: 12, highlightBuiltinCommands: true }, ask: { timeout: 600000, historyKey: "ctrl+h" },
  goal: { display: "status", disableAutoStop: false }, agents: { display: "status", maxConcurrent: 10, maxConcurrentForeground: 0,
    maxDepth: 3, persistSessions: true, types: {}, mentions: true, scheduling: true, workflows: true },
  tasks: { reminders: true },
  notify: { enabled: true },
  // tmux intercepts Ctrl+B as its default prefix before the terminal view can see it.
  jobs: { display: "status", detachKey: Key.ctrl(Key.rightbracket), returnKey: "ctrl+g", transferKey: "ctrl+t",
    agents: mergePresets() },
};

export function validateConfig(value: unknown, path: string): Static<typeof configSchema> {
  if (!Value.Check(configSchema, value)) throw new Error(`Invalid pi-suite configuration: ${path}`);
  const timeZone = value.ui?.timeZone;
  if (timeZone !== undefined) {
    // Intl also accepts numeric offsets; those aren't named zones with calendar rules.
    try {
      if (/^[A-Za-z]/.test(timeZone)) {
        new Intl.DateTimeFormat('en', { timeZone });
        return value;
      }
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
    throw new Error(`Invalid ui.timeZone ${JSON.stringify(timeZone)} in ${path}: expected an IANA time zone`);
  }
  return value;
}

export function readConfig(path: string): Static<typeof configSchema> {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); }
  catch (error) {
    // Absence means no override; permission and I/O failures must remain visible.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  return validateConfig(JSON.parse(raw), path);
}

export function loadConfig(cwd: string, agentDir = getAgentDir()): SuiteConfig {
  const user = readConfig(join(agentDir, "pi-suite.json"));
  const project = readConfig(join(cwd, ".pi", "pi-suite.json"));
  // Merge individual sections so a project timeout does not reset user shortcuts.
  const config = Object.fromEntries(Object.entries(defaults).map(([key, value]) => [
    key, { ...value, ...user[key as keyof typeof user], ...project[key as keyof typeof project] },
  ])) as unknown as SuiteConfig;
  config.jobs.agents = mergePresets(user.jobs?.agents, project.jobs?.agents);
  config.agents.types = Object.fromEntries([...new Set([...Object.keys(user.agents?.types ?? {}), ...Object.keys(project.agents?.types ?? {})])]
    .map(type => [type, { ...user.agents?.types?.[type], ...project.agents?.types?.[type] }]));
  return config;
}
