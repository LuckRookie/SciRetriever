import type { IntakeBatchSummary } from "@sciretriever/contracts";
import { Badge } from "../../components/index.js";
import type { StatusTone } from "../../components/index.js";
import {
  batchPhase,
  PHASE_BADGES,
  PHASE_WORDS,
} from "../../data/intake-words.js";

/**
 * The batch's state in the one set of words “进行中” and the batch rows use
 * (data/intake-words.ts), coloured by design core rule 5.
 */
export function BatchBadge({ batch }: { batch: IntakeBatchSummary }) {
  const phase = batchPhase(batch);
  return <Badge status={PHASE_BADGES[phase]}>{PHASE_WORDS[phase]}</Badge>;
}

/** Counts as “label n”, the zero ones left out unless asked to stay; or “无”. */
export function Counts({
  items,
  keepZero = false,
  label,
}: {
  items: readonly (readonly [string, number])[];
  keepZero?: boolean;
  label?: string;
}) {
  const shown = items.filter(([, value]) => keepZero || value > 0);
  return (
    <span className="intake-counts" {...(label ? { "aria-label": label } : {})}>
      {shown.length ? null : "无"}
      {shown.map(([name, value]) => (
        <span key={name}>
          {name} <b>{value.toLocaleString()}</b>
        </span>
      ))}
    </span>
  );
}

/** “来源中有 n 条记录与另一条是同一篇，已合并”, only when n > 0. */
export function MergedLine({ count }: { count: number }) {
  return count > 0 ? (
    <p className="intake-batch-line">
      {`来源中有 ${count.toLocaleString()} 条记录与另一条是同一篇，已合并`}
    </p>
  ) : null;
}
/**
 * A thin bar of parts out of a whole, each part named for screen readers and
 * drawn in its status's middle tone (design core rule 4).
 */
export function PartsBar({
  parts,
  total,
  label,
}: {
  parts: readonly { part: string; tone: StatusTone; value: number }[];
  total: number;
  label: string;
}) {
  const share = (n: number) => (total ? `${(n / total) * 100}%` : "0%");
  return (
    <div className="intake-bar" role="img" aria-label={label}>
      {parts.map(({ part, tone, value }) => (
        <i
          key={part}
          className="ui-tone-fill"
          data-part={part}
          data-tone={tone}
          style={{ width: share(value) }}
        />
      ))}
    </div>
  );
}
