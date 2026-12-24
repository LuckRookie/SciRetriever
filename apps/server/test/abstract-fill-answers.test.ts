import { expect, it } from "vitest";
import {
  agent,
  all,
  library,
  MINUTE,
  refused,
} from "./abstract-fill-fixture.js";

const named = (...literature_ids: string[]) => ({
  scope: { kind: "literatures", literature_ids },
});
const HTTP = "metadata-provider-http";

it("asks about named papers whatever was asked before, and candidates once", async () => {
  const l = await library(),
    kept = await l.paper("kept"),
    young = await l.paper("young", {}, undefined, 0.5);
  await l.paper("old");
  await l.app.database.collectLiteratures([kept]);
  await l.ended((await l.fill(all)).job_id);
  expect(l.s.asked[0]!.values.sort()).toEqual(["10.5555/old", "10.5555/young"]);
  // A paper of the library was never asked about; a late one may not have been.
  expect((await l.fill({ ...named(kept), preview: true })).plan.total).toBe(1);
  expect((await l.fill({ ...all, preview: true })).plan).toMatchObject({
    ...{ total: 1, asked_before: 1 },
  });
  l.s.openalex.set("10.5555/kept", "Kept.");
  l.s.openalex.set("10.5555/young", "Young.");
  await l.ended((await l.fill(named(kept, young))).job_id);
  expect((await l.metadata(kept)).abstract).toBe("Kept.");
  expect((await l.metadata(young)).abstract).toBe("Young.");
});

it("does not take a passing refusal, or an answer too long, for none", async () => {
  const l = await library(),
    ids: string[] = [];
  for (let n = 0; n < 6; n++) {
    ids.push(await l.paper(`p${n}`));
    l.s.openalex.set(`10.5555/p${n}`, `Abstract ${n}.`);
  }
  l.s.before = (nth, _source, values) => {
    // Twice busy; then more than two papers are more than fits in an answer.
    if (nth < 3) throw refused(HTTP, undefined, true);
    if (values.length > 2) throw refused("metadata-network-response-limit");
  };
  const done = await l.ended((await l.fill(all)).job_id);
  expect(done.abstracts!.progress!.counts.openalex).toEqual({
    ...{ added: 6, none: 0 },
  });
  expect(l.clock.waits).toEqual([MINUTE, 5 * MINUTE]);
  for (const id of ids)
    expect((await l.metadata(id)).abstract).toMatch(/^Abstract/u);
});

it("asks in halves when several works with one DOI fill up the answer", async () => {
  const l = await library();
  for (let n = 0; n < 60; n++) {
    await l.paper(`d${n}`);
    l.s.openalex.set(`10.5555/d${n}`, ["One text.", "Two text."]);
  }
  const done = await l.ended((await l.fill(all)).job_id);
  expect(done.abstracts!.progress!.counts.openalex).toEqual({
    ...{ added: 60, none: 0 },
  });
});

it("takes the refusal of papers Semantic Scholar does not know for none", async () => {
  const l = await library();
  for (const name of ["u1", "u2", "u3"]) await l.paper(name);
  l.s.before = (_nth, source) => {
    if (source === "semantic-scholar") throw refused(HTTP);
  };
  const done = await l.ended((await l.fill(all)).job_id);
  expect(done.job.status).toBe("completed");
  expect(done.abstracts!.progress!.settled).toBe(3);

  // A key it does not accept is still a failure, told by the papers.
  const call = await agent(l);
  for (let n = 0; n < 101; n++) {
    await l.paper(`k${n}`, {}, undefined, 0.1);
    l.s.openalex.set(`10.5555/k${n}`, "Known.");
  }
  let nth = 0;
  l.s.before = () => {
    if (++nth > 1)
      throw refused("metadata-provider-authentication", undefined, false);
  };
  const { job_id } = await l.fill(all);
  expect((await l.ended(job_id)).job.status).toBe("failed");
  const told = await call("jobs", { job: job_id }),
    row = await call("jobs", {}),
    again = await call("get", { what: "abstract", candidates: true });
  for (const text of [told, row, again]) {
    expect(text).not.toMatch(/一篇也|1 项|没有做成/u);
    expect(text).toContain("没有做完就停了");
  }
  expect(told).toContain("补上 100 篇");
  expect(told).toContain("来源不认配置的密钥");
  expect(told).toContain('do: "retry"');
  expect(told).not.toContain("花钱，先问");
  expect(again).toContain('do: "retry"');
});

