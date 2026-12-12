// The measures and the comparison behind `pnpm ratchet` (HARNESS §5.5),
// pure over the given texts so that tests can feed synthetic files.
import { dirname, join, normalize } from "node:path";
import ts from "typescript";

export const ALGORITHM = 3;
export const LIMITS = Object.freeze({
  file: 600,
  function: 150,
  window: 12,
  testFile: 1500,
});

export const isCode = (file) =>
  /\.(ts|tsx|mts|mjs)$/.test(file) && !file.endsWith(".d.ts");
export const isSource = (file) =>
  /^(apps\/[^/]+|packages\/[^/]+)\/src\//.test(file) && isCode(file);
// Tests have their own looser file limit and no function limit (a describe
// body is one long function); helpers beside them must still be used.
export const isTest = (file) =>
  /^(apps\/[^/]+|packages\/[^/]+)\/test\//.test(file) && isCode(file);
const isTestHelper = (file) => isTest(file) && !/\.test\.[cm]?tsx?$/.test(file);

const lineCount = (text) =>
  text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
const parse = (file, text) =>
  ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

const FUNCTION_KINDS = new Set([
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.Constructor,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
]);
const lastName = (expression) =>
  ts.isIdentifier(expression)
    ? expression.text
    : ts.isPropertyAccessExpression(expression)
      ? expression.name.text
      : ts.isCallExpression(expression)
        ? lastName(expression.expression)
        : "call";
const propertyName = (name) =>
  name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name))
    ? name.text
    : null;
/** A function's name in its scope: its own, its binding's, or the call it is passed to. */
function functionName(node) {
  if (node.kind === ts.SyntaxKind.Constructor) return "constructor";
  const own = propertyName(node.name);
  if (own) return own;
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name))
    return parent.name.text;
  if (ts.isPropertyAssignment(parent))
    return propertyName(parent.name) ?? "property";
  if (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent))
    return parent.parent.name.getText();
  if (ts.isCallExpression(parent)) return `${lastName(parent.expression)}()`;
  if (ts.isExportAssignment(parent)) return "default";
  return "anonymous";
}

/**
 * Every function over the limit, by its whole span (signature, body, JSX and
 * nested callbacks), keyed by file and lexical path: “Reader.useMemo()~2”.
 */
export function longFunctions(file, text, limit = LIMITS.function) {
  const source = parse(file, text);
  const line = (pos) => source.getLineAndCharacterOfPosition(pos).line;
  const result = {};
  const visit = (node, path, counts) => {
    if (FUNCTION_KINDS.has(node.kind) && node.body) {
      const base = functionName(node);
      const seen = (counts.get(base) ?? 0) + 1;
      counts.set(base, seen);
      const name = seen > 1 ? `${base}~${seen}` : base;
      const own = path ? `${path}.${name}` : name;
      const span = line(node.getEnd()) - line(node.getStart(source)) + 1;
      if (span > limit) result[`${file}#${own}`] = span;
      const inner = new Map();
      ts.forEachChild(node, (child) => visit(child, own, inner));
      return;
    }
    if (ts.isClassLike(node) && node.name) {
      const own = path ? `${path}.${node.name.text}` : node.name.text;
      const inner = new Map();
      ts.forEachChild(node, (child) => visit(child, own, inner));
      return;
    }
    ts.forEachChild(node, (child) => visit(child, path, counts));
  };
  visit(source, "", new Map());
  return result;
}

/**
 * Lines repeated from earlier in the source: a 12-line window (blank and
 * comment lines skipped, at least 6 with letters or digits) seen before, in
 * another file or not overlapping itself. Blocks name both places.
 */
export function repeatedLines(files, window = LIMITS.window) {
  const first = new Map();
  const blocks = [];
  let total = 0;
  for (const [file, text] of [...files].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const lines = [];
    text.split("\n").forEach((raw, index) => {
      const value = raw.trim();
      if (value && !/^(\/\/|\/\*|\*)/.test(value))
        lines.push({ value, line: index + 1 });
    });
    const hit = new Uint8Array(lines.length);
    let open = null;
    for (let end = window; end <= lines.length; end++) {
      const start = end - window;
      const slice = lines.slice(start, end);
      if (slice.filter(({ value }) => /[\p{L}\p{N}]/u.test(value)).length < 6)
        continue;
      const key = slice.map(({ value }) => value).join("\n");
      const earlier = first.get(key);
      if (!earlier) {
        first.set(key, { file, index: start, line: lines[start].line });
        continue;
      }
      if (earlier.file === file && earlier.index + window > start) continue;
      hit.fill(1, start, end);
      if (open && open.endIndex >= start) {
        open.endIndex = end;
        open.to = lines[end - 1].line;
      } else {
        open = {
          file,
          from: lines[start].line,
          to: lines[end - 1].line,
          endIndex: end,
          first: `${earlier.file}:${earlier.line}`,
        };
        blocks.push(open);
      }
    }
    total += hit.reduce((sum, value) => sum + value, 0);
  }
  return {
    total,
    blocks: blocks.map(({ file, from, to, first: at }) => ({
      file,
      from,
      to,
      first: at,
    })),
  };
}

