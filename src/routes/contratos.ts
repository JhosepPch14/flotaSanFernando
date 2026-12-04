import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requiereAuth, soloControl } from "../middleware/auth";
import { hoyLocal } from "../lib/fechas";
import {
  avisarNuevoContrato, compararConAnterior, contratoEn, porDiaDeContrato, promedioHistorico,
  recalcularIngresosContrato, sugerenciaDesdeHistorial, usoPromedioDiario,
} from "../services/contratos";

export const contratosRouter = Router();
contratosRouter.use(requiereAuth, soloControl);

const DIA_MS = 86400000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const vacioANull = (v: unknown) => (v === "" || v === undefined ? null : v);
const fechaStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Fecha AAAA-MM-DD");

const contratoSchema = z
  .object({
    vehiculoId: z.coerce.number().int().positive(),
    cliente: z.string().trim().min(2, "Indica la empresa que alquila"),
    obraId: z.preprocess(vacioANull, z.coerce.number().int().positive().nullable()).optional(),
    modalidad: z.enum(["HORA", "DIA", "MES", "KM"]),
    tarifa: z.coerce.number().positive("La tarifa debe ser mayor a 0"),
    moneda: z.enum(["PEN", "USD"]).default("PEN"),
    tipoCambio: z.preprocess(vacioANull, z.coerce.number().positive().nullable()).optional(),
    minimoPorDia: z.preprocess(vacioANull, z.coerce.number().positive().nullable()).optional(),
    fechaInicio: fechaStr,
    fechaFin: z.preprocess(vacioANull, fechaStr.nullable()).optional(),
    generarIngresos: z.boolean().default(true),
    notas: z.preprocess(vacioANull, z.string().trim().nullable()).optional(),
  })
  .refine((d) => d.moneda === "PEN" || d.tipoCambio, { message: "Si el contrato es en dólares indica el tipo de cambio", path: ["tipoCambio"] })
  .refine((d) => !d.fechaFin || d.fechaFin >= d.fechaInicio, { message: "La fecha de fin no puede ser antes del inicio", path: ["fechaFin"] });

const incluir = { obra: { select: { id: true, nombre: true, cliente: true } }, creadoPor: { select: { nombre: true } } } as const;

// GET /contratos/resumen -> cada unidad de alquiler: contrato vigente, cuánto genera hoy por día y de dónde sale
contratosRouter.get("/resumen", async (_req, res) => {
  const hoy = new Date(hoyLocal());
  const vehiculos = await prisma.vehiculo.findMany({ where: { activo: true, proposito: "ALQUILER" }, orderBy: { codigo: "asc" } });
  const filas = await Promise.all(vehiculos.map(async (v) => {
    const contratos = await prisma.contratoAlquiler.findMany({ where: { vehiculoId: v.id }, include: incluir, orderBy: { fechaInicio: "desc" } });
    const vigente = contratoEn(contratos, hoy);
    const uso = await usoPromedioDiario(v.id, new Date(hoy.getTime() + DIA_MS));
    const historial = await promedioHistorico(v.id, new Date(hoy.getTime() + DIA_MS));
    const porDia = vigente ? porDiaDeContrato(vigente, hoy, uso) : v.tarifaAlquiler ? null : historial;
    const ingresosAuto = await prisma.ingreso.aggregate({ where: { vehiculoId: v.id, automatico: true }, _sum: { monto: true }, _count: true });
    return {
      vehiculo: { id: v.id, codigo: v.codigo, nombre: v.nombre, tipo: v.tipo, medicion: v.medicion, estadoOperativo: v.estadoOperativo, tarifaAlquiler: v.tarifaAlquiler ? Number(v.tarifaAlquiler) : null, tarifaPeriodo: v.tarifaPeriodo },
      vigente: vigente ? { ...vigente, tarifa: Number(vigente.tarifa), tipoCambio: vigente.tipoCambio ? Number(vigente.tipoCambio) : null, minimoPorDia: vigente.minimoPorDia ? Number(vigente.minimoPorDia) : null } : null,
      generaPorDia: porDia ? r2(porDia) : null,
      fuente: vigente ? "CONTRATO" : v.tarifaAlquiler ? (v.tarifaPeriodo === "MES" ? "TARIFA_MES" : "TARIFA_DIA") : historial ? "PROMEDIO" : "SIN_DATOS",
      promedioHistorico: historial ? r2(historial) : null,
      usoPromedio: uso ? r2(uso) : null,
      contratosRegistrados: contratos.length,
      ingresosAutomaticos: { cantidad: ingresosAuto._count, monto: Number(ingresosAuto._sum.monto ?? 0) },
    };
  }));
  res.json(filas);
});

