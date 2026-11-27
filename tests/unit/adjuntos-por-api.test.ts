import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

/**
 * Documentos e imágenes por `POST /api/bot/messages` y por la API v1: lo que
 * comparten las dos rutas.
 *
 * - El archivo viaja en base64 (`media.data`) y se decodifica estricto.
 * - El tipo que se declara (`document` o `image`) tiene que ser el que la
 *   Bandeja le daría a ese archivo, con sus mismos límites (413/415).
 * - `sendMediaMessage` marca como IA lo que manda el cerebro: un adjunto suyo
 *   no salda los mensajes debidos (025) como si hubiera contestado una persona.
 * - Mira la conversación antes que el archivo: con la ventana cerrada no sale
 *   nada, pese lo que pese, y nada de eso toca el disco ni a Meta.
 * - En una conversación de prueba se guarda sin enviarse, como el texto (033).
 * - #78: el cuerpo tiene tope antes de leerse.
 */

const h = vi.hoisted(() => ({
  graphRequest: vi.fn(),
  uploadGraphMedia: vi.fn(),
  saveMediaFile: vi.fn(),
  publish: vi.fn(),
  getCredentialsByOrg: vi.fn(),
  /** Filas que devolverá cada `select`, en orden. */
  selectRows: [] as unknown[][],
  /** Cada INSERT: la tabla y los valores. */
  inserts: [] as { table: unknown; values: Record<string, unknown> }[],
}));

vi.mock("@/lib/meta/client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/meta/client")>();
  return { ...original, graphRequest: h.graphRequest };
});

vi.mock("@/server/whatsapp/media", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/whatsapp/media")>();
  return {
    ...original,
    uploadGraphMedia: h.uploadGraphMedia,
    saveMediaFile: h.saveMediaFile,
  };
});

vi.mock("@/server/events/bus", () => ({ publish: h.publish }));

vi.mock("@/server/whatsapp/credentials", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/server/whatsapp/credentials")>();
  return { ...original, getCredentialsByOrg: h.getCredentialsByOrg };
});

/**
 * Cadena de Drizzle simulada: todo método devuelve la cadena y al final se
 * resuelve (con `await`, `.limit()` o `.returning()`) a las filas encoladas.
 */
function chain(result: () => unknown[]) {
  const c: Record<string, unknown> = {};
  for (const m of ["from", "innerJoin", "leftJoin", "where", "orderBy", "set"]) {
    c[m] = () => c;
  }
  c.limit = () => Promise.resolve(result());
  c.returning = () => Promise.resolve(result());
  c.then = (ok: (v: unknown[]) => unknown, ko?: (e: unknown) => unknown) =>
    Promise.resolve(result()).then(ok, ko);
  return c;
}

vi.mock("@/lib/db", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/db")>();
  let seq = 0;
  return {
    ...original,
    getDb: () => ({
      select: () => {
        const rows = h.selectRows.shift() ?? [];
        return chain(() => rows);
      },
      insert: (table: unknown) => {
        let values: Record<string, unknown> = {};
        const c = chain(() => [
          {
            createdAt: new Date("2026-11-27T12:00:00Z"),
            waTimestamp: null,
            error: null,
            aiGenerated: false,
            origin: "operator",
            mediaAssetId: null,
            replyToWaMessageId: null,
            ...values,
            id: values.id ?? `row_${++seq}`,
          },
        ]);
        c.values = (v: Record<string, unknown>) => {
          values = v;
          h.inserts.push({ table, values: v });
          return c;
        };
        return c;
      },
      update: () => chain(() => []),
    }),
  };
});

import { schema } from "@/lib/db";
import { parseBody } from "@/lib/api";
import { MetaApiError } from "@/lib/meta/client";
import {
  MEDIA_LIMITS,
  MediaValidationError,
  validarAdjuntoDeclarado,
} from "@/server/whatsapp/media";
import {
  adjuntoPorApiSchema,
  decodificarBase64,
  TOPE_DEL_CUERPO_CON_ADJUNTO,
} from "@/server/inbox/adjunto-por-api";

const KB = 1024;
const MB = 1024 * 1024;
const PDF = Buffer.from("%PDF-1.4\n% cotización de prueba\n");

