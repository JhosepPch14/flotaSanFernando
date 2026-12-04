import { Router } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import multer from "multer";
import path from "path";
import fs from "fs";
import { requiereAuth, soloControl } from "../middleware/auth";
import { env } from "../lib/env";
import { CAMPOS_FOTO, CampoFoto, CATEGORIAS_LICENCIA, estadoLicencia, rutaPrivada } from "../services/informePersonal";

export const usuariosRouter = Router();
usuariosRouter.use(requiereAuth);

// Fotos de DNI y licencia: carpeta PRIVADA (fuera de /uploads, que es público), una subcarpeta por trabajador
const uploadDocumentos = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => {
      const dir = path.join(env.PRIVADOS_DIR, "personal", String(Number(req.params.id)));
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (_req, file, cb) => {
      const ext = (path.extname(file.originalname).toLowerCase() || ".jpg").replace(/[^.a-z0-9]/g, "");
      cb(null, `${file.fieldname}-${Date.now()}${ext}`);
    },
  }),
  limits: { fileSize: 8 * 1024 * 1024, files: 4 },
  fileFilter: (_req, file, cb) => cb(null, CAMPOS_FOTO.includes(file.fieldname as CampoFoto) && /^image\/(jpeg|png|webp)$/.test(file.mimetype)),
});

const borrarPrivado = (relativa: string | null | undefined) => {
  const abs = relativa ? rutaPrivada(relativa) : null;
  if (abs) fs.promises.unlink(abs).catch(() => {});
};

// GET /usuarios -> lista de usuarios con sus unidades asignadas y estado
usuariosRouter.get("/", async (req, res) => {
  const soloActivos = req.query.todos !== "true";
  const lista = await prisma.usuario.findMany({
    where: soloActivos ? { activo: true } : undefined,
    select: {
      id: true,
      nombre: true,
      dni: true,
      celular: true,
      rol: true,
      activo: true,
      creadoEn: true,
      licenciaNumero: true,
      licenciaCategoria: true,
      licenciaEmision: true,
      licenciaVencimiento: true,
      dniFotoFrente: true,
      dniFotoReverso: true,
      licenciaFotoFrente: true,
      licenciaFotoReverso: true,
      vehiculosAsignados: {
        where: { activo: true },
        select: { id: true, codigo: true, nombre: true, tipo: true, medicion: true },
      },
      _count: {
        select: { registros: true, gastos: true },
      },
    },
    orderBy: { nombre: "asc" },
  });
  const esControl = req.usuario!.rol !== "CONDUCTOR";

  // Consultar fecha del último registro de cada usuario
  const ultimosRegistros = await prisma.registroDiario.groupBy({
    by: ["usuarioId"],
    _max: { fecha: true },
  });
  const mapUltFecha: Record<number, string> = {};
  ultimosRegistros.forEach((u) => {
    if (u._max.fecha) {
      mapUltFecha[u.usuarioId] = u._max.fecha.toISOString().split("T")[0];
    }
  });

  const hoyDate = new Date(new Date().toISOString().split("T")[0] + "T00:00:00.000Z");

  const enriquecidos = lista.map((u) => {
    const ultFecha = mapUltFecha[u.id];
    let diasInactivo = 999;
    let estadoActividad = "SIN REGISTROS";

    if (ultFecha) {
      const diffMs = hoyDate.getTime() - new Date(`${ultFecha}T00:00:00.000Z`).getTime();
      diasInactivo = Math.max(0, Math.floor(diffMs / (1000 * 60 * 60 * 24)));
      if (diasInactivo === 0) {
        estadoActividad = "AL DÍA (HOY)";
      } else if (diasInactivo === 1) {
        estadoActividad = "REPORTÓ AYER";
      } else {
        estadoActividad = `${diasInactivo} DÍAS SIN REPORTAR`;
      }
    }

    // Licencia y documentos: solo los ve control. Nunca se envía la ruta del archivo, solo si existe.
    const { dniFotoFrente, dniFotoReverso, licenciaFotoFrente, licenciaFotoReverso,
      licenciaNumero, licenciaCategoria, licenciaEmision, licenciaVencimiento, ...base } = u;
    const documentos = esControl
      ? {
          licencia: {
            numero: licenciaNumero, categoria: licenciaCategoria,
            emision: licenciaEmision ? licenciaEmision.toISOString().slice(0, 10) : null,
            vencimiento: licenciaVencimiento ? licenciaVencimiento.toISOString().slice(0, 10) : null,
            ...estadoLicencia(licenciaVencimiento),
          },
          fotos: { dniFotoFrente: !!dniFotoFrente, dniFotoReverso: !!dniFotoReverso, licenciaFotoFrente: !!licenciaFotoFrente, licenciaFotoReverso: !!licenciaFotoReverso },
        }
      : {};
    return {
      ...base,
      ...documentos,
      unidadAsignada: u.vehiculosAsignados[0] || null,
      ultimoReporte: ultFecha || null,
      diasInactivo,
      estadoActividad,
    };
  });

  res.json(enriquecidos);
});

