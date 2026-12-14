import { Badge } from "../../components/index.js";

/**
 * The end of a record's row: how far reading its inputs got, which is not a
 * verdict on its values; those carry their own marks (page specs “算子”).
 */
export function CoverageBadge({ partial }: { partial: boolean }) {
  return (
    <div className="result-coverage">
      <Badge status={partial ? "partial" : "completed"}>
        {partial ? "读取部分完成" : "读取完成"}
      </Badge>
    </div>
  );
}
