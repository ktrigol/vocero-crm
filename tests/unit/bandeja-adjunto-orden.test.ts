import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * La subida de la Bandeja (`…/messages/media`) conserva su orden: el archivo
 * se valida ANTES de mirar la conversación (FR-007). Un archivo que no pasa
 * responde su 413/415 aunque además la ventana esté cerrada, la conversación
 * sea de prueba o no exista. Solo el bot y la v1, que declaran `type`, miran
 * la conversación primero (`tests/unit/adjuntos-por-api.test.ts`).
 */

const h = vi.hoisted(() => ({
  graphRequest: vi.fn(),
  uploadGraphMedia: vi.fn(),
  saveMediaFile: vi.fn(),
  getCredentialsByOrg: vi.fn(),
  pausar: vi.fn(),
  selects: 0,
  /** Lo que devuelve el `select` de `prepareSend`. */
  conversacion: [] as unknown[],
}));

vi.mock("@/lib/auth/session", async (original) => ({
  ...(await original<typeof import("@/lib/auth/session")>()),
  requireSession: async () => ({ organizationId: "org_1", userId: "usr_1", role: "owner" }),
}));
vi.mock("@/server/inbox/queries", () => ({
  getConversation: async () => ({ conversation: { id: "cv_1" }, contact: { id: "ct_1" } }),
}));
vi.mock("@/server/inbox/pausa-manual", () => ({ pausarIaTrasEnvioDeLaBandeja: h.pausar }));
vi.mock("@/server/events/bus", () => ({ publish: vi.fn() }));
vi.mock("@/lib/meta/client", async (original) => ({
  ...(await original<typeof import("@/lib/meta/client")>()),
  graphRequest: h.graphRequest,
}));
vi.mock("@/server/whatsapp/media", async (original) => ({
  ...(await original<typeof import("@/server/whatsapp/media")>()),
  uploadGraphMedia: h.uploadGraphMedia,
  saveMediaFile: h.saveMediaFile,
}));
vi.mock("@/server/whatsapp/credentials", async (original) => ({
  ...(await original<typeof import("@/server/whatsapp/credentials")>()),
  getCredentialsByOrg: h.getCredentialsByOrg,
}));
vi.mock("@/lib/db", async (original) => {
  const c: Record<string, unknown> = {};
  for (const m of ["from", "innerJoin", "where"]) c[m] = () => c;
  c.limit = () => Promise.resolve(h.conversacion);
  return {
    ...(await original<typeof import("@/lib/db")>()),
    getDb: () => ({
      select: () => {
        h.selects++;
        return c;
      },
      insert: () => {
        throw new Error("la Bandeja no debió llegar a guardar nada");
      },
    }),
  };
});

import { POST } from "@/app/api/conversations/[id]/messages/media/route";

const MB = 1024 * 1024;
const ctx = { params: Promise.resolve({ id: "cv_1" }) };

function fila(conversation: Record<string, unknown>) {
  return {
    conversation: {
      id: "cv_1",
      organizationId: "org_1",
      isTest: false,
      channel: "whatsapp",
      lastInboundAt: new Date(),
      ...conversation,
    },
    contact: { id: "ct_1", phone: "5215550001234", waUserId: null, waIdentity: "5215550001234" },
  };
}
const VENCIDA = fila({ lastInboundAt: new Date(Date.now() - 48 * 60 * 60 * 1000) });

function subir(bytes: Buffer, nombre: string, tipo: string) {
  const form = new FormData();
  form.set("file", new File([new Uint8Array(bytes)], nombre, { type: tipo }));
  return POST(new Request("http://x/api", { method: "POST", body: form }), ctx);
}

beforeEach(() => {
  for (const f of [h.graphRequest, h.uploadGraphMedia, h.saveMediaFile, h.getCredentialsByOrg, h.pausar]) {
    f.mockReset();
  }
  h.selects = 0;
  h.conversacion = [];
});

function nadaTocado() {
  expect(h.saveMediaFile).not.toHaveBeenCalled();
  expect(h.uploadGraphMedia).not.toHaveBeenCalled();
  expect(h.graphRequest).not.toHaveBeenCalled();
  expect(h.pausar).not.toHaveBeenCalled();
}

describe("Bandeja · el archivo se valida antes que la conversación (como en la v2.9.0)", () => {
  it.each([
    ["ventana cerrada", [VENCIDA]],
    ["conversación de prueba", [fila({ isTest: true })]],
    ["conversación que no existe", []],
  ])("%s + imagen de 6 MB → 413 too_large, sin leer la conversación", async (_c, conv) => {
    h.conversacion = conv;
    const res = await subir(Buffer.alloc(6 * MB), "foto.png", "image/png");
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe("too_large");
    expect(h.selects).toBe(0);
    nadaTocado();
  });

  it("ventana cerrada + HTML → 415 unsupported_type", async () => {
    h.conversacion = [VENCIDA];
    const res = await subir(Buffer.from("<html></html>"), "pagina.html", "text/html");
    expect(res.status).toBe(415);
    expect((await res.json()).error.code).toBe("unsupported_type");
    expect(h.selects).toBe(0);
    nadaTocado();
  });

  it("con un archivo que sí pasa, la ventana cerrada sigue siendo 409 window_closed", async () => {
    h.conversacion = [VENCIDA];
    const res = await subir(Buffer.from([0xff, 0xd8, 0xff]), "foto.jpg", "image/jpeg");
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("window_closed");
    nadaTocado();
  });
});
