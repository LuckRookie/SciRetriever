import { describe, expect, it } from "vitest";
import {
  ContractValidationError,
  parseTaskProgress,
  projectTaskProgress,
} from "../src/index.js";

describe("task list progress contract", () => {
  it.each([
    { total: 0, done: 0 },
    { total: 5, done: 3 },
    { total: 2, done: 2 },
    { total: 5, done: 0, published: 3 },
    { total: 5, done: 3, published: 2 },
    { total: 5, done: 5, published: 5 },
    { total: 0, done: 0, published: 0 },
  ])("accepts bounded target counts %j", (progress) => {
    expect(parseTaskProgress(progress)).toEqual(progress);
    expect(Object.isFrozen(parseTaskProgress(progress))).toBe(true);
  });
  it.each([
    null,
    {},
    { total: 1 },
    { total: 0, done: 1 },
    { total: 1, done: -1 },
    { total: -1, done: 0 },
    { total: 1.5, done: 1 },
    { total: 2, done: 0.5 },
    { total: "2", done: 1 },
    { total: Number.MAX_SAFE_INTEGER + 1, done: 0 },
    { total: 1, done: 1, attempts: 2 },
    { total: 2, done: 1, published: 3 },
    { total: 2, done: 1, published: -1 },
    { total: 2, done: 1, published: 1.5 },
    { total: 2, done: 1, published: "1" },
  ])("rejects malformed progress %j", (value) => {
    expect(() => parseTaskProgress(value)).toThrow(ContractValidationError);
  });

  it("projects published only for full archive build selectors", () => {
    const archiveBuildSelector = {
      schema_version: 3,
      request: {
        schema_version: 1,
        idempotency_key: "archive-build-1",
        operations: [
          {
            operation: "build-archive",
            request: {
              schema_version: 2,
              literature_id: "00000000-0000-0000-0000-000000000001",
              mode: "full",
              from_step: null,
            },
          },
        ],
      },
    };
    const translateOnlySelector = {
      schema_version: 3,
      request: {
        schema_version: 1,
        idempotency_key: "archive-translate-1",
        operations: [
          {
            operation: "build-archive",
            request: {
              schema_version: 2,
              literature_id: "00000000-0000-0000-0000-000000000001",
              mode: "full",
              from_step: null,
              translate_only: true,
            },
          },
        ],
      },
    };
    const parseOnlySelector = {
      schema_version: 3,
      request: {
        schema_version: 1,
        idempotency_key: "parse-1",
        operations: [
          {
            operation: "parse-documents",
            request: {
              literature_id: "00000000-0000-0000-0000-000000000001",
            },
          },
        ],
      },
    };

    expect(
      projectTaskProgress(archiveBuildSelector, {
        total: 6,
        done: 2,
        published: 5,
        translated: 1,
      }),
    ).toEqual({ total: 6, done: 2, published: 5 });
    expect(
      projectTaskProgress(translateOnlySelector, {
        total: 6,
        done: 2,
        published: 5,
        translated: 1,
      }),
    ).toEqual({ total: 6, done: 2 });
    expect(
      projectTaskProgress(parseOnlySelector, {
        total: 6,
        done: 2,
        published: 5,
        translated: 1,
      }),
    ).toEqual({ total: 6, done: 2 });
    // A task that parses and translates counts both (spec 9.11).
    expect(
      projectTaskProgress(
        {
          schema_version: 4,
          goal: "parser",
          parse_only: true,
          translate: { target_language: "zh-Hans" },
        },
        { total: 6, done: 2, published: 5, translated: 1 },
      ),
    ).toEqual({ total: 6, done: 2, published: 5, translated: 1 });
  });
});
