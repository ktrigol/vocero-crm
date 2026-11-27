import { z } from "zod";
import { requireSession, UnauthorizedError, type SessionContext } from "@/lib/auth/session";

/** Respuesta de error estándar de la API interna (contrato api.md). */
export function apiError(
  status: number,
  code: string,
  message: string
): Response {
  return Response.json({ error: { code, message } }, { status });
}

/**
 * Envuelve un route handler autenticado: resuelve la sesión (401 si no hay),
 * captura errores no controlados (500 sin stack) y deja pasar Response.
 */
export function withAuth<Args extends unknown[]>(
  handler: (session: SessionContext, ...args: Args) => Promise<Response>
): (...args: Args) => Promise<Response> {
  return async (...args: Args) => {
    let session: SessionContext;
    try {
      session = await requireSession();
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        return apiError(401, "unauthorized", "No autenticado");
      }
      throw err;
    }
    try {
      return await handler(session, ...args);
    } catch (err) {
      console.error("[api] error no controlado:", err);
      return apiError(500, "internal", "Error interno");
    }
  };
}

/**
 * #78 — Lee el cuerpo sin pasar de `maxBytes`: si `Content-Length` ya lo
 * pasa no se empieza, y si no lo trae se deja de leer al pasarse. null si no
 * cabe.
 */
async function leerConTope(req: Request, maxBytes: number): Promise<string | null> {
  const declarado = Number(req.headers.get("content-length"));
  if (Number.isFinite(declarado) && declarado > maxBytes) return null;
  if (!req.body) return "";
  const lector = req.body.getReader();
  const trozos: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await lector.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await lector.cancel().catch(() => {});
      return null;
    }
    trozos.push(value);
  }
  // TextDecoder quita el BOM y reemplaza lo inválido, como `req.json()`.
  return new TextDecoder().decode(Buffer.concat(trozos, total));
}

/**
 * Parsea el body JSON con un esquema Zod; inválido → Response 422. Con
 * `maxBytes`, un cuerpo más grande → 413 `too_large` sin leerlo entero.
 */
export async function parseBody<T>(
  req: Request,
  schema: z.ZodType<T>,
  opts: { maxBytes?: number } = {}
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  let raw: unknown;
  try {
    if (opts.maxBytes === undefined) {
      raw = await req.json();
    } else {
      const texto = await leerConTope(req, opts.maxBytes);
      if (texto === null) {
        const mb = Math.floor(opts.maxBytes / (1024 * 1024));
        return {
          ok: false,
          response: apiError(413, "too_large", `El cuerpo excede el tope de ${mb} MB`),
        };
      }
      raw = JSON.parse(texto);
    }
  } catch {
    return {
      ok: false,
      response: apiError(422, "invalid_body", "El body debe ser JSON válido"),
    };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
      .join("; ");
    return {
      ok: false,
      response: apiError(422, "invalid_body", detail),
    };
  }
  return { ok: true, data: parsed.data };
}