// Datos de licencia (opcionales). Fechas AAAA-MM-DD; vacío = sin dato.
const fechaOpcional = z.preprocess((v) => (v === "" ? null : v), z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Fecha AAAA-MM-DD").nullable()).optional();
const licenciaSchema = {
  licenciaNumero: z.preprocess((v) => (v === "" ? null : v), z.string().trim().max(20).nullable()).optional(),
  licenciaCategoria: z.preprocess((v) => (v === "" ? null : v), z.enum(CATEGORIAS_LICENCIA as [string, ...string[]]).nullable()).optional(),
  licenciaEmision: fechaOpcional,
  licenciaVencimiento: fechaOpcional,
};
const aFechas = <T extends Record<string, any>>(d: T) => ({
  ...d,
  ...(d.licenciaEmision !== undefined ? { licenciaEmision: d.licenciaEmision ? new Date(d.licenciaEmision) : null } : {}),
  ...(d.licenciaVencimiento !== undefined ? { licenciaVencimiento: d.licenciaVencimiento ? new Date(d.licenciaVencimiento) : null } : {}),
});
// Lo que se devuelve de un usuario: nunca el hash de la contraseña ni rutas de archivos privados
const selectPublico = {
  id: true, nombre: true, dni: true, celular: true, rol: true, activo: true,
  licenciaNumero: true, licenciaCategoria: true, licenciaEmision: true, licenciaVencimiento: true,
  vehiculosAsignados: { select: { id: true, codigo: true, nombre: true, tipo: true, medicion: true } },
} as const;

const usuarioCrearSchema = z.object({
  nombre: z.string().min(2, "El nombre debe tener al menos 2 caracteres"),
  dni: z.string().trim().regex(/^\d{8}$/, "El DNI debe tener exactamente 8 dígitos"),
  celular: z.string().min(6, "El número de celular debe ser válido"),
  clave: z.string().min(4, "La contraseña/PIN debe tener mínimo 4 caracteres"),
  rol: z.enum(["ADMIN", "ENCARGADO", "CONDUCTOR"]).default("CONDUCTOR"),
  vehiculoId: z.number().int().positive().nullable().optional(),
  ...licenciaSchema,
});

// POST /usuarios (solo control): crear trabajador y asignarle unidad
usuariosRouter.post("/", soloControl, async (req, res) => {
  const p = usuarioCrearSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.flatten() });
  const { clave, vehiculoId, ...resto } = p.data;

  // Verificar si DNI ya existe
  const existeDni = await prisma.usuario.findUnique({ where: { dni: resto.dni } });
  if (existeDni) {
    return res.status(400).json({ error: `El DNI ${resto.dni} ya está registrado para ${existeDni.nombre}` });
  }

  // Verificar si celular ya existe
  const existe = await prisma.usuario.findUnique({ where: { celular: resto.celular } });
  if (existe) {
    return res.status(400).json({ error: `El celular ${resto.celular} ya está registrado para ${existe.nombre}` });
  }

  // Si se asignó un vehículo, validar que no esté asignado a otro trabajador activo
  if (vehiculoId) {
    const v = await prisma.vehiculo.findUnique({
      where: { id: vehiculoId },
      include: {
        conductor: { select: { id: true, nombre: true, activo: true } },
      },
    });
    if (!v) {
      return res.status(400).json({ error: "La unidad seleccionada no existe." });
    }
    if (v.conductor && v.conductor.activo) {
      return res.status(400).json({
        error: `La unidad ${v.codigo} (${v.nombre}) ya está asignada a ${v.conductor.nombre}. Debes desvincularla de ${v.conductor.nombre} antes de poder asignarla a otro trabajador.`,
      });
    }
  }

  const u = await prisma.usuario.create({
    data: {
      ...aFechas(resto),
      passwordHash: await bcrypt.hash(clave, 10),
    },
    select: { id: true, nombre: true, dni: true, celular: true, rol: true, activo: true },
  });

  // Si se asignó un vehículo, vincularlo
  if (vehiculoId) {
    await prisma.vehiculo.update({
      where: { id: vehiculoId },
      data: { conductorId: u.id },
    });
  }

  // Devolver usuario con unidad asignada (sin el hash de la contraseña)
  const completo = await prisma.usuario.findUnique({ where: { id: u.id }, select: selectPublico });

  res.status(201).json(completo);
});

