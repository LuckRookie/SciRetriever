import { createContext, useContext } from "react";

/**
 * A part of the configuration a member reads without changing (the model
 * page and a member's parsing service, until part B): its controls are
 * disabled by a fieldset; what saves, tests or adds asks this and stays
 * away.
 */
export const SettingsLocked = createContext(false);
export const useSettingsLocked = () => useContext(SettingsLocked);
/** Under the first block's title and description of a locked section. */
export const LOCKED_NOTE = "由管理员统一配置";