const insertsDe = (tabla: unknown) =>
  h.inserts.filter((i) => i.table === tabla).map((i) => i.values);

const CONVERSACION_WA = {
  conversation: {
    id: "cv_1",
    organizationId: "org_1",
    isTest: false,
    channel: "whatsapp",
    lastInboundAt: new Date(),
    channelThreadRef: null,
  },
  contact: { id: "ct_1", phone: "5215550001234", waUserId: null, waIdentity: "5215550001234" },
};

const CONVERSACION_VENCIDA = {
  ...CONVERSACION_WA,
  conversation: {
    ...CONVERSACION_WA.conversation,
    lastInboundAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
  },
};

function conectado() {
  h.getCredentialsByOrg.mockResolvedValue({
    organizationId: "org_1",
    phoneNumberId: "pn_1",
    token: "tok",
    status: "connected",
  });
  h.saveMediaFile.mockResolvedValue("org_1/asset");
  h.uploadGraphMedia.mockResolvedValue("media_1");
  h.graphRequest.mockResolvedValue({ messages: [{ id: "wamid.OUT" }] });
}

function nadaTocado() {
  expect(h.saveMediaFile).not.toHaveBeenCalled();
  expect(h.uploadGraphMedia).not.toHaveBeenCalled();
  expect(h.graphRequest).not.toHaveBeenCalled();
}

beforeEach(() => {
  for (const f of [h.graphRequest, h.uploadGraphMedia, h.saveMediaFile, h.publish, h.getCredentialsByOrg]) {
    f.mockReset();
  }
  h.selectRows.length = 0;
  h.inserts.length = 0;
});

describe("decodificarBase64", () => {
  it("decodifica base64 estándar con relleno", () => {
    for (const bytes of [PDF, Buffer.from("a"), Buffer.from("ab"), Buffer.from("abc")]) {
      expect(decodificarBase64(bytes.toString("base64"))?.equals(bytes)).toBe(true);
    }
  });

  it("rechaza lo que no es base64 en vez de mandar un archivo roto", () => {
    const b64 = PDF.toString("base64");
    expect(decodificarBase64("")).toBeNull();
    // Sin relleno, con caracteres de más, con espacios o saltos de línea.
    expect(decodificarBase64(Buffer.from("ab").toString("base64").replace(/=+$/, ""))).toBeNull();
    expect(decodificarBase64("QU$D")).toBeNull();
    expect(decodificarBase64(`${b64.slice(0, 8)}\n${b64.slice(9)}`)).toBeNull();
    expect(decodificarBase64("QUJ QUJD")).toBeNull();
    // Relleno donde no va, o de más.
    expect(decodificarBase64("QQ==QUJD")).toBeNull();
    expect(decodificarBase64("Q===")).toBeNull();
    expect(decodificarBase64("====")).toBeNull();
  });
});

describe("adjuntoPorApiSchema (`media` del cuerpo)", () => {
  it("entrega el archivo ya decodificado, con su nombre y su pie", () => {
    const r = adjuntoPorApiSchema.parse({
      data: PDF.toString("base64"),
      mimeType: "application/pdf",
      fileName: "cotizacion.pdf",
      caption: "  Tu cotización  ",
    });
    expect(r.file.data.equals(PDF)).toBe(true);
    expect(r.file).toMatchObject({ mimeType: "application/pdf", fileName: "cotizacion.pdf" });
    expect(r.caption).toBe("Tu cotización");
  });

  it("nombre y pie son opcionales; un pie en blanco no viaja", () => {
    const r = adjuntoPorApiSchema.parse({
      data: PDF.toString("base64"),
      mimeType: "application/pdf",
      caption: "   ",
    });
    expect(r.file.fileName).toBeUndefined();
    expect(r.caption).toBeUndefined();
  });

  it("base64 inválido, sin mimeType o con un pie de más de 1024 → inválido, con la ruta del campo", () => {
    const malo = adjuntoPorApiSchema.safeParse({ data: "QU$D", mimeType: "application/pdf" });
    expect(malo.success).toBe(false);
    expect(malo.error?.issues[0]?.path).toEqual(["data"]);
    expect(malo.error?.issues[0]?.message).toContain("base64");

    expect(adjuntoPorApiSchema.safeParse({ data: PDF.toString("base64") }).success).toBe(false);
    expect(
      adjuntoPorApiSchema.safeParse({
        data: PDF.toString("base64"),
        mimeType: "application/pdf",
        caption: "x".repeat(1025),
      }).success
    ).toBe(false);
  });

  it("el tope del cuerpo cabe el documento más grande en base64, y poco más", () => {
    const documentoEnBase64 = Math.ceil(MEDIA_LIMITS.document.maxBytes / 3) * 4;
    expect(TOPE_DEL_CUERPO_CON_ADJUNTO).toBeGreaterThan(documentoEnBase64);
    expect(TOPE_DEL_CUERPO_CON_ADJUNTO).toBeLessThan(documentoEnBase64 + 1 * MB);
  });
});

