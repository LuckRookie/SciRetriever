import { lstat, type Stats } from "node:fs";
import { promisify } from "node:util";
import { dirname, resolve } from "node:path";
import { CATALOG_ADDITION_REQUIRED } from "./catalog-ddl.js";

export class CatalogSchemaError extends Error {
  readonly code: "catalog-schema-refused" | typeof CATALOG_ADDITION_REQUIRED;
  constructor(
    readonly reason: string,
    options?: ErrorOptions,
    readonly addition?: string,
  ) {
    super(
      reason === CATALOG_ADDITION_REQUIRED
        ? `required catalog addition is missing: ${addition}`
        : "catalog schema operation refused",
      options,
    );
    this.code =
      reason === CATALOG_ADDITION_REQUIRED
        ? CATALOG_ADDITION_REQUIRED
        : "catalog-schema-refused";
  }
}
const stat = promisify(lstat);
export async function schemaTargetPath(path: string): Promise<string> {
  if (!path.startsWith("/") || resolve(path) !== path || dirname(path) === path)
    throw new CatalogSchemaError("target-path-unsafe");
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    if (!(await stat(parent)).isDirectory())
      throw new CatalogSchemaError("target-path-unsafe");
    if (parent === "/") break;
  }
  return path;
}
export async function schemaTargetFile(path: string): Promise<Stats | null> {
  try {
    const value = await stat(path);
    if (!value.isFile() || value.nlink !== 1)
      throw new CatalogSchemaError("target-file-unsafe");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

let allSchemaGeneration = 0;
let anyPathSchemaGeneration = 0;
const pathSchemaGenerations = new Map<string, number>();

/** Monotonic generation counter for in-process schema caches. */
export function schemaCacheGeneration(path?: string): number {
  if (path && path !== ":memory:") {
    return (
      allSchemaGeneration + (pathSchemaGenerations.get(resolve(path)) ?? 0)
    );
  }
  return allSchemaGeneration + anyPathSchemaGeneration;
}

/** Invalidate in-process schema caches after a migration, addition, or catalog switch. */
export function invalidateSchemaCache(path?: string): void {
  if (path && path !== ":memory:") {
    const key = resolve(path);
    anyPathSchemaGeneration++;
    pathSchemaGenerations.set(key, (pathSchemaGenerations.get(key) ?? 0) + 1);
    return;
  }
  allSchemaGeneration++;
  anyPathSchemaGeneration++;
}
