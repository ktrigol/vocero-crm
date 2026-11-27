import { and, eq } from "drizzle-orm";
import { getDb, schema } from "@/lib/db";
import { newId } from "@/lib/db/ids";
import {
  saveMediaFile,
  validarAdjuntoDeclarado,
  type TipoDeclarado,
} from "@/server/whatsapp/media";

/**
 * Sandbox del Laboratorio: la respuesta del agente a una conversación de
 * prueba se GUARDA en el hilo y no se envía a ningún lado.
 *
 * La usan el agente incluido (`pipeline.ts`) y, desde la 033, cualquier
 * cerebro que conteste por `POST /api/bot/messages`. El envío real sigue
 * siendo imposible para `is_test`: `sendText` lanza `sandbox_violation`, y no
 * se toca.
 */
export async function guardarRespuestaDePrueba(params: {
  organizationId: string;
  conversationId: string;
  text: string;
}): Promise<{ messageId: string }> {
  const db = getDb();
  const messageId = newId("message");
  await db.insert(schema.message).values({
    id: messageId,
    organizationId: params.organizationId,
    conversationId: params.conversationId,
    direction: "out",
    type: "text",
    text: params.text,
    status: "sent",
    aiGenerated: true,
    origin: "ai",
  });
  await db
    .update(schema.conversation)
    .set({ lastMessageAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(schema.conversation.id, params.conversationId),
        eq(schema.conversation.organizationId, params.organizationId)
      )
    );
  return { messageId };
}

/**
 * Lo mismo para un documento o una imagen del cerebro. Pasa por los mismos
 * límites que un envío real (lo que no pasa, no llega ni al disco) y el
 * archivo se guarda donde los demás adjuntos, para que el hilo de prueba lo
 * enseñe. A Meta no va nada: ni se sube el archivo ni se manda el mensaje.
 */
export async function guardarAdjuntoDePrueba(params: {
  organizationId: string;
  conversationId: string;
  tipo: TipoDeclarado;
  file: { data: Buffer; mimeType: string; fileName?: string };
  caption?: string;
}): Promise<{ messageId: string }> {
  const { file } = params;
  const kind = validarAdjuntoDeclarado(params.tipo, file.mimeType, file.data.byteLength);
  const db = getDb();
  const assetId = newId("mediaAsset");
  const storagePath = await saveMediaFile(
    params.organizationId,
    assetId,
    file.data,
    file.mimeType
  );
  await db.insert(schema.mediaAsset).values({
    id: assetId,
    organizationId: params.organizationId,
    kind,
    mimeType: file.mimeType,
    fileName: file.fileName ?? null,
    fileSize: file.data.byteLength,
    caption: params.caption ?? null,
    storagePath,
    fetchStatus: "available",
  });
  const messageId = newId("message");
  await db.insert(schema.message).values({
    id: messageId,
    organizationId: params.organizationId,
    conversationId: params.conversationId,
    direction: "out",
    type: kind,
    text: null,
    status: "sent",
    aiGenerated: true,
    origin: "ai",
    mediaAssetId: assetId,
  });
  await db
    .update(schema.conversation)
    .set({ lastMessageAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(schema.conversation.id, params.conversationId),
        eq(schema.conversation.organizationId, params.organizationId)
      )
    );
  return { messageId };
}
