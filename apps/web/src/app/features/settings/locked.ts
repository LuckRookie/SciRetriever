import { createContext, useContext } from "react";

/**
 * A member's configuration sections (page specs “设置”): read only. The
 * controls are disabled by the section's fieldset; what saves, tests or
 * adds asks this and stays away.
 */
export const SettingsLocked = createContext(false);
export const useSettingsLocked = () => useContext(SettingsLocked);
/** Under the first block's title and description of a locked section. */
export const LOCKED_NOTE = "由管理员统一配置";
/**
 * The sections a member reads but does not change. Of 高级 a member has
 * only “重新读取配置”, which changes nothing; the maintenance tools are not
 * shown.
 */
export const LOCKED_SECTIONS: ReadonlySet<string> = new Set([
  "models",
  "acquire",
  "fulltext",
  "network",
  "paths",
]);
