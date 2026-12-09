import { createContext, useContext } from "react";
import type { ConfigurationReadiness } from "@sciretriever/contracts";
import type { JsonRecord } from "../../data/wire.js";

/**
 * One field a save changes: its section, its key, the new value. The key may
 * name a field inside a field (“metadata.limit”), so a save changes only that
 * and leaves what others changed beside it.
 */
export type FieldChange = readonly [
  section: string,
  key: string,
  value: unknown,
];
/** The value at a section's key (dotted for a field inside), or undefined. */
export function fieldAt(
  configuration: JsonRecord,
  section: string,
  key: string,
): unknown {
  let value: unknown = configuration[section];
  for (const part of key.split(".")) {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return undefined;
    value = (value as JsonRecord)[part];
  }
  return value;
}
/** The configuration with that one field set; the rest shared, not copied. */
export function withField(
  configuration: JsonRecord,
  section: string,
  key: string,
  value: unknown,
): JsonRecord {
  const set = (current: unknown, path: readonly string[]): JsonRecord => {
    const base =
      current && typeof current === "object" && !Array.isArray(current)
        ? (current as JsonRecord)
        : {};
    const [head, ...rest] = path;
    return {
      ...base,
      [head!]: rest.length ? set(base[head!], rest) : value,
    };
  };
  return set(configuration, [section, ...key.split(".")]);
}

/**
 * The saved configuration and the ways the settings sections change it
 * (page specs “设置 → 保存”): a menu, switch or number saves its one field
 * at once; a row's editor saves its few fields with its 保存. Saves go one
 * after another, each against the revision the last one left.
 */
export interface SettingsConfiguration {
  /** The saved configuration. */
  saved: JsonRecord;
  /** The page's working copy: the saved one plus the model page's edits. */
  draft: JsonRecord;
  revision: string;
  /** What the running service reported with the last read or save. */
  runtime: JsonRecord;
  readiness: ConfigurationReadiness | undefined;
  readinessFailed: boolean;
  refetchReadiness: () => void;
  /** Saves these fields; rejects with a sentence a row can show. */
  saveFields: (changes: readonly FieldChange[]) => Promise<void>;
  /** After a credential was saved or cleared through its own interface. */
  onCredential: (result: JsonRecord) => void;
}
export const SettingsConfigurationContext =
  createContext<SettingsConfiguration | null>(null);
export function useSettingsConfiguration(): SettingsConfiguration {
  const value = useContext(SettingsConfigurationContext);
  if (!value) throw new Error("settings configuration is not read yet");
  return value;
}
/** A field of a section of a configuration, or null. */
export function field(
  configuration: JsonRecord | null | undefined,
  section: string,
  key: string,
): unknown {
  const part = configuration?.[section];
  return part && typeof part === "object" && !Array.isArray(part)
    ? (part as JsonRecord)[key]
    : null;
}
export const text = (value: unknown) =>
  typeof value === "string" ? value : "";
