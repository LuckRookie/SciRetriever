import { createContext, useContext } from "react";

/**
 * A part of the configuration shown without its controls (the source
 * directory read outside 文献来源与 PDF): what saves, tests or adds asks this and
 * stays away.
 */
export const SettingsLocked = createContext(false);
export const useSettingsLocked = () => useContext(SettingsLocked);