const usuarioEditarSchema = z.object({
  nombre: z.string().min(2).optional(),
  dni: z.string().trim().regex(/^\d{8}$/, "El DNI debe tener exactamente 8 dígitos").optional(),
  celular: z.string().min(6).optional(),
  clave: z.string().min(4).optional().nullable(),
  rol: z.enum(["ADMIN", "ENCARGADO", "CONDUCTOR"]).optional(),
  activo: z.boolean().optional(),
  vehiculoId: z.number().int().positive().nullable().optional(),
  ...licenciaSchema,
});

// PUT /usuarios/:id (solo control): editar trabajador y cambiar unidad asignada
usuariosRouter.put("/:id", soloControl, async (req, res) => {
  const id = Number(req.params.id);
  const p = usuarioEditarSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.flatten() });
  const { clave, vehiculoId, ...resto } = p.data;

  // Si se intenta asignar una unidad, validar que no esté asignada a OTRO trabajador activo
  if (vehiculoId) {
    const v = await prisma.vehiculo.findUnique({
      where: { id: vehiculoId },
      include: {
        conductor: { select: { id: true, nombre: true, activo: true } },
      },
    });
    if (!v) {
      return res.status(400).json({ error: "La unidad seleccionada no existe." });
    }
    if (v.conductor && v.conductor.activo && v.conductor.id !== id) {
      return res.status(400).json({
        error: `La unidad ${v.codigo} (${v.nombre}) ya está asignada al trabajador ${v.conductor.nombre}. Debes desvincularla de ${v.conductor.nombre} antes de poder asignarla a este trabajador.`,
      });
    }
  }

  const dataActualizar: any = aFechas(resto);
  if (clave && clave.trim().length >= 4) {
    dataActualizar.passwordHash = await bcrypt.hash(clave.trim(), 10);
  }

  // Verificar DNI único si se modifica
  if (resto.dni) {
    const existe = await prisma.usuario.findFirst({
      where: { dni: resto.dni, id: { not: id } },
    });
    if (existe) {
      return res.status(400).json({ error: `El DNI ${resto.dni} ya está en uso por ${existe.nombre}` });
    }
  }

  // Verificar celular único si se modifica
  if (resto.celular) {
    const existe = await prisma.usuario.findFirst({
      where: { celular: resto.celular, id: { not: id } },
    });
    if (existe) {
      return res.status(400).json({ error: `El celular ${resto.celular} ya está en uso por ${existe.nombre}` });
    }
  }

  await prisma.usuario.update({
    where: { id },
    data: dataActualizar,
  });

  // Actualizar asignación de vehículo
  if (vehiculoId !== undefined) {
    // Liberar asignaciones anteriores de este usuario
    await prisma.vehiculo.updateMany({
      where: { conductorId: id },
      data: { conductorId: null },
    });

    if (vehiculoId) {
      // Asignar el nuevo vehículo
      await prisma.vehiculo.update({
        where: { id: vehiculoId },
        data: { conductorId: id },
      });
    }
  }

  const completo = await prisma.usuario.findUnique({ where: { id }, select: selectPublico });

  res.json(completo);
});

// POST /usuarios/:id/desvincular-unidad (solo control): desvincular unidad actual
usuariosRouter.post("/:id/desvincular-unidad", soloControl, async (req, res) => {
  const id = Number(req.params.id);
  const v = await prisma.vehiculo.findFirst({ where: { conductorId: id } });
  if (!v) {
    return res.status(400).json({ error: "Este trabajador no tiene ninguna unidad asignada actualmente." });
  }
  await prisma.vehiculo.update({
    where: { id: v.id },
    data: { conductorId: null },
  });
  res.json({ ok: true, mensaje: `Unidad ${v.codigo} (${v.nombre}) desvinculada exitosamente del trabajador.` });
});

