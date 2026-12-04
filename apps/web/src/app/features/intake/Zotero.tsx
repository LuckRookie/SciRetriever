import { intakeStrings } from "../../strings.js";

/**
 * “Zotero” (page specs “找文献 · Zotero”; ADR 0063 §6, §10, revised
 * 2026-12-04): the skill's import program, run by an Agent or by the user,
 * or an export dropped in “文件”. The extension does not import from Zotero,
 * so its state is not shown here.
 */
export function ZoteroIntake() {
  return (
    <div className="intake-extension">
      <p>{intakeStrings.zoteroProgram}</p>
      <p>{intakeStrings.zoteroExport}</p>
      <p className="ui-description">{intakeStrings.zoteroGuide}</p>
    </div>
  );
}
