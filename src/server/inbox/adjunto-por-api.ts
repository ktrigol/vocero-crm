import { z } from "zod";
import { apiError } from "@/lib/api";
import {
  MEDIA_LIMITS,
  type MediaValidationError,
  type TipoDeclarado,
} from "@/server/whatsapp/media";

/**
 * Un documento o una imagen que llega por JSON: el cerebro por
 * `POST /api/bot/messages` y la API v1 por `POST /conversations/{id}/messages`.
 * La Bandeja manda los suyos en multipart (`…/messages/media`); por aquí el
 * archivo viaja en base64 dentro de `media`, y desde ahí sale por el mismo
 * `sendMediaMessage`, con los mismos límites.
 */

export const TIPOS_DE_ADJUNTO = ["document", "image"] as const satisfies readonly TipoDeclarado[];

/**
 * #78 — El tope del cuerpo, antes de leerlo: lo que ocupa en base64 el
 * adjunto más grande que la Bandeja admite (un documento de 100 MB), más
 * holgura para el resto del JSON. Lo que pase de aquí no puede ser válido.
 */
export const TOPE_DEL_CUERPO_CON_ADJUNTO =
  Math.ceil(MEDIA_LIMITS.document.maxBytes / 3) * 4 + 64 * 1024;

/**
 * Base64 estándar, con su relleno. `Buffer.from` se salta en silencio lo que
 * no entiende, así que se compara lo decodificado con lo que tendría que
 * medir: un carácter de más, un espacio o un relleno fuera de lugar no
 * cuadran. Devuelve null si no es base64.
 */
export function decodificarBase64(data: string): Buffer | null {
  if (data.length === 0 || data.length % 4 !== 0) return null;
  const relleno = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const bytes = Buffer.from(data, "base64");
  return bytes.byteLength === (data.length / 4) * 3 - relleno ? bytes : null;
}

/**
 * `media` del cuerpo: `{ data, mimeType, fileName?, caption? }`. Sale ya con
 * el archivo decodificado, en la forma que recibe `sendMediaMessage`.
 */
export const adjuntoPorApiSchema = z
  .object({
    data: z.string().transform((valor, ctx) => {
      const bytes = decodificarBase64(valor);
      if (!bytes) {
        ctx.addIssue({
          code: "custom",
          message: "no es base64 válido (estándar, con relleno y sin saltos de línea)",
        });
        return z.NEVER;
      }
      return bytes;
    }),
    mimeType: z.string().trim().min(1).max(255),
    fileName: z.string().trim().min(1).max(255).optional(),
    // El tope de WhatsApp para el pie de un adjunto.
    caption: z.string().trim().max(1024).optional(),
  })
  .transform(({ data, mimeType, fileName, caption }) => ({
    file: { data, mimeType, fileName },
    caption: caption || undefined,
  }));

/**
 * El cuerpo de una ruta que ya existía, más el adjunto. Con `type: "document"`
 * o `"image"` se lee el adjunto; con cualquier otra cosa, el esquema de
 * siempre de la ruta, tal cual: lo que ya se aceptaba se sigue aceptando, y
 * lo que no, con el mismo 422 y el mismo detalle.
 */
export function conAdjunto<Adjunto, DeSiempre>(
  adjunto: z.ZodType<Adjunto>,
  deSiempre: z.ZodType<DeSiempre>
): z.ZodType<Adjunto | DeSiempre> {
  return z.unknown().transform((cuerpo, ctx) => {
    const tipo =
      cuerpo !== null && typeof cuerpo === "object"
        ? (cuerpo as { type?: unknown }).type
        : undefined;
    const esAdjunto = (TIPOS_DE_ADJUNTO as readonly unknown[]).includes(tipo);
    const r = (esAdjunto ? adjunto : deSiempre).safeParse(cuerpo);
    if (r.success) return r.data;
    // Los mismos avisos, con su ruta y su mensaje: el 422 dice lo de siempre.
    for (const issue of r.error.issues) {
      ctx.addIssue({ ...issue } as Parameters<typeof ctx.addIssue>[0]);
    }
    return z.NEVER;
  });
}

/** 413 o 415, como la Bandeja: el límite o el tipo, con el motivo en el mensaje. */
export function respuestaDeAdjuntoInvalido(err: MediaValidationError): Response {
  return apiError(err.code === "too_large" ? 413 : 415, err.code, err.message);
}
