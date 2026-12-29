import type { ApiClient } from "./api.js";
import { submitLookup } from "./intake-lookup.js";
import {
  followIntake,
  intakeTitle,
  type FolderRef,
} from "./intake-progress.js";
import { PHASE_WORDS } from "./intake-words.js";
import { progress as shellProgress, type ProgressStore } from "./progress.js";

/**
 * Named lines (“指定文献”, at most 200) made a batch and followed in “进行中”,
 * wherever they were written: the library's 找 ball, the page “添加文献”.
 * Gives the batch and its item once the lines are in; a failure to hand them
 * in is the caller's to say (`LookupFailure`).
 */
export async function addNamed(
  api: ApiClient,
  lines: readonly string[],
  folder: FolderRef | null,
  onChanged: () => void,
  store: ProgressStore = shellProgress,
): Promise<{ batch: string; item: string }> {
  const batch = await submitLookup(
    api,
    lines.join("\n"),
    folder ? [folder.id] : [],
  );
  const item = store.start({
    title: intakeTitle(`指定文献 ${lines.length.toLocaleString()} 篇`, folder),
    stage: PHASE_WORDS.recognizing,
    kind: "intake",
    batch,
  });
  void followIntake(api, batch, item, folder, onChanged, store);
  return { batch, item };
}
