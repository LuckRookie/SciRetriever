const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const {
  ftsIndexText,
  ftsQueryPhrases,
}: typeof import("./unicode-casefold.js") = await import(
  new URL("./unicode-casefold" + suffix, import.meta.url).href
);

/**
 * One word of a query: the phrases of index words it may stand for, as typed
 * first. A text holds the word when it holds any of them.
 */
export type QueryWord = readonly (readonly string[])[];

const SUBSCRIPTS = "₀₁₂₃₄₅₆₇₈₉₊₋";
const SUPERSCRIPTS = "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻";
const SCRIPT = /[₀-₉]+|[⁰¹²³⁴-⁹]+/gu;
const inScript = (digits: string, script: string) =>
  digits.replace(/[\d+-]/gu, (c) => script["0123456789+-".indexOf(c)]!);
const plain = (text: string) =>
  text.replace(/[₀-₉⁰¹²³⁴-⁹]/gu, (c) => c.normalize("NFKC"));

/** What stands together in a query, with its scripts in HTML or LaTeX. */
const TOGETHER =
  /(?:<su[bp]>[^<]*<\/su[bp]>|\$?[_^](?:\{[^{}]*\}|\d)\$?|\\(?:mathrm|mathbf|mathit|text|ce)\s*\{(?:[^{}]|\{[^{}]*\})*\}|[$\p{L}\p{N}\p{M}])+/giu;

function inUnicode(typed: string): string {
  const digits = (content: string, script: string) =>
    /^[\d+\-−]+$/u.test(content.trim())
      ? inScript(content.trim(), script)
      : ` ${content} `;
  return typed
    .replace(
      /<(su[bp])>([^<]*)<\/\1>|\$?([_^])(?:\{([^{}]*)\}|(\d))\$?/giu,
      (_, tag?: string, inTag = "", mark?: string, inBraces = "", one = "") =>
        digits(
          inTag + inBraces + one,
          mark === "_" || tag?.toLowerCase() === "sub"
            ? SUBSCRIPTS
            : SUPERSCRIPTS,
        ),
    )
    .replace(/\\(?:mathrm|mathbf|mathit|text|ce)\s*\{([^{}]*)\}/gu, "$1");
}

/**
 * The query with Unicode digits for its markup. `typed` gets, for each word of
 * a formula, the formula as typed, with and without its tags: a text copied
 * into the query is found whatever the rules below make of it.
 */
