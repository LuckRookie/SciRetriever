import { useState, type ReactNode } from "react";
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
}: {
  name: string;
  section: string;
  keyName: string;
  min?: number;
  max?: number;
  /** After the box: “/ 月”, “页 / 月”. */
  unit?: ReactNode;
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
      name={name}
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
        value={shown === null ? Number.NaN : shown}
        onChange={(value) => {
          const next = Number.isFinite(value) ? value : empty ? null : saved;
          if (next === saved) return;
          setPending(next);
          void save
            .run(() => configuration.saveFields([[section, keyName, next]]))
            .then((ok) => {
              setPending(undefined);
              if (ok) onSaved?.();
            });
        }}
      />
      {unit ? <span className="settings-unit">{unit}</span> : null}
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
            .then(() => setPending(undefined));
        }}
      />
    </Row>
  );
}