it("keeps what is an abstract, and plain", async () => {
  const l = await library(),
    given: Record<string, [text: string, kept: string | null]> = {
      long: ["word ".repeat(4_001).trim(), null],
      tags: [
        '<jats:title>Abstract</jats:title> <jats:p>CO <sub>2</sub> &amp; <mml:math display="inline"><mml:mi>x</mml:mi></mml:math> rose.</jats:p>',
        "Abstract CO 2 & x rose.",
      ],
      less: [
        "For x <y and T > 3 K, <r> grows.",
        "For x <y and T > 3 K, <r> grows.",
      ],
      dots: ["...", null],
      said: ["No abstract available.", null],
      also: ["Abstract not available", null],
      na: ["N/A", null],
      chinese: ["本文研究含能材料。", "本文研究含能材料。"],
    },
    ids: Record<string, string> = {};
  for (const [name, [text]] of Object.entries(given)) {
    ids[name] = await l.paper(name);
    l.s.openalex.set(`10.5555/${name}`, text);
    l.s.scholar.set(`10.5555/${name}`, text);
  }
  await l.ended((await l.fill(all)).job_id);
  for (const [name, [, kept]] of Object.entries(given))
    expect([name, (await l.metadata(ids[name]!)).abstract]).toEqual([
      ...[name, kept],
    ]);
});

it("begins one task for two asked at once, and fills in both papers of one number", async () => {
  const l = await library(),
    two = [
      await l.paper("a", {
        identifiers: [{ namespace: "arxiv", value: "2401.00001" }],
      }),
      await l.paper("b", {
        identifiers: [{ namespace: "doi", value: "10.48550/arxiv.2401.00001" }],
      }),
      await l.paper("owned"),
    ];
  // Its record is known here as another paper's: not to be mixed up.
  await l.paper(
    "owner",
    { abstract: "Own." },
    {
      ...{ name: "openalex", record: "https://openalex.org/W1001" },
    },
  );
  l.s.openalex.set("10.48550/arxiv.2401.00001", "Of both.");
  l.s.openalex.set("10.5555/owned", "Of another.");
  l.s.before = () => new Promise((go) => setTimeout(go, 100));
  const [one, other] = await Promise.all([l.fill(all), l.fill(all)]);
  expect(one.job_id).toBe(other.job_id);
  const done = await l.ended(one.job_id);
  expect(done.abstracts!.progress!.counts.openalex).toEqual({
    ...{ added: 2, none: 1 },
  });
  expect(
    await Promise.all(two.map(async (id) => (await l.metadata(id)).abstract)),
  ).toEqual(["Of both.", "Of both.", null]);
  // Neither has the record for itself: met again, it is the one it says.
  expect(
    await l.paper(
      "b",
      {
        identifiers: [{ namespace: "doi", value: "10.48550/arxiv.2401.00001" }],
      },
      { name: "openalex", record: "https://openalex.org/W1000" },
    ),
  ).toBe(two[1]);
});

it("asks again when the number of papers agreed to has changed", async () => {
  const l = await library(),
    call = await agent(l),
    get = (confirm?: string) =>
      call("get", {
        ...{ what: "abstract", candidates: true },
        ...(confirm ? { confirm } : {}),
      });
  await l.paper("first");
  const ask = await get(),
    code = /confirm: "(\w+)"/u.exec(ask)![1];
  expect(ask).toContain("OpenAlex 每天");
  await l.paper("second");
  expect(await get(code)).toContain("还没有开始");
  expect(l.s.asked).toEqual([]);
});
