import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `POST /api/bot/messages`: el cerebro contesta con texto, como siempre, o con
 * un documento o una imagen (`type` + `media`, el archivo en base64).
 *
 * El orden de las reglas es el de la Bandeja y va antes de tocar Meta: primero
 * `ai_paused` (el bot jamás habla en una conversación tomada, mande lo que
 * mande), luego la ventana y los límites del archivo, que comprueba el envío
 * (`tests/unit/adjuntos-por-api.test.ts`). En una conversación de prueba se
 * guarda sin enviarse, como el texto desde la 033.
 */

const m = vi.hoisted(() => ({
  conversacion: [] as unknown[],
  selects: 0,
  sendText: vi.fn(),
  sendMedia: vi.fn(),
  guardarTexto: vi.fn(),
  guardarAdjunto: vi.fn(),
}));

vi.mock("@/server/bot/auth", () => ({
  requireBotKey: () => null,
  resolveInstanceOrg: async () => "org_1",
}));

vi.mock("@/lib/db", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/db")>();
  const c: Record<string, unknown> = {};
  for (const k of ["from", "where"]) c[k] = () => c;
  c.limit = () => Promise.resolve(m.conversacion);
  return {
    ...original,
    getDb: () => ({
      select: () => {
        m.selects++;
        return c;
      },
    }),
  };
});

vi.mock("@/server/inbox/send", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/inbox/send")>()),
  sendText: m.sendText,
  sendMediaMessage: m.sendMedia,
}));

vi.mock("@/server/lab/sandbox", () => ({
  guardarRespuestaDePrueba: m.guardarTexto,
  guardarAdjuntoDePrueba: m.guardarAdjunto,
}));

import { POST } from "@/app/api/bot/messages/route";
import { SendError } from "@/server/inbox/send";
import { MediaValidationError } from "@/server/whatsapp/media";
import { TOPE_DEL_CUERPO_CON_ADJUNTO } from "@/server/inbox/adjunto-por-api";

const PDF = Buffer.from("%PDF-1.4\n% cotización\n");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const pedir = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://x/api/bot/messages", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

const documento = {
  conversationId: "cv_1",
  type: "document",
  media: {
    data: PDF.toString("base64"),
    mimeType: "application/pdf",
    fileName: "cotizacion.pdf",
    caption: "Tu cotización",
  },
};

const ACTIVA = { aiEnabled: true, handoffAt: null, isTest: false };

beforeEach(() => {
  m.conversacion = [ACTIVA];
  m.selects = 0;
  for (const f of [m.sendText, m.sendMedia, m.guardarTexto, m.guardarAdjunto]) f.mockReset();
  m.sendText.mockResolvedValue({ messageId: "msg_texto" });
  m.sendMedia.mockResolvedValue({ messageId: "msg_doc" });
});