describe("validarAdjuntoDeclarado (el tipo declarado contra el de la Bandeja)", () => {
  it("un PDF es documento; una imagen jpeg/png/webp es imagen", () => {
    expect(validarAdjuntoDeclarado("document", "application/pdf", 10 * MB)).toBe("document");
    expect(validarAdjuntoDeclarado("image", "image/png", 1 * MB)).toBe("image");
    expect(validarAdjuntoDeclarado("image", "image/jpeg", 1 * MB)).toBe("image");
  });

  it("si el tipo no es el que la Bandeja le daría → 415 unsupported_type, con qué hacer", () => {
    expect(() => validarAdjuntoDeclarado("image", "application/pdf", KB)).toThrowError(
      expect.objectContaining({ code: "unsupported_type", message: expect.stringContaining("document") })
    );
    expect(() => validarAdjuntoDeclarado("document", "image/jpeg", KB)).toThrowError(
      expect.objectContaining({ code: "unsupported_type", message: expect.stringContaining("image") })
    );
    // Audio y video no van por aquí, se declaren como se declaren.
    for (const tipo of ["document", "image"] as const) {
      for (const mime of ["audio/ogg", "video/mp4"]) {
        expect(() => validarAdjuntoDeclarado(tipo, mime, KB), `${tipo} ${mime}`).toThrowError(
          expect.objectContaining({
            code: "unsupported_type",
            message: expect.stringContaining("solo van documentos e imágenes"),
          })
        );
      }
    }
  });

  it("los límites de la Bandeja: 5 MB la imagen, 100 MB el documento, ni HTML ni SVG", () => {
    expect(() => validarAdjuntoDeclarado("image", "image/png", 6 * MB)).toThrowError(
      expect.objectContaining({ code: "too_large" })
    );
    expect(() => validarAdjuntoDeclarado("document", "application/pdf", 101 * MB)).toThrowError(
      expect.objectContaining({ code: "too_large" })
    );
    expect(() => validarAdjuntoDeclarado("document", "text/html", KB)).toThrowError(
      expect.objectContaining({ code: "unsupported_type", message: expect.stringContaining("HTML y SVG") })
    );
  });
});

