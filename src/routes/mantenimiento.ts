import { Router } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requiereAuth, soloControl } from "../middleware/auth";
import { env } from "../lib/env";
import { hoyLocal, urlDeUpload } from "../lib/fechas";
import { calcularVencimientos, revisarLicencias, revisarVencimientos } from "../services/vencimientos";

export const mantenimientoRouter = Router();
mantenimientoRouter.use(requiereAuth);

// Archivo del SOAT / revisión técnica: uploads/documentos/AAAA-MM/archivo.pdf
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      const dir = path.join(env.UPLOADS_DIR, "documentos", new Date().toISOString().slice(0, 7));
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || ".jpg";
      cb(null, `${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, /^image\/(jpeg|png|webp)$|^application\/pdf$/.test(file.mimetype)),
});

const fechaStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Fecha AAAA-MM-DD");
const vacioANull = (v: unknown) => (v === "" || v === undefined ? null : v);
const redondear2 = (n: number) => Math.round(n * 100) / 100;

// ─────────────────────────── RESUMEN / ALERTAS ───────────────────────────

// GET /mantenimiento/resumen?vehiculoId= -> estado de todos los mantenimientos y documentos
// (el conductor solo ve los de sus unidades)
mantenimientoRouter.get("/resumen", async (req, res) => {
  let ids: number[] | undefined = req.query.vehiculoId ? [Number(req.query.vehiculoId)] : undefined;
  if (req.usuario!.rol === "CONDUCTOR") {
    const propios = await prisma.vehiculo.findMany({ where: { conductorId: req.usuario!.id, activo: true }, select: { id: true } });
    const propiosIds = propios.map((v) => v.id);
    ids = ids ? ids.filter((id) => propiosIds.includes(id)) : propiosIds;
  }
  const items = await calcularVencimientos(ids);
  res.json({
    totales: {
      vencidos: items.filter((i) => i.estado === "VENCIDO").length,
      proximos: items.filter((i) => i.estado === "PROXIMO").length,
      alDia: items.filter((i) => i.estado === "AL_DIA").length,
      sinDatos: items.filter((i) => i.estado === "SIN_DATOS").length,
    },
    items,
  });
});

// POST /mantenimiento/revisar-ahora -> fuerza la revisión de avisos (normalmente corre sola cada hora)
mantenimientoRouter.post("/revisar-ahora", soloControl, async (_req, res) => {
  const enviados = (await revisarVencimientos()) + (await revisarLicencias());
  res.json({ ok: true, avisosEnviados: enviados });
});

// ─────────────────────────── PLANES (los define el encargado) ───────────────────────────

const planSchema = z
  .object({
    vehiculoId: z.coerce.number().int().positive(),
    nombre: z.string().trim().min(2),
    intervaloLectura: z.preprocess(vacioANull, z.coerce.number().positive().nullable()).optional(),
    intervaloDias: z.preprocess(vacioANull, z.coerce.number().int().positive().nullable()).optional(),
    diasAviso: z.coerce.number().int().min(0).max(60).default(5),
    ultimaLectura: z.preprocess(vacioANull, z.coerce.number().nonnegative().nullable()).optional(),
    ultimaFecha: z.preprocess(vacioANull, fechaStr.nullable()).optional(),
  })
  .refine((d) => d.intervaloLectura || d.intervaloDias, {
    message: "Indica cada cuántos km / horas o cada cuántos días se hace el mantenimiento",
    path: ["intervaloLectura"],
  });

// GET /mantenimiento/planes?vehiculoId=
mantenimientoRouter.get("/planes", soloControl, async (req, res) => {
  const planes = await prisma.planMantenimiento.findMany({
    where: { activo: true, ...(req.query.vehiculoId ? { vehiculoId: Number(req.query.vehiculoId) } : {}) },
    include: { vehiculo: { select: { id: true, codigo: true, nombre: true, medicion: true } } },
    orderBy: [{ vehiculoId: "asc" }, { nombre: "asc" }],
  });
  res.json(planes);
});

// POST /mantenimiento/planes
mantenimientoRouter.post("/planes", soloControl, async (req, res) => {
  const p = planSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message, detalle: p.error.flatten() });
  const d = p.data;
  const v = await prisma.vehiculo.findUnique({ where: { id: d.vehiculoId } });
  if (!v) return res.status(404).json({ error: "La unidad no existe" });

  const plan = await prisma.planMantenimiento.create({
    data: {
      vehiculoId: d.vehiculoId,
      nombre: d.nombre,
      intervaloLectura: d.intervaloLectura ?? null,
      intervaloDias: d.intervaloDias ?? null,
      diasAviso: d.diasAviso,
      // Si no se indica, se empieza a contar desde hoy y la lectura actual del tablero
      ultimaLectura: d.ultimaLectura ?? v.lecturaActual,
      ultimaFecha: new Date(d.ultimaFecha ?? hoyLocal()),
      creadoPorId: req.usuario!.id,
    },
  });
  res.status(201).json(plan);
});

// PUT /mantenimiento/planes/:id
mantenimientoRouter.put("/planes/:id", soloControl, async (req, res) => {
  const p = planSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message, detalle: p.error.flatten() });
  const d = p.data;
  const plan = await prisma.planMantenimiento.update({
    where: { id: Number(req.params.id) },
    data: {
      nombre: d.nombre,
      intervaloLectura: d.intervaloLectura ?? null,
      intervaloDias: d.intervaloDias ?? null,
      diasAviso: d.diasAviso,
      ...(d.ultimaLectura != null ? { ultimaLectura: d.ultimaLectura } : {}),
      ...(d.ultimaFecha ? { ultimaFecha: new Date(d.ultimaFecha) } : {}),
    },
  });
  res.json(plan);
});

// DELETE /mantenimiento/planes/:id -> baja lógica (se conserva el historial)
mantenimientoRouter.delete("/planes/:id", soloControl, async (req, res) => {
  await prisma.planMantenimiento.update({ where: { id: Number(req.params.id) }, data: { activo: false } });
  res.json({ ok: true });
});

// ─────────────────────────── DOCUMENTOS (SOAT, revisión técnica...) ───────────────────────────

const documentoSchema = z.object({
  vehiculoId: z.coerce.number().int().positive(),
  tipo: z.enum(["SOAT", "REVISION_TECNICA", "TARJETA_PROPIEDAD", "POLIZA", "OTRO"]),
  numero: z.preprocess(vacioANull, z.string().trim().nullable()).optional(),
  entidad: z.preprocess(vacioANull, z.string().trim().nullable()).optional(),
  fechaInicio: z.preprocess(vacioANull, fechaStr.nullable()).optional(),
  fechaVencimiento: fechaStr,
  diasAviso: z.coerce.number().int().min(0).max(60).default(5),
});

// GET /mantenimiento/documentos?vehiculoId=&historial=1
mantenimientoRouter.get("/documentos", soloControl, async (req, res) => {
  const docs = await prisma.documentoVehiculo.findMany({
    where: {
      ...(req.query.historial ? {} : { activo: true }),
      ...(req.query.vehiculoId ? { vehiculoId: Number(req.query.vehiculoId) } : {}),
    },
    include: { vehiculo: { select: { id: true, codigo: true, nombre: true } } },
    orderBy: [{ vehiculoId: "asc" }, { fechaVencimiento: "desc" }],
  });
  res.json(docs);
});

// POST /mantenimiento/documentos  (multipart opcional: campo "archivo" con la foto/PDF)
// Si la unidad ya tenía un documento del mismo tipo vigente, se toma como renovación.
mantenimientoRouter.post("/documentos", soloControl, upload.single("archivo"), async (req, res) => {
  const p = documentoSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message, detalle: p.error.flatten() });
  const d = p.data;

  const doc = await prisma.$transaction(async (tx) => {
    await tx.documentoVehiculo.updateMany({
      where: { vehiculoId: d.vehiculoId, tipo: d.tipo, activo: true },
      data: { activo: false },
    });
    return tx.documentoVehiculo.create({
      data: {
        vehiculoId: d.vehiculoId,
        tipo: d.tipo,
        numero: d.numero ?? null,
        entidad: d.entidad ?? null,
        fechaInicio: d.fechaInicio ? new Date(d.fechaInicio) : null,
        fechaVencimiento: new Date(d.fechaVencimiento),
        diasAviso: d.diasAviso,
        archivoUrl: req.file ? urlDeUpload(req.file.path) : null,
      },
    });
  });
  res.status(201).json(doc);
});

// PUT /mantenimiento/documentos/:id  (corregir datos sin crear una renovación)
mantenimientoRouter.put("/documentos/:id", soloControl, upload.single("archivo"), async (req, res) => {
  const p = documentoSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message, detalle: p.error.flatten() });
  const d = p.data;
  const doc = await prisma.documentoVehiculo.update({
    where: { id: Number(req.params.id) },
    data: {
      tipo: d.tipo,
      numero: d.numero ?? null,
      entidad: d.entidad ?? null,
      fechaInicio: d.fechaInicio ? new Date(d.fechaInicio) : null,
      fechaVencimiento: new Date(d.fechaVencimiento),
      diasAviso: d.diasAviso,
      ...(req.file ? { archivoUrl: urlDeUpload(req.file.path) } : {}),
    },
  });
  res.json(doc);
});

// DELETE /mantenimiento/documentos/:id -> baja lógica
mantenimientoRouter.delete("/documentos/:id", soloControl, async (req, res) => {
  await prisma.documentoVehiculo.update({ where: { id: Number(req.params.id) }, data: { activo: false } });
  res.json({ ok: true });
});

// ─────────────────────────── MANTENIMIENTOS REALIZADOS ───────────────────────────

const registroSchema = z
  .object({
    vehiculoId: z.coerce.number().int().positive(),
    planId: z.preprocess(vacioANull, z.coerce.number().int().positive().nullable()).optional(),
    tipo: z.string().trim().min(2),
    descripcion: z.preprocess(vacioANull, z.string().trim().nullable()).optional(),
    fecha: fechaStr,
    lecturaEn: z.preprocess(vacioANull, z.coerce.number().nonnegative().nullable()).optional(),
    taller: z.string().trim().min(2, "Indica dónde se hizo el mantenimiento"),
    tecnico: z.string().trim().min(2, "Indica quién hizo el mantenimiento"),
    moneda: z.enum(["PEN", "USD"]).default("PEN"),
    monto: z.coerce.number().nonnegative(),
    tipoCambio: z.preprocess(vacioANull, z.coerce.number().positive().nullable()).optional(),
    tipoDocumento: z.preprocess(vacioANull, z.string().nullable()).optional(),
    numeroDocumento: z.preprocess(vacioANull, z.string().trim().nullable()).optional(),
  })
  .refine((d) => d.moneda === "PEN" || (d.tipoCambio && d.tipoCambio > 0), {
    message: "Si se pagó en dólares indica el tipo de cambio (S/ por US$)",
    path: ["tipoCambio"],
  });

// GET /mantenimiento/registros?vehiculoId=&desde=&hasta=
mantenimientoRouter.get("/registros", soloControl, async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const lista = await prisma.mantenimiento.findMany({
    where: {
      ...(q.vehiculoId ? { vehiculoId: Number(q.vehiculoId) } : {}),
      ...(q.desde || q.hasta
        ? { fecha: { ...(q.desde ? { gte: new Date(q.desde) } : {}), ...(q.hasta ? { lte: new Date(q.hasta) } : {}) } }
        : {}),
    },
    include: {
      vehiculo: { select: { id: true, codigo: true, nombre: true, medicion: true } },
      plan: { select: { id: true, nombre: true } },
      registradoPor: { select: { id: true, nombre: true } },
      gasto: { select: { id: true, estado: true, monto: true } },
    },
    orderBy: [{ fecha: "desc" }, { id: "desc" }],
    take: 300,
  });
  const totalSoles = lista.reduce((s, m) => s + Number(m.montoSoles ?? 0), 0);
  const totalDolares = lista.filter((m) => m.moneda === "USD").reduce((s, m) => s + Number(m.montoOriginal ?? 0), 0);
  res.json({ totalSoles: redondear2(totalSoles), totalDolares: redondear2(totalDolares), registros: lista });
});

// GET /mantenimiento/tipo-cambio -> último tipo de cambio usado, para sugerirlo en el formulario
mantenimientoRouter.get("/tipo-cambio", soloControl, async (_req, res) => {
  const ult = await prisma.mantenimiento.findFirst({
    where: { moneda: "USD", tipoCambio: { not: null } },
    orderBy: { id: "desc" },
    select: { tipoCambio: true, fecha: true },
  });
  res.json({ tipoCambio: ult?.tipoCambio ? Number(ult.tipoCambio) : null, fecha: ult?.fecha ?? null });
});

// POST /mantenimiento/registros -> registra el mantenimiento hecho, crea su gasto en soles
// y, si cumple un plan, reinicia el conteo para el próximo.
mantenimientoRouter.post("/registros", soloControl, async (req, res) => {
  const p = registroSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message, detalle: p.error.flatten() });
  const d = p.data;

  const v = await prisma.vehiculo.findUnique({ where: { id: d.vehiculoId } });
  if (!v) return res.status(404).json({ error: "La unidad no existe" });
  const plan = d.planId ? await prisma.planMantenimiento.findUnique({ where: { id: d.planId } }) : null;
  if (d.planId && (!plan || plan.vehiculoId !== v.id)) return res.status(400).json({ error: "El plan no pertenece a esta unidad" });

  const tipoCambio = d.moneda === "USD" ? d.tipoCambio! : null;
  const montoSoles = redondear2(d.monto * (tipoCambio ?? 1));
  const lecturaEn = d.lecturaEn ?? Number(v.lecturaActual);
  const fecha = new Date(d.fecha);
  const unidad = v.medicion === "KM" ? "km" : "h";

  const proximaLectura = plan?.intervaloLectura ? lecturaEn + Number(plan.intervaloLectura) : null;
  const proximaFecha = plan?.intervaloDias ? new Date(fecha.getTime() + plan.intervaloDias * 86400000) : null;

  const resultado = await prisma.$transaction(async (tx) => {
    // El gasto entra aprobado (lo registra control) y siempre en soles para que cuadren los reportes
    const gasto = await tx.gasto.create({
      data: {
        vehiculoId: v.id,
        registradoPorId: req.usuario!.id,
        fecha,
        categoria: "MANTENIMIENTO",
        descripcion:
          `${d.tipo} — ${d.tecnico} (${lecturaEn.toLocaleString("es-PE")} ${unidad})` +
          (d.moneda === "USD" ? ` · US$ ${d.monto.toFixed(2)} × TC ${tipoCambio!.toFixed(3)}` : ""),
        monto: montoSoles,
        moneda: d.moneda,
        montoOriginal: d.monto,
        tipoCambio,
        proveedor: d.taller,
        tipoDocumento: d.tipoDocumento ?? null,
        numeroDocumento: d.numeroDocumento ?? null,
        estado: "APROBADO",
        revisadoPorId: req.usuario!.id,
        revisadoEn: new Date(),
      },
    });

    const mant = await tx.mantenimiento.create({
      data: {
        vehiculoId: v.id,
        planId: plan?.id ?? null,
        tipo: d.tipo,
        descripcion: d.descripcion ?? null,
        fecha,
        lecturaEn,
        proximaLectura,
        proximaFecha,
        taller: d.taller,
        tecnico: d.tecnico,
        moneda: d.moneda,
        montoOriginal: d.monto,
        tipoCambio,
        montoSoles,
        registradoPorId: req.usuario!.id,
        gastoId: gasto.id,
      },
    });

    // Reinicia el plan: el próximo se cuenta desde este mantenimiento
    if (plan) {
      await tx.planMantenimiento.update({ where: { id: plan.id }, data: { ultimaLectura: lecturaEn, ultimaFecha: fecha } });
    }
    // Si la lectura del mantenimiento es mayor a la conocida, se actualiza el tablero de la unidad
    if (lecturaEn > Number(v.lecturaActual)) {
      await tx.vehiculo.update({ where: { id: v.id }, data: { lecturaActual: lecturaEn } });
    }
    return mant;
  });

  res.status(201).json({ ...resultado, montoSoles });
});

// DELETE /mantenimiento/registros/:id -> corrige un registro equivocado (borra también su gasto)
mantenimientoRouter.delete("/registros/:id", soloControl, async (req, res) => {
  const m = await prisma.mantenimiento.findUnique({ where: { id: Number(req.params.id) } });
  if (!m) return res.status(404).json({ error: "No existe" });

  await prisma.$transaction(async (tx) => {
    await tx.mantenimiento.delete({ where: { id: m.id } });
    if (m.gastoId) await tx.gasto.delete({ where: { id: m.gastoId } });

    // Si era el último de su plan, el plan vuelve a contar desde el mantenimiento anterior
    if (m.planId) {
      const plan = await tx.planMantenimiento.findUnique({ where: { id: m.planId } });
      const anterior = await tx.mantenimiento.findFirst({ where: { planId: m.planId }, orderBy: [{ fecha: "desc" }, { id: "desc" }] });
      if (plan && anterior && plan.ultimaFecha.getTime() === m.fecha.getTime()) {
        await tx.planMantenimiento.update({
          where: { id: plan.id },
          data: { ultimaLectura: anterior.lecturaEn, ultimaFecha: anterior.fecha },
        });
      }
    }
  });
  res.json({ ok: true });
});
