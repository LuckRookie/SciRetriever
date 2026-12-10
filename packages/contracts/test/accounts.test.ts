import { describe, expect, it } from "vitest";
import {
  ACCOUNTS_DATA_ROOT_ERROR_CODES,
  ACCOUNT_USAGE_HISTORY_MAX_MONTHS,
  ContractValidationError,
  parseAccountLibraryStats,
  parseAccountMeasureDiskResult,
  parseAccountMonthlyUsageEntry,
  parseAccountUsageHistory,
  parseAccountsDataRoot,
  parseAccountsDataRootUpdateRequest,
} from "../src/index.js";

describe("accounts phase 5 contracts", () => {
  it("parses AccountLibraryStats in empty, partial, measuring, and populated forms", () => {
    expect(
      parseAccountLibraryStats({
        literatures: null,
        literatures_at: null,
        disk_bytes: null,
        disk_at: null,
        measuring: false,
      }),
    ).toEqual({
      literatures: null,
      literatures_at: null,
      disk_bytes: null,
      disk_at: null,
      measuring: false,
    });

    expect(
      parseAccountLibraryStats({
        literatures: 42,
        literatures_at: "2026-12-10T06:00:00.000Z",
        disk_bytes: 1_048_576,
        disk_at: "2026-12-10T05:30:00.000Z",
        measuring: true,
      }),
    ).toEqual({
      literatures: 42,
      literatures_at: "2026-12-10T06:00:00.000Z",
      disk_bytes: 1_048_576,
      disk_at: "2026-12-10T05:30:00.000Z",
      measuring: true,
    });

    // Mismatched nullability, negative numbers, extra keys, bad timestamps fail.
    for (const bad of [
      {
        literatures: 5,
        literatures_at: null,
        disk_bytes: null,
        disk_at: null,
        measuring: false,
      },
      {
        literatures: null,
        literatures_at: "2026-12-10T06:00:00.000Z",
        disk_bytes: null,
        disk_at: null,
        measuring: false,
      },
      {
        literatures: -1,
        literatures_at: "2026-12-10T06:00:00.000Z",
        disk_bytes: null,
        disk_at: null,
        measuring: false,
      },
      {
        literatures: null,
        literatures_at: null,
        disk_bytes: 100,
        disk_at: null,
        measuring: false,
      },
      {
        literatures: null,
        literatures_at: null,
        disk_bytes: null,
        disk_at: null,
        measuring: "yes",
      },
      {
        literatures: null,
        literatures_at: null,
        disk_bytes: null,
        disk_at: null,
        measuring: false,
        extra: 1,
      },
    ]) {
      expect(() => parseAccountLibraryStats(bad)).toThrow(
        ContractValidationError,
      );
    }
  });

  it("parses AccountUsageHistory with descending months up to 12 and rejects invalid shapes", () => {
    expect(ACCOUNT_USAGE_HISTORY_MAX_MONTHS).toBe(12);
    expect(
      parseAccountMonthlyUsageEntry({
        month: "2026-12",
        agents: 1500,
        parsing: 12,
      }),
    ).toEqual({
      month: "2026-12",
      agents: 1500,
      parsing: 12,
    });

    const twelve = Array.from({ length: 12 }, (_, idx) => ({
      month: `2026-${String(12 - idx).padStart(2, "0")}`,
      agents: idx === 0 ? 500 : 0,
      parsing: idx === 2 ? 7 : 0,
    }));
    expect(parseAccountUsageHistory({ months: twelve })).toEqual({
      months: twelve,
    });

    // Reject > 12 months, ascending or duplicate months, invalid month format, negative values.
    const thirteen = [...twelve, { month: "2025-12", agents: 0, parsing: 0 }];
    for (const bad of [
      { months: thirteen },
      {
        months: [
          { month: "2026-11", agents: 0, parsing: 0 },
          { month: "2026-12", agents: 0, parsing: 0 },
        ],
      },
      {
        months: [
          { month: "2026-12", agents: 0, parsing: 0 },
          { month: "2026-12", agents: 0, parsing: 0 },
        ],
      },
      { months: [{ month: "2026-13", agents: 0, parsing: 0 }] },
      { months: [{ month: "2026-12", agents: -1, parsing: 0 }] },
      { months: [], extra: true },
    ]) {
      expect(() => parseAccountUsageHistory(bad)).toThrow(
        ContractValidationError,
      );
    }
  });

  it("parses AccountMeasureDiskResult, AccountsDataRoot, and AccountsDataRootUpdateRequest", () => {
    expect(ACCOUNTS_DATA_ROOT_ERROR_CODES).toEqual([
      "accounts-data-root-not-absolute",
      "accounts-data-root-not-writable",
      "accounts-data-root-unsupported",
    ]);

    expect(
      parseAccountMeasureDiskResult({
        queued: true,
        library_stats: {
          literatures: 3,
          literatures_at: "2026-12-10T06:00:00.000Z",
          disk_bytes: null,
          disk_at: null,
          measuring: true,
        },
      }),
    ).toEqual({
      queued: true,
      library_stats: {
        literatures: 3,
        literatures_at: "2026-12-10T06:00:00.000Z",
        disk_bytes: null,
        disk_at: null,
        measuring: true,
      },
    });
    expect(() =>
      parseAccountMeasureDiskResult({
        queued: false,
        library_stats: {
          literatures: null,
          literatures_at: null,
          disk_bytes: null,
          disk_at: null,
          measuring: false,
        },
      }),
    ).toThrow(ContractValidationError);

    expect(
      parseAccountsDataRoot({
        path: "/var/lib/sciretriever-accounts",
        total_bytes: 1_000_000,
        free_bytes: 400_000,
        supported: true,
      }),
    ).toEqual({
      path: "/var/lib/sciretriever-accounts",
      total_bytes: 1_000_000,
      free_bytes: 400_000,
      supported: true,
    });
    expect(
      parseAccountsDataRoot({
        path: "/mnt/nfs/accounts",
        total_bytes: null,
        free_bytes: null,
        supported: false,
      }),
    ).toEqual({
      path: "/mnt/nfs/accounts",
      total_bytes: null,
      free_bytes: null,
      supported: false,
    });
    for (const bad of [
      { path: "", total_bytes: 100, free_bytes: 50, supported: true },
      { path: "/x", total_bytes: 100, free_bytes: 200, supported: true },
      { path: "/x", total_bytes: 100, free_bytes: null, supported: true },
      { path: "/x", total_bytes: 100, free_bytes: 50, supported: "true" },
    ]) {
      expect(() => parseAccountsDataRoot(bad)).toThrow(ContractValidationError);
    }

    expect(parseAccountsDataRootUpdateRequest({ path: "/data/libs" })).toEqual({
      path: "/data/libs",
    });
    expect(() => parseAccountsDataRootUpdateRequest({ path: 123 })).toThrow(
      ContractValidationError,
    );
    expect(() =>
      parseAccountsDataRootUpdateRequest({ path: "/a", extra: 1 }),
    ).toThrow(ContractValidationError);
  });
});
