import { Router } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requiereAuth, soloControl } from "../middleware/auth";
import { env } from "../lib/env";
import { leerBoleta } from "../services/gemini";
import { notificar } from "../services/notificaciones";

export const gastosRouter = Router();
gastosRouter.use(requiereAuth);

// Almacenamiento de fotos: uploads/boletas/AAAA-MM/archivo.jpg
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    const mes = new Date().toISOString().slice(0, 7);
    const dir = path.join(env.UPLOADS_DIR, "boletas", mes);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || ".jpg";
    cb(null, `${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, /^image\/(jpeg|png|webp)$|^application\/pdf$/.test(file.mimetype)),
});

import { auditarConsumoCombustible } from "../services/auditoriaCombustible";
import { hoyLocal, urlDeUpload } from "../lib/fechas";
import { obraActualDe } from "../services/obras";

const gastoSchema = z.object({
  vehiculoId: z.coerce.number().int().optional().nullable(),
  obraId: z.coerce.number().int().nullable().optional(),
  fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().default(() => hoyLocal()),
  categoria: z.enum(["COMBUSTIBLE", "REPUESTO", "MANTENIMIENTO", "LLANTAS", "PEAJE", "VIATICO", "LAVADO", "SEGURO", "OTRO"]),
  descripcion: z.string().optional(),
  monto: z.coerce.number().positive(),
  esRepuesto: z.coerce.boolean().optional(),
  repuestoDetalle: z.string().optional(),
  estadoRepuesto: z.enum(["COLOCADO", "EN_STOCK"]).optional().default("COLOCADO"),
  fechaInstalacion: z.string().optional().nullable(),
  galones: z.coerce.number().positive().optional(),
  precioGalon: z.coerce.number().positive().optional(),
  lecturaEnCarga: z.coerce.number().nonnegative().optional(),
  tipoDocumento: z.string().optional(),
  numeroDocumento: z.string().optional(),
  rucProveedor: z.string().optional(),
  proveedor: z.string().optional(),
  datosIA: z.any().optional(),
  latitud: z.coerce.number().min(-90).max(90).optional().nullable(),
  longitud: z.coerce.number().min(-180).max(180).optional().nullable(),
});

// GET /gastos?vehiculoId=&desde=&hasta=&estado=&categoria=
gastosRouter.get("/", async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const esControl = req.usuario!.rol !== "CONDUCTOR";
  const lista = await prisma.gasto.findMany({
    where: {
      vehiculoId: q.vehiculoId ? Number(q.vehiculoId) : undefined,
      estado: q.estado as any,
      categoria: q.categoria as any,
      registradoPorId: esControl ? undefined : req.usuario!.id,
      fecha: { gte: q.desde ? new Date(q.desde) : undefined, lte: q.hasta ? new Date(q.hasta) : undefined },
    },
    include: {
      vehiculo: { select: { codigo: true, nombre: true, medicion: true } },
      registradoPor: { select: { nombre: true } },
      evidencias: true,
    },
    orderBy: { fecha: "desc" },
    take: 500,
  });
  res.json(lista);
});

// POST /gastos  (multipart: campos + fotos[])
gastosRouter.post("/", upload.array("fotos", 5), async (req, res) => {
  const p = gastoSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.flatten() });
  const d = p.data;
  const files = (req.files as Express.Multer.File[]) ?? [];

  let alertaCombustible = false;
  let diagnosticoIA: string | undefined;

  const vehId = d.vehiculoId && Number(d.vehiculoId) > 0 ? Number(d.vehiculoId) : null;
  const esRep = d.categoria === "REPUESTO" || Boolean(d.esRepuesto);
  const estadoRep = esRep ? (vehId ? (d.estadoRepuesto || "COLOCADO") : "EN_STOCK") : undefined;

  // Detección de consumo anormal de combustible (posible sustracción)
  if (d.categoria === "COMBUSTIBLE" && d.galones && vehId) {
    const auditoria = await auditarConsumoCombustible({
      vehiculoId: vehId,
      galones: d.galones,
      monto: d.monto,
    });
    alertaCombustible = auditoria.alerta;
    diagnosticoIA = auditoria.diagnostico;
  }

  const gasto = await prisma.gasto.create({
    data: {
      ...d,
      vehiculoId: vehId,
      // Sin obra indicada, el gasto va a la obra donde trabaja la unidad
      obraId: d.obraId ?? (await obraActualDe(vehId)),
      esRepuesto: esRep,
      repuestoDetalle: d.repuestoDetalle || (esRep ? d.descripcion : undefined),
      estadoRepuesto: estadoRep,
      fechaInstalacion: (vehId && estadoRep === "COLOCADO") ? (d.fechaInstalacion ? new Date(d.fechaInstalacion) : new Date()) : null,
      alertaCombustible,
      diagnosticoIA,
      fecha: new Date(d.fecha),
      datosIA: d.datosIA ? (typeof d.datosIA === "string" ? JSON.parse(d.datosIA) : d.datosIA) : undefined,
      registradoPorId: req.usuario!.id,
      evidencias: {
        create: files.map((f) => ({
          url: urlDeUpload(f.path),
          nombre: f.originalname,
          mime: f.mimetype,
          tamano: f.size,
        })),
      },
    },
    include: { evidencias: true, vehiculo: { select: { codigo: true, nombre: true } } },
  });

  // Avisar a los encargados que hay un gasto por revisar
  const encargados = await prisma.usuario.findMany({ where: { rol: { in: ["ADMIN", "ENCARGADO"] }, activo: true } });
  const vehCodigo = gasto.vehiculo ? gasto.vehiculo.codigo : (estadoRep === "EN_STOCK" ? "📦 EN STOCK / ALMACÉN" : "GENERAL");
  for (const e of encargados) {
    await notificar(e.id, "GASTO_PENDIENTE", `Gasto pendiente - ${vehCodigo}`,
      `${req.usuario!.nombre} registró ${d.categoria} por S/ ${d.monto.toFixed(2)}${alertaCombustible ? ' [⚠️ ALERTA COMBUSTIBLE]' : ''}`, { gastoId: gasto.id, alertaCombustible });
  }
  res.status(201).json(gasto);
});

// POST /gastos/leer-boleta  (multipart: foto) -> Gemini devuelve los campos sugeridos
gastosRouter.post("/leer-boleta", upload.single("foto"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Falta la foto" });
  try {
    const datos = await leerBoleta(req.file.path, req.file.mimetype);
    const fotoUrl = urlDeUpload(req.file.path);
    res.json({ ...datos, fotoUrl });
  } catch (e: any) {
    res.status(502).json({ error: "No se pudo leer la boleta", detalle: e.message });
  }
});

// POST /gastos/cargar-combustible-foto -> Para obreros/conductores: solo toman foto al ticket del grifo y el sistema extrae TODO y registra automáticamente
gastosRouter.post("/cargar-combustible-foto", upload.single("foto"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Falta la foto de la boleta o ticket" });
  const vehiculoId = Number(req.body.vehiculoId);
  if (!vehiculoId) return res.status(400).json({ error: "Debe seleccionar el vehículo o maquinaria" });

  let datosIA: any = {};
  try {
    datosIA = await leerBoleta(req.file.path, req.file.mimetype);
  } catch (err: any) {
    console.warn("Lectura IA de boleta:", err.message);
  }

  // Prevalecen los valores de la IA salvo que el usuario haya enviado corrección manual
  let monto = req.body.monto ? Number(req.body.monto) : (datosIA.monto ? Number(datosIA.monto) : undefined);
  let galones = req.body.galones ? Number(req.body.galones) : (datosIA.galones ? Number(datosIA.galones) : undefined);
  let precioGalon = req.body.precioGalon ? Number(req.body.precioGalon) : (datosIA.precioGalon ? Number(datosIA.precioGalon) : undefined);

  // Reconciliación matemática si uno falta
  if (monto && !galones && precioGalon) galones = Number((monto / precioGalon).toFixed(2));
  if (galones && !monto && precioGalon) monto = Number((galones * precioGalon).toFixed(2));
  if (monto && galones && !precioGalon) precioGalon = Number((monto / galones).toFixed(2));

  const proveedor = req.body.proveedor || datosIA.proveedor || "Grifo / Estación de Servicios";
  const rucProveedor = req.body.rucProveedor || datosIA.rucProveedor || undefined;
  const numeroDocumento = req.body.numeroDocumento || datosIA.numeroDocumento || undefined;
  const descripcion = req.body.descripcion || datosIA.descripcion || "Abastecimiento de combustible";
  const fechaStr = req.body.fecha || datosIA.fecha || hoyLocal();
  const fecha = new Date(fechaStr);
  const lecturaEnCarga = req.body.lecturaEnCarga ? Number(req.body.lecturaEnCarga) : undefined;

  if (!monto || isNaN(monto)) {
    return res.status(400).json({
      ok: false,
      error: "No se pudo leer el monto en la foto de la boleta. Asegúrese de que la foto sea nítida o ingrese el monto manualmente.",
      datosIA,
    });
  }

  let alertaCombustible = false;
  let diagnosticoIA: string | undefined;

  if (galones && galones > 0) {
    const auditoria = await auditarConsumoCombustible({
      vehiculoId,
      galones,
      monto,
    });
    alertaCombustible = auditoria.alerta;
    diagnosticoIA = auditoria.diagnostico;
  }

  const fotoUrl = urlDeUpload(req.file.path);

  const latitud = req.body.latitud ? Number(req.body.latitud) : undefined;
  const longitud = req.body.longitud ? Number(req.body.longitud) : undefined;

  const gasto = await prisma.gasto.create({
    data: {
      vehiculoId,
      obraId: await obraActualDe(vehiculoId),
      fecha,
      categoria: "COMBUSTIBLE",
      monto,
      galones,
      precioGalon,
      proveedor,
      rucProveedor,
      numeroDocumento,
      tipoDocumento: datosIA.tipoDocumento || "BOLETA",
      descripcion,
      lecturaEnCarga,
      alertaCombustible,
      diagnosticoIA,
      datosIA: datosIA as any,
      latitud,
      longitud,
      registradoPorId: req.usuario!.id,
      evidencias: {
        create: [
          {
            url: fotoUrl,
            nombre: req.file.originalname,
            mime: req.file.mimetype,
            tamano: req.file.size,
          },
        ],
      },
    },
    include: { evidencias: true, vehiculo: { select: { codigo: true, nombre: true } } },
  });

  // Si se envió GPS del grifo, registrarlo en el historial de ubicación del vehículo para auditoría
  if (latitud && longitud) {
    await prisma.historialUbicacion.create({
      data: {
        vehiculoId,
        usuarioId: req.usuario!.id,
        latitud,
        longitud,
        evento: "CARGA_COMBUSTIBLE",
        creadoEn: new Date(),
      },
    });
    await prisma.vehiculo.update({
      where: { id: vehiculoId },
      data: { latitud, longitud, ultimaConexionGps: new Date() },
    });
  }

  // Notificar a encargados
  const encargados = await prisma.usuario.findMany({ where: { rol: { in: ["ADMIN", "ENCARGADO"] }, activo: true } });
  for (const e of encargados) {
    await notificar(
      e.id,
      "GASTO_PENDIENTE",
      `⛽ Petróleo Cargado - ${gasto.vehiculo ? gasto.vehiculo.codigo : 'Unidad ' + vehiculoId}`,
      `${req.usuario!.nombre} cargó ${galones || ''} gal en ${proveedor} por S/ ${monto.toFixed(2)}${alertaCombustible ? ' [⚠️ ALERTA CONSUMO]' : ''}`,
      { gastoId: gasto.id, alertaCombustible }
    );
  }

  res.status(201).json({
    ok: true,
    mensaje: "¡Carga de petróleo/gasolina registrada exitosamente desde la foto!",
    gasto,
    datosExtraidos: {
      proveedor,
      rucProveedor,
      galones,
      precioGalon,
      monto,
      numeroDocumento,
      fecha: fechaStr,
      alertaCombustible,
      diagnosticoIA,
      fotoUrl,
    },
  });
});

// PATCH /gastos/:id/revision  { estado: APROBADO|RECHAZADO, comentario }
gastosRouter.patch("/:id/revision", soloControl, async (req, res) => {
  const estado = req.body?.estado;
  if (!["APROBADO", "RECHAZADO"].includes(estado)) return res.status(400).json({ error: "Estado inválido" });
  const g = await prisma.gasto.update({
    where: { id: Number(req.params.id) },
    data: { estado, revisadoPorId: req.usuario!.id, revisadoEn: new Date(), comentarioRevision: req.body?.comentario },
    include: { vehiculo: { select: { codigo: true } } },
  });
  const codigoVeh = g.vehiculo ? g.vehiculo.codigo : "Stock / Almacén";
  await notificar(g.registradoPorId, estado === "APROBADO" ? "GASTO_APROBADO" : "GASTO_RECHAZADO",
    `Gasto ${estado.toLowerCase()} - ${codigoVeh}`,
    req.body?.comentario || `Tu gasto de S/ ${g.monto} fue ${estado.toLowerCase()}`, { gastoId: g.id });
  res.json(g);
});

// PATCH /gastos/:id/colocar-repuesto  { vehiculoId: number, fechaInstalacion?: string }
gastosRouter.patch("/:id/colocar-repuesto", soloControl, async (req, res) => {
  const gastoId = Number(req.params.id);
  const vehiculoId = Number(req.body.vehiculoId);
  if (!vehiculoId) return res.status(400).json({ error: "Debe seleccionar un vehículo válido para asignar el repuesto" });

  const veh = await prisma.vehiculo.findUnique({ where: { id: vehiculoId } });
  if (!veh) return res.status(404).json({ error: "Vehículo no encontrado" });

  const gasto = await prisma.gasto.findUnique({ where: { id: gastoId } });
  if (!gasto) return res.status(404).json({ error: "Repuesto/Gasto no encontrado" });

  const actualizado = await prisma.gasto.update({
    where: { id: gastoId },
    data: {
      vehiculoId,
      estadoRepuesto: "COLOCADO",
      fechaInstalacion: req.body.fechaInstalacion ? new Date(req.body.fechaInstalacion) : new Date(),
    },
    include: {
      vehiculo: { select: { id: true, codigo: true, nombre: true } },
    },
  });

  res.json({
    ok: true,
    mensaje: `Repuesto asignado y colocado exitosamente en ${veh.codigo} - ${veh.nombre}`,
    gasto: actualizado,
  });
});

// PATCH /gastos/:id/devolver-stock  -> retira el repuesto de la unidad y lo regresa al almacén
gastosRouter.patch("/:id/devolver-stock", soloControl, async (req, res) => {
  const gastoId = Number(req.params.id);
  const gasto = await prisma.gasto.findUnique({ where: { id: gastoId } });
  if (!gasto) return res.status(404).json({ error: "Repuesto/Gasto no encontrado" });
  if (gasto.categoria !== "REPUESTO" && !gasto.esRepuesto) {
    return res.status(400).json({ error: "El gasto no corresponde a un repuesto" });
  }

  const actualizado = await prisma.gasto.update({
    where: { id: gastoId },
    data: { vehiculoId: null, estadoRepuesto: "EN_STOCK", fechaInstalacion: null },
  });

  res.json({ ok: true, mensaje: "Repuesto devuelto al almacén", gasto: actualizado });
});