describe("sendMediaMessage con aiGenerated (lo que manda el cerebro)", () => {
  const documento = {
    conversationId: "cv_1",
    organizationId: "org_1",
    file: { data: PDF, mimeType: "application/pdf", fileName: "cotizacion.pdf" },
    caption: "Tu cotización",
    tipo: "document" as const,
  };

  it("queda como IA (aiGenerated + origin ai): no salda los mensajes debidos (025)", async () => {
    conectado();
    h.selectRows.push([CONVERSACION_WA]);
    const { sendMediaMessage } = await import("@/server/inbox/send");

    const res = await sendMediaMessage({ ...documento, aiGenerated: true });

    expect(res.messageId).toBeTruthy();
    expect(insertsDe(schema.message)).toEqual([
      expect.objectContaining({
        direction: "out",
        type: "document",
        status: "pending",
        aiGenerated: true,
        origin: "ai",
      }),
    ]);
    const [, init] = h.graphRequest.mock.calls[0]!;
    expect(init.body).toMatchObject({
      type: "document",
      document: { id: "media_1", filename: "cotizacion.pdf", caption: "Tu cotización" },
    });
  });

  it("sin aiGenerated sigue como hoy: lo mandó una persona", async () => {
    conectado();
    h.selectRows.push([CONVERSACION_WA]);
    const { sendMediaMessage } = await import("@/server/inbox/send");

    await sendMediaMessage(documento);

    expect(insertsDe(schema.message)[0]).toMatchObject({ aiGenerated: false, origin: "operator" });
  });

  it("si Meta lo rechaza, el fallido también queda como IA", async () => {
    conectado();
    h.graphRequest.mockRejectedValue(new MetaApiError("(#100) Invalid parameter", { status: 400, code: 100 }));
    h.selectRows.push([CONVERSACION_WA]);
    const { sendMediaMessage } = await import("@/server/inbox/send");

    await expect(sendMediaMessage({ ...documento, aiGenerated: true })).rejects.toMatchObject({
      code: "meta_error",
    });
    expect(insertsDe(schema.message)).toEqual([
      expect.objectContaining({ status: "failed", aiGenerated: true, origin: "ai" }),
    ]);
  });

  it("ventana cerrada → window_closed antes que el tamaño, sin tocar disco ni Meta", async () => {
    conectado();
    h.selectRows.push([CONVERSACION_VENCIDA]);
    const { sendMediaMessage } = await import("@/server/inbox/send");

    await expect(
      sendMediaMessage({
        conversationId: "cv_1",
        organizationId: "org_1",
        file: { data: Buffer.alloc(6 * MB), mimeType: "image/png" },
        tipo: "image",
        aiGenerated: true,
      })
    ).rejects.toMatchObject({ code: "window_closed" });
    nadaTocado();
    expect(h.inserts).toEqual([]);
  });

  it("413 y 415 antes de tocar disco o Meta", async () => {
    conectado();
    const { sendMediaMessage } = await import("@/server/inbox/send");

    h.selectRows.push([CONVERSACION_WA]);
    await expect(
      sendMediaMessage({
        conversationId: "cv_1",
        organizationId: "org_1",
        file: { data: Buffer.alloc(6 * MB), mimeType: "image/png" },
        tipo: "image",
        aiGenerated: true,
      })
    ).rejects.toMatchObject({ name: "MediaValidationError", code: "too_large" });

    h.selectRows.push([CONVERSACION_WA]);
    await expect(sendMediaMessage({ ...documento, tipo: "image", aiGenerated: true })).rejects.toBeInstanceOf(
      MediaValidationError
    );

    nadaTocado();
    expect(h.inserts).toEqual([]);
  });
});

describe("sendMediaMessage sin `tipo` (la Bandeja y los reenvíos): el orden de siempre", () => {
  it("el archivo se valida antes de mirar la conversación: 413 aunque la ventana esté cerrada", async () => {
    conectado();
    h.selectRows.push([CONVERSACION_VENCIDA]);
    const { sendMediaMessage } = await import("@/server/inbox/send");

    await expect(
      sendMediaMessage({
        conversationId: "cv_1",
        organizationId: "org_1",
        file: { data: Buffer.alloc(6 * MB), mimeType: "image/png" },
      })
    ).rejects.toMatchObject({ name: "MediaValidationError", code: "too_large" });
    // Ni se leyó la conversación.
    expect(h.selectRows).toHaveLength(1);
    nadaTocado();
  });

  it("y con un archivo que pasa, la ventana cerrada sigue siendo window_closed", async () => {
    conectado();
    h.selectRows.push([CONVERSACION_VENCIDA]);
    const { sendMediaMessage } = await import("@/server/inbox/send");

    await expect(
      sendMediaMessage({
        conversationId: "cv_1",
        organizationId: "org_1",
        file: { data: Buffer.from([0xff, 0xd8, 0xff]), mimeType: "image/jpeg" },
      })
    ).rejects.toMatchObject({ code: "window_closed" });
    nadaTocado();
  });
});

