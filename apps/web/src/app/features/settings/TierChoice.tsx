import { Radio, RadioGroup } from "../../components/fields.js";
import { tierOf, TIERS, type KeyTier } from "../../data/agent-keys.js";

/** 档位: the three side by side, and what the chosen one may do. */
export function TierChoice({
  value,
  onChange,
}: {
  value: KeyTier;
  onChange: (tier: KeyTier) => void;
}) {
  return (
    <RadioGroup
      label="档位"
      segmented
      description={TIERS[value].does}
      value={value}
      onChange={(next) => {
        const tier = tierOf(next);
        if (tier) onChange(tier);
      }}
    >
      {Object.entries(TIERS).map(([tier, { name }]) => (
        <Radio key={tier} value={tier}>
          {name}
        </Radio>
      ))}
    </RadioGroup>
  );
}