function withoutMarkup(query: string, typed: Map<string, Set<string>>): string {
  if (!/[\\$]|[_^]\{|<su[bp]>/iu.test(query)) return query;
  return query.replace(TOGETHER, (formula) => {
    const written = inUnicode(formula);
    if (written !== formula)
      for (const word of ftsIndexText(written).split(" ")) {
        const ways = typed.get(word) ?? new Set();
        typed.set(
          word,
          ways.add(formula).add(formula.replace(/<[^>]*>/gu, " ")),
        );
      }
    return written;
  });
}

/**
 * What a word of letters and digits may be with its scripts set: Fe₂O₃, sp³,
 * SO₄² (before a sign), ¹³C and, for a space group, P2₁2₁2₁.
 */
function readings(word: string, signed: boolean): readonly string[] {
  if (word.search(SCRIPT) >= 0) return [word];
  const formula = word.replace(/(?<=\p{L}\p{M}*)\d+/gu, (d) =>
    inScript(d, SUBSCRIPTS),
  );
  const power = (text: string, digits: RegExp) =>
    text.replace(digits, (d) => inScript(plain(d), SUPERSCRIPTS));
  if (formula === word)
    return /^\d+\p{L}+$/u.test(word) ? [power(word, /^\d+/u)] : [];
  const found = [formula];
  if (/^\p{L}+\d+$/u.test(word)) found.push(power(word, /\d+$/u));
  if (signed) found.push(power(formula, /(?<=[₀-₉])[₀-₉]$/u));
  // Screw axes: 2₁, 3₁ to 6₅. A threefold one comes first and is the only one.
  const group = word.replace(
    /(?<=^[pabcfir][a-z]{0,2})\d{2,}(?=[a-z]*$)/u,
    (axes) =>
      axes.replace(
        axes.startsWith("3") ? /^3[12]/u : /21|4[123]|6[1-5]/gu,
        ([axis, screw]) => axis! + inScript(screw!, SUBSCRIPTS),
      ),
  );
  return [...found, group];
}

/** The index words of a word's reading in each notation texts are written in. */
function notations(reading: string, word: string): readonly string[] {
  const set = (one: (digits: string, tag: string) => string, text = reading) =>
    text.replace(SCRIPT, (d) =>
      one(plain(d), /[₀-₉]/u.test(d) ? "sub" : "sup"),
    );
  const written = [reading];
  if (/\p{L}/u.test(reading)) written.push(plain(reading));
  // Bibliographies keep HTML tags, and the index takes their names for words.
  written.push(
    set((d, tag) => ` ${tag} ${d} ${tag} `).replace(/ su[bp] $/u, ""),
  );
  // 1H set apart would be "1 h", an hour, unless it is typed as ¹H.
  if (reading !== word && reading.search(SCRIPT) === 0) return written;
  return [
    ...written,
    // CO$_{2}$ and $\mathrm{Fe}_2\mathrm{O}_3$
    set((d) => ` ${d} `),
    set(
      (d) => ` ${d} `,
      reading.replace(/(?<=[₀-₉⁰¹²³⁴-⁹])(?=\p{L})/gu, " mathrm "),
    ),
    // $\mathrm{Fe_2O_3}$: without braces the next letter joins the digit.
    set((d) => (d.length > 1 ? ` ${d} ` : ` ${d}`)),
  ];
}

/** Plurals no rule gives. A word here is found in its own forms alone. */
const IRREGULAR = new Map(
  "analysis analyses,synthesis syntheses,thesis theses,hypothesis hypotheses,axis axes,matrix matrices matrixes,vertex vertices vertexes,vortex vortices vortexes,index indices indexes,helix helices helixes,nucleus nuclei,radius radii,modulus moduli,spectrum spectra,medium media,maximum maxima,minimum minima,equilibrium equilibria,phenomenon phenomena,criterion criteria,polyhedron polyhedra,tetrahedron tetrahedra,octahedron octahedra,stimulus stimuli,plateau plateaus,bacterium bacteria,datum data,formula formulae formulas,epoch epochs,echo echoes"
    .split(",")
    .map((forms) => forms.split(" "))
    .flatMap((forms) => forms.map((word) => [word, forms] as const)),
);
/** Singular though they end in one s; "ss", "us" and "is" need no telling. */
const SINGULAR = /^(?:gas|bias|lens|atlas|canvas|alias|chaos)$/u;
/** What without its s, or with one, would be another word: Han and Hans. */
const ALONE =
  /^(?:species|series|news|means|does|trans|cosmos|hertz|siemens|hans|adams|evans|davies|lucas|lukas|elias|tomas|gaas|inas|alas|feas|czts|cmos|pdms|sers|sims|pnas)$/u;
/** No plurals: also names of subjects, as kinetics is not many kinetic. */
const NO_PLURAL =
  /[ui]s$|(?:phys|mechan|dynam|kinet|electron|tron|opt|photon|phonon|plasmon|exciton|acoust|electromagnet|genet|om|fluid|informat|cybernet|statist|mathemat|analyt|robot|energet|photovolta|pyrotechn|ballist|hydraul|logist|semant|linguist|eth|polit)ics$/u;
/** In -ies there is a y but for these; "sses", "xes" and "shes" have no e. */
const NO_SINGULAR = /(?<!calor|mov|cook|prair|zomb|^[dlpt])ie$|(?:ss|x|sh)e$/u;

/** Null for a word that has no plural here. */
function plural(word: string): string | null {
  const alone = (one: string) => ALONE.test(one) || IRREGULAR.has(one);
  if (word.length < 3 || alone(word) || NO_SINGULAR.test(word)) return null;
  if (word.endsWith("s"))
    return SINGULAR.test(word) || /ss$|..[^o]us$/u.test(word)
      ? word + "es"
      : null;
  const many = /(?:[xz]|[cs]h)$/u.test(word)
    ? word + "es"
    : /[^aeiou]y$/u.test(word)
      ? word.slice(0, -1) + "ies"
      : word + "s";
  const none = alone(many) || SINGULAR.test(many) || NO_PLURAL.test(many);
  return none ? null : many;
}

/**
 * The singular and the plural of a word in Latin letters, the same words for
 * either: a plural brings every singular it may be of (caches: cache, cach),
 * which costs nothing where there is no such word.
 */
function numbers(word: string): readonly string[] {
  if (!/^(?:(?=\p{Ll})\p{Script=Latin}\p{M}*)+$/u.test(word)) return [];
  const irregular = IRREGULAR.get(word);
  if (irregular) return irregular;
  const ones = (many: string) =>
    [many.slice(0, -1), many.slice(0, -2), many.replace(/ies$/u, "y")].filter(
      (one) => plural(one) === many,
    );
  const many = ones(word).length ? word : plural(word);
  return many ? [many, ...ones(many)] : [];
}

/** A word with a sign that ends it: SO42-, but not T10-based. */
const CHARGED = /(?<![\p{L}\p{N}])([\p{L}\p{N}]+)[+\-−⁺⁻](?![\p{L}\p{N}])/gu;
/** A number or a unit and its exponent. */
const POWER =
  /(?<![\p{L}\p{N}])(\d+|[\p{Script=Latin}\p{Script=Greek}]+)\^?[-−⁻](\d{1,2}|[⁰¹²³⁴-⁹]{1,2})(?![\p{L}\p{N}])/gu;

/**
 * The words of a query, all required. A word of letters is found in the
 * singular and the plural. One in which letters and digits meet is found in
 * every notation of a formula, and so is a power like 10⁻³, whose exponent is
 * a word of its own. `asTyped` keeps the number of the words.
 */
export function queryWords(
  query: string,
  asTyped = false,
): readonly QueryWord[] {
  const typed = new Map<string, Set<string>>();
  const text = withoutMarkup(query, typed).normalize("NFC").toLowerCase();
  const charged = new Set([...text.matchAll(CHARGED)].map(([, word]) => word));
  const found = new Map(
    ftsQueryPhrases(text).map((phrase): [string, string[][]] => {
      const word = phrase.join(" ");
      const read =
        phrase.length === 1 && word.length < 100 && /[\p{L}\d]/u.test(word)
          ? readings(word, charged.has(word))
          : [];
      const written = [
        ...read.flatMap((reading) => notations(reading, word)),
        ...(typed.get(word) ?? []),
      ];
      return [
        word,
        [
          [...phrase],
          ...written.map((way) => ftsIndexText(way).split(" ")),
          ...(phrase.length === 1 && !asTyped
            ? numbers(word).map((form) => [form])
            : []),
        ],
      ];
    }),
  );
  for (const [, base, exponent] of text.matchAll(POWER)) {
    const digits = plain(exponent!);
    found
      .get(exponent!)
      ?.push(
        [base!, digits === exponent ? inScript(digits, SUPERSCRIPTS) : digits],
        [base!, "sup", digits],
      );
  }
  // A script that is no part of a word, as in (OH)₂, is a number in the index.
  for (const [word, phrases] of found)
    if (phrases.length === 1 && plain(word) !== word)
      phrases.push([plain(word)]);
  return [...found.values()].map((word) => [
    ...new Map(word.map((phrase) => [phrase.join(" "), phrase])).values(),
  ]);
}

const CJK = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u;
/**
 * Each word as an FTS5 expression. A run of CJK characters is adjacent words
 * in the indexes this product writes the words of, and one word (`joined`) in
 * that of results, whose text is indexed as written.
 */
export const wordMatches = (words: readonly QueryWord[], joined = false) =>
  words.map(([typed, ...others]) => {
    const any = [
      `"${typed!.join(joined && CJK.test(typed![0]!) ? "" : " ")}"`,
      ...others.map((phrase) => `"${phrase.join(" ")}"`),
    ];
    return any.length > 1 ? `(${any.join(" OR ")})` : any[0]!;
  });
