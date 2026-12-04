import { Router } from "express";
import { z } from "zod";
import multer from "multer";
import path from "path";
import fs from "fs";
import { prisma } from "../lib/prisma";
import { requiereAuth } from "../middleware/auth";
import { env } from "../lib/env";
import { leerTablero } from "../services/gemini";
import { avisarMarcaTardia } from "../services/controlAsistencia";
import { hoyLocal, urlDeUpload } from "../lib/fechas";
import { generarIngresoDeJornada } from "../services/contratos";
import { obraActualDe } from "../services/obras";

export const registrosRouter = Router();
registrosRouter.use(requiereAuth);

// Configuración de almacenamiento para fotos de tableros (odómetros / horómetros)
const storageTableros = multer.diskStorage({
  destination: (_req, _file, cb) => {
    const mes = new Date().toISOString().slice(0, 7);
    const dir = path.join(env.UPLOADS_DIR, "tableros", mes);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || ".jpg";
    cb(null, `tablero-${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
  },
});
const uploadTablero = multer({
  storage: storageTableros,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, /^image\/(jpeg|png|webp)$/.test(file.mimetype)),
});

const schema = z.object({
  vehiculoId: z.number().int(),
  obraId: z.number().int().nullable().optional(),
  fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  horaInicio: z.string().optional(),
  horaFin: z.string().optional(),
  horasJornada: z.number().optional(),
  lecturaInicial: z.number().nonnegative(),
  lecturaFinal: z.number().nonnegative(),
  fotoTableroInicial: z.string().optional(),
  fotoTableroFinal: z.string().optional(),
  observaciones: z.string().optional(),
});

// GET /registros?vehiculoId=&desde=&hasta=
registrosRouter.get("/", async (req, res) => {
  const { vehiculoId, desde, hasta } = req.query as Record<string, string | undefined>;
  const lista = await prisma.registroDiario.findMany({
    where: {
      vehiculoId: vehiculoId ? Number(vehiculoId) : undefined,
      fecha: {
        gte: desde ? new Date(desde) : undefined,
        lte: hasta ? new Date(hasta) : undefined,
      },
    },
    include: {
      vehiculo: { select: { codigo: true, nombre: true, medicion: true } },
      usuario: { select: { nombre: true } },
      obra: { select: { nombre: true } },
    },
    orderBy: { fecha: "desc" },
    take: 500,
  });
  res.json(lista);
});

// POST /registros/leer-tablero -> OCR con Gemini para tableros
registrosRouter.post("/leer-tablero", uploadTablero.single("foto"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Falta la foto del tablero" });
  try {
    const datos = await leerTablero(req.file.path, req.file.mimetype);
    const fotoUrl = urlDeUpload(req.file.path);
    res.json({ ...datos, fotoUrl });
  } catch (e: any) {
    res.status(502).json({ error: "No se pudo leer el tablero", detalle: e.message });
  }
});

// POST /registros/iniciar-jornada -> Para obreros: asigna horaInicio automática exacta al enviar
registrosRouter.post("/iniciar-jornada", uploadTablero.single("foto"), async (req, res) => {
  const vehiculoId = Number(req.body.vehiculoId);
  let lecturaInicial = req.body.lecturaInicial ? Number(req.body.lecturaInicial) : undefined;
  const fechaStr = req.body.fecha || hoyLocal();
  const fecha = new Date(fechaStr);
  let fotoTableroInicial: string | undefined;

  if (req.file) {
    fotoTableroInicial = urlDeUpload(req.file.path);
    if (lecturaInicial === undefined || isNaN(lecturaInicial)) {
      try {
        const datosIA = await leerTablero(req.file.path, req.file.mimetype);
        if (datosIA.lectura !== undefined) {
          lecturaInicial = datosIA.lectura;
        }
      } catch (e) {
        console.warn("OCR tablero inicial falló:", e);
      }
    }
  }

  if (lecturaInicial === undefined || isNaN(lecturaInicial)) {
    const v = await prisma.vehiculo.findUnique({ where: { id: vehiculoId } });
    lecturaInicial = v ? Number(v.lecturaActual) : 0;
  }

  const horaInicio = new Date(); // Hora exacta automática del envío

  const latitud = req.body.latitud ? Number(req.body.latitud) : undefined;
  const longitud = req.body.longitud ? Number(req.body.longitud) : undefined;

  const regExistente = await prisma.registroDiario.findFirst({
    where: { vehiculoId, fecha },
  });
  const primeraMarca = !regExistente?.horaInicio;

  let reg;
  if (regExistente) {
    reg = await prisma.registroDiario.update({
      where: { id: regExistente.id },
      data: {
        horaInicio,
        lecturaInicial,
        fotoTableroInicial: fotoTableroInicial || regExistente.fotoTableroInicial,
        latitudInicio: latitud ?? regExistente.latitudInicio,
        longitudInicio: longitud ?? regExistente.longitudInicio,
      },
    });
  } else {
    reg = await prisma.registroDiario.create({
      data: {
        vehiculoId,
        fecha,
        horaInicio,
        lecturaInicial,
        lecturaFinal: lecturaInicial,
        trabajado: 0,
        fotoTableroInicial,
        latitudInicio: latitud,
        longitudInicio: longitud,
        usuarioId: req.usuario!.id,
        obraId: await obraActualDe(vehiculoId),
      },
    });
  }

  if (latitud && longitud) {
    await prisma.historialUbicacion.create({
      data: {
        vehiculoId,
        usuarioId: req.usuario!.id,
        latitud,
        longitud,
        evento: "INICIO_JORNADA",
        creadoEn: horaInicio,
      },
    });
    await prisma.vehiculo.update({
      where: { id: vehiculoId },
      data: { latitud, longitud, ultimaConexionGps: horaInicio },
    });
  }

  if (primeraMarca && req.usuario!.rol === "CONDUCTOR") {
    avisarMarcaTardia(req.usuario!.id, req.usuario!.nombre, horaInicio).catch((e) =>
      console.warn("Aviso de tardanza falló:", (e as Error).message)
    );
  }

  res.status(201).json({
    ok: true,
    mensaje: "Jornada iniciada con éxito",
    horaInicio: horaInicio.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    lecturaInicial,
    reg,
  });
});

// POST /registros/culminar-jornada -> Para obreros: asigna horaFin automática exacta al enviar y calcula horas trabajadas
registrosRouter.post("/culminar-jornada", uploadTablero.single("foto"), async (req, res) => {
  const vehiculoId = Number(req.body.vehiculoId);
  let lecturaFinal = req.body.lecturaFinal ? Number(req.body.lecturaFinal) : undefined;
  const fechaStr = req.body.fecha || hoyLocal();
  const fecha = new Date(fechaStr);
  let fotoTableroFinal: string | undefined;

  if (req.file) {
    fotoTableroFinal = urlDeUpload(req.file.path);
    if (lecturaFinal === undefined || isNaN(lecturaFinal)) {
      try {
        const datosIA = await leerTablero(req.file.path, req.file.mimetype);
        if (datosIA.lectura !== undefined) {
          lecturaFinal = datosIA.lectura;
        }
      } catch (e) {
        console.warn("OCR tablero final falló:", e);
      }
    }
  }

  if (lecturaFinal === undefined || isNaN(lecturaFinal)) {
    return res.status(400).json({ error: "Debe ingresar o fotografiar la lectura final del tablero" });
  }

  const horaFin = new Date(); // Hora exacta automática del envío

  const regExistente = await prisma.registroDiario.findFirst({
    where: { vehiculoId, fecha },
  });

  const lecturaInicial = regExistente ? Number(regExistente.lecturaInicial) : lecturaFinal;
  const trabajado = Math.max(0, lecturaFinal - lecturaInicial);

  let horasJornada: number | undefined;
  if (regExistente?.horaInicio) {
    const diffMs = horaFin.getTime() - new Date(regExistente.horaInicio).getTime();
    horasJornada = Number((diffMs / (1000 * 3600)).toFixed(2));
  }

  const latitud = req.body.latitud ? Number(req.body.latitud) : undefined;
  const longitud = req.body.longitud ? Number(req.body.longitud) : undefined;
  const observaciones = typeof req.body.observaciones === "string" && req.body.observaciones.trim()
    ? req.body.observaciones.trim().slice(0, 1000)
    : undefined;

  let reg;
  if (regExistente) {
    reg = await prisma.registroDiario.update({
      where: { id: regExistente.id },
      data: {
        horaFin,
        observaciones: observaciones ?? regExistente.observaciones,
        horasJornada,
        lecturaFinal,
        trabajado,
        fotoTableroFinal: fotoTableroFinal || regExistente.fotoTableroFinal,
        latitudFin: latitud ?? regExistente.latitudFin,
        longitudFin: longitud ?? regExistente.longitudFin,
      },
    });
  } else {
    reg = await prisma.registroDiario.create({
      data: {
        vehiculoId,
        fecha,
        horaFin,
        horasJornada,
        lecturaInicial,
        lecturaFinal,
        trabajado,
        fotoTableroFinal,
        latitudFin: latitud,
        longitudFin: longitud,
        usuarioId: req.usuario!.id,
        observaciones,
        obraId: await obraActualDe(vehiculoId),
      },
    });
  }

  if (latitud && longitud) {
    await prisma.historialUbicacion.create({
      data: {
        vehiculoId,
        usuarioId: req.usuario!.id,
        latitud,
        longitud,
        evento: "FIN_JORNADA",
        creadoEn: horaFin,
      },
    });
    await prisma.vehiculo.update({
      where: { id: vehiculoId },
      data: { latitud, longitud, ultimaConexionGps: horaFin },
    });
  }

  await prisma.vehiculo.updateMany({
    where: { id: vehiculoId, lecturaActual: { lt: lecturaFinal } },
    data: { lecturaActual: lecturaFinal },
  });

  // Ingreso del día según el contrato de alquiler vigente (si lo hay); nunca bloquea el cierre de la jornada
  await generarIngresoDeJornada(reg.id);

  res.json({
    ok: true,
    mensaje: "Jornada culminada con éxito",
    horaFin: horaFin.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    lecturaFinal,
    trabajado,
    horasJornada,
    reg,
  });
});

// POST /registros  -> crea o reemplaza el registro del día manual completo
registrosRouter.post("/", async (req, res) => {
  const p = schema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.flatten() });
  const d = p.data;
  if (d.lecturaFinal < d.lecturaInicial)
    return res.status(400).json({ error: "La lectura final no puede ser menor a la inicial" });

  const trabajado = d.lecturaFinal - d.lecturaInicial;
  const fecha = new Date(d.fecha);
  const horaInicio = d.horaInicio ? new Date(`${d.fecha}T${d.horaInicio}`) : undefined;
  const horaFin = d.horaFin ? new Date(`${d.fecha}T${d.horaFin}`) : undefined;

  const reg = await prisma.$transaction(async (tx) => {
    const regExistente = await tx.registroDiario.findFirst({
      where: { vehiculoId: d.vehiculoId, fecha },
    });

    let r;
    if (regExistente) {
      r = await tx.registroDiario.update({
        where: { id: regExistente.id },
        data: { ...d, fecha, horaInicio, horaFin, trabajado, usuarioId: req.usuario!.id },
      });
    } else {
      r = await tx.registroDiario.create({
        data: { ...d, fecha, horaInicio, horaFin, trabajado, usuarioId: req.usuario!.id },
      });
    }

    // Actualiza el acumulado del vehículo si esta lectura es la más alta
    await tx.vehiculo.updateMany({
      where: { id: d.vehiculoId, lecturaActual: { lt: d.lecturaFinal } },
      data: { lecturaActual: d.lecturaFinal },
    });
    return r;
  });
  await generarIngresoDeJornada(reg.id);
  res.status(201).json(reg);
});