// Exports no other module imports. Every given file counts as a user (tests
// and scripts included); entries, namespace and literal dynamic imports make
// every name of a module used.
function resolver(codeSet, packages) {
  return (from, specifier) => {
    if (packages[specifier]) return packages[specifier];
    if (!specifier.startsWith(".")) return null;
    const base = normalize(join(dirname(from), specifier))
      .split("\\")
      .join("/");
    const stem = base.replace(/\.(m?js|jsx)$/, "");
    for (const candidate of [
      base,
      `${stem}.ts`,
      `${stem}.tsx`,
      `${stem}.mts`,
      `${stem}.mjs`,
      `${base}/index.ts`,
      `${base}/index.tsx`,
    ])
      if (codeSet.has(candidate)) return candidate;
    return null;
  };
}
function bindingNames(name) {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) =>
    ts.isOmittedExpression(element) ? [] : bindingNames(element.name),
  );
}
function moduleShape(file, text, resolve) {
  const local = new Set();
  const named = [];
  const star = [];
  const uses = [];
  const modifiers = (node) =>
    ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []) : [];
  const has = (node, kind) => modifiers(node).some((m) => m.kind === kind);
  const walk = (node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const target = resolve(file, node.moduleSpecifier.text);
      const clause = node.importClause;
      if (target && clause) {
        if (clause.name) uses.push([target, "default"]);
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings))
          uses.push([target, "*"]);
        else if (bindings)
          for (const element of bindings.elements)
            uses.push([target, (element.propertyName ?? element.name).text]);
      }
    } else if (ts.isExportDeclaration(node)) {
      const target =
        node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
          ? resolve(file, node.moduleSpecifier.text)
          : null;
      if (!node.exportClause) {
        if (target) star.push(target);
      } else if (ts.isNamedExports(node.exportClause)) {
        for (const element of node.exportClause.elements) {
          const original = (element.propertyName ?? element.name).text;
          if (target) named.push([element.name.text, target, original]);
          else local.add(element.name.text);
        }
      } else if (target) uses.push([target, "*"]);
    } else if (ts.isExportAssignment(node)) local.add("default");
    else if (
      (ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword) ||
      ts.isImportTypeNode(node)
    ) {
      const argument = ts.isImportTypeNode(node)
        ? node.argument.literal
        : node.arguments[0];
      if (argument && ts.isStringLiteralLike(argument)) {
        const target = resolve(file, argument.text);
        if (target) uses.push([target, "*"]);
      }
    } else if (has(node, ts.SyntaxKind.ExportKeyword)) {
      if (has(node, ts.SyntaxKind.DefaultKeyword)) local.add("default");
      else if (ts.isVariableStatement(node))
        for (const declaration of node.declarationList.declarations)
          for (const name of bindingNames(declaration.name)) local.add(name);
      else if (node.name && ts.isIdentifier(node.name))
        local.add(node.name.text);
    }
    ts.forEachChild(node, walk);
  };
  walk(parse(file, text));
  return { local, named, star, uses };
}
export function unusedExports(files, { sources, entries, packages }) {
  const codeSet = new Set(files.keys());
  const resolve = resolver(codeSet, packages);
  const shapes = new Map(
    [...files].map(([file, text]) => [file, moduleShape(file, text, resolve)]),
  );
  const used = new Map([...files.keys()].map((file) => [file, new Set()]));
  const marking = new Set();
  const mark = (file, name) => {
    const key = `${file}\0${name}`;
    const shape = shapes.get(file);
    if (!shape || marking.has(key)) return;
    marking.add(key);
    if (name === "*") {
      for (const local of shape.local) used.get(file).add(local);
      for (const [, target, original] of shape.named) mark(target, original);
      for (const target of shape.star) mark(target, "*");
      return;
    }
    if (shape.local.has(name)) used.get(file).add(name);
    for (const [exported, target, original] of shape.named)
      if (exported === name) mark(target, original);
    for (const target of shape.star) mark(target, name);
  };
  for (const entry of entries) mark(entry, "*");
  for (const [file, shape] of shapes)
    for (const [target, name] of shape.uses)
      if (target !== file) mark(target, name);
  const result = {};
  for (const file of sources) {
    const unused = [...shapes.get(file).local].filter(
      (name) => !used.get(file).has(name),
    );
    if (unused.length) result[file] = unused.sort();
  }
  return result;
}

