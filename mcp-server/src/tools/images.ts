/**
 * Image tools (R2). MCP has no binary transport, so uploads take base64 and we
 * decode to bytes with atob (no Node Buffer). The stored type comes from the
 * bytes (same sniffing as the admin upload route; SVG refused), and size is
 * capped at 10MB. Listing needs a sign-in; upload and delete need a reviewer,
 * matching the REST routes (OPE-2035).
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ImageService } from "../../../src/services/image.service";
import { sniffImageType, UPLOAD_IMAGE_TYPES } from "../../../src/utils/image-type";
import { jsonContent, errorContent } from "./common";
import type { Env } from "../env";
import { actorHasRole, type Actor } from "../auth";

const MAX_BYTES = 10 * 1024 * 1024; // 10MB, matching admin/images.routes.ts

export function registerImageTools(server: McpServer, env: Env, actor: Actor): void {
  const svc = () => new ImageService(env.IMAGES);

  // Image keys (incl. ones attached to drafts) are internal: no anonymous listing.
  if (!actor.isAuthenticated) return;

  // ---- Read ----
  server.tool(
    "images_list",
    "List uploaded images in R2 (paginated via cursor).",
    {
      prefix: z.string().optional(),
      limit: z.number().int().positive().max(1000).optional(),
      cursor: z.string().optional(),
    },
    async (args) => jsonContent(await svc().list(args.prefix, args.limit, args.cursor))
  );

  // ---- Writes: reviewer+ only ----
  if (!actorHasRole(actor, "reviewer")) return;
  server.tool(
    "image_upload",
    "Upload an image to R2 from base64 data. Returns the public path (served by the main app at /images/...).",
    {
      image_base64: z.string().min(1, "base64 image data required"),
      content_type: z.enum(
        Object.keys(UPLOAD_IMAGE_TYPES) as [keyof typeof UPLOAD_IMAGE_TYPES, ...(keyof typeof UPLOAD_IMAGE_TYPES)[]]
      ),
      folder: z.enum(["faq", "glossary"]),
      filename: z.string().max(200).optional().describe("Ignored: the stored name is generated from the detected image type."),
    },
    async (args) => {
      // Strip any data URL prefix, then decode.
      const b64 = args.image_base64.replace(/^data:[^;]+;base64,/, "");
      let bytes: Uint8Array;
      try {
        const binary = atob(b64);
        bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      } catch {
        return errorContent("image_base64 is not valid base64.");
      }
      if (bytes.byteLength === 0) return errorContent("Decoded image is empty.");
      if (bytes.byteLength > MAX_BYTES) {
        return errorContent(`Image is ${bytes.byteLength} bytes; max is ${MAX_BYTES}.`);
      }

      const sniffed = sniffImageType(bytes);
      if (!sniffed) return errorContent("Not a JPEG, PNG, WebP or GIF image.");
      if (sniffed !== args.content_type) {
        return errorContent(`content_type is ${args.content_type} but the data is ${sniffed}.`);
      }

      // The extension always comes from the sniffed type, never the caller's filename.
      const path = ImageService.generatePath(`upload.${UPLOAD_IMAGE_TYPES[sniffed]}`, args.folder);
      const blob = new Blob([bytes], { type: sniffed });
      const publicPath = await svc().upload(blob, path, sniffed);
      return jsonContent({ path: publicPath, bytes: bytes.byteLength, uploadedBy: actor.email });
    }
  );

  server.tool(
    "image_delete",
    "Delete an image from R2 by its key (e.g. 'images/faq/...').",
    { key: z.string().min(1) },
    async (args) => {
      await svc().delete(args.key);
      return jsonContent({ success: true, deletedKey: args.key });
    }
  );
}
