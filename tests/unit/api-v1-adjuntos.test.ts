import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `POST /api/v1/conversations/{id}/messages` acepta además documentos e
 * imágenes (`type` + `media`, el archivo en base64). Sale en nombre de quien
 * creó la llave —una persona, no la IA— y, como cualquier envío de la v1
 * (068), pausa la IA de la conversación. Solo tras un envío que salió.
 *
 * Se conduce por la ruta v1 de verdad (`withApiKey` + el handler de la
 * Bandeja), con la llave y el envío simulados.
 */

const st = vi.hoisted(() => ({
  llave: {
    id: "ak_1",
    organizationId: "org_a",
    prefix: "vk_aaaaaaa",
    last4: "aaaa",
    name: "n8n",
    scopes: ["read", "operate", "send"],
    createdByUserId: "usr_duena",
  },
  sendText: vi.fn(),
  sendMedia: vi.fn(),
  pausar: vi.fn(),
}));

vi.mock("@/server/bot/auth", () => ({ resolveInstanceOrg: async () => "org_a" }));
vi.mock("@/server/api-v1/acceso", async (orig) => ({
  ...(await orig<typeof import("@/server/api-v1/acceso")>()),
  rolVigente: async () => "owner",
}));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: () => ({ allowed: true, remaining: 1 }),
  clientIp: () => "1.2.3.4",
}));
vi.mock("@/server/oauth/servidor", () => ({ accesoPorValor: async () => null, registrarUsoGrant: async () => {} }));
vi.mock("@/server/api-v1/llaves", async (orig) => ({
  ...(await orig<typeof import("@/server/api-v1/llaves")>()),
  llavePorValor: async () => st.llave,
}));
vi.mock("@/lib/db", async (orig) => {
  const c = { set: () => c, where: () => Promise.resolve() };
  return { ...(await orig<typeof import("@/lib/db")>()), getDb: () => ({ update: () => c }) };
});
vi.mock("@/server/inbox/queries", () => ({ getConversation: vi.fn(), listMessages: vi.fn() }));
vi.mock("@/server/inbox/send", async (orig) => ({
  ...(await orig<typeof import("@/server/inbox/send")>()),
  sendText: st.sendText,
  sendMediaMessage: st.sendMedia,
}));
vi.mock("@/server/inbox/pausa-manual", () => ({ pausarIaTrasEnvioDeLaBandeja: st.pausar }));

import { POST } from "@/app/api/v1/conversations/[id]/messages/route";
import { SendError } from "@/server/inbox/send";
import { MediaValidationError } from "@/server/whatsapp/media";
import { TIPOS_DE_ADJUNTO } from "@/server/inbox/adjunto-por-api";

