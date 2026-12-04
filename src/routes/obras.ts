import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requiereAuth, soloControl } from "../middleware/auth";
import { excelInformeObra, fichaObra, pdfInformeObra, type FichaObra } from "../services/informeObra";

export const obrasRouter = Router();
obrasRouter.use(requiereAuth);

const r2 = (n: number) => Math.round(n * 100) / 100;
const vacioANull = (v: unknown) => (v === "" || v === undefined ? null : v);
const textoOpc = z.preprocess(vacioANull, z.string().trim().nullable()).optional();
const fechaOpc = z.preprocess(vacioANull, z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Fecha AAAA-MM-DD").nullable()).optional();

const obraSchema = z
  .object({
    nombre: z.string().trim().min(2, "Indica el nombre de la obra"),
    cliente: textoOpc,
    ubicacion: textoOpc,
    responsable: textoOpc,
    telefono: textoOpc,
    fechaInicio: fechaOpc,
    fechaFin: fechaOpc,
    notas: textoOpc,
  })
  .refine((d) => !d.fechaInicio || !d.fechaFin || d.fechaFin >= d.fechaInicio, {
    message: "La fecha de fin no puede ser antes del inicio",
    path: ["fechaFin"],
  });

const aFecha = (s: string | null | undefined) => (s ? new Date(`${s}T00:00:00.000Z`) : s);

function datosObra(d: z.infer<typeof obraSchema> | Partial<z.infer<typeof obraSchema>>) {
  const { fechaInicio, fechaFin, ...resto } = d;
  return {
    ...resto,
    ...(fechaInicio !== undefined ? { fechaInicio: aFecha(fechaInicio) } : {}),
    ...(fechaFin !== undefined ? { fechaFin: aFecha(fechaFin) } : {}),
  };
}

// GET /obras?todas=1 -> obras (activas por defecto) con las unidades que tienen ahora y lo que generaron/gastaron
obrasRouter.get("/", async (req, res) => {
  const todas = req.query.todas === "1";
  const obras = await prisma.obra.findMany({
    where: todas ? {} : { activo: true },
    include: {
      vehiculos: {
        where: { activo: true, estadoOperativo: "EN_OBRA" },
        select: { id: true, codigo: true, nombre: true },
        orderBy: { codigo: "asc" },
      },
      _count: { select: { registros: true, contratos: true } },
    },
    orderBy: [{ activo: "desc" }, { nombre: "asc" }],
  });

  const ids = obras.map((o) => o.id);
  const [ingresos, gastos] = await Promise.all([
    prisma.ingreso.groupBy({ by: ["obraId"], where: { obraId: { in: ids } }, _sum: { monto: true } }),
    prisma.gasto.groupBy({ by: ["obraId"], where: { obraId: { in: ids }, estado: { not: "RECHAZADO" } }, _sum: { monto: true } }),
  ]);
  const sumaDe = (lista: { obraId: number | null; _sum: { monto: unknown } }[], id: number) =>
    r2(Number(lista.find((x) => x.obraId === id)?._sum.monto ?? 0));

  res.json(
    obras.map(({ _count, ...o }) => ({
      ...o,
      jornadas: _count.registros,
      contratos: _count.contratos,
      totalIngresos: sumaDe(ingresos, o.id),
      totalGastos: sumaDe(gastos, o.id),
    }))
  );
});

// POST /obras -> registrar una obra nueva
obrasRouter.post("/", soloControl, async (req, res) => {
  const p = obraSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message, detalle: p.error.flatten() });
  const repetida = await prisma.obra.findFirst({ where: { nombre: p.data.nombre, activo: true } });
  if (repetida) return res.status(400).json({ error: `Ya existe una obra activa llamada "${p.data.nombre}"` });
  const obra = await prisma.obra.create({ data: datosObra(p.data) as any });
  res.status(201).json(obra);
});

// PUT /obras/:id -> corregir datos (si cambia el nombre, se actualiza la ubicación de sus unidades)
obrasRouter.put("/:id", soloControl, async (req, res) => {
  const id = Number(req.params.id);
  const p = obraSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message, detalle: p.error.flatten() });
  const antes = await prisma.obra.findUnique({ where: { id } });
  if (!antes) return res.status(404).json({ error: "No existe" });

  const obra = await prisma.obra.update({ where: { id }, data: datosObra(p.data) as any });
  if (antes.nombre !== obra.nombre) {
    await prisma.vehiculo.updateMany({
      where: { obraActualId: id, ubicacionActual: antes.nombre },
      data: { ubicacionActual: obra.nombre },
    });
  }
  res.json(obra);
});

