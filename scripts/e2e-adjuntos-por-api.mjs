/**
 * Self-test E2E — documentos e imágenes por `POST /api/bot/messages` y por la
 * API v1 (`POST /api/v1/conversations/{id}/messages`). Guiones:
 * `tests/e2e/us-bot-api.md` («El bot manda documentos e imágenes») y
 * `tests/e2e/us-api-mcp.md` (punto 9).
 *
 * Contra la app viva con el wa-mock y `API_V1=on` (la configuración estándar
 * de `scripts/lib/cerebro-falso.mjs`; no hace falta levantar el cerebro falso:
 * aquí el cerebro es el propio guion, que contesta por `/api/bot/messages`).
 *
 *   1. El bot: el texto sigue igual; un PDF y una imagen salen por el wa-mock
 *      (se suben y se mandan), quedan en la bandeja como IA y con su archivo.
 *   2. El camino infeliz del bot, sin tocar el wa-mock: 415 (tipo), 413
 *      (tamaño), 422 (base64), `window_closed` con la ventana vencida y
 *      `ai_paused` con la IA en pausa (aunque el archivo no pase).
 *   3. Una conversación de prueba: el adjunto se guarda como IA y no sale.
 *   4. La v1: sale en nombre de quien creó la llave (persona), pausa la IA, y
 *      su camino infeliz (415, 422, sin `send`, conversación de prueba).
 *
 * Uso: node --env-file=<env con API_V1=on> scripts/e2e-adjuntos-por-api.mjs
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import postgres from "postgres";

const BASE = (process.env.APP_BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const BOT_KEY = process.env.BOT_API_KEY ?? "";
const PN = "PN-E2E-ADJ";
const RUN = Date.now().toString(36);
const EMAIL = process.env.E2E_EMAIL ?? "e2e@vocero.test";
const PASSWORD = process.env.E2E_PASSWORD ?? "password-e2e-123";

const sql = postgres(process.env.DATABASE_URL ?? "", { max: 1, onnotice: () => {} });

let failures = 0;
let checks = 0;
function ok(name, cond, extra = "") {
  checks++;
  if (cond) console.log(`  OK  ${name}`);
  else {
    failures++;
    console.log(`  FALLA  ${name}${extra ? ` — ${String(extra).slice(0, 400)}` : ""}`);
  }
}
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

/** Un PDF mínimo y un PNG de 1×1: lo justo para que el wa-mock vea la cabecera. */
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c02" +
    "0000000b4944415478da6364600000000600023081d02f0000000049454e44ae426082",
  "hex"
);
const documento = {
  type: "document",
  media: { data: PDF.toString("base64"), mimeType: "application/pdf", fileName: "cotizacion.pdf", caption: `Tu cotización ${RUN}` },
};
const imagen = { type: "image", media: { data: PNG.toString("base64"), mimeType: "image/png", caption: `la foto ${RUN}` } };
const imagenEnorme = { type: "image", media: { data: Buffer.alloc(6 * 1024 * 1024).toString("base64"), mimeType: "image/png" } };

let cookie = "";
async function app(path, opts = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...opts,
    headers: {
      "content-type": "application/json",
      origin: BASE,
      ...(cookie ? { cookie } : {}),
      ...(opts.headers ?? {}),
    },
  });
  const set = res.headers.getSetCookie?.() ?? [];
  if (set.length) cookie = set.map((c) => c.split(";")[0]).join("; ");
  const texto = await res.text();
  let json = null;
  try {
    json = texto ? JSON.parse(texto) : null;
  } catch {}
  return { res, json, texto };
}