const PDF = Buffer.from("%PDF-1.4\n% cotización\n");
const ctx = { params: Promise.resolve({ id: "cv_1" }) };
const pedir = (body: unknown) =>
  new Request("https://crm.negocio.test/api/v1/conversations/cv_1/messages", {
    method: "POST",
    headers: { authorization: `Bearer vk_${"a".repeat(40)}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const documento = {
  type: "document",
  media: { data: PDF.toString("base64"), mimeType: "application/pdf", fileName: "cotizacion.pdf", caption: "Tu cotización" },
};

const envAntes = process.env.API_V1;
afterAll(() => {
  process.env.API_V1 = envAntes;
});

beforeEach(() => {
  process.env.API_V1 = "on";
  for (const f of [st.sendText, st.sendMedia, st.pausar]) f.mockReset();
  st.sendMedia.mockResolvedValue({ messageId: "msg_doc" });
  st.sendText.mockResolvedValue({ messageId: "msg_texto" });
});

describe("v1 · documentos e imágenes", () => {
  it.each(["document", "image"] as const)(
    "%s: sale en nombre de quien creó la llave (persona, no IA) y pausa la IA",
    async (tipo) => {
      const media =
        tipo === "image"
          ? { data: Buffer.from([0xff, 0xd8, 0xff]).toString("base64"), mimeType: "image/jpeg" }
          : documento.media;
      const res = await POST(pedir({ type: tipo, media }), ctx);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ messageId: "msg_doc" });

      const arg = st.sendMedia.mock.calls[0]![0];
      expect(arg).toMatchObject({ conversationId: "cv_1", organizationId: "org_a", tipo });
      // Lo manda una persona: ni `aiGenerated`, ni origen de IA.
      expect(arg.aiGenerated).not.toBe(true);
      expect(st.pausar).toHaveBeenCalledWith("org_a", "cv_1");
    }
  );

  it("el archivo llega decodificado, con su nombre, su pie y la cita", async () => {
    await POST(pedir({ ...documento, replyToMessageId: "msg_in" }), ctx);
    const arg = st.sendMedia.mock.calls[0]![0];
    expect(arg.file.data.equals(PDF)).toBe(true);
    expect(arg).toMatchObject({
      caption: "Tu cotización",
      replyToMessageId: "msg_in",
      file: { mimeType: "application/pdf", fileName: "cotizacion.pdf" },
    });
  });

  it.each([
    ["ventana cerrada", 409, "window_closed", new SendError("window_closed", "cerrada")],
    ["conversación de prueba (como el texto por la v1)", 403, "sandbox_violation", new SendError("sandbox_violation", "prueba")],
    ["archivo de más", 413, "too_large", new MediaValidationError("too_large", "excede")],
    ["tipo no permitido", 415, "unsupported_type", new MediaValidationError("unsupported_type", "no")],
  ] as const)("%s → %i %s, y no pausa", async (_c, status, code, err) => {
    st.sendMedia.mockRejectedValue(err);
    const res = await POST(pedir(documento), ctx);
    expect(res.status).toBe(status);
    expect((await res.json()).error.code).toBe(code);
    expect(st.pausar).not.toHaveBeenCalled();
  });

  it("base64 inválido → 422 invalid_body con el campo, sin mandar", async () => {
    const res = await POST(pedir({ ...documento, media: { ...documento.media, data: "%%%%" } }), ctx);
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toContain("media.data");
    expect(st.sendMedia).not.toHaveBeenCalled();
  });

  it("las formas de siempre dan el mismo 422 que en la v2.9.0", async () => {
    let res = await POST(pedir({ type: "location" }), ctx);
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toBe("body: Invalid input");
    res = await POST(pedir({ text: "" }), ctx);
    expect((await res.json()).error.message).toBe("text: Too small: expected string to have >=1 characters");
    expect(st.sendText).not.toHaveBeenCalled();
  });

  it("el texto sigue igual: sale y pausa", async () => {
    const res = await POST(pedir({ text: "hola" }), ctx);
    expect(res.status).toBe(200);
    expect(st.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "cv_1", organizationId: "org_a", text: "hola" })
    );
    expect(st.sendMedia).not.toHaveBeenCalled();
    expect(st.pausar).toHaveBeenCalledWith("org_a", "cv_1");
  });
});

describe("v1 · el contrato (openapi.json)", () => {
  type Variante = { required: string[]; properties: Record<string, { const?: string; enum?: string[] }> };
  const spec = JSON.parse(readFileSync(join(process.cwd(), "src/server/api-v1/openapi.json"), "utf8")) as {
    info: { description: string };
    paths: Record<string, { post: { requestBody: { content: { "application/json": { schema: { oneOf: Variante[] } } } }; responses: Record<string, unknown> } }>;
  };
  const post = spec.paths["/conversations/{id}/messages"]!.post;

  it("el `oneOf` trae el adjunto, con los tipos del código y `media`", () => {
    const adjunto = post.requestBody.content["application/json"].schema.oneOf.find((v) => v.properties.media);
    expect(adjunto?.required).toEqual(["type", "media"]);
    expect(adjunto?.properties.type?.enum).toEqual([...TIPOS_DE_ADJUNTO]);
    expect(Object.keys(post.responses)).toEqual(expect.arrayContaining(["413", "415", "422"]));
  });

  it("y su línea en «Cambios de contrato»", () => {
    expect(spec.info.description).toMatch(/Cambios de contrato[^]*`type: "document" \| "image"`/);
  });
});
