import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  ReadProblem,
  takeArguments,
  textField as text,
} from "../agent-arguments.js";

const SUGGESTED = 20;
const NOTE_ID = "Id of a note, from part notes.";
const REPLACEMENT =
  "The words to stand there instead, not a remark; empty deletes them.";

export const MANUSCRIPT_TOOL: Tool = {
  name: "manuscript",
  description:
    "Read the LaTeX manuscripts the person writes here, those open to Agents. With nothing: which there are. With just manuscript: files, outline, compile result, counts. Then section, file or lines give the source with line numbers; part gives the citations with their sentences and the library's papers, the notes, or the compile problems. To write on it, use suggest.",
  inputSchema: {
    type: "object",
    properties: {
      manuscript: text(300, "Id, or part of the title."),
      section: text(300, "Number or title from the outline."),
      file: text(300, "Path of a file; main file if only lines is given."),
      lines: text(30, 'In that file, such as "120-180".'),
      part: {
        type: "string",
        enum: ["citations", "notes", "problems"],
        description: "citations can be kept to a section or file.",
      },
      all: {
        type: "boolean",
        description: "With part notes: also those already dealt with.",
      },
      note: text(40, "Id of one note, to have all of it."),
      more: text(40, "From the last answer, with everything else unchanged."),
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
};

export const SUGGEST_TOOL: Tool = {
  name: "suggest",
  description:
    "Write notes on a manuscript, for people to accept on the Web page; its text stays. For when they want this on the manuscript or want it changed; answer a mere question in the chat. Quote only the words or sentence to change; what is about a whole section goes on its heading. Accepting one of two overlapping changes leaves the other to do by hand. One kind per call; edit and withdraw only your own.",
  inputSchema: {
    type: "object",
    properties: {
      manuscript: text(300, "Id, or part of the title."),
      notes: {
        type: "array",
        maxItems: SUGGESTED,
        items: {
          type: "object",
          properties: {
            quote: text(
              20_000,
              "The source, sign for sign, without line numbers.",
            ),
            text: text(10_000, "What you think and why, to the authors."),
            replacement: text(
              100_000,
              `${REPLACEMENT} Cite a paper of the library as \\cite{paper:<id>}.`,
            ),
            file: text(300, "Needed when the quote stands in several places."),
            line: { type: "integer", description: "As file." },
          },
          required: ["quote"],
          additionalProperties: false,
        },
      },
      reply: {
        type: "object",
        properties: { note: text(40, NOTE_ID), text: text(10_000) },
        required: ["note", "text"],
        additionalProperties: false,
      },
      edit: {
        type: "object",
        description: "What is left out stays.",
        properties: {
          note: text(40, NOTE_ID),
          text: text(10_000),
          replacement: text(100_000),
        },
        required: ["note"],
        additionalProperties: false,
      },
      withdraw: {
        type: "array",
        items: text(40),
        maxItems: SUGGESTED,
        description: "Ids of notes.",
      },
    },
    required: ["manuscript"],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

export interface NewNote {
  readonly quote: string;
  readonly text?: string;
  readonly replacement?: string;
  readonly file?: string;
  readonly line?: number;
}
type Suggestion = { readonly manuscript: string } & (
  | { readonly kind: "notes"; readonly notes: readonly NewNote[] }
  | { readonly kind: "reply"; readonly note: string; readonly text: string }
  | {
      readonly kind: "edit";
      readonly note: string;
      readonly text?: string;
      readonly replacement?: string;
    }
  | { readonly kind: "withdraw"; readonly notes: readonly string[] }
);

interface Field {
  readonly type: string;
  readonly maxLength?: number;
}
interface Shape {
  readonly properties: Readonly<Record<string, Field>>;
  readonly required: readonly string[];
}
const FIELDS = SUGGEST_TOOL.inputSchema.properties as Readonly<
  Record<string, object>
>;
const ITEM = (FIELDS.notes as { readonly items: Shape }).items;

/** Some clients write what is nested as a text; see `envelope-parse.ts`. */
function parsed(value: unknown): unknown {
  if (typeof value !== "string" || !/^\s*[[{]/u.test(value)) return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** Words of a manuscript: every sign counts, the spaces at the ends too. */
function record(
  value: unknown,
  name: string,
  { properties, required }: Shape,
): Readonly<Record<string, string | number>> {
  const all = Object.keys(properties).join("、");
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ReadProblem(
      `什么都没有写。${name} 要写成一个对象，里面可以有 ${all}。`,
    );
  const given: Record<string, string | number> = {};
  for (const [key, raw] of Object.entries(value)) {
    const field = Object.hasOwn(properties, key) ? properties[key] : undefined;
    if (!field)
      throw new ReadProblem(
        `什么都没有写。${name} 里没有 ${key.slice(0, 40)} 这一项，可以用的是 ${all}。`,
      );
    if (raw === null || raw === undefined) continue;
    if (field.type === "integer") {
      if (!/^[1-9]\d{0,8}$/u.test(String(raw)))
        throw new ReadProblem(
          `什么都没有写。${name} 的 ${key} 要写成一个行号。`,
        );
      given[key] = Number(raw);
      continue;
    }
    if (typeof raw !== "string")
      throw new ReadProblem(
        `什么都没有写。${name} 的 ${key} 要写成一个字符串。`,
      );
    const words = raw.replace(/\r\n?/gu, "\n");
    if (words.length > field.maxLength!)
      throw new ReadProblem(
        `什么都没有写。${name} 的 ${key} 太长，最多 ${field.maxLength} 个字符。`,
      );
    given[key] = words;
  }
  for (const key of required)
    if (!String(given[key] ?? "").trim())
      throw new ReadProblem(`什么都没有写。${name} 缺少 ${key}。`);
  return given;
}

/** What `suggest` was asked; nothing is written until all of it can be read. */
export function takeSuggestion(input: Record<string, unknown>): Suggestion {
  const kinds = ["notes", "reply", "edit", "withdraw"] as const,
    { notes, reply, edit, ...plain } = input,
    given = takeArguments(SUGGEST_TOOL, plain),
    nested: Record<string, unknown> = Object.fromEntries(
      Object.entries({ notes, reply, edit })
        .map(([name, value]) => [name, parsed(value)] as const)
        .filter(
          ([, value]) =>
            value !== undefined &&
            value !== null &&
            value !== "" &&
            !(Array.isArray(value) && !value.length),
        ),
    ),
    asked = kinds.filter((kind) => kind in nested || kind in given),
    manuscript = given.manuscript as string | undefined;
  if (!manuscript)
    throw new ReadProblem(
      "缺少 manuscript：写稿件的 id 或题名的一部分。不带参数调用 manuscript 看有哪些。",
    );
  if (asked.length !== 1)
    throw new ReadProblem(
      `什么都没有写。${kinds.join("、")} 一次写一个，现在${asked.length ? `写了 ${asked.join("、")}` : "一个都没有写"}。`,
    );
  switch (asked[0]!) {
    case "withdraw":
      return {
        kind: "withdraw",
        manuscript,
        notes: [...new Set(given.withdraw as readonly string[])],
      };
    case "notes": {
      const all = Array.isArray(nested.notes) ? nested.notes : [nested.notes];
      if (all.length > SUGGESTED)
        throw new ReadProblem(
          `什么都没有写。notes 一次最多 ${SUGGESTED} 条，收到 ${all.length} 条。`,
        );
      return {
        kind: "notes",
        manuscript,
        notes: all.map(
          (one, i) => record(one, `第 ${i + 1} 条`, ITEM) as unknown as NewNote,
        ),
      };
    }
    default: {
      const kind = asked[0] as "reply" | "edit";
      return {
        kind,
        manuscript,
        ...record(nested[kind], kind, FIELDS[kind] as Shape),
      } as unknown as Suggestion;
    }
  }
}