// POST /usuarios/:id/documentos (multipart: dniFotoFrente, dniFotoReverso, licenciaFotoFrente, licenciaFotoReverso)
// Reemplaza las fotos enviadas y borra las anteriores.
usuariosRouter.post("/:id/documentos", soloControl, uploadDocumentos.fields(CAMPOS_FOTO.map((name) => ({ name, maxCount: 1 }))), async (req, res) => {
  const id = Number(req.params.id);
  const archivos = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
  const u = await prisma.usuario.findUnique({ where: { id } });
  if (!u) {
    Object.values(archivos).flat().forEach((f) => fs.promises.unlink(f.path).catch(() => {}));
    return res.status(404).json({ error: "El trabajador no existe" });
  }
  const data: Partial<Record<CampoFoto, string>> = {};
  for (const campo of CAMPOS_FOTO) {
    const f = archivos[campo]?.[0];
    if (!f) continue;
    data[campo] = path.relative(path.resolve(env.PRIVADOS_DIR), path.resolve(f.path)).replace(/\\/g, "/");
    borrarPrivado(u[campo]);
  }
  if (!Object.keys(data).length) return res.status(400).json({ error: "Sube al menos una foto (JPG, PNG o WEBP, máx. 8 MB)" });
  await prisma.usuario.update({ where: { id }, data });
  res.json({ ok: true, actualizados: Object.keys(data) });
});

// GET /usuarios/:id/documentos/:campo -> la foto (solo control o el propio trabajador)
usuariosRouter.get("/:id/documentos/:campo", async (req, res) => {
  const id = Number(req.params.id);
  const campo = req.params.campo as CampoFoto;
  if (!CAMPOS_FOTO.includes(campo)) return res.status(400).json({ error: "Documento inválido" });
  if (req.usuario!.rol === "CONDUCTOR" && req.usuario!.id !== id) return res.status(403).json({ error: "Sin permiso" });
  const u = await prisma.usuario.findUnique({ where: { id }, select: { [campo]: true } as any });
  const abs = (u as any)?.[campo] ? rutaPrivada((u as any)[campo]) : null;
  if (!abs) return res.status(404).json({ error: "Sin foto registrada" });
  res.setHeader("Cache-Control", "private, no-store");
  res.sendFile(abs);
});

// DELETE /usuarios/:id/documentos/:campo
usuariosRouter.delete("/:id/documentos/:campo", soloControl, async (req, res) => {
  const id = Number(req.params.id);
  const campo = req.params.campo as CampoFoto;
  if (!CAMPOS_FOTO.includes(campo)) return res.status(400).json({ error: "Documento inválido" });
  const u = await prisma.usuario.findUnique({ where: { id } });
  if (!u) return res.status(404).json({ error: "No existe" });
  borrarPrivado(u[campo]);
  await prisma.usuario.update({ where: { id }, data: { [campo]: null } });
  res.json({ ok: true });
});

// PATCH /usuarios/:id/clave { clave }
usuariosRouter.patch("/:id/clave", soloControl, async (req, res) => {
  const clave = String(req.body?.clave ?? "");
  if (clave.length < 4) return res.status(400).json({ error: "La contraseña/PIN debe tener mínimo 4 caracteres" });
  await prisma.usuario.update({
    where: { id: Number(req.params.id) },
    data: { passwordHash: await bcrypt.hash(clave, 10) },
  });
  res.json({ ok: true, mensaje: "Contraseña actualizada exitosamente" });
});

// DELETE /usuarios/:id -> desactiva y libera vehículos
usuariosRouter.delete("/:id", soloControl, async (req, res) => {
  const id = Number(req.params.id);
  // Liberar vehículos asignados
  await prisma.vehiculo.updateMany({
    where: { conductorId: id },
    data: { conductorId: null },
  });
  await prisma.usuario.update({
    where: { id },
    data: { activo: false },
  });
  res.json({ ok: true, mensaje: "Trabajador desactivado y unidad desvinculada" });
});
