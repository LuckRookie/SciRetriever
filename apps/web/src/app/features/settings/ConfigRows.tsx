import { useState } from "react";
import {
  NumberField,
  Row,
  Switch,
  useRowSave,
} from "../../components/index.js";
import { field, useSettingsConfiguration } from "./configuration.js";

/**
 * A number of the configuration as a setting row: it saves when Enter is
 * pressed or the box is left; “已保存” shows beside it, and a failed save
 * puts the saved number back and says why in the row. An empty box is “no
 * limit” where `empty` allows it.
 */
export function ConfigNumberRow({
  name,
  section,
  keyName,
  min,
  max,
  unit,
  empty = false,
  fallback,
  onSaved,
  hint,
}: {
  name: string;
  /** What the number decides, in one line after the name (design core rule 3). */
  hint?: string;
  section: string;
  keyName: string;
  min?: number;
  max?: number;
  /** Inside the box after the number: “/ 月”, “页 / 月”. */
  unit?: string;
  /** Empty means no limit (null). */
  empty?: boolean;
  /** Shown when the configuration has no value. */
  fallback?: number;
  onSaved?: () => void;
}) {
  const configuration = useSettingsConfiguration();
  const save = useRowSave();
  const stored = field(configuration.saved, section, keyName);
  const saved =
    typeof stored === "number"
      ? stored
      : stored === null && empty
        ? null
        : (fallback ?? null);
  const [pending, setPending] = useState<number | null | undefined>(undefined);
  const shown = pending === undefined ? saved : pending;
  return (
    <Row
      name={
        hint ? (
          <>
            {name}
            <small>{hint}</small>
          </>
        ) : (
          name
        )
      }
      label={name}
      save={save.state}
      error={save.error}
      item={`${section}.${keyName}`}
    >
      <NumberField
        label={name}
        stepper={false}
        {...(min === undefined ? {} : { minValue: min })}
        {...(max === undefined ? {} : { maxValue: max })}
        {...(empty ? { placeholder: "不限" } : {})}
        {...(unit ? { suffix: unit } : {})}
        value={shown === null ? Number.NaN : shown}
        onChange={(value) => {
          const next = Number.isFinite(value) ? value : empty ? null : shown;
          // Against what is being saved: going back to the saved one is a change.
          if (next === shown) return;
          setPending(next);
          void save
            .run(() => configuration.saveFields([[section, keyName, next]]))
            .then((ok) => {
              setPending((now) => (now === next ? undefined : now));
              if (ok) onSaved?.();
            });
        }}
      />
    </Row>
  );
}

/** A switch of the configuration as a setting row; it saves when flipped. */
export function ConfigSwitchRow({
  name,
  section,
  keyName,
  needs,
}: {
  name: string;
  section: string;
  keyName: string;
  /** What must be saved first to turn it on; said beside the switch, off. */
  needs?: string | undefined;
}) {
  const configuration = useSettingsConfiguration();
  const save = useRowSave();
  const saved = field(configuration.saved, section, keyName) === true;
  const blocked = !!needs && !saved;
  const [pending, setPending] = useState<boolean | undefined>(undefined);
  return (
    <Row
      name={name}
      save={save.state}
      error={save.error}
      item={`${section}.${keyName}`}
    >
      {blocked ? <span className="settings-quiet">{needs}</span> : null}
      <Switch
        aria-label={name}
        isDisabled={blocked}
        isSelected={pending ?? saved}
        onChange={(next) => {
          setPending(next);
          void save
            .run(() => configuration.saveFields([[section, keyName, next]]))
            .then(() => setPending((now) => (now === next ? undefined : now)));
        }}
      />
    </Row>
  );
}