// POST /obras/:id/cerrar -> la obra terminó (se conserva su historial). No se puede con unidades trabajando en ella.
obrasRouter.post("/:id/cerrar", soloControl, async (req, res) => {
  const id = Number(req.params.id);
  const enObra = await prisma.vehiculo.findMany({
    where: { obraActualId: id, activo: true, estadoOperativo: "EN_OBRA" },
    select: { codigo: true },
  });
  if (enObra.length) {
    return res.status(400).json({
      error: `Aún trabajan en esta obra: ${enObra.map((v) => v.codigo).join(", ")}. Muévelas a otra obra o déjalas paradas antes de cerrarla.`,
    });
  }
  const obra = await prisma.obra.update({ where: { id }, data: { activo: false } });
  await prisma.vehiculo.updateMany({ where: { obraActualId: id }, data: { obraActualId: null } });
  res.json(obra);
});

// POST /obras/:id/reabrir
obrasRouter.post("/:id/reabrir", soloControl, async (req, res) => {
  const obra = await prisma.obra.update({ where: { id: Number(req.params.id) }, data: { activo: true } });
  res.json(obra);
});

// Informe de obra: todo lo de la obra (unidades, personal, gastos y en qué, ingresos, jornadas, incidentes).
// Sin desde/hasta abarca toda la obra: desde su inicio hasta hoy (o hasta su último movimiento si ya cerró).
const rangoInforme = z.object({
  desde: z.preprocess(vacioANull, z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable()).optional(),
  hasta: z.preprocess(vacioANull, z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable()).optional(),
});
async function fichaDesdeReq(req: Request, res: Response) {
  const id = Number(req.params.id);
  const p = rangoInforme.safeParse(req.query);
  if (!p.success) { res.status(400).json({ error: "Fechas inválidas (AAAA-MM-DD)" }); return null; }
  if (p.data.desde && p.data.hasta && p.data.hasta < p.data.desde) { res.status(400).json({ error: "La fecha final no puede ser antes de la inicial" }); return null; }
  if (!(await prisma.obra.findUnique({ where: { id } }))) { res.status(404).json({ error: "No existe la obra" }); return null; }
  return fichaObra(id, { desde: p.data.desde ?? undefined, hasta: p.data.hasta ?? undefined });
}
const nombreArchivo = (f: FichaObra, ext: string) =>
  `informe_obra_${f.obra.nombre.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^\w]+/g, "_").replace(/^_|_$/g, "").slice(0, 50)}_${f.periodo.desde}_${f.periodo.hasta}.${ext}`;

// GET /obras/:id/informe -> datos del informe (JSON)
obrasRouter.get("/:id/informe", soloControl, async (req, res) => {
  try {
    const f = await fichaDesdeReq(req, res);
    if (f) res.json(f);
  } catch (e: any) {
    res.status(500).json({ error: e.message ?? "No se pudo armar el informe" });
  }
});

// GET /obras/:id/informe/pdf
obrasRouter.get("/:id/informe/pdf", soloControl, async (req, res) => {
  try {
    const f = await fichaDesdeReq(req, res);
    if (!f) return;
    const pdf = await pdfInformeObra(f);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${nombreArchivo(f, "pdf")}"`);
    res.send(pdf);
  } catch (e: any) {
    res.status(500).json({ error: e.message ?? "No se pudo generar el PDF" });
  }
});

// GET /obras/:id/informe/excel
obrasRouter.get("/:id/informe/excel", soloControl, async (req, res) => {
  try {
    const f = await fichaDesdeReq(req, res);
    if (!f) return;
    const xlsx = await excelInformeObra(f);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${nombreArchivo(f, "xlsx")}"`);
    res.send(xlsx);
  } catch (e: any) {
    res.status(500).json({ error: e.message ?? "No se pudo generar el Excel" });
  }
});

// DELETE /obras/:id -> solo si se registró por error (sin jornadas, gastos, ingresos ni contratos)
obrasRouter.delete("/:id", soloControl, async (req, res) => {
  const id = Number(req.params.id);
  const o = await prisma.obra.findUnique({
    where: { id },
    include: { _count: { select: { registros: true, gastos: true, ingresos: true, contratos: true } } },
  });
  if (!o) return res.status(404).json({ error: "No existe" });
  const c = o._count;
  if (c.registros || c.gastos || c.ingresos || c.contratos) {
    return res.status(400).json({ error: "La obra ya tiene jornadas, gastos, ingresos o contratos. Ciérrala en lugar de eliminarla." });
  }
  await prisma.vehiculo.updateMany({ where: { obraActualId: id }, data: { obraActualId: null } });
  await prisma.obra.delete({ where: { id } });
  res.json({ ok: true });
});
