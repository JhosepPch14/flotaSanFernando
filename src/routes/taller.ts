import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requiereAuth, soloControl } from "../middleware/auth";
import { hoyLocal } from "../lib/fechas";
import { resumenTaller, analisisMensual, MOTIVOS, abrirEstadia, cerrarEstadia, sincronizarEstadias } from "../services/taller";
import { notificar } from "../services/notificaciones";

export const tallerRouter = Router();
tallerRouter.use(requiereAuth, soloControl);

// GET /taller/resumen?desde=AAAA-MM-DD&hasta=AAAA-MM-DD
// Unidades en taller ahora + estadías cerradas en el período (por defecto, el mes actual)
tallerRouter.get("/resumen", async (req, res) => {
  const hoy = hoyLocal();
  const desdeStr = (req.query.desde as string) || `${hoy.slice(0, 7)}-01`;
  const hastaStr = (req.query.hasta as string) || hoy;
  // Rango en hora de Perú (UTC-5, sin horario de verano)
  const desde = new Date(`${desdeStr}T00:00:00.000-05:00`);
  const hasta = new Date(`${hastaStr}T23:59:59.999-05:00`);
  res.json({ desde: desdeStr, hasta: hastaStr, motivos: MOTIVOS, ...(await resumenTaller(desde, hasta)) });
});

const edicionSchema = z.object({
  motivo: z.enum(["AVERIA", "MANTENIMIENTO_PREVENTIVO", "MANTENIMIENTO_CORRECTIVO", "ACCIDENTE", "ESPERA_REPUESTOS", "REVISION_TECNICA", "SIN_OBRA", "SIN_CHOFER", "CLIMA_O_ACCESO", "OTRO"]).optional(),
  detalle: z.string().nullable().optional(),
  taller: z.string().nullable().optional(),
  fechaSalidaEstimada: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional().or(z.literal("")),
  // S/ por día hábil solo para esta estadía (vacío = usar la tarifa / promedio de la unidad)
  ingresoDiario: z.preprocess((v) => (v === "" ? null : v), z.coerce.number().nonnegative().nullable()).optional(),
});

// PUT /taller/estadias/:id -> completar o corregir motivo, detalle, salida estimada, ingreso diario
tallerRouter.put("/estadias/:id", async (req, res) => {
  const p = edicionSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message });
  const d = p.data;
  const e = await prisma.estadiaTaller.update({
    where: { id: Number(req.params.id) },
    data: {
      ...(d.motivo ? { motivo: d.motivo } : {}),
      ...(d.detalle !== undefined ? { detalle: d.detalle } : {}),
      ...(d.taller !== undefined ? { taller: d.taller } : {}),
      ...(d.fechaSalidaEstimada !== undefined ? { fechaSalidaEstimada: d.fechaSalidaEstimada ? new Date(d.fechaSalidaEstimada) : null } : {}),
      ...(d.ingresoDiario !== undefined ? { ingresoDiario: d.ingresoDiario } : {}),
    },
  });
  res.json(e);
});

// GET /taller/analisis?mes=AAAA-MM -> por unidad de alquiler: lo que debería generar (día / mes), lo que generó,
// días trabajados / en taller / parada / sin registro, y la pérdida (ingreso dejado de generar)
tallerRouter.get("/analisis", async (req, res) => {
  const mes = /^\d{4}-\d{2}$/.test(String(req.query.mes)) ? String(req.query.mes) : hoyLocal().slice(0, 7);
  res.json(await analisisMensual(mes));
});

// PUT /taller/tarifa/:vehiculoId -> cuánto genera la unidad alquilada, por día hábil o por mes (vacío = usar promedio de ingresos)
tallerRouter.put("/tarifa/:vehiculoId", async (req, res) => {
  const p = z.object({
    tarifaAlquiler: z.preprocess((v) => (v === "" ? null : v), z.coerce.number().nonnegative().nullable()),
    tarifaPeriodo: z.enum(["DIA", "MES"]).default("DIA"),
  }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: "Tarifa inválida" });
  const v = await prisma.vehiculo.update({ where: { id: Number(req.params.vehiculoId) }, data: p.data });
  res.json({ id: v.id, tarifaAlquiler: v.tarifaAlquiler, tarifaPeriodo: v.tarifaPeriodo });
});

// ─────────────────────────── FALLAS REPORTADAS POR LOS CHOFERES ──────────────────

const incluirFalla = {
  vehiculo: { select: { id: true, codigo: true, nombre: true, estadoOperativo: true } },
  reportadoPor: { select: { id: true, nombre: true, celular: true } },
  atendidoPor: { select: { id: true, nombre: true } },
  estadia: { select: { id: true, fechaIngreso: true, fechaSalida: true, taller: true } },
} as const;

