import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveAgentDir } from "./agent-loader.ts";

export type JsonObject = Record<string, unknown>;

export interface UiConfig {
  compactTools: boolean;
  bell: boolean;
}

export interface BridgeConfig {
  autoStart: boolean;
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readConfigFile(agentDir: string, fileName: string): Promise<JsonObject> {
  let raw: string;
  try {
    raw = await readFile(path.join(agentDir, fileName), "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return {};
    throw new Error(`Failed to read Pi config file ${fileName}${code ? ` (${code})` : ""}.`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(`Invalid JSON in Pi config file ${fileName}.`);
  }
  if (!isJsonObject(parsed)) {
    throw new Error(`Pi config file ${fileName} must contain a JSON object.`);
  }
  return parsed;
}

export async function loadUiConfig(env: NodeJS.ProcessEnv = process.env): Promise<UiConfig> {
  const settings = await readConfigFile(resolveAgentDir(env), "settings.json");
  const piKit = settings.piKit;
  if (piKit === undefined) return { compactTools: true, bell: true };
  if (!isJsonObject(piKit)) {
    throw new Error("Invalid Pi config file settings.json: 'piKit' must be an object.");
  }
  const ui = piKit.ui;
  if (ui === undefined) return { compactTools: true, bell: true };
  if (!isJsonObject(ui)) {
    throw new Error("Invalid Pi config file settings.json: 'piKit.ui' must be an object.");
  }
  const readBoolean = (field: "compactTools" | "bell"): boolean => {
    const value = ui[field];
    if (value === undefined) return true;
    if (typeof value !== "boolean") {
      throw new Error(
        `Invalid Pi config file settings.json field 'piKit.ui.${field}': expected a boolean.`,
      );
    }
    return value;
  };
  return {
    compactTools: readBoolean("compactTools"),
    bell: readBoolean("bell"),
  };
}

export function getDefaultBridgeSocketDir(): string {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  return path.join(os.tmpdir(), `pi-kit-bridge-${uid}`);
}

export async function loadBridgeConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<BridgeConfig> {
  const settings = await readConfigFile(resolveAgentDir(env), "settings.json");
  const piKit = settings.piKit;
  if (piKit === undefined) return { autoStart: false };
  if (!isJsonObject(piKit)) {
    throw new Error("Invalid Pi config file settings.json: 'piKit' must be an object.");
  }
  const bridge = piKit.bridge;
  if (bridge === undefined) return { autoStart: false };
  if (!isJsonObject(bridge)) {
    throw new Error("Invalid Pi config file settings.json: 'piKit.bridge' must be an object.");
  }
  const autoStart = bridge.autoStart;
  if (autoStart === undefined) return { autoStart: false };
  if (typeof autoStart !== "boolean") {
    throw new Error(
      "Invalid Pi config file settings.json field 'piKit.bridge.autoStart': expected a boolean.",
    );
  }
  return { autoStart };
}
