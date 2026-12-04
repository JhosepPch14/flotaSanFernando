import { Router } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { env } from "../lib/env";
import { requiereAuth, soloControl } from "../middleware/auth";
import { revisarAsistencia } from "../services/controlAsistencia";
import { notificar } from "../services/notificaciones";
import { urlDeUpload } from "../lib/fechas";

export const notificacionesRouter = Router();
notificacionesRouter.use(requiereAuth);

// Fotos de averías: uploads/averias/AAAA-MM/archivo.jpg
const uploadAveria = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      const dir = path.join(env.UPLOADS_DIR, "averias", new Date().toISOString().slice(0, 7));
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || ".jpg";
      cb(null, `${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, /^image\/(jpeg|png|webp)$/.test(file.mimetype)),
});

const averiaSchema = z.object({
  vehiculoId: z.coerce.number().int().positive().optional().nullable(),
  tipo: z.string().trim().min(1).max(60).default("OTRO"),
  descripcion: z.string().trim().min(1).max(2000),
  latitud: z.coerce.number().min(-90).max(90).optional().nullable(),
  longitud: z.coerce.number().min(-180).max(180).optional().nullable(),
});

// POST /notificaciones/averia  (multipart: campos + foto) -> el chofer reporta una falla y se avisa a los administradores
notificacionesRouter.post("/averia", uploadAveria.single("foto"), async (req, res) => {
  const p = averiaSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: "Datos de la falla incompletos", detalle: p.error.flatten() });
  const d = p.data;

  const vehiculo = d.vehiculoId
    ? await prisma.vehiculo.findUnique({ where: { id: d.vehiculoId }, select: { id: true, codigo: true, nombre: true } })
    : null;
  const fotoUrl = req.file ? urlDeUpload(req.file.path) : null;
  const unidad = vehiculo ? `${vehiculo.codigo} · ${vehiculo.nombre}` : "Unidad no especificada";
  const tipoLegible = d.tipo.replace(/_/g, " ");

  // Queda registrada con seguimiento (Fallas reportadas); la notificación es solo el aviso
  const reporte = await prisma.reporteFalla.create({
    data: {
      vehiculoId: vehiculo?.id ?? null,
      reportadoPorId: req.usuario!.id,
      tipo: d.tipo,
      descripcion: d.descripcion,
      fotoUrl,
      latitud: d.latitud ?? null,
      longitud: d.longitud ?? null,
    },
  });

  const destinatarios = await prisma.usuario.findMany({
    where: { rol: { in: ["ADMIN", "ENCARGADO"] }, activo: true },
    select: { id: true },
  });
  for (const u of destinatarios) {
    await notificar(
      u.id,
      "MANTENIMIENTO",
      `🛠️ Falla reportada - ${vehiculo?.codigo ?? "Sin unidad"}`,
      `${req.usuario!.nombre} reportó ${tipoLegible} en ${unidad}: ${d.descripcion}`,
      {
        averia: true,
        reporteFallaId: reporte.id,
        tipoAveria: d.tipo,
        vehiculoId: vehiculo?.id ?? null,
        reportadoPorId: req.usuario!.id,
        reportadoPor: req.usuario!.nombre,
        fotoUrl,
        latitud: d.latitud ?? null,
        longitud: d.longitud ?? null,
      }
    );
  }

  res.status(201).json({ ok: true, id: reporte.id, notificados: destinatarios.length, fotoUrl });
});

// GET /notificaciones -> las últimas 50 del usuario + cantidad de no leídas
notificacionesRouter.get("/", async (req, res) => {
  const usuarioId = req.usuario!.id;
  const [lista, noLeidas] = await Promise.all([
    prisma.notificacion.findMany({ where: { usuarioId }, orderBy: { creadoEn: "desc" }, take: 50 }),
    prisma.notificacion.count({ where: { usuarioId, leida: false } }),
  ]);
  res.json({ noLeidas, lista });
});

// PATCH /notificaciones/:id/leida
notificacionesRouter.patch("/:id/leida", async (req, res) => {
  await prisma.notificacion.updateMany({
    where: { id: Number(req.params.id), usuarioId: req.usuario!.id },
    data: { leida: true },
  });
  res.json({ ok: true });
});

// POST /notificaciones/leer-todas
notificacionesRouter.post("/leer-todas", async (req, res) => {
  await prisma.notificacion.updateMany({ where: { usuarioId: req.usuario!.id, leida: false }, data: { leida: true } });
  res.json({ ok: true });
});

// POST /notificaciones/revisar-asistencia -> fuerza la revisión de tardanzas ahora (control)
notificacionesRouter.post("/revisar-asistencia", soloControl, async (_req, res) => {
  const faltantes = await revisarAsistencia();
  res.json({ ok: true, notificados: faltantes.length, faltantes });
});
