import type { WritingPerson } from "@sciretriever/contracts";
import { IconButton } from "../../components/index.js";
import { initial } from "./persons.js";
import type { DocFile } from "./session.js";

/** Who it is at a glance: the name's first character, ringed in the person's colour; an Agent's ring is square, in the colour of its person. */
export function Avatar({
  name,
  colour,
  agent = false,
}: {
  name: string;
  colour: number;
  agent?: boolean;
}) {
  return (
    <span
      className="writing-avatar"
      data-person={colour}
      data-agent={agent || undefined}
      aria-hidden="true"
    >
      {initial(name)}
    </span>
  );
}
const SHOWN = 4;
/** Up to four people side by side, the rest as “+n”. */
export function PeopleRow({
  people,
  colourOf,
}: {
  people: readonly WritingPerson[];
  colourOf: (account: string) => number;
}) {
  const names = people.map((one) => one.display_name).join("、");
  return (
    <span
      className="writing-people"
      role="img"
      aria-label={names}
      title={names}
    >
      {people.slice(0, SHOWN).map((one) => (
        <Avatar
          key={one.account_id}
          name={one.display_name}
          colour={colourOf(one.account_id)}
        />
      ))}
      {people.length > SHOWN ? <span>+{people.length - SHOWN}</span> : null}
    </span>
  );
}

/** Somebody else who has the manuscript open. */
export interface Present extends WritingPerson {
  /** The text the person looks at. */
  readonly file: DocFile | null;
}
/** Those who are here now, on the top bar; a press goes to where one is. */
export function PresentPeople({
  people,
  colourOf,
  onGo,
}: {
  people: readonly Present[];
  colourOf: (account: string) => number;
  onGo: (person: Present) => void;
}) {
  if (!people.length) return null;
  const rest = people.slice(SHOWN);
  return (
    <div
      className="writing-people"
      role="group"
      aria-label="正在这份稿件里的人"
    >
      {people.slice(0, SHOWN).map((one) => (
        <IconButton
          key={one.account_id}
          variant="text"
          className="writing-present"
          aria-label={
            one.file
              ? `${one.display_name}，正在看 ${one.file.path}`
              : `${one.display_name}，在这份稿件里`
          }
          onPress={() => onGo(one)}
        >
          <Avatar name={one.display_name} colour={colourOf(one.account_id)} />
        </IconButton>
      ))}
      {rest.length ? (
        <span title={rest.map((one) => one.display_name).join("、")}>
          +{rest.length}
        </span>
      ) : null}
    </div>
  );
}
