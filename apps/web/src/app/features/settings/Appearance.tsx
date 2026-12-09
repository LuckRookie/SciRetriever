import { useSyncExternalStore } from "react";
import { MenuRow, Row, RowSection, Rows } from "../../components/index.js";
import {
  preferences,
  THEMES,
  type ThemeId,
  type ThemeTime,
} from "../../data/preferences.js";
import { useMotionPreference } from "../../motion/index.js";
import { useShell } from "../../shell/context.js";
import { readingFont } from "../reader/input/reading-font.js";
import {
  MEASURE_LABELS,
  readingLayout,
  type Measure,
} from "../reader/input/reading-layout.js";
import { TEXT_SCALE } from "../reader/input/scale.js";
import { ThemePicker } from "./ThemePicker.js";

const MOTION = [
  { id: "system", label: "跟随系统" },
  { id: "reduced", label: "减少动效" },
  { id: "full", label: "完整动效" },
] as const;
const TIMES: Readonly<Record<ThemeTime, string>> = {
  day: "日间主题",
  night: "夜间主题",
};

/**
 * “设置 → 外观与阅读” (page specs): the theme cards, then the reading size,
 * line length and motion as setting rows. Kept in this browser; a choice
 * applies at once.
 */
export function Appearance() {
  const shell = useShell(),
    motion = useMotionPreference();
  // The same one value as the reader's scale (reading-experience 4.5).
  const font = String(
    useSyncExternalStore(
      readingFont.subscribe,
      readingFont.get,
      readingFont.get,
    ),
  );
  // The same one line length as the reader's “排版 → 行宽”.
  const lines = useSyncExternalStore(
    readingLayout.subscribe,
    readingLayout.get,
    readingLayout.get,
  );
  const themeName = (id: ThemeId) => THEMES.find((t) => t.id === id)!.name;
  const motionRow = (
    <MenuRow
      name="动效"
      selected={motion.preference}
      onSelect={(value) => {
        const choice =
          value === "reduced"
            ? "reduced"
            : value === "full"
              ? "full"
              : "system";
        motion.setPreference(choice);
        preferences.write("sciretriever:motion:v1", choice);
      }}
      options={MOTION}
    >
      {MOTION.find((m) => m.id === motion.preference)?.label}
    </MenuRow>
  );
  return (
    <>
      <RowSection title="外观">
        <Rows>
          <Row name="主题" stack>
            <ThemePicker />
          </Row>
          {shell.theme === "system"
            ? (["day", "night"] as const).map((time) => (
                <MenuRow
                  key={time}
                  name={TIMES[time]}
                  selected={shell.themes[time]}
                  onSelect={(id) => shell.setThemeTime(time, id as ThemeId)}
                  options={THEMES.map((theme) => ({
                    id: theme.id,
                    label: theme.name,
                  }))}
                >
                  {themeName(shell.themes[time])}
                </MenuRow>
              ))
            : null}
          {motionRow}
        </Rows>
      </RowSection>
      <RowSection title="阅读">
        <Rows>
          <MenuRow
            name="默认阅读字号"
            selected={font}
            onSelect={(value) => readingFont.set(Number(value), "now")}
            options={Array.from(
              { length: TEXT_SCALE.max - TEXT_SCALE.min + 1 },
              (_, index) => TEXT_SCALE.min + index,
            ).map((value) => ({ id: String(value), label: `${value} px` }))}
          >
            {font} px
          </MenuRow>
          <MenuRow
            name="阅读行宽"
            selected={lines.measure}
            onSelect={(value) =>
              readingLayout.set({ measure: value as Measure })
            }
            options={(Object.keys(MEASURE_LABELS) as Measure[]).map(
              (value) => ({ id: value, label: MEASURE_LABELS[value] }),
            )}
          >
            {MEASURE_LABELS[lines.measure]}
          </MenuRow>
        </Rows>
      </RowSection>
    </>
  );
}