/** Every measure over the given texts (path → text). */
export function measure(files, options) {
  const sources = [...files.keys()].filter(isSource).sort();
  const fileLines = {};
  const functions = {};
  const sourceTexts = new Map();
  for (const file of sources) {
    const text = files.get(file);
    sourceTexts.set(file, text);
    const lines = lineCount(text);
    if (lines > LIMITS.file) fileLines[file] = lines;
    Object.assign(functions, longFunctions(file, text));
  }
  const repeated = repeatedLines(sourceTexts);
  const tests = [...files.keys()].filter(isTest).sort();
  const testFileLines = {};
  const testTexts = new Map();
  for (const file of tests) {
    const text = files.get(file);
    testTexts.set(file, text);
    const lines = lineCount(text);
    if (lines > LIMITS.testFile) testFileLines[file] = lines;
  }
  const testRepeated = repeatedLines(testTexts);
  return {
    algorithm: ALGORITHM,
    limits: LIMITS,
    fileLines,
    functions,
    repeatedLines: repeated.total,
    repeatedBlocks: [...repeated.blocks, ...testRepeated.blocks],
    testFileLines,
    testRepeatedLines: testRepeated.total,
    unusedExports: unusedExports(files, {
      ...options,
      sources: [...sources, ...tests.filter(isTestHelper)],
    }),
  };
}

/**
 * The current tree against the baseline. A new item over the limit counts as
 * moved, not worse, only where one of the same name and at least its size is
 * gone (a file moved to another directory, a function to another file or
 * scope); one shrinking never pays for another growing.
 */
// “a/b/x.ts” → “x.ts”; “a/x.ts#Page.useMemo()~2” → “useMemo()”.
const leaf = (key) =>
  key.includes("#")
    ? key
        .slice(key.indexOf("#") + 1)
        .split(".")
        .pop()
        .replace(/~\d+$/, "")
    : key.split("/").pop();
export function compare(baseline, current) {
  const worse = [];
  const better = [];
  const moved = [];
  const sized = (label, before, now, limit) => {
    const fresh = [];
    for (const [key, size] of Object.entries(now)) {
      const old = before[key];
      if (old === undefined) fresh.push([key, size]);
      else if (size > old) worse.push(`${key}: ${label} ${old} → ${size}`);
      else if (size < old) better.push(key);
    }
    const gone = Object.entries(before)
      .filter(([key]) => !(key in now))
      .sort((a, b) => a[1] - b[1]);
    for (const [key, size] of fresh.sort((a, b) => b[1] - a[1])) {
      const index = gone.findIndex(
        ([was, old]) => old >= size && leaf(was) === leaf(key),
      );
      if (index >= 0) {
        moved.push(`${gone[index][0]} → ${key} (${size})`);
        gone.splice(index, 1);
      } else worse.push(`${key}: ${size} ${label} (new over ${limit})`);
    }
    for (const [key] of gone) better.push(key);
  };
  sized("lines", baseline.fileLines, current.fileLines, LIMITS.file);
  sized("lines", baseline.functions, current.functions, LIMITS.function);
  sized(
    "lines",
    baseline.testFileLines,
    current.testFileLines,
    LIMITS.testFile,
  );
  if (current.repeatedLines > baseline.repeatedLines)
    worse.push(
      `repeated source lines ${baseline.repeatedLines} → ${current.repeatedLines}`,
    );
  else if (current.repeatedLines < baseline.repeatedLines)
    better.push("repeated lines");
  if (current.testRepeatedLines > baseline.testRepeatedLines)
    worse.push(
      `repeated test lines ${baseline.testRepeatedLines} → ${current.testRepeatedLines}`,
    );
  else if (current.testRepeatedLines < baseline.testRepeatedLines)
    better.push("repeated test lines");
  for (const [file, names] of Object.entries(current.unusedExports)) {
    const before = new Set(baseline.unusedExports[file] ?? []);
    const added = names.filter((name) => !before.has(name));
    if (added.length)
      worse.push(
        `${file}: export no other module imports: ${added.join(", ")}`,
      );
    if (names.length < before.size) better.push(file);
  }
  for (const file of Object.keys(baseline.unusedExports))
    if (!(file in current.unusedExports)) better.push(file);
  return { worse, better: [...new Set(better)], moved };
}

/** The baseline to store: what was measured, without the located blocks. */
export function baselineOf(current) {
  const stored = { ...current };
  delete stored.repeatedBlocks;
  return stored;
}
