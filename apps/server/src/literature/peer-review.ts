/**
 * Records of a peer review: the reviews, decision letters and replies that
 * some publishers register beside a paper. They carry no kind of their own,
 * and only their titles, which name the paper, tell them.
 */
const TITLE =
  /^(?:(?:(?:review|decision letter|author response) for|peer review #\d+ of) ["“”]|(?:decision letter|author response|elife assessment|peer review report for): )/iu;
export const isPeerReview = (title: string): boolean =>
  TITLE.test(title.trim());

/** How `TITLE` begins, for the index: every such title, and a few others. */
export const PEER_REVIEW_TITLES = [
  "review for",
  "decision letter",
  "author response",
  "elife assessment",
  "peer review",
]
  .map((start) => `^"${start}"`)
  .join(" OR ");

const WANTED =
  /\b(?:peer[\s-]+reviews?|decision\s+letters?|author(?:['’]s|s['’]?)?\s+(?:responses?|repl(?:y|ies))|(?:reviewer|referee)(?:['’]s|s['’]?)?\s+(?:reports?|comments?)|elife\s+assessments?)\b|审稿|同行评[审议]|评审意见|审查意见|决定信|作者的?(?:回复|答复)/iu;
/** Whether a search is for such records: by name, or by the title of one. */
export const asksForPeerReviews = (texts: readonly string[]): boolean =>
  texts.some((text) => isPeerReview(text) || WANTED.test(text));
