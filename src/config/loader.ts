import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ModelConfigSchema, type ModelConfig, type ModelConfigKey } from './schema.js';

export const CONFIG_PATH = resolve(process.cwd(), 'config', 'model.json');

/** Env vars are the lowest-priority overrides (file wins). */
function envDefaults(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (process.env['OLLAMA_BASE_URL']) out['baseUrl'] = process.env['OLLAMA_BASE_URL'];
  if (process.env['CHAT_MODEL']) out['chatModel'] = process.env['CHAT_MODEL'];
  if (process.env['EMBED_MODEL']) out['embedModel'] = process.env['EMBED_MODEL'];
  return out;
}

function readRaw(): Record<string, unknown> {
  if (!existsSync(CONFIG_PATH)) return {};
  const text = readFileSync(CONFIG_PATH, 'utf8');
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${CONFIG_PATH} must contain a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/** Re-reads config/model.json every call, so edits apply to the next question without a restart. */
export function loadConfig(): ModelConfig {
  return ModelConfigSchema.parse({ ...envDefaults(), ...readRaw() });
}

/** Parse "0.5" -> 0.5, "true" -> true, "null"/"none" -> undefined, otherwise string. */
function coerce(value: string): unknown {
  const v = value.trim();
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v === 'null' || v === 'none') return undefined;
  if (v !== '' && !Number.isNaN(Number(v))) return Number(v);
  return v;
}

export const CONFIG_KEYS = Object.keys(ModelConfigSchema.shape) as ModelConfigKey[];

/** Validates and persists one key. Throws (leaving the file untouched) if the new value is invalid. */
export function setConfigValue(key: string, value: string): ModelConfig {
  if (!(CONFIG_KEYS as string[]).includes(key)) {
    throw new Error(`Unknown key "${key}". Valid keys: ${CONFIG_KEYS.join(', ')}`);
  }
  const raw = readRaw();
  const next: Record<string, unknown> = { ...raw };
  const coerced = coerce(value);
  if (coerced === undefined) delete next[key];
  else next[key] = coerced;
  const validated = ModelConfigSchema.parse({ ...envDefaults(), ...next }); // throws on invalid
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return validated;
}

export function resetConfig(): ModelConfig {
  writeFileSync(CONFIG_PATH, '{}\n', 'utf8');
  return loadConfig();
}