describe("guardarAdjuntoDePrueba (conversación del Laboratorio, 033)", () => {
  it("se guarda en el hilo como IA y no se envía", async () => {
    h.saveMediaFile.mockResolvedValue("org_1/asset");
    const { guardarAdjuntoDePrueba } = await import("@/server/lab/sandbox");

    const res = await guardarAdjuntoDePrueba({
      organizationId: "org_1",
      conversationId: "cv_test",
      tipo: "document",
      file: { data: PDF, mimeType: "application/pdf", fileName: "cotizacion.pdf" },
      caption: "Tu cotización",
    });

    expect(res.messageId).toMatch(/^msg_/);
    expect(h.saveMediaFile).toHaveBeenCalledTimes(1);
    expect(insertsDe(schema.mediaAsset)).toEqual([
      expect.objectContaining({
        kind: "document",
        mimeType: "application/pdf",
        fileName: "cotizacion.pdf",
        caption: "Tu cotización",
        fileSize: PDF.byteLength,
      }),
    ]);
    const [mensaje] = insertsDe(schema.message);
    expect(mensaje).toMatchObject({
      id: res.messageId,
      conversationId: "cv_test",
      direction: "out",
      type: "document",
      status: "sent",
      aiGenerated: true,
      origin: "ai",
    });
    expect(mensaje?.waMessageId ?? null).toBeNull();
    expect(mensaje?.mediaAssetId).toBe(insertsDe(schema.mediaAsset)[0]?.id);
    expect(h.uploadGraphMedia).not.toHaveBeenCalled();
    expect(h.graphRequest).not.toHaveBeenCalled();
  });

  it("con los mismos límites: lo que no pasa no llega ni al disco", async () => {
    const { guardarAdjuntoDePrueba } = await import("@/server/lab/sandbox");

    await expect(
      guardarAdjuntoDePrueba({
        organizationId: "org_1",
        conversationId: "cv_test",
        tipo: "image",
        file: { data: Buffer.alloc(6 * MB), mimeType: "image/png" },
      })
    ).rejects.toMatchObject({ code: "too_large" });
    nadaTocado();
    expect(h.inserts).toEqual([]);
  });
});

describe("#78 — parseBody con tope", () => {
  const esquema = z.object({ a: z.number() });

  it("un Content-Length de más → 413 too_large sin leer el cuerpo", async () => {
    const req = new Request("http://x/api", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "1000" },
      body: JSON.stringify({ a: 1 }),
    });
    const r = await parseBody(req, esquema, { maxBytes: 100 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.response.status).toBe(413);
    expect((await r.response.json()).error.code).toBe("too_large");
    expect(req.bodyUsed).toBe(false);
  });

  it("sin Content-Length, deja de leer al pasarse", async () => {
    const trozo = new TextEncoder().encode(`{"a":1,"b":"${"x".repeat(60)}`);
    let leidos = 0;
    const cuerpo = new ReadableStream<Uint8Array>({
      pull(c) {
        leidos++;
        if (leidos > 100) return c.close();
        c.enqueue(trozo);
      },
    });
    const req = new Request("http://x/api", { method: "POST", body: cuerpo, duplex: "half" } as RequestInit);
    const r = await parseBody(req, esquema, { maxBytes: 200 });
    expect(!r.ok && r.response.status).toBe(413);
    expect(leidos).toBeLessThan(10);
  });

  it("un BOM al principio se ignora, como en `req.json()`", async () => {
    const req = new Request("http://x/api", {
      method: "POST",
      body: new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(JSON.stringify({ a: 3 }))]),
    });
    expect(await parseBody(req, esquema, { maxBytes: 100 })).toEqual({ ok: true, data: { a: 3 } });
  });

  it("dentro del tope, igual que siempre: JSON inválido 422 y válido pasa", async () => {
    const pedir = (body: string) =>
      new Request("http://x/api", { method: "POST", headers: { "content-type": "application/json" }, body });
    const malo = await parseBody(pedir("{no es json"), esquema, { maxBytes: 100 });
    expect(!malo.ok && malo.response.status).toBe(422);
    const bueno = await parseBody(pedir(JSON.stringify({ a: 7 })), esquema, { maxBytes: 100 });
    expect(bueno).toEqual({ ok: true, data: { a: 7 } });
  });
});
