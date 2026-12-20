import { useMemo, useState } from "react";
import {
  Button,
  ComboBox,
  Group,
  Input,
  ListBox,
  ListBoxItem,
  Popover,
  Text,
} from "react-aria-components";
import { Field, type FieldProps, type SelectOption } from "./fields.js";
import { Icon } from "./icons.js";

/** At most this many options are drawn; typing narrows the rest. */
const SHOWN = 200;

/**
 * One value typed or picked: the text is the value, and picking an option
 * puts the option's value in it (SuggestField keeps a typed text and a
 * picked key apart, for a filter). Typing narrows the list by the option's
 * value and label; the chevron opens all of it. A long list draws its first
 * options and asks for more letters.
 */
export function ComboField({
  value,
  onChange,
  options,
  placeholder,
  ...field
}: FieldProps & {
  value: string;
  /** Typed, or an option picked: its value. */
  onChange: (value: string) => void;
  /** Keep the same array between renders (useMemo): it is indexed once. */
  options: readonly SelectOption[];
  placeholder?: string;
}) {
  const words = useMemo(
    () =>
      new Map(
        options.map((o) => [o.value, `${o.value} ${o.label}`.toLowerCase()]),
      ),
    [options],
  );
  // Opened by the chevron: everything; by typing: what matches the text.
  const [narrowed, setNarrowed] = useState(false);
  const matched = useMemo(() => {
    const query = value.trim().toLowerCase();
    return narrowed && query
      ? options.filter((o) => words.get(o.value)?.includes(query))
      : options;
  }, [options, words, value, narrowed]);
  const shown = useMemo(() => matched.slice(0, SHOWN), [matched]);
  return (
    <ComboBox
      className={`ui-field ui-field-${field.width ?? "medium"}`}
      allowsCustomValue
      inputValue={value}
      onInputChange={(next) => {
        setNarrowed(true);
        onChange(next);
      }}
      onOpenChange={(open, trigger) => {
        if (open) setNarrowed(trigger === "input");
      }}
      selectedKey={words.has(value) ? value : null}
      onSelectionChange={(key) => {
        if (key !== null) onChange(String(key));
      }}
      items={shown}
      isDisabled={field.isDisabled ?? false}
      isInvalid={!!field.errorMessage}
    >
      <Field {...field}>
        <Group className="ui-search">
          <Input
            className="ui-search-input"
            {...(placeholder ? { placeholder } : {})}
          />
          {options.length ? (
            <Button className="ui-clear" aria-label="全部选项">
              <Icon name="chevron" />
            </Button>
          ) : null}
        </Group>
        <Popover className="ui-popover" placement="bottom start">
          {matched.length > SHOWN ? (
            <p className="ui-select-note">继续输入以缩小范围</p>
          ) : null}
          <ListBox className="ui-listbox ui-combo-list">
            {(option: SelectOption) => (
              <ListBoxItem
                className="ui-option"
                id={option.value}
                textValue={option.value}
              >
                <Text slot="label">{option.label}</Text>
                {option.description ? (
                  <Text slot="description" className="ui-description">
                    {option.description}
                  </Text>
                ) : null}
              </ListBoxItem>
            )}
          </ListBox>
        </Popover>
      </Field>
    </ComboBox>
  );
}