// GET /contratos?vehiculoId= -> historial de contratos con cuánto generaba por día y la variación entre uno y otro
contratosRouter.get("/", async (req, res) => {
  const vehiculoId = req.query.vehiculoId ? Number(req.query.vehiculoId) : undefined;
  const contratos = await prisma.contratoAlquiler.findMany({
    where: vehiculoId ? { vehiculoId } : {},
    include: { ...incluir, vehiculo: true, _count: { select: { ingresos: true } } },
    orderBy: [{ vehiculoId: "asc" }, { fechaInicio: "desc" }],
  });
  const lista = await Promise.all(contratos.map(async (c) => {
    const comp = await compararConAnterior(c, c.vehiculo);
    const generado = await prisma.ingreso.aggregate({ where: { contratoId: c.id }, _sum: { monto: true } });
    const { vehiculo, ...resto } = c;
    return {
      ...resto,
      tarifa: Number(c.tarifa), tipoCambio: c.tipoCambio ? Number(c.tipoCambio) : null, minimoPorDia: c.minimoPorDia ? Number(c.minimoPorDia) : null,
      vehiculo: { id: vehiculo.id, codigo: vehiculo.codigo, nombre: vehiculo.nombre, medicion: vehiculo.medicion },
      vigente: !c.fechaFin || c.fechaFin >= new Date(hoyLocal()),
      comparacion: comp,
      ingresoGenerado: Number(generado._sum.monto ?? 0),
    };
  }));
  res.json(lista);
});

// GET /contratos/sugerencia/:vehiculoId -> lo que venía cobrando según su historial (para precargar el formulario)
contratosRouter.get("/sugerencia/:vehiculoId", async (req, res) => {
  const s = await sugerenciaDesdeHistorial(Number(req.params.vehiculoId));
  if (!s) return res.status(404).json({ error: "La unidad no existe" });
  res.json(s);
});

// GET /contratos/clientes -> empresas y obras conocidas (para autocompletar)
contratosRouter.get("/clientes", async (_req, res) => {
  const [obras, contratos] = await Promise.all([
    prisma.obra.findMany({ where: { activo: true }, select: { id: true, nombre: true, cliente: true }, orderBy: { nombre: "asc" } }),
    prisma.contratoAlquiler.findMany({ select: { cliente: true }, distinct: ["cliente"] }),
  ]);
  const clientes = [...new Set([...obras.map((o) => o.cliente).filter(Boolean), ...contratos.map((c) => c.cliente)])] as string[];
  res.json({ obras, clientes: clientes.sort() });
});

// POST /contratos -> nuevo contrato (otra empresa / otra tarifa). Cierra el anterior, compara y recalcula ingresos.
contratosRouter.post("/", async (req, res) => {
  const p = contratoSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message, detalle: p.error.flatten() });
  const d = p.data;
  const v = await prisma.vehiculo.findUnique({ where: { id: d.vehiculoId } });
  if (!v) return res.status(404).json({ error: "La unidad no existe" });

  const inicio = new Date(d.fechaInicio);
  let contrato;
  try {
  contrato = await prisma.$transaction(async (tx) => {
    // El contrato que seguía vigente termina el día anterior al nuevo
    await tx.contratoAlquiler.updateMany({
      where: { vehiculoId: v.id, fechaInicio: { lt: inicio }, OR: [{ fechaFin: null }, { fechaFin: { gte: inicio } }] },
      data: { fechaFin: new Date(inicio.getTime() - DIA_MS) },
    });
    const solapado = await tx.contratoAlquiler.findFirst({ where: { vehiculoId: v.id, fechaInicio: { gte: inicio, ...(d.fechaFin ? { lte: new Date(d.fechaFin) } : {}) } } });
    if (solapado) throw Object.assign(new Error(`Ya hay un contrato con ${solapado.cliente} que empieza el ${solapado.fechaInicio.toISOString().slice(0, 10)}. Edítalo o elige otra fecha.`), { status: 400 });
    return tx.contratoAlquiler.create({
      data: {
        vehiculoId: v.id, cliente: d.cliente, obraId: d.obraId ?? null, modalidad: d.modalidad, tarifa: d.tarifa,
        moneda: d.moneda, tipoCambio: d.moneda === "USD" ? d.tipoCambio : null, minimoPorDia: d.minimoPorDia ?? null,
        fechaInicio: inicio, fechaFin: d.fechaFin ? new Date(d.fechaFin) : null,
        generarIngresos: d.generarIngresos, notas: d.notas ?? null, creadoPorId: req.usuario!.id,
      },
    });
  });
  } catch (e: any) {
    return res.status(e.status ?? 500).json({ error: e.message });
  }

  // Jornadas ya registradas desde el inicio del contrato: se les genera su ingreso
  const ingresosGenerados = await recalcularIngresosContrato(v.id, inicio, contrato.fechaFin);
  const comparacion = await compararConAnterior(contrato, v);
  await avisarNuevoContrato(contrato, v, comparacion, req.usuario!.nombre);
  res.status(201).json({ contrato, comparacion, ingresosGenerados });
});

