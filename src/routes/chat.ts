import { Router } from "express";
import { prisma } from "../lib/prisma";
import { requiereAuth, soloControl } from "../middleware/auth";

export const chatRouter = Router();
chatRouter.use(requiereAuth);

// GET /chat/conversaciones -> lista con último mensaje y no leídos
chatRouter.get("/conversaciones", async (req, res) => {
  const uid = req.usuario!.id;
  const parts = await prisma.participante.findMany({
    where: { usuarioId: uid },
    include: {
      conversacion: {
        include: {
          participantes: { include: { usuario: { select: { id: true, nombre: true } } } },
          mensajes: { orderBy: { creadoEn: "desc" }, take: 1, include: { remitente: { select: { nombre: true } } } },
        },
      },
    },
  });
  const lista = await Promise.all(
    parts.map(async (p) => {
      const noLeidos = await prisma.mensaje.count({
        where: {
          conversacionId: p.conversacionId,
          remitenteId: { not: uid },
          creadoEn: { gt: p.ultimaLectura ?? new Date(0) },
        },
      });
      const c = p.conversacion;
      const nombre = c.tipo === "GRUPO" ? c.nombre : c.participantes.find((x) => x.usuarioId !== uid)?.usuario.nombre;
      return { id: c.id, tipo: c.tipo, nombre, ultimoMensaje: c.mensajes[0] ?? null, noLeidos };
    })
  );
  lista.sort((a, b) => (b.ultimoMensaje?.creadoEn.getTime() ?? 0) - (a.ultimoMensaje?.creadoEn.getTime() ?? 0));
  res.json(lista);
});

// GET /chat/conversaciones/:id/mensajes?antesDe=<id>
chatRouter.get("/conversaciones/:id/mensajes", async (req, res) => {
  const id = Number(req.params.id);
  const ok = await prisma.participante.findUnique({ where: { conversacionId_usuarioId: { conversacionId: id, usuarioId: req.usuario!.id } } });
  if (!ok) return res.status(403).json({ error: "Sin acceso" });
  const antesDe = req.query.antesDe ? Number(req.query.antesDe) : undefined;
  const msgs = await prisma.mensaje.findMany({
    where: { conversacionId: id, id: antesDe ? { lt: antesDe } : undefined },
    include: { remitente: { select: { id: true, nombre: true } } },
    orderBy: { id: "desc" },
    take: 50,
  });
  res.json(msgs.reverse());
});

// POST /chat/directa { usuarioId } -> abre (o devuelve) la conversación 1 a 1
chatRouter.post("/directa", async (req, res) => {
  const otro = Number(req.body?.usuarioId);
  const yo = req.usuario!.id;
  if (!otro || otro === yo) return res.status(400).json({ error: "Usuario inválido" });

  const existente = await prisma.conversacion.findFirst({
    where: { tipo: "DIRECTA", AND: [{ participantes: { some: { usuarioId: yo } } }, { participantes: { some: { usuarioId: otro } } }] },
  });
  if (existente) return res.json(existente);

  const c = await prisma.conversacion.create({
    data: { tipo: "DIRECTA", participantes: { create: [{ usuarioId: yo }, { usuarioId: otro }] } },
  });
  res.status(201).json(c);
});

// POST /chat/grupo { nombre, usuarioIds[], vehiculoId? }  (solo control)
chatRouter.post("/grupo", soloControl, async (req, res) => {
  const { nombre, usuarioIds, vehiculoId } = req.body ?? {};
  if (!nombre || !Array.isArray(usuarioIds)) return res.status(400).json({ error: "Datos inválidos" });
  const ids = Array.from(new Set<number>([...usuarioIds.map(Number), req.usuario!.id]));
  const c = await prisma.conversacion.create({
    data: { tipo: "GRUPO", nombre, vehiculoId, participantes: { create: ids.map((usuarioId) => ({ usuarioId })) } },
  });
  res.status(201).json(c);
});