describe("sin `type`: el texto sigue igual", () => {
  it("mismo envío, mismos argumentos y misma respuesta", async () => {
    const res = await POST(pedir({ conversationId: "cv_1", text: "hola" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messageId: "msg_texto" });
    expect(m.sendText).toHaveBeenCalledWith({
      conversationId: "cv_1",
      organizationId: "org_1",
      text: "hola",
      aiGenerated: true,
    });
    expect(m.sendMedia).not.toHaveBeenCalled();
  });

  it("`type: \"text\"` explícito es lo mismo", async () => {
    const res = await POST(pedir({ conversationId: "cv_1", type: "text", text: "hola" }));
    expect(res.status).toBe(200);
    expect(m.sendText).toHaveBeenCalledTimes(1);
  });

  it("un `type` que no es de adjunto se ignora, como en la v2.9.0: sale el texto", async () => {
    for (const type of ["reply", null, 7]) {
      m.sendText.mockClear();
      const res = await POST(pedir({ conversationId: "cv_1", type, text: "hola" }));
      expect(res.status, String(type)).toBe(200);
      expect(m.sendText).toHaveBeenCalledWith({
        conversationId: "cv_1",
        organizationId: "org_1",
        text: "hola",
        aiGenerated: true,
      });
    }
  });

  it("texto vacío → el mismo 422 de siempre, con el detalle del campo", async () => {
    const res = await POST(pedir({ conversationId: "cv_1", text: "" }));
    expect(res.status).toBe(422);
    const { error } = await res.json();
    expect(error.code).toBe("invalid_body");
    expect(error.message).toBe("text: Too small: expected string to have >=1 characters");
  });

  it("texto en una conversación de prueba: se guarda, como desde la 033", async () => {
    m.conversacion = [{ ...ACTIVA, isTest: true }];
    m.guardarTexto.mockResolvedValue({ messageId: "msg_prueba" });
    const res = await POST(pedir({ conversationId: "cv_1", text: "hola" }));
    expect(await res.json()).toEqual({ messageId: "msg_prueba", status: "sent" });
    expect(m.sendText).not.toHaveBeenCalled();
  });
});

describe("documentos e imágenes", () => {
  it("un documento sale por sendMediaMessage marcado como IA", async () => {
    const res = await POST(pedir(documento));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messageId: "msg_doc" });
    expect(m.sendMedia).toHaveBeenCalledTimes(1);
    const arg = m.sendMedia.mock.calls[0]![0];
    expect(arg).toMatchObject({
      conversationId: "cv_1",
      organizationId: "org_1",
      tipo: "document",
      aiGenerated: true,
      caption: "Tu cotización",
      file: { mimeType: "application/pdf", fileName: "cotizacion.pdf" },
    });
    expect(Buffer.isBuffer(arg.file.data) && arg.file.data.equals(PDF)).toBe(true);
    expect(m.sendText).not.toHaveBeenCalled();
  });

  it("una imagen, igual", async () => {
    const res = await POST(
      pedir({ conversationId: "cv_1", type: "image", media: { data: PNG.toString("base64"), mimeType: "image/png" } })
    );
    expect(res.status).toBe(200);
    expect(m.sendMedia.mock.calls[0]![0]).toMatchObject({ tipo: "image", aiGenerated: true });
  });

  it.each([
    ["IA apagada", { ...ACTIVA, aiEnabled: false }],
    ["traspaso a una persona", { ...ACTIVA, handoffAt: new Date() }],
  ])("%s → 409 ai_paused antes que nada (aunque el archivo no pase los límites)", async (_c, conv) => {
    m.conversacion = [conv];
    const enorme = { ...documento, type: "image", media: { data: Buffer.alloc(6 * 1024 * 1024).toString("base64"), mimeType: "image/png" } };
    const res = await POST(pedir(enorme));
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("ai_paused");
    expect(m.sendMedia).not.toHaveBeenCalled();
    expect(m.guardarAdjunto).not.toHaveBeenCalled();
  });

  it.each([
    ["ventana cerrada", 409, "window_closed", new SendError("window_closed", "La ventana de 24 h cerró")],
    ["archivo de más", 413, "too_large", new MediaValidationError("too_large", "El archivo excede el límite de imagen")],
    ["tipo no permitido", 415, "unsupported_type", new MediaValidationError("unsupported_type", "Una imagen tiene que ser…")],
    ["tope del canal", 409, "message_limit", new SendError("message_limit", "TikTok")],
    ["Meta lo rechazó", 502, "upload_failed", new SendError("upload_failed", "No se pudo subir")],
  ] as const)("%s → %i %s", async (_c, status, code, err) => {
    m.sendMedia.mockRejectedValue(err);
    const res = await POST(pedir(documento));
    expect(res.status).toBe(status);
    expect((await res.json()).error.code).toBe(code);
  });

  it("conversación de prueba: se guarda sin enviarse, como el texto", async () => {
    m.conversacion = [{ ...ACTIVA, isTest: true }];
    m.guardarAdjunto.mockResolvedValue({ messageId: "msg_prueba" });
    const res = await POST(pedir(documento));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messageId: "msg_prueba", status: "sent" });
    expect(m.guardarAdjunto).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org_1",
        conversationId: "cv_1",
        tipo: "document",
        caption: "Tu cotización",
        file: expect.objectContaining({ mimeType: "application/pdf", fileName: "cotizacion.pdf" }),
      })
    );
    expect(m.sendMedia).not.toHaveBeenCalled();
  });

  it("conversación de prueba con un archivo que no pasa → sus 413/415", async () => {
    m.conversacion = [{ ...ACTIVA, isTest: true }];
    m.guardarAdjunto.mockRejectedValue(new MediaValidationError("unsupported_type", "no"));
    const res = await POST(pedir(documento));
    expect(res.status).toBe(415);
  });

  it("base64 inválido → 422 invalid_body que dice qué campo", async () => {
    const res = await POST(pedir({ ...documento, media: { ...documento.media, data: "no es base64!" } }));
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toContain("media.data");
    expect(m.sendMedia).not.toHaveBeenCalled();
  });

  it("`type` desconocido o `media` que falta → 422", async () => {
    expect((await POST(pedir({ conversationId: "cv_1", type: "video", media: documento.media }))).status).toBe(422);
    expect((await POST(pedir({ conversationId: "cv_1", type: "document" }))).status).toBe(422);
  });

  it("#78 — un cuerpo más grande que el tope → 413 sin leerlo ni buscar la conversación", async () => {
    const req = pedir(documento, { "content-length": String(TOPE_DEL_CUERPO_CON_ADJUNTO + 1) });
    const res = await POST(req);
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe("too_large");
    expect(req.bodyUsed).toBe(false);
    expect(m.selects).toBe(0);
  });
});
