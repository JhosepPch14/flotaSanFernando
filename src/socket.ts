import { Server as HttpServer } from "http";
import { Server, Socket } from "socket.io";
import { verificarToken, TokenPayload } from "./middleware/auth";
import { prisma } from "./lib/prisma";
import { env } from "./lib/env";

let io: Server | null = null;

/** Emite un evento solo a un usuario (todas sus pestañas/dispositivos conectados). */
export function emitirA(usuarioId: number, evento: string, payload: unknown) {
  io?.to(`usuario:${usuarioId}`).emit(evento, payload);
}

/** Emite un evento a administradores y encargados conectados (p. ej. posiciones GPS en vivo). */
export function emitirAControl(evento: string, payload: unknown) {
  io?.to("control").emit(evento, payload);
}

export function iniciarSocket(server: HttpServer) {
  io = new Server(server, { cors: { origin: env.CORS_ORIGINS, credentials: true } });

  // Autenticación: el cliente conecta con  io(url, { auth: { token } })
  io.use((socket, next) => {
    try {
      const token = socket.handshake.auth?.token as string;
      (socket.data as any).usuario = verificarToken(token);
      next();
    } catch {
      next(new Error("No autenticado"));
    }
  });

  io.on("connection", async (socket: Socket) => {
    const u = (socket.data as any).usuario as TokenPayload;
    socket.join(`usuario:${u.id}`);
    if (u.rol !== "CONDUCTOR") socket.join("control");

    // Unirse a las salas de todas sus conversaciones
    const convs = await prisma.participante.findMany({ where: { usuarioId: u.id }, select: { conversacionId: true } });
    convs.forEach((c) => socket.join(`conv:${c.conversacionId}`));

    // Enviar mensaje: { conversacionId, texto?, adjuntoUrl?, tipo? }
    socket.on("mensaje:enviar", async (p, ack) => {
      try {
        const esParticipante = await prisma.participante.findUnique({
          where: { conversacionId_usuarioId: { conversacionId: p.conversacionId, usuarioId: u.id } },
        });
        if (!esParticipante) return ack?.({ error: "No perteneces a esta conversación" });

        const m = await prisma.mensaje.create({
          data: {
            conversacionId: p.conversacionId,
            remitenteId: u.id,
            tipo: p.tipo ?? (p.adjuntoUrl ? "IMAGEN" : "TEXTO"),
            texto: p.texto,
            adjuntoUrl: p.adjuntoUrl,
            gastoId: p.gastoId,
          },
          include: { remitente: { select: { id: true, nombre: true } } },
        });

        io!.to(`conv:${p.conversacionId}`).emit("mensaje:nuevo", m);

        // Push a los demás participantes (importación tardía para evitar ciclo)
        const { notificar } = await import("./services/notificaciones");
        const otros = await prisma.participante.findMany({
          where: { conversacionId: p.conversacionId, usuarioId: { not: u.id } },
        });
        for (const o of otros) {
          await notificar(o.usuarioId, "MENSAJE", u.nombre, p.texto ?? "📷 Foto", { conversacionId: p.conversacionId });
        }
        ack?.({ ok: true, mensaje: m });
      } catch (e) {
        ack?.({ error: (e as Error).message });
      }
    });

    // Marcar conversación como leída
    socket.on("conversacion:leida", async (conversacionId: number) => {
      await prisma.participante.updateMany({
        where: { conversacionId, usuarioId: u.id },
        data: { ultimaLectura: new Date() },
      });
    });

    // "Escribiendo..."
    socket.on("escribiendo", (conversacionId: number) => {
      socket.to(`conv:${conversacionId}`).emit("escribiendo", { conversacionId, usuarioId: u.id, nombre: u.nombre });
    });
  });

  return io;
}
