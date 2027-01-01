/**
 * OPE-2035: MCP tools mirror the REST API's role table. An Okta author may
 * create and edit drafts only; reviewer/admin tools are not registered for them
 * (the MCP equivalent of a 403), and editing a live glossary term is refused.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const glossary = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
  setRelatedTerms: vi.fn(),
}));

vi.mock("../../src/services/glossary.service", () => ({
  GlossaryService: vi.fn(() => glossary),
}));
const faq = vi.hoisted(() => ({
  liveMetadataChanges: vi.fn(),
  updateEntry: vi.fn(),
  setTags: vi.fn(),
}));
vi.mock("../../src/services/faq.service", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  FaqService: vi.fn(() => faq),
}));
vi.mock("../../src/services/cache.service", () => ({
  CacheService: vi.fn(() => ({ invalidateGlossary: vi.fn(), invalidateFaq: vi.fn() })),
}));

import { buildServer } from "../src/server";
import { actorFromProps, actorFromStaticToken, type UserRole } from "../src/auth";
import type { Env } from "../src/env";

// R2 stub: only image_upload writes, and only if the bytes pass the sniff.
const r2Put = vi.fn();
const fakeEnv = { IMAGES: { put: r2Put } } as unknown as Env;

type Registered = Record<
  string,
  {
    handler: (args: unknown, extra: unknown) => Promise<CallToolResult>;
    inputSchema: { safeParse: (v: unknown) => { success: boolean } };
  }
>;
function tools(actor: ReturnType<typeof actorFromProps>): Registered {
  const server = buildServer(fakeEnv, actor);
  return (server as unknown as { _registeredTools: Registered })._registeredTools;
}
const okta = (role: UserRole) => actorFromProps({ email: `${role}@test.com`, role });

const AUTHOR_WRITES = [
  "faq_create",
  "faq_create_version",
  "faq_update_entry",
  "faq_set_tags",
  "glossary_create",
  "glossary_update",
  "glossary_set_related",
];
const REVIEWER_TOOLS = [
  "faq_delete",
  "faq_tag_create",
  "glossary_delete",
  "suggestion_accept",
  "suggestion_dismiss",
  "suggestions_bulk_dismiss",
  "images_list",
  "image_upload",
  "image_delete",
];
const ADMIN_TOOLS = ["faq_category_create", "glossary_category_create"];

describe("MCP role table (OPE-2035)", () => {
  // One test per gated tool, so each gate has its own red/green.
  for (const name of [...REVIEWER_TOOLS, ...ADMIN_TOOLS]) {
    it(`author cannot use ${name}`, () => {
      expect(Object.keys(tools(okta("author")))).not.toContain(name);
    });
  }
  for (const name of ADMIN_TOOLS) {
    it(`reviewer cannot use ${name}`, () => {
      expect(Object.keys(tools(okta("reviewer")))).not.toContain(name);
    });
  }

  it("author keeps the draft tools and the signed-in reads", () => {
    const names = Object.keys(tools(okta("author")));
    for (const t of [...AUTHOR_WRITES, "suggestions_list"]) expect(names).toContain(t);
  });

  it("reviewer gets the reviewer tools; admin and the static-token bot get everything", () => {
    const reviewer = Object.keys(tools(okta("reviewer")));
    for (const t of [...AUTHOR_WRITES, ...REVIEWER_TOOLS]) expect(reviewer).toContain(t);
    for (const actor of [okta("admin"), actorFromStaticToken("bot@test.com")]) {
      const names = Object.keys(tools(actor));
      for (const t of [...AUTHOR_WRITES, ...REVIEWER_TOOLS, ...ADMIN_TOOLS]) expect(names).toContain(t);
    }
  });
});

describe("glossary edits of a published term need a reviewer (OPE-2035)", () => {
  beforeEach(() => {
    glossary.getById.mockReset();
    glossary.update.mockReset();
    glossary.setRelatedTerms.mockReset();
  });

  it("author glossary_update on a published term is refused and nothing is written", async () => {
    glossary.getById.mockResolvedValue({ id: 7, status: "published" });
    const res = await tools(okta("author")).glossary_update.handler({ id: 7, shortDefinition: "Defaced." }, {});
    expect(res.isError).toBe(true);
    expect(glossary.update).not.toHaveBeenCalled();
  });

  it("author glossary_set_related on a published term is refused and nothing is written", async () => {
    glossary.getById.mockResolvedValue({ id: 7, status: "published" });
    const res = await tools(okta("author")).glossary_set_related.handler({ termId: 7, relatedTermIds: [1] }, {});
    expect(res.isError).toBe(true);
    expect(glossary.setRelatedTerms).not.toHaveBeenCalled();
  });

  it("author may still edit a draft term", async () => {
    glossary.getById.mockResolvedValue({ id: 8, status: "draft" });
    const res = await tools(okta("author")).glossary_update.handler({ id: 8, shortDefinition: "Better." }, {});
    expect(res.isError).toBeFalsy();
    expect(glossary.update).toHaveBeenCalledWith(8, { shortDefinition: "Better." });
  });

  it("reviewer may edit a published term", async () => {
    glossary.getById.mockResolvedValue({ id: 7, status: "published" });
    const res = await tools(okta("reviewer")).glossary_update.handler({ id: 7, shortDefinition: "Fixed." }, {});
    expect(res.isError).toBeFalsy();
    expect(glossary.update).toHaveBeenCalled();
  });
});

describe("changing a live FAQ's metadata needs a reviewer (OPE-2035)", () => {
  // Which values count as changed is FaqService.liveMetadataChanges, tested
  // against D1 through the REST route in tests/api/roles.api.test.ts.
  beforeEach(() => {
    for (const fn of Object.values(faq)) fn.mockReset();
  });
  const calls = {
    faq_update_entry: { id: 7, slug: "hijacked", tagIds: [1] },
    faq_set_tags: { entryId: 7, tagIds: [1] },
  };

  for (const [name, args] of Object.entries(calls)) {
    it(`author ${name} is refused when it would change a live FAQ, and nothing is written`, async () => {
      faq.liveMetadataChanges.mockResolvedValue(["tags"]);
      const res = await tools(okta("author"))[name].handler(args, {});
      expect(res.isError).toBe(true);
      expect(faq.liveMetadataChanges).toHaveBeenCalledWith(7, expect.objectContaining({ tagIds: [1] }));
      expect(faq.updateEntry).not.toHaveBeenCalled();
      expect(faq.setTags).not.toHaveBeenCalled();
    });

    it(`author ${name} goes through when nothing live changes`, async () => {
      faq.liveMetadataChanges.mockResolvedValue([]);
      const res = await tools(okta("author"))[name].handler(args, {});
      expect(res.isError).toBeFalsy();
      expect(faq.setTags).toHaveBeenCalledWith(7, [1]);
    });

    it(`reviewer ${name} may change a live FAQ`, async () => {
      faq.liveMetadataChanges.mockResolvedValue(["tags"]);
      const res = await tools(okta("reviewer"))[name].handler(args, {});
      expect(res.isError).toBeFalsy();
      expect(faq.setTags).toHaveBeenCalledWith(7, [1]);
    });
  }
});

describe("image_upload sniffs the bytes (OPE-2035)", () => {
  const b64 = (s: string) => btoa(s);
  const upload = tools(okta("admin")).image_upload.handler;

  it("refuses SVG data declared as PNG", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    const res = await upload({ image_base64: b64(svg), content_type: "image/png", folder: "faq" }, {});
    expect(res.isError).toBe(true);
    expect(r2Put).not.toHaveBeenCalled();
  });

  it("stores a real PNG as image/png with a .png key", async () => {
    r2Put.mockReset();
    const png = String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d);
    const res = await upload({ image_base64: b64(png), content_type: "image/png", folder: "faq", filename: "x.html" }, {});
    expect(res.isError).toBeFalsy();
    const [key, , opts] = r2Put.mock.calls[0];
    expect(key).toMatch(/^images\/faq\/.+\.png$/);
    expect(opts.httpMetadata.contentType).toBe("image/png");
  });

  it("no longer offers image/svg+xml as a content type", () => {
    const schema = tools(okta("admin")).image_upload.inputSchema;
    const args = { image_base64: b64("<svg/>"), folder: "faq" };
    expect(schema.safeParse({ ...args, content_type: "image/png" }).success).toBe(true);
    expect(schema.safeParse({ ...args, content_type: "image/svg+xml" }).success).toBe(false);
  });
});
