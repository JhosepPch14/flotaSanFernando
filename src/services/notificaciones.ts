import fs from "fs";
import admin from "firebase-admin";
import { TipoNotificacion } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { env } from "../lib/env";
import { emitirA } from "../socket";

// Firebase Admin solo si hay cuenta de servicio configurada
let fcmListo = false;
if (env.FIREBASE_SERVICE_ACCOUNT && fs.existsSync(env.FIREBASE_SERVICE_ACCOUNT)) {
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(fs.readFileSync(env.FIREBASE_SERVICE_ACCOUNT, "utf8"))) });
  fcmListo = true;
}

/**
 * Guarda la notificación en BD, la emite por socket (si el usuario está conectado)
 * y la envía por push al celular (si tiene token y Firebase está configurado).
 */
export async function notificar(
  usuarioId: number,
  tipo: TipoNotificacion,
  titulo: string,
  cuerpo: string,
  data: any = {}
) {
  const n = await prisma.notificacion.create({ data: { usuarioId, tipo, titulo, cuerpo, data } });

  emitirA(usuarioId, "notificacion", n);

  if (fcmListo) {
    const u = await prisma.usuario.findUnique({ where: { id: usuarioId }, select: { fcmToken: true } });
    if (u?.fcmToken) {
      try {
        await admin.messaging().send({
          token: u.fcmToken,
          notification: { title: titulo, body: cuerpo },
          data: Object.fromEntries(Object.entries({ tipo, ...data }).map(([k, v]) => [k, String(v)])),
        });
        await prisma.notificacion.update({ where: { id: n.id }, data: { enviadaPush: true } });
      } catch (e) {
        console.warn("Push falló para usuario", usuarioId, (e as Error).message);
      }
    }
  }
  return n;
}