// GET /taller/fallas?estado=ABIERTAS|PENDIENTE|EN_ATENCION|RESUELTA|DESCARTADA|TODAS
// ABIERTAS (por defecto) = pendientes + en atención. Las cerradas se limitan a las últimas 200.
tallerRouter.get("/fallas", async (req, res) => {
  const estado = String(req.query.estado || "ABIERTAS").toUpperCase();
  const where =
    estado === "ABIERTAS" ? { estado: { in: ["PENDIENTE", "EN_ATENCION"] as ("PENDIENTE" | "EN_ATENCION")[] } }
    : ["PENDIENTE", "EN_ATENCION", "RESUELTA", "DESCARTADA"].includes(estado) ? { estado: estado as any }
    : {};
  const [lista, conteo] = await Promise.all([
    prisma.reporteFalla.findMany({ where, include: incluirFalla, orderBy: { creadoEn: "desc" }, take: 200 }),
    prisma.reporteFalla.groupBy({ by: ["estado"], _count: { _all: true } }),
  ]);
  const porEstado = Object.fromEntries(conteo.map((c) => [c.estado, c._count._all]));
  res.json({ lista, porEstado });
});

const estadoFallaSchema = z.object({
  estado: z.enum(["PENDIENTE", "EN_ATENCION", "RESUELTA", "DESCARTADA"]),
  notaResolucion: z.string().trim().max(2000).nullable().optional(),
});

// PATCH /taller/fallas/:id -> marcar en atención, resuelta o descartada (con nota)
tallerRouter.patch("/fallas/:id", async (req, res) => {
  const p = estadoFallaSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message });
  const id = Number(req.params.id);
  const antes = await prisma.reporteFalla.findUnique({ where: { id } });
  if (!antes) return res.status(404).json({ error: "No existe el reporte" });
  const f = await prisma.reporteFalla.update({
    where: { id },
    data: {
      estado: p.data.estado,
      ...(p.data.notaResolucion !== undefined ? { notaResolucion: p.data.notaResolucion || null } : {}),
      ...(p.data.estado === "PENDIENTE" ? { atendidoPorId: null, atendidoEn: null } : { atendidoPorId: req.usuario!.id, atendidoEn: new Date() }),
    },
    include: incluirFalla,
  });
  if (antes.estado !== f.estado && (f.estado === "RESUELTA" || f.estado === "DESCARTADA")) {
    await notificar(f.reportadoPorId, "MANTENIMIENTO",
      f.estado === "RESUELTA" ? "✅ Tu reporte de falla fue resuelto" : "ℹ️ Tu reporte de falla fue revisado",
      `${f.vehiculo?.codigo ?? "Unidad"} · ${f.tipo}: ${f.descripcion}${f.notaResolucion ? ` — ${f.notaResolucion}` : ""} (${req.usuario!.nombre})`,
      { reporteFallaId: f.id });
  }
  res.json(f);
});

// POST /taller/fallas/:id/enviar-taller -> mete la unidad a taller por AVERÍA (abre la estadía) y vincula el reporte.
// Si la unidad ya está en taller, solo vincula el reporte a esa estadía.
tallerRouter.post("/fallas/:id/enviar-taller", async (req, res) => {
  const p = z.object({
    taller: z.string().trim().max(190).nullable().optional(),
    fechaSalidaEstimada: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional().or(z.literal("")),
  }).safeParse(req.body ?? {});
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message });
  const id = Number(req.params.id);
  const falla = await prisma.reporteFalla.findUnique({ where: { id }, include: { reportadoPor: { select: { nombre: true } } } });
  if (!falla) return res.status(404).json({ error: "No existe el reporte" });
  if (!falla.vehiculoId) return res.status(400).json({ error: "El reporte no indica la unidad: no se puede enviar a taller" });
  const v = await prisma.vehiculo.findUnique({ where: { id: falla.vehiculoId } });
  if (!v) return res.status(404).json({ error: "La unidad ya no existe" });

  let estadiaId: number;
  if (v.estadoOperativo === "EN_TALLER") {
    await sincronizarEstadias();
    const abierta = await prisma.estadiaTaller.findFirst({ where: { vehiculoId: v.id, fechaSalida: null }, orderBy: { id: "desc" } });
    estadiaId = abierta!.id;
  } else {
    if (v.estadoOperativo === "PARADO") await cerrarEstadia(v.id, "Pasó a taller por falla reportada");
    const taller = p.data.taller || null;
    await prisma.vehiculo.update({
      where: { id: v.id },
      data: { estadoOperativo: "EN_TALLER", fechaEstado: new Date(), obraActualId: null, ...(taller ? { ubicacionActual: taller } : {}) },
    });
    const ev = await abrirEstadia(
      v.id,
      "TALLER",
      { motivo: "AVERIA", detalle: `${falla.tipo}: ${falla.descripcion} (reportó ${falla.reportadoPor.nombre})`, taller, fechaSalidaEstimada: p.data.fechaSalidaEstimada || null },
      req.usuario!
    );
    estadiaId = ev.id;
  }

  const f = await prisma.reporteFalla.update({
    where: { id },
    data: { estado: "EN_ATENCION", estadiaId, atendidoPorId: req.usuario!.id, atendidoEn: new Date() },
    include: incluirFalla,
  });
  await notificar(f.reportadoPorId, "MANTENIMIENTO", "🔧 Tu reporte de falla está en atención",
    `${v.codigo} fue enviada a taller por: ${f.tipo} — ${f.descripcion}`, { reporteFallaId: f.id });
  res.json(f);
});
