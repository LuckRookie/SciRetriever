import { expect, it } from "vitest";
import {
  parseWebPageData,
  WEB_PAGE_LIMITS,
  parseIntakeFileName,
  parseIntakeRelativePath,
  intakeSourceUrl,
  parseLibraryQuery,
  parseLibrarySearchRequest,
} from "../src/index.js";
const page = {
  url: "https://synthetic.invalid/article",
  title: "Original  title",
  meta: [
    { attribute: "name", key: "Citation_Title", content: "  Raw content  " },
  ],
  json_ld: ["{not JSON; interpretation is the adapter's task}"],
  is_pdf: false,
};
it("bounds decoded filenames and relative paths, and never turns them into source addresses", () => {
  expect(parseIntakeFileName("a".repeat(251) + ".pdf")).toHaveLength(255);
  expect(() => parseIntakeFileName("界".repeat(84) + ".pdf")).toThrow();
  expect(
    parseIntakeRelativePath("x".repeat(1018) + "/a.pdf", "a.pdf"),
  ).toHaveLength(1024);
  for (const path of [
    "x".repeat(1019) + "/a.pdf",
    "/a.pdf",
    "x//a.pdf",
    "x/../a.pdf",
    "x/./a.pdf",
    "x\\a.pdf",
    "C:/a.pdf",
    "x/b.pdf",
  ])
    expect(() => parseIntakeRelativePath(path, "a.pdf")).toThrow();
  expect(
    intakeSourceUrl("https://synthetic.invalid/pdf?download=1#page=2"),
  ).toBe("https://synthetic.invalid/pdf");
  expect(
    intakeSourceUrl("https://user:synthetic@synthetic.invalid/pdf"),
  ).toBeNull();
  expect(intakeSourceUrl("file:///synthetic.pdf")).toBeNull();
  expect(
    Object.hasOwn(
      parseLibrarySearchRequest({ query: {} }).query,
      "needs_metadata",
    ),
  ).toBe(false);
  expect(
    parseLibraryQuery({
      ...parseLibrarySearchRequest({ query: {} }).query,
      needs_metadata: true,
    }).needs_metadata,
  ).toBe(true);
  expect(() =>
    parseLibraryQuery({
      ...parseLibrarySearchRequest({ query: {} }).query,
      needs_metadata: "true",
    }),
  ).toThrow();
});
it("preserves the closed original page shape without interpreting tags or JSON-LD", () => {
  expect(parseWebPageData(page)).toEqual(page);
  for (const input of [
    { ...page, token: "synthetic" },
    { ...page, title: 1 },
    { ...page, is_pdf: 1 },
    { ...page, meta: [{ ...page.meta[0], attribute: "http-equiv" }] },
    { ...page, meta: [{ ...page.meta[0], extra: "x" }] },
    { ...page, json_ld: [{}] },
    { ...page, url: "file:///synthetic.pdf" },
    { ...page, url: "https://user:synthetic@synthetic.invalid" },
  ])
    expect(() => parseWebPageData(input)).toThrow();
});
it("enforces all counts and byte limits before interpretation", () => {
  expect(
    parseWebPageData({
      ...page,
      meta: Array.from({ length: 500 }, () => page.meta[0]),
    }).meta,
  ).toHaveLength(500);
  expect(() =>
    parseWebPageData({
      ...page,
      meta: Array.from({ length: 501 }, () => page.meta[0]),
    }),
  ).toThrow();
  expect(
    parseWebPageData({ ...page, json_ld: Array(5).fill("{}") }),
  ).toMatchObject({ json_ld: Array(5).fill("{}") });
  expect(() =>
    parseWebPageData({ ...page, json_ld: Array(6).fill("{}") }),
  ).toThrow();
  expect(
    parseWebPageData({
      ...page,
      json_ld: ["x".repeat(WEB_PAGE_LIMITS.json_ld_bytes)],
    }).json_ld[0]!.length,
  ).toBe(WEB_PAGE_LIMITS.json_ld_bytes);
  expect(() =>
    parseWebPageData({
      ...page,
      json_ld: ["x".repeat(WEB_PAGE_LIMITS.json_ld_bytes + 1)],
    }),
  ).toThrow();
  expect(() =>
    parseWebPageData({ ...page, json_ld: ["啊".repeat(30_000)] }),
  ).toThrow();
  expect(() =>
    parseWebPageData({ ...page, title: "x".repeat(WEB_PAGE_LIMITS.bytes) }),
  ).toThrow();
});

it("accepts optional links within limits and rejects malformed or oversized links", () => {
  expect(Object.hasOwn(parseWebPageData(page), "links")).toBe(false);
  const sampleLink = {
    kind: "a" as const,
    url: "https://synthetic.invalid/paper.pdf",
    type: "application/pdf",
    text: "Download PDF",
  };
  const allKinds = (["a", "link", "embed", "object", "iframe"] as const).map(
    (kind, index) => ({
      kind,
      url: `https://synthetic.invalid/${index}.pdf`,
      type: index === 0 ? "application/pdf" : null,
      text: index === 0 ? "x".repeat(WEB_PAGE_LIMITS.link_text_chars) : null,
    }),
  );
  expect(parseWebPageData({ ...page, links: allKinds }).links).toEqual(
    allKinds,
  );
  expect(
    parseWebPageData({
      ...page,
      links: Array.from({ length: WEB_PAGE_LIMITS.links }, () => sampleLink),
    }).links,
  ).toHaveLength(WEB_PAGE_LIMITS.links);
  const maxUrl =
    "https://synthetic.invalid/" +
    "a".repeat(
      WEB_PAGE_LIMITS.link_url_chars - "https://synthetic.invalid/".length,
    );
  expect(
    parseWebPageData({ ...page, links: [{ ...sampleLink, url: maxUrl }] })
      .links![0]!.url,
  ).toBe(maxUrl);

  // Bad URLs and unknown kinds are dropped per entry without rejecting the page.
  expect(
    parseWebPageData({
      ...page,
      links: [
        { ...sampleLink, kind: "script" },
        { ...sampleLink, url: "file:///synthetic.pdf" },
        { ...sampleLink, url: "javascript:void(0)" },
        { ...sampleLink, url: "/relative.pdf" },
        { ...sampleLink, url: "https://user:pass@synthetic.invalid/a.pdf" },
        {
          ...sampleLink,
          url: "https://synthetic.invalid/signed.pdf?sig=secret&token=abc",
        },
        {
          ...sampleLink,
          url: "https://synthetic.invalid/s3.pdf?X-Amz-Signature=deadbeef",
        },
        sampleLink,
      ],
    }).links,
  ).toEqual([sampleLink]);

  for (const bad of [
    { ...page, links: "not-an-array" },
    {
      ...page,
      links: Array.from(
        { length: WEB_PAGE_LIMITS.links + 1 },
        () => sampleLink,
      ),
    },
    { ...page, links: [{ ...sampleLink, extra: true }] },
    { ...page, links: [{ ...sampleLink, url: maxUrl + "b" }] },
    {
      ...page,
      links: [
        {
          ...sampleLink,
          text: "x".repeat(WEB_PAGE_LIMITS.link_text_chars + 1),
        },
      ],
    },
    // Total 512 KiB page budget is enforced BEFORE dropping invalid links.
    {
      ...page,
      title: "t".repeat(WEB_PAGE_LIMITS.bytes - 1024),
      links: [
        {
          ...sampleLink,
          url: "https://synthetic.invalid/signed.pdf?sig=" + "s".repeat(1500),
        },
      ],
    },
  ])
    expect(() => parseWebPageData(bad)).toThrow();
});
