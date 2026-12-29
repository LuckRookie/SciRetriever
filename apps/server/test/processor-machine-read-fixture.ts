import { queryProcessors } from "../src/entry/processor-operations.js";
import { expect } from "vitest";
import type { StoredProcessorResult } from "../src/analysis/processor.js";
import { createQueryApplication } from "../src/bootstrap/application.js";
export async function assertMachineReadsWebResult(
  home: string,
  expected: StoredProcessorResult,
) {
  const reader = await createQueryApplication(home);
  try {
    expect(
      await queryProcessors(reader, "read", {
        result_id: expected.ref.result_id,
      }),
    ).toEqual(expected);
  } finally {
    await reader.close();
  }
}
