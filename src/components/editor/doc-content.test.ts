import { describe, expect, it } from "vitest";
import { absolutizeContent, prepareSnapshot, relativizeContent } from "./doc-content";

const docWith = (src: string) => ({
  type: "doc",
  content: [{ type: "image", attrs: { src, width: 100, caption: "" } }],
});

const docWithAttachment = (src: string) => ({
  type: "doc",
  content: [
    {
      type: "attachment",
      attrs: { src, name: "Spec.pdf", size: 12, mime: "application/pdf" },
    },
  ],
});

const srcOf = (content: unknown) =>
  ((content as { content: { attrs: { src: string } }[] }).content[0].attrs.src);

describe("relativizeContent", () => {
  it("rewrites a macOS asset URL back to the portable form", () => {
    const next = relativizeContent(
      docWith("asset://localhost/Users/me/Documents/Novion/assets/x.png"),
      "/Users/me/Documents/Novion",
    );
    expect(srcOf(next)).toBe("assets/x.png");
  });

  it("drops a percent-encoded Windows asset URL", () => {
    // What `convertFileSrc` produces for C:\Users\me\Documents\Novion\assets\x.png
    const next = relativizeContent(
      docWith(
        "http://asset.localhost/C%3A%5CUsers%5Cme%5CDocuments%5CNovion%5Cassets%5Cx.png",
      ),
      "C:\\Users\\me\\Documents\\Novion",
    );
    expect(srcOf(next)).toBe("assets/x.png");
  });

  it("leaves images outside the workspace alone", () => {
    const remote = "https://example.com/x.png";
    expect(srcOf(relativizeContent(docWith(remote), "/Users/me/Documents/Novion"))).toBe(
      remote,
    );
    const elsewhere = relativizeContent(
      docWith("asset://localhost/Users/me/other/assets/x.png"),
      "/Users/me/Documents/Novion",
    );
    expect(srcOf(elsewhere)).toBe("asset://localhost/Users/me/other/assets/x.png");
  });

  it("rewrites attachment paths the same way as images", () => {
    const base = "http://127.0.0.1:32100/s/secret";
    expect(srcOf(absolutizeContent(docWithAttachment("assets/att_a.pdf"), base))).toBe(
      `${base}/assets/att_a.pdf`,
    );
    expect(srcOf(relativizeContent(docWithAttachment(`${base}/assets/att_a.pdf`), base))).toBe(
      "assets/att_a.pdf",
    );
  });

  it("maps remote workspace assets through the local proxy base", () => {
    const base = "http://127.0.0.1:32100/s/secret";
    expect(srcOf(absolutizeContent(docWith("assets/x.png"), base))).toBe(
      `${base}/assets/x.png`,
    );
    expect(srcOf(relativizeContent(docWith(`${base}/assets/x.png`), base))).toBe(
      "assets/x.png",
    );
  });
});

it("shares immutable snapshots within a root and remaps when the root changes", () => {
  const doc = { toJSON: () => docWith("https://host/assets/image.png") };
  const first = prepareSnapshot(doc, "https://host");
  expect(first).toEqual(docWith("assets/image.png"));
  expect(prepareSnapshot(doc, "https://host")).toBe(first);
  expect(prepareSnapshot(doc, "https://other")).toEqual(doc.toJSON());
});
