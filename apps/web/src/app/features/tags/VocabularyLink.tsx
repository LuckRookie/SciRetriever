import { Button } from "../../components/index.js";
import { useApi } from "../../data/query.js";
import { navigate } from "../../data/url.js";
import { sectionLabels } from "../../strings.js";

/** To 标签词表, from the library's scope and conditions, which stay in the address. */
export const openVocabulary = () =>
  navigate({ view: "tags", literature: null, tag: null });

/**
 * “标签词表” at the foot of what filters by tags or edits a paper's (page
 * specs “词表”); nothing on an entrance that only reads.
 */
export function VocabularyLink() {
  const api = useApi();
  if (api.kind !== "workspace") return null;
  return (
    <Button
      variant="text"
      size="compact"
      className="vocabulary-link"
      onPress={openVocabulary}
    >
      {sectionLabels.tags}
    </Button>
  );
}
