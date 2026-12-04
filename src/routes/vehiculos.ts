import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requiereAuth, soloControl } from "../middleware/auth";
import { abrirEstadia, cerrarEstadia, TIPO_POR_ESTADO } from "../services/taller";

export const vehiculosRouter = Router();
vehiculosRouter.use(requiereAuth);

const vehiculoSchema = z.object({
  codigo: z.string().min(1),
  nombre: z.string().min(1),
  tipo: z.enum(["CAMIONETA", "CAMION", "MAQUINARIA"]),
  medicion: z.enum(["KM", "HORAS"]),
  marca: z.string().optional(),
  modelo: z.string().optional(),
  anio: z.number().int().optional(),
  combustible: z.enum(["DIESEL", "GASOLINA", "GLP", "GNV"]).optional(),
  lecturaActual: z.number().nonnegative().optional(),
  estadoOperativo: z.enum(["EN_OBRA", "EN_TALLER", "PARADO", "EN_RUTA"]).optional(),
  ubicacionActual: z.string().optional(),
  proposito: z.enum(["ALQUILER", "ADMINISTRACION_OBRA"]).optional(),
  consumoEsperado: z.number().positive().optional(),
  tarifaAlquiler: z.number().nonnegative().nullable().optional(),
  tarifaPeriodo: z.enum(["DIA", "MES"]).optional(),
  conductorId: z.number().int().nullable().optional(),
});

// GET /vehiculos  -> conductores ven solo los suyos; control ve todos
vehiculosRouter.get("/", async (req, res) => {
  const esControl = req.usuario!.rol !== "CONDUCTOR";
  const lista = await prisma.vehiculo.findMany({
    where: esControl ? { activo: true } : { activo: true, conductorId: req.usuario!.id },
    include: {
      conductor: { select: { id: true, nombre: true, celular: true } },
      obraActual: { select: { id: true, nombre: true, cliente: true } },
      gastos: {
        select: { monto: true, categoria: true, esRepuesto: true },
      },
      registros: {
        select: { trabajado: true, horasJornada: true },
      },
    },
    orderBy: { codigo: "asc" },
  });

  const ahora = new Date();
  const enriquecidos = lista.map((v) => {
    const diffMs = ahora.getTime() - new Date(v.fechaEstado).getTime();
    const diasEnEstado = Math.max(0, Math.floor(diffMs / (1000 * 60 * 60 * 24)));
    const totalGasto = v.gastos.reduce((s, g) => s + Number(g.monto), 0);
    const totalRepuestos = v.gastos
      .filter((g) => g.categoria === "REPUESTO" || g.esRepuesto)
      .reduce((s, g) => s + Number(g.monto), 0);

    // Sumar horas trabajadas de las jornadas registradas
    const totalHorasTrabajadas = v.registros.reduce((acc, r) => {
      if (r.horasJornada) return acc + Number(r.horasJornada);
      if (v.medicion === "HORAS" && r.trabajado) return acc + Number(r.trabajado);
      return acc;
    }, 0);

    const totalKmTrabajados = v.registros.reduce((acc, r) => {
      if (v.medicion === "KM" && r.trabajado) return acc + Number(r.trabajado);
      return acc;
    }, 0);

    // Avance real del tablero (lectura final - inicial) y horas de reloj de las jornadas
    const totalTrabajadoTablero = v.registros.reduce((acc, r) => acc + Number(r.trabajado || 0), 0);
    const totalHorasJornada = v.registros.reduce((acc, r) => acc + Number(r.horasJornada || 0), 0);

    return {
      ...v,
      diasEnEstado,
      jornadasRegistradas: v.registros.length,
      totalTrabajadoTablero: Number(totalTrabajadoTablero.toFixed(1)),
      totalHorasJornada: Number(totalHorasJornada.toFixed(1)),
      totalGasto,
      totalRepuestos,
      totalHorasTrabajadas: Number(totalHorasTrabajadas.toFixed(1)),
      totalKmTrabajados: Number(totalKmTrabajados.toFixed(1)),
      gastos: undefined, // no enviar todo el array crudo
      registros: undefined,
    };
  });

  res.json(enriquecidos);
});

// GET /vehiculos/:id
vehiculosRouter.get("/:id", async (req, res) => {
  const v = await prisma.vehiculo.findUnique({
    where: { id: Number(req.params.id) },
    include: {
      conductor: { select: { id: true, nombre: true, celular: true } },
      documentos: true,
      mantenimientos: { orderBy: { fecha: "desc" }, take: 10 },
      gastos: {
        where: { categoria: "REPUESTO" },
        orderBy: { fecha: "desc" },
        take: 20,
      },
    },
  });
  if (!v) return res.status(404).json({ error: "No existe" });
  res.json(v);
});

// GET /vehiculos/:id/repuestos -> lista de repuestos comprados para esta máquina o camioneta
vehiculosRouter.get("/:id/repuestos", async (req, res) => {
  const id = Number(req.params.id);
  const repuestos = await prisma.gasto.findMany({
    where: { vehiculoId: id, categoria: "REPUESTO" },
    include: { registradoPor: { select: { nombre: true } } },
    orderBy: { fecha: "desc" },
  });
  const total = repuestos.reduce((s, r) => s + Number(r.monto), 0);
  res.json({ total, repuestos });
});

