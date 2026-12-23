import type { Tool } from "@modelcontextprotocol/sdk/types.js";

/** Something a tool cannot do as asked; its message says what to do next. */
export class ReadProblem extends Error {
  constructor(
    message: string,
    /** What to choose from, in the paper's words. */
    readonly list?: string,
  ) {
    super(message);
  }
}

/** A text argument in a tool's definition, and a list of such texts. */
export const textField = (maxLength: number, description?: string) => ({
  ...{ type: "string", maxLength },
  ...(description ? { description } : {}),
});

export const listField = (
  maxItems: number,
  maxLength: number,
  description?: string,
) => ({
  ...{ type: "array", items: { ...textField(maxLength), minLength: 1 } },
  maxItems,
  ...(description ? { description } : {}),
});

type Given = Readonly<Record<string, string | number | readonly string[]>>;
interface Field {
  readonly type: "string" | "integer" | "array";
  readonly items?: Pick<Field, "minLength" | "maxLength">;
  readonly enum?: readonly string[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly maxItems?: number;
  readonly minimum?: number;
  readonly maximum?: number;
}

/**
 * Arguments by the tool's own schema, as forgiving as is unambiguous. A text
 * is on one line, unless the tool wants its `lines`.
 */
export function takeArguments(
  { inputSchema }: Pick<Tool, "inputSchema">,
  args: Record<string, unknown>,
  lines = false,
): Given {
  const fields = inputSchema.properties as unknown as Record<string, Field>,
    given: Record<string, string | number | readonly string[]> = {};
  for (const [name, raw] of Object.entries(args)) {
    if (!Object.hasOwn(fields, name))
      throw new ReadProblem(
        `没有 ${name.slice(0, 40)} 这个参数。可以用的是 ${Object.keys(fields).join("、")}。`,
      );
    const field = fields[name]!,
      list = Array.isArray(raw) ? (raw as unknown[]) : [raw];
    const filled = Array.isArray(raw) && !!field.items?.minLength;
    if (!list.length || (!filled && list.every((v) => v === null || v === "")))
      continue;
    const values = list.map((v) =>
      typeof v === "string" || typeof v === "number"
        ? String(v)
            .replace(lines ? /\p{Cs}|[^\P{Cc}\n]/gu : /\p{Cs}|\p{Cc}/gu, " ")
            .trim()
        : v === null
          ? ""
          : null,
    );
    if (
      values.includes(null) ||
      (field.type !== "array" && Array.isArray(raw)) ||
      (field.type === "integer" && !/^\d{1,9}$/u.test(values[0]!))
    )
      throw new ReadProblem(
        `${name} 要写成${{ string: "一个字符串", integer: "一个整数", array: "一个列表" }[field.type]}。`,
      );
    if (filled && values.includes(""))
      throw new ReadProblem(
        `${name} 里有一个是空的，什么都没有做。去掉它再写。`,
      );
    const [first] = values as string[],
      most = field.maxLength ?? field.items?.maxLength ?? 40;
    if (field.maxItems && list.length > field.maxItems)
      throw new ReadProblem(
        `${name} 一次最多写 ${field.maxItems} 个，收到 ${list.length} 个。`,
      );
    if (list.some((v) => String(v).length > most))
      throw new ReadProblem(`${name} 太长，最多 ${most} 个字符。`);
    if (!first && field.type !== "array") continue;
    const known = field.enum?.find((v) => v === first!.toLowerCase());
    if (field.enum && !known)
      throw new ReadProblem(
        `${name} 只能是 ${field.enum.join("、")} 之一；收到的是 "${first}"。`,
      );
    given[name] =
      field.type === "array"
        ? (values as string[])
        : field.type === "string"
          ? (known ?? first!)
          : Math.min(
              Math.max(Number(first), field.minimum ?? 0),
              field.maximum ?? Infinity,
            );
  }
  return given;
}