// PUT /contratos/:id -> corregir datos de un contrato (recalcula sus ingresos automáticos)
contratosRouter.put("/:id", async (req, res) => {
  const p = contratoSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message, detalle: p.error.flatten() });
  const d = p.data;
  const antes = await prisma.contratoAlquiler.findUnique({ where: { id: Number(req.params.id) } });
  if (!antes) return res.status(404).json({ error: "No existe" });
  const c = await prisma.contratoAlquiler.update({
    where: { id: antes.id },
    data: {
      cliente: d.cliente, obraId: d.obraId ?? null, modalidad: d.modalidad, tarifa: d.tarifa, moneda: d.moneda,
      tipoCambio: d.moneda === "USD" ? d.tipoCambio : null, minimoPorDia: d.minimoPorDia ?? null,
      fechaInicio: new Date(d.fechaInicio), fechaFin: d.fechaFin ? new Date(d.fechaFin) : null,
      generarIngresos: d.generarIngresos, notas: d.notas ?? null,
    },
  });
  // Recalcula todo el rango que cubría antes y el que cubre ahora
  const desde = new Date(Math.min(antes.fechaInicio.getTime(), c.fechaInicio.getTime()));
  const hasta = !antes.fechaFin || !c.fechaFin ? null : new Date(Math.max(antes.fechaFin.getTime(), c.fechaFin.getTime()));
  const ingresosGenerados = await recalcularIngresosContrato(c.vehiculoId, desde, hasta);
  res.json({ contrato: c, ingresosGenerados });
});

// POST /contratos/:id/terminar { fechaFin } -> la unidad dejó de estar alquilada a esa empresa
contratosRouter.post("/:id/terminar", async (req, res) => {
  const p = z.object({ fechaFin: fechaStr.optional() }).safeParse(req.body ?? {});
  if (!p.success) return res.status(400).json({ error: "Fecha inválida" });
  const c = await prisma.contratoAlquiler.findUnique({ where: { id: Number(req.params.id) } });
  if (!c) return res.status(404).json({ error: "No existe" });
  const fin = new Date(p.data.fechaFin ?? hoyLocal());
  if (fin < c.fechaInicio) return res.status(400).json({ error: "La fecha de fin no puede ser antes del inicio" });
  await prisma.contratoAlquiler.update({ where: { id: c.id }, data: { fechaFin: fin } });
  // Las jornadas posteriores ya no generan ingreso con este contrato
  await recalcularIngresosContrato(c.vehiculoId, new Date(fin.getTime() + DIA_MS), null);
  res.json({ ok: true });
});

// DELETE /contratos/:id -> contrato cargado por error: se borra junto con los ingresos que generó
contratosRouter.delete("/:id", async (req, res) => {
  const c = await prisma.contratoAlquiler.findUnique({ where: { id: Number(req.params.id) } });
  if (!c) return res.status(404).json({ error: "No existe" });
  await prisma.$transaction([
    prisma.ingreso.deleteMany({ where: { contratoId: c.id, automatico: true } }),
    prisma.ingreso.updateMany({ where: { contratoId: c.id }, data: { contratoId: null } }),
    prisma.contratoAlquiler.delete({ where: { id: c.id } }),
  ]);
  res.json({ ok: true });
});