/** El cerebro: `X-API-Key`, sin cookie. */
async function bot(body) {
  const res = await fetch(`${BASE}/api/bot/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": BOT_KEY },
    body: JSON.stringify(body),
  });
  return { res, json: await res.json().catch(() => null) };
}

/** La v1 con una llave, sin cookie. */
async function v1(llave, path, opts = {}) {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    ...opts,
    headers: { "content-type": "application/json", authorization: `Bearer ${llave}`, ...(opts.headers ?? {}) },
  });
  return { res, json: await res.json().catch(() => null) };
}

async function mock() {
  const r = await app("/api/dev/wa-mock/outbox");
  return { outbox: r.json?.outbox ?? [], uploads: r.json?.uploads ?? [] };
}

async function hilo(convId) {
  return (await app(`/api/conversations/${convId}/messages`)).json?.messages ?? [];
}

async function conversacion(convId) {
  return ((await app("/api/conversations")).json?.conversations ?? []).find((c) => c.id === convId) ?? null;
}

/** Un cliente nuevo escribe; devuelve su conversación (con la IA encendida). */
async function entra(nombre) {
  await app("/api/dev/wa-mock/inbound", {
    method: "POST",
    body: JSON.stringify({
      phoneNumberId: PN,
      from: `52155${String(Date.now()).slice(-8)}`,
      name: nombre,
      text: `hola, ¿me pasas la cotización? ${RUN}`,
      waMessageId: `wamid.adj.${nombre.replace(/\W+/g, "")}.${RUN}`,
    }),
  });
  for (let i = 0; i < 40; i++) {
    const c = ((await app("/api/conversations")).json?.conversations ?? []).find((x) => x.contact?.name === nombre);
    if (c) return c;
    await espera(250);
  }
  return null;
}

async function main() {
  if (!process.env.DATABASE_URL || BOT_KEY.length < 16) {
    console.error("Faltan DATABASE_URL o BOT_API_KEY (16+ caracteres).");
    process.exit(2);
  }
  try {
    await guion();
  } finally {
    await sql.end();
  }
  console.log(`\n${checks - failures}/${checks} checks en verde`);
  process.exit(failures > 0 ? 1 : 0);
}

async function guion() {
  console.log("== Preparación ==");
  let r = await app("/api/auth/sign-up/email", { method: "POST", body: JSON.stringify({ email: EMAIL, password: PASSWORD, name: "Dueña E2E" }) });
  if (!r.res.ok) r = await app("/api/auth/sign-in/email", { method: "POST", body: JSON.stringify({ email: EMAIL, password: PASSWORD }) });
  ok("login de la dueña", r.res.ok, r.texto);
  r = await app("/api/settings/whatsapp", { method: "PUT", body: JSON.stringify({ wabaId: "WABA-ADJ", phoneNumberId: PN, token: "tok-adj" }) });
  ok("WhatsApp conectado (wa-mock)", r.res.ok, r.texto);
  const crear = async (name, scopes) => (await app("/api/settings/api-keys", { method: "POST", body: JSON.stringify({ name, scopes }) })).json?.secret;
  const n8n = await crear(`n8n adjuntos ${RUN}`, ["operate", "send"]);
  const lectura = await crear(`lectura adjuntos ${RUN}`, ["read"]);
  ok("llaves de la v1 (una que manda y una de lectura)", /^vk_/.test(n8n ?? "") && /^vk_/.test(lectura ?? ""), "¿API_V1=on?");

  console.log("\n== 1 · El bot manda un documento y una imagen ==");
  const conv = await entra(`Cliente adjuntos ${RUN}`);
  ok("la conversación entra con la IA encendida", conv?.aiEnabled === true, JSON.stringify(conv));
  const convId = conv?.id;

  let antes = await mock();
  r = await bot({ conversationId: convId, text: `Hola, ya te la paso ${RUN}` });
  let despues = await mock();
  ok("sin `type` sigue siendo texto: 200 y sale un texto", r.res.ok && despues.outbox.length === antes.outbox.length + 1 && despues.outbox.at(-1)?.type === "text", JSON.stringify(r.json));

  antes = despues;
  r = await bot({ conversationId: convId, ...documento });
  despues = await mock();
  const docId = r.json?.messageId;
  ok("el PDF → 200 con messageId", r.res.status === 200 && typeof docId === "string", JSON.stringify(r.json));
  const salido = despues.outbox.at(-1);
  ok(
    "salió por el wa-mock como documento, con su nombre y su pie",
    despues.outbox.length === antes.outbox.length + 1 &&
      salido?.type === "document" &&
      salido?.body?.document?.filename === "cotizacion.pdf" &&
      salido?.body?.document?.caption === documento.media.caption,
    JSON.stringify(salido?.body)
  );
  const subido = despues.uploads.at(-1);
  ok(
    "y el archivo se subió tal cual (application/pdf, empieza con %PDF)",
    despues.uploads.length === antes.uploads.length + 1 && subido?.type === "application/pdf" && subido?.head === "25504446" && subido?.size === PDF.byteLength,
    JSON.stringify(subido)
  );
  let mensaje = (await hilo(convId)).find((m) => m.id === docId);
  ok(
    "en la bandeja queda como IA (aiGenerated + origin ai), con su adjunto",
    mensaje?.type === "document" && mensaje?.aiGenerated === true && mensaje?.origin === "ai" && mensaje?.media?.fileName === "cotizacion.pdf" && mensaje?.media?.mimeType === "application/pdf",
    JSON.stringify(mensaje)
  );
  const archivo = mensaje?.media?.assetId ? await fetch(`${BASE}/api/media/${mensaje.media.assetId}`, { headers: { cookie } }) : null;
  const bytes = archivo?.ok ? Buffer.from(await archivo.arrayBuffer()) : null;
  ok("el CRM guardó su copia del archivo (la que enseña el hilo)", bytes?.equals(PDF) === true, archivo?.status);
  const [fila] = await sql`select ai_generated, origin from message where id = ${docId ?? ""}`;
  ok("en la base: ai_generated = true, así que no salda los mensajes debidos (025)", fila?.ai_generated === true && fila?.origin === "ai", JSON.stringify(fila));

  antes = despues;
  r = await bot({ conversationId: convId, ...imagen });
  despues = await mock();
  mensaje = (await hilo(convId)).find((m) => m.id === r.json?.messageId);
  ok(
    "una imagen → 200, sale como imagen y queda como IA",
    r.res.status === 200 && despues.outbox.at(-1)?.type === "image" && despues.outbox.at(-1)?.body?.image?.caption === imagen.media.caption && mensaje?.origin === "ai",
    JSON.stringify(r.json)
  );

  console.log("\n== 2 · El camino infeliz del bot no toca el wa-mock ==");
  antes = await mock();
  r = await bot({ conversationId: convId, type: "image", media: documento.media });
  ok("un PDF como `image` → 415 unsupported_type, con qué hacer", r.res.status === 415 && r.json?.error?.code === "unsupported_type" && /document/.test(r.json?.error?.message ?? ""), JSON.stringify(r.json));
  r = await bot({ conversationId: convId, type: "document", media: imagen.media });
  ok("una foto como `document` → 415", r.res.status === 415, JSON.stringify(r.json));
  r = await bot({ conversationId: convId, ...documento, media: { ...documento.media, mimeType: "text/html" } });
  ok("HTML → 415 (#78)", r.res.status === 415, JSON.stringify(r.json));
  r = await bot({ conversationId: convId, ...imagenEnorme });
  ok("una imagen de 6 MB → 413 too_large con el límite", r.res.status === 413 && r.json?.error?.code === "too_large" && /5 MB/.test(r.json?.error?.message ?? ""), JSON.stringify(r.json));
  r = await bot({ conversationId: convId, ...documento, media: { ...documento.media, data: "esto no es base64!" } });
  ok("base64 inválido → 422 que dice el campo", r.res.status === 422 && /media\.data/.test(r.json?.error?.message ?? ""), JSON.stringify(r.json));
  r = await bot({ conversationId: convId, type: "video", media: documento.media });
  ok("`type` desconocido → 422", r.res.status === 422, JSON.stringify(r.json));
  r = await bot({ conversationId: "cv_no_existe", ...documento });
  ok("conversación inexistente → 404", r.res.status === 404, JSON.stringify(r.json));

  await sql`update conversation set last_inbound_at = now() - interval '2 days' where id = ${convId}`;
  r = await bot({ conversationId: convId, ...imagenEnorme });
  ok("con la ventana vencida → 409 window_closed, antes que el tamaño", r.res.status === 409 && r.json?.error?.code === "window_closed", JSON.stringify(r.json));
  // La Bandeja conserva su orden de siempre: el archivo antes que la conversación.
  const form = new FormData();
  form.set("file", new File([Buffer.alloc(6 * 1024 * 1024)], "foto.png", { type: "image/png" }));
  const bandeja = await fetch(`${BASE}/api/conversations/${convId}/messages/media`, { method: "POST", headers: { origin: BASE, cookie }, body: form });
  ok("la Bandeja, con la misma ventana vencida y el mismo archivo → 413, como siempre", bandeja.status === 413, bandeja.status);
  await sql`update conversation set last_inbound_at = now() where id = ${convId}`;

  r = await app(`/api/conversations/${convId}`, { method: "PATCH", body: JSON.stringify({ aiEnabled: false }) });
  ok("la dueña pausa la IA", r.res.ok, r.texto);
  r = await bot({ conversationId: convId, ...documento });
  ok("con la IA en pausa → 409 ai_paused", r.res.status === 409 && r.json?.error?.code === "ai_paused", JSON.stringify(r.json));
  r = await bot({ conversationId: convId, ...imagenEnorme });
  ok("…aunque el archivo tampoco pase (ai_paused va primero)", r.res.status === 409 && r.json?.error?.code === "ai_paused", JSON.stringify(r.json));
  despues = await mock();
  ok("nada de esto tocó el wa-mock (ni subió ni mandó)", despues.outbox.length === antes.outbox.length && despues.uploads.length === antes.uploads.length, `outbox ${antes.outbox.length}→${despues.outbox.length}, uploads ${antes.uploads.length}→${despues.uploads.length}`);

  console.log("\n== 3 · Conversación de prueba del Laboratorio ==");
  const [org] = await sql`select id from organization order by created_at limit 1`;
  const ctId = `ct_e2eadj${RUN}`;
  const cvId = `cv_e2eadj${RUN}`;
  await sql`insert into contact (id, organization_id, wa_identity, phone, name, archived_at) values (${ctId}, ${org.id}, ${`52100${RUN}`}, ${`52100${RUN}`}, 'Cliente de prueba', now())`;
  await sql`insert into conversation (id, organization_id, contact_id, is_test, ai_enabled, last_inbound_at) values (${cvId}, ${org.id}, ${ctId}, true, true, now())`;
  antes = await mock();
  r = await bot({ conversationId: cvId, ...documento });
  despues = await mock();
  ok("el bot manda el PDF → 200 con status sent", r.res.status === 200 && r.json?.status === "sent" && typeof r.json?.messageId === "string", JSON.stringify(r.json));
  ok("y no sale: ni se sube ni se manda", despues.outbox.length === antes.outbox.length && despues.uploads.length === antes.uploads.length);
  const [prueba] = await sql`
    select m.type, m.status, m.ai_generated, m.origin, m.wa_message_id, a.file_name, a.fetch_status
    from message m left join media_asset a on a.id = m.media_asset_id
    where m.id = ${r.json?.messageId ?? ""}`;
  ok(
    "queda en el hilo de prueba como IA, con su archivo",
    prueba?.type === "document" && prueba?.status === "sent" && prueba?.ai_generated === true && prueba?.origin === "ai" && prueba?.wa_message_id === null && prueba?.file_name === "cotizacion.pdf" && prueba?.fetch_status === "available",
    JSON.stringify(prueba)
  );
  r = await bot({ conversationId: cvId, ...imagenEnorme });
  ok("con los mismos límites (413)", r.res.status === 413, JSON.stringify(r.json));
  r = await v1(n8n, `/conversations/${cvId}/messages`, { method: "POST", body: JSON.stringify(documento) });
  ok("por la v1, una conversación de prueba → 403 sandbox_violation, como el texto", r.res.status === 403 && r.json?.error?.code === "sandbox_violation", JSON.stringify(r.json));
  // Limpieza a mano: la Bandeja no elimina conversaciones de prueba (026).
  const adjuntos = await sql`
    select a.id, a.storage_path from media_asset a join message m on m.media_asset_id = a.id
    where m.conversation_id = ${cvId}`;
  await sql`delete from contact where id = ${ctId}`;
  for (const a of adjuntos) {
    await sql`delete from media_asset where id = ${a.id}`;
    if (process.env.MEDIA_DIR && a.storage_path) await rm(join(process.env.MEDIA_DIR, a.storage_path), { force: true });
  }

  console.log("\n== 4 · La v1, en nombre de quien creó la llave ==");
  const conv2 = await entra(`Cliente v1 adjuntos ${RUN}`);
  ok("otra conversación, con la IA encendida", conv2?.aiEnabled === true, JSON.stringify(conv2));
  antes = await mock();
  r = await v1(n8n, `/conversations/${conv2?.id}/messages`, { method: "POST", body: JSON.stringify(documento) });
  despues = await mock();
  ok("n8n manda el PDF → 200 con messageId", r.res.status === 200 && typeof r.json?.messageId === "string", JSON.stringify(r.json));
  ok("sale por el wa-mock como documento", despues.outbox.length === antes.outbox.length + 1 && despues.outbox.at(-1)?.type === "document", JSON.stringify(despues.outbox.at(-1)?.body));
  mensaje = (await hilo(conv2?.id)).find((m) => m.id === r.json?.messageId);
  ok("queda como de una persona (origin operator), no de la IA", mensaje?.type === "document" && mensaje?.aiGenerated === false && mensaje?.origin === "operator", JSON.stringify(mensaje));
  const trasEnviar = await conversacion(conv2?.id);
  ok("y la IA de esa conversación queda en pausa (manual_reply)", trasEnviar?.aiEnabled === false && trasEnviar?.handoffReason === "manual_reply", JSON.stringify({ ai: trasEnviar?.aiEnabled, motivo: trasEnviar?.handoffReason }));

  antes = despues;
  r = await v1(n8n, `/conversations/${conv2?.id}/messages`, { method: "POST", body: JSON.stringify({ type: "image", media: documento.media }) });
  ok("v1: un PDF como `image` → 415", r.res.status === 415, JSON.stringify(r.json));
  r = await v1(n8n, `/conversations/${conv2?.id}/messages`, { method: "POST", body: JSON.stringify({ ...documento, media: { ...documento.media, data: "%%%%" } }) });
  ok("v1: base64 inválido → 422 que dice el campo", r.res.status === 422 && /media\.data/.test(r.json?.error?.message ?? ""), JSON.stringify(r.json));
  r = await v1(lectura, `/conversations/${conv2?.id}/messages`, { method: "POST", body: JSON.stringify(documento) });
  ok("v1: una llave de lectura no manda (403 insufficient_scope)", r.res.status === 403 && r.json?.error?.code === "insufficient_scope", JSON.stringify(r.json));
  despues = await mock();
  ok("ni el camino infeliz de la v1 tocó el wa-mock", despues.outbox.length === antes.outbox.length && despues.uploads.length === antes.uploads.length);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