const cambioEstadoSchema = z.object({
  estadoOperativo: z.enum(["EN_OBRA", "EN_TALLER", "PARADO", "EN_RUTA"]),
  ubicacionActual: z.string().optional(),
  // Al quedar EN_OBRA: obra registrada donde trabajará
  obraId: z.number().int().positive().nullable().optional(),
  // Al entrar a taller o quedar parada:
  motivoTaller: z.enum(["AVERIA", "MANTENIMIENTO_PREVENTIVO", "MANTENIMIENTO_CORRECTIVO", "ACCIDENTE", "ESPERA_REPUESTOS", "REVISION_TECNICA", "SIN_OBRA", "SIN_CHOFER", "CLIMA_O_ACCESO", "OTRO"]).optional(),
  detalleTaller: z.string().optional().nullable(),
  fechaSalidaEstimada: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable().or(z.literal("")),
  // Al volver a trabajar:
  notaSalida: z.string().optional().nullable(),
});

// PATCH /vehiculos/:id/estado -> mover a taller, obra o parado (y reinicia contador de días)
// Entrar a taller o quedar parada abre un registro con su motivo (para medir lo que se deja de ganar);
// salir de ese estado lo cierra.
vehiculosRouter.patch("/:id/estado", soloControl, async (req, res) => {
  const p = cambioEstadoSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message, detalle: p.error.flatten() });
  const d = p.data;
  const id = Number(req.params.id);

  const actual = await prisma.vehiculo.findUnique({ where: { id } });
  if (!actual) return res.status(404).json({ error: "No existe" });
  const cambia = d.estadoOperativo !== actual.estadoOperativo;
  const tipoNuevo = TIPO_POR_ESTADO[d.estadoOperativo];
  const sale = cambia && !!TIPO_POR_ESTADO[actual.estadoOperativo];
  const entra = cambia && !!tipoNuevo;
  if (entra && !d.motivoTaller) {
    return res.status(400).json({ error: tipoNuevo === "TALLER" ? "Indica el motivo por el que la unidad entra a taller" : "Indica por qué la unidad queda parada" });
  }

  // Solo las unidades en obra quedan vinculadas a una obra; sin obra elegida, la ubicación es texto libre
  let obraActualId: number | null = null;
  let ubicacionActual = d.ubicacionActual;
  if (d.estadoOperativo === "EN_OBRA" && d.obraId) {
    const obra = await prisma.obra.findUnique({ where: { id: d.obraId } });
    if (!obra || !obra.activo) return res.status(400).json({ error: "La obra elegida no existe o ya fue cerrada" });
    obraActualId = obra.id;
    if (!ubicacionActual?.trim()) ubicacionActual = obra.nombre;
  }

  const v = await prisma.vehiculo.update({
    where: { id },
    data: {
      estadoOperativo: d.estadoOperativo,
      ubicacionActual,
      obraActualId,
      // Solo reinicia el contador de días si de verdad cambió de estado (no al corregir la ubicación)
      ...(cambia ? { fechaEstado: new Date() } : {}),
    },
  });

  if (sale) await cerrarEstadia(id, d.notaSalida);
  let estadia = null;
  if (entra) {
    estadia = await abrirEstadia(
      id,
      tipoNuevo!,
      { motivo: d.motivoTaller!, detalle: d.detalleTaller, taller: d.ubicacionActual, fechaSalidaEstimada: d.fechaSalidaEstimada || null },
      req.usuario!
    );
  }
  res.json({ ...v, estadia });
});

// POST /vehiculos  (solo control)
vehiculosRouter.post("/", soloControl, async (req, res) => {
  const p = vehiculoSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.flatten() });
  const v = await prisma.vehiculo.create({ data: p.data });
  res.status(201).json(v);
});

// PUT /vehiculos/:id  (solo control)
vehiculosRouter.put("/:id", soloControl, async (req, res) => {
  const p = vehiculoSchema.partial().safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.flatten() });

  const id = Number(req.params.id);
  if (p.data.conductorId !== undefined && p.data.conductorId !== null) {
    const vActual = await prisma.vehiculo.findUnique({
      where: { id },
      include: { conductor: { select: { id: true, nombre: true, activo: true } } },
    });
    if (vActual && vActual.conductor && vActual.conductor.activo && vActual.conductor.id !== p.data.conductorId) {
      return res.status(400).json({
        error: `La unidad ${vActual.codigo} ya está asignada al trabajador ${vActual.conductor.nombre}. Debes desvincularla de ${vActual.conductor.nombre} antes de reasignarla.`,
      });
    }
  }

  const antes = await prisma.vehiculo.findUnique({ where: { id }, select: { estadoOperativo: true } });
  const saleDeObra = p.data.estadoOperativo !== undefined && p.data.estadoOperativo !== "EN_OBRA";
  const v = await prisma.vehiculo.update({ where: { id }, data: { ...p.data, ...(saleDeObra ? { obraActualId: null } : {}) } });
  // Si por aquí la sacan de taller o de parada, se cierra su registro (si la ponen en ese estado, se abre solo al ver el panel)
  if (antes && antes.estadoOperativo !== v.estadoOperativo && TIPO_POR_ESTADO[antes.estadoOperativo]) await cerrarEstadia(id);
  res.json(v);
});

// DELETE /vehiculos/:id  -> baja lógica
vehiculosRouter.delete("/:id", soloControl, async (req, res) => {
  await prisma.vehiculo.update({ where: { id: Number(req.params.id) }, data: { activo: false } });
  res.json({ ok: true });
});
