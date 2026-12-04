import { Router } from "express";
import { prisma } from "../lib/prisma";
import { requiereAuth, soloControl } from "../middleware/auth";
import { resumirInforme } from "../services/gemini";
import { generarExcelReporte, generarPdfReporte } from "../services/reportesExport";
import { hoyLocal } from "../lib/fechas";
import { calcularVencimientos } from "../services/vencimientos";
import { excelInformePersonal, fichasPersonal, pdfInformePersonal } from "../services/informePersonal";
import { excelInformeVehiculos, fichasVehiculos, pdfInformeVehiculos } from "../services/informeVehiculo";

/** Rango del informe de personal: ?desde&hasta (AAAA-MM-DD); por defecto, el mes actual hasta hoy */
function rangoPersonal(q: Record<string, string | undefined>) {
  const hoy = hoyLocal();
  const ok = (s?: string) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : undefined);
  const desde = ok(q.desde) ?? `${hoy.slice(0, 7)}-01`;
  const hasta = ok(q.hasta) ?? hoy;
  return desde <= hasta ? { desde, hasta } : { desde: hasta, hasta: desde };
}
const idsDe = (q: Record<string, string | undefined>) =>
  q.usuarioId ? String(q.usuarioId).split(",").map(Number).filter((n) => n > 0) : undefined;

export const reportesRouter = Router();
reportesRouter.use(requiereAuth, soloControl);

export function parsearPeriodo(q: Record<string, string | undefined>) {
  const ahora = new Date();
  let desde: Date;
  let hasta: Date;
  let nombrePeriodo = "Personalizado";

  const periodo = (q.periodo || "mes").toLowerCase();

  if (periodo === "dia") {
    const diaStr = q.fecha || hoyLocal();
    desde = new Date(`${diaStr}T00:00:00.000Z`);
    hasta = new Date(`${diaStr}T23:59:59.999Z`);
    nombrePeriodo = `Día: ${diaStr}`;
  } else if (periodo === "semana" || periodo === "semanal") {
    const base = q.fecha ? new Date(`${q.fecha}T00:00:00.000Z`) : new Date(Date.UTC(ahora.getFullYear(), ahora.getMonth(), ahora.getDate()));
    const dayOfWeek = base.getUTCDay(); // 0 es Domingo, 1 es Lunes
    const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    desde = new Date(base);
    desde.setUTCDate(base.getUTCDate() + diffToMonday);
    desde.setUTCHours(0, 0, 0, 0);
    hasta = new Date(desde);
    hasta.setUTCDate(desde.getUTCDate() + 6);
    hasta.setUTCHours(23, 59, 59, 999);
    nombrePeriodo = `Semana: ${desde.toISOString().split("T")[0]} al ${hasta.toISOString().split("T")[0]}`;
  } else if (periodo === "mes") {
    const anio = q.anio ? Number(q.anio) : ahora.getFullYear();
    const mes = q.mes ? Number(q.mes) - 1 : ahora.getMonth();
    desde = new Date(Date.UTC(anio, mes, 1, 0, 0, 0));
    hasta = new Date(Date.UTC(anio, mes + 1, 0, 23, 59, 59, 999));
    const nombresMes = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
    nombrePeriodo = `${nombresMes[mes]} ${anio}`;
  } else if (periodo === "anio" || periodo === "ano" || periodo === "año") {
    const anio = q.anio ? Number(q.anio) : ahora.getFullYear();
    desde = new Date(Date.UTC(anio, 0, 1, 0, 0, 0));
    hasta = new Date(Date.UTC(anio, 11, 31, 23, 59, 59, 999));
    nombrePeriodo = `Año ${anio}`;
  } else if (periodo === "todo" || periodo === "todos") {
    desde = new Date("2000-01-01T00:00:00.000Z");
    hasta = new Date("2100-01-01T00:00:00.000Z");
    nombrePeriodo = "Histórico Completo";
  } else {
    desde = q.desde ? new Date(`${q.desde}T00:00:00.000Z`) : new Date(Date.UTC(ahora.getFullYear(), ahora.getMonth(), 1));
    hasta = q.hasta ? new Date(`${q.hasta}T23:59:59.999Z`) : new Date();
    nombrePeriodo = `${desde.toISOString().split("T")[0]} al ${hasta.toISOString().split("T")[0]}`;
  }

  return { desde, hasta, nombrePeriodo };
}

function rango(q: Record<string, string | undefined>) {
  const hoy = new Date();
  const desde = q.desde ? new Date(q.desde) : new Date(hoy.getFullYear(), hoy.getMonth(), 1);
  const hasta = q.hasta ? new Date(q.hasta) : hoy;
  return { desde, hasta };
}

export async function calcularResumen(desde: Date, hasta: Date, vehiculoId?: number, obraId?: number) {
  const vehiculos = await prisma.vehiculo.findMany({
    where: { activo: true, id: vehiculoId },
    select: {
      id: true,
      codigo: true,
      nombre: true,
      tipo: true,
      medicion: true,
      proposito: true,
      estadoOperativo: true,
      fechaEstado: true,
      ubicacionActual: true,
    },
    orderBy: { codigo: "asc" },
  });

  const [trabajo, gastos, ingresos] = await Promise.all([
    prisma.registroDiario.groupBy({
      by: ["vehiculoId"],
      where: { fecha: { gte: desde, lte: hasta }, vehiculoId, obraId },
      _sum: { trabajado: true },
      _count: { _all: true },
    }),
    prisma.gasto.groupBy({
      by: ["vehiculoId", "categoria"],
      where: { fecha: { gte: desde, lte: hasta }, vehiculoId, obraId, estado: { not: "RECHAZADO" } },
      _sum: { monto: true, galones: true },
    }),
    prisma.ingreso.groupBy({
      by: ["vehiculoId"],
      where: { fecha: { gte: desde, lte: hasta }, vehiculoId, obraId },
      _sum: { monto: true },
    }),
  ]);

  const ahora = new Date();
  const filas = vehiculos.map((v) => {
    const t = trabajo.find((x) => x.vehiculoId === v.id);
    const gv = gastos.filter((x) => x.vehiculoId === v.id);
    const comb = gv.find((x) => x.categoria === "COMBUSTIBLE");
    const rep = gv.find((x) => x.categoria === "REPUESTO");
    const trabajado = Number(t?._sum.trabajado ?? 0);
    const galones = Number(comb?._sum.galones ?? 0);
    const gastoCombustible = Number(comb?._sum.monto ?? 0);
    const gastoRepuestos = Number(rep?._sum.monto ?? 0);
    const gastoTotal = gv.reduce((s, x) => s + Number(x._sum.monto ?? 0), 0);
    const ingreso = Number(ingresos.find((x) => x.vehiculoId === v.id)?._sum.monto ?? 0);
    const porCategoria = Object.fromEntries(gv.map((x) => [x.categoria, Number(x._sum.monto ?? 0)]));
    const utilidad = ingreso - gastoTotal;
    const diasEnEstado = Math.max(0, Math.floor((ahora.getTime() - new Date(v.fechaEstado).getTime()) / (1000 * 60 * 60 * 24)));

    return {
      vehiculoId: v.id,
      codigo: v.codigo,
      nombre: v.nombre,
      tipo: v.tipo,
      medicion: v.medicion,
      proposito: v.proposito,
      estadoOperativo: v.estadoOperativo,
      ubicacionActual: v.ubicacionActual,
      diasEnEstado,
      diasTrabajados: t?._count._all ?? 0,
      trabajado,
      galones,
      gastoCombustible,
      gastoRepuestos,
      otrosGastos: gastoTotal - gastoCombustible,
      gastoTotal,
      porCategoria,
      ingreso,
      utilidad,
      esRentable: utilidad >= 0,
      costoPorUnidad: trabajado ? gastoTotal / trabajado : null,
      rendimiento: galones ? trabajado / galones : null,
      precioPromedioGalon: galones ? gastoCombustible / galones : null,
    };
  });

  const totales = filas.reduce(
    (a, f) => ({
      gastoTotal: a.gastoTotal + f.gastoTotal,
      ingreso: a.ingreso + f.ingreso,
      utilidad: a.utilidad + f.utilidad,
      galones: a.galones + f.galones,
    }),
    { gastoTotal: 0, ingreso: 0, utilidad: 0, galones: 0 }
  );

  return { filas, totales };
}

export async function calcularReporteTrabajadores(desde: Date, hasta: Date, usuarioId?: number) {
  const whereUsuario: any = { activo: true };
  if (usuarioId) whereUsuario.id = usuarioId;

  const usuarios = await prisma.usuario.findMany({
    where: whereUsuario,
    include: {
      vehiculosAsignados: {
        where: { activo: true },
        select: { id: true, codigo: true, nombre: true, tipo: true, medicion: true },
      },
    },
    orderBy: { nombre: "asc" },
  });

  const registros = await prisma.registroDiario.findMany({
    where: {
      fecha: { gte: desde, lte: hasta },
      ...(usuarioId ? { usuarioId } : {}),
    },
    include: {
      vehiculo: { select: { id: true, codigo: true, nombre: true, medicion: true } },
    },
    orderBy: { fecha: "asc" },
  });

  const ultimosRegistros = await prisma.registroDiario.groupBy({
    by: ["usuarioId"],
    _max: { fecha: true },
  });
  const mapUltimoRegistro = new Map<number, Date>();
  ultimosRegistros.forEach((u) => {
    if (u._max.fecha) mapUltimoRegistro.set(u.usuarioId, new Date(u._max.fecha));
  });

  const ahora = new Date();
  const hoyFin = new Date(Date.UTC(ahora.getFullYear(), ahora.getMonth(), ahora.getDate(), 23, 59, 59, 999));
  const finEfectivo = hasta > hoyFin ? hoyFin : hasta;

  let diasLaborablesPeriodo = 0;
  if (finEfectivo >= desde) {
    const cur = new Date(desde);
    while (cur <= finEfectivo) {
      const d = cur.getUTCDay(); // 0 es Domingo
      if (d !== 0) {
        diasLaborablesPeriodo++;
      }
      cur.setUTCDate(cur.getUTCDate() + 1);
    }
  }

  const filas = usuarios.map((u) => {
    const uRegs = registros.filter((r) => r.usuarioId === u.id);
    const vehiculo = u.vehiculosAsignados[0] || null;
    const unidadCodigo = vehiculo ? vehiculo.codigo : "SIN UNIDAD";
    const unidadNombre = vehiculo ? vehiculo.nombre : "—";

    const diasUnicos = new Set<string>();
    let horasTrabajadas = 0;
    let kmRecorridos = 0;

    uRegs.forEach((r) => {
      const fStr = new Date(r.fecha).toISOString().split("T")[0];
      diasUnicos.add(fStr);

      const trab = Number(r.trabajado || 0);
      const isKm = r.vehiculo?.medicion === "KM";

      if (isKm) {
        kmRecorridos += trab;
        if (r.horasJornada) {
          horasTrabajadas += Number(r.horasJornada);
        } else if (r.horaInicio && r.horaFin) {
          const diffMs = new Date(r.horaFin).getTime() - new Date(r.horaInicio).getTime();
          horasTrabajadas += Math.max(0, diffMs / (1000 * 60 * 60));
        } else {
          const d = new Date(r.fecha).getUTCDay();
          horasTrabajadas += d === 6 ? 4 : 8;
        }
      } else {
        if (r.horasJornada) {
          horasTrabajadas += Number(r.horasJornada);
        } else {
          horasTrabajadas += trab;
        }
      }
    });

    const diasTrabajados = diasUnicos.size;
    const diasSinReportar = Math.max(0, diasLaborablesPeriodo - diasTrabajados);

    const ultFecha = mapUltimoRegistro.get(u.id);
    let diasInactivo = 999;
    let estadoActividad = "SIN REGISTROS";

    if (ultFecha) {
      const diffDias = Math.floor((ahora.getTime() - ultFecha.getTime()) / (1000 * 60 * 60 * 24));
      diasInactivo = Math.max(0, diffDias);
      if (diasInactivo === 0) {
        estadoActividad = "AL DÍA (HOY)";
      } else if (diasInactivo === 1) {
        estadoActividad = "REPORTÓ AYER";
      } else {
        estadoActividad = `${diasInactivo} DÍAS SIN REPORTAR`;
      }
    }

    return {
      usuarioId: u.id,
      nombre: u.nombre,
      rol: u.rol,
      celular: u.celular,
      activo: u.activo,
      vehiculoId: vehiculo?.id || null,
      unidadCodigo,
      unidadNombre,
      diasLaborablesPeriodo,
      diasTrabajados,
      diasSinReportar,
      horasTrabajadas: Math.round(horasTrabajadas * 10) / 10,
      kmRecorridos: Math.round(kmRecorridos * 10) / 10,
      ultimoReporte: ultFecha ? ultFecha.toISOString() : null,
      diasInactivo,
      estadoActividad,
      registrosCount: uRegs.length,
    };
  });

  const totales = filas.reduce(
    (acc, f) => {
      return {
        totalTrabajadores: acc.totalTrabajadores + 1,
        totalHoras: Math.round((acc.totalHoras + f.horasTrabajadas) * 10) / 10,
        totalKm: Math.round((acc.totalKm + f.kmRecorridos) * 10) / 10,
        totalDiasTrabajados: acc.totalDiasTrabajados + f.diasTrabajados,
        totalDiasSinReportar: acc.totalDiasSinReportar + f.diasSinReportar,
        alDia: acc.alDia + (f.diasInactivo <= 1 ? 1 : 0),
        conFaltas: acc.conFaltas + (f.diasInactivo > 1 ? 1 : 0),
      };
    },
    {
      totalTrabajadores: 0,
      totalHoras: 0,
      totalKm: 0,
      totalDiasTrabajados: 0,
      totalDiasSinReportar: 0,
      alDia: 0,
      conFaltas: 0,
    }
  );

  return { filas, totales };
}

/**
 * GET /reportes/resumen?desde=AAAA-MM-DD&hasta=AAAA-MM-DD&vehiculoId=&obraId=&ia=1
 */
reportesRouter.get("/resumen", async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const { desde, hasta } = rango(q);
  const vehiculoId = q.vehiculoId ? Number(q.vehiculoId) : undefined;
  const obraId = q.obraId ? Number(q.obraId) : undefined;

  const { filas, totales } = await calcularResumen(desde, hasta, vehiculoId, obraId);

  const pendientes = await prisma.gasto.count({ where: { estado: "PENDIENTE", fecha: { gte: desde, lte: hasta } } });
  const sinSustento = await prisma.gasto.count({
    where: { fecha: { gte: desde, lte: hasta }, estado: { not: "RECHAZADO" }, evidencias: { none: {} } },
  });

  const salida: any = { desde, hasta, filas, totales, gastosPendientes: pendientes, gastosSinSustento: sinSustento };
  if (q.ia === "1") salida.observaciones = await resumirInforme({ desde, hasta, filas, totales, pendientes, sinSustento });
  res.json(salida);
});

/**
 * GET /reportes/diario?vehiculoId=&desde=&hasta=
 * Serie día a día de un vehículo: trabajado, galones, gasto, ingreso. Para gráficos.
 */
reportesRouter.get("/diario", async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const { desde, hasta } = rango(q);
  const vehiculoId = Number(q.vehiculoId);
  if (!vehiculoId) return res.status(400).json({ error: "vehiculoId requerido" });

  const [regs, gastos, ingresos] = await Promise.all([
    prisma.registroDiario.findMany({ where: { vehiculoId, fecha: { gte: desde, lte: hasta } }, orderBy: { fecha: "asc" } }),
    prisma.gasto.groupBy({ by: ["fecha"], where: { vehiculoId, fecha: { gte: desde, lte: hasta }, estado: { not: "RECHAZADO" } }, _sum: { monto: true, galones: true } }),
    prisma.ingreso.groupBy({ by: ["fecha"], where: { vehiculoId, fecha: { gte: desde, lte: hasta } }, _sum: { monto: true } }),
  ]);

  const dias = new Map<string, any>();
  const k = (d: Date) => d.toISOString().slice(0, 10);
  const fila = (d: Date) => dias.get(k(d)) ?? dias.set(k(d), { fecha: k(d), trabajado: 0, galones: 0, gasto: 0, ingreso: 0 }).get(k(d));
  regs.forEach((r) => (fila(r.fecha).trabajado += Number(r.trabajado)));
  gastos.forEach((g) => { const f = fila(g.fecha); f.gasto += Number(g._sum.monto ?? 0); f.galones += Number(g._sum.galones ?? 0); });
  ingresos.forEach((i) => (fila(i.fecha).ingreso += Number(i._sum.monto ?? 0)));

  res.json([...dias.values()].sort((a, b) => a.fecha.localeCompare(b.fecha)));
});

/** GET /reportes/alertas -> mantenimientos, documentos, unidades en taller, paradas y consumo inusual de petróleo */
reportesRouter.get("/alertas", async (_req, res) => {
  const ahora = new Date();

  const [vencimientos, vehiculosInactivos, gastosAnormales] = await Promise.all([
    calcularVencimientos(),
    prisma.vehiculo.findMany({
      where: { activo: true, estadoOperativo: { in: ["PARADO", "EN_TALLER"] } },
      select: { id: true, codigo: true, nombre: true, tipo: true, estadoOperativo: true, fechaEstado: true, ubicacionActual: true },
    }),
    prisma.gasto.findMany({
      where: { alertaCombustible: true },
      orderBy: { fecha: "desc" },
      take: 10,
      include: { vehiculo: { select: { codigo: true, nombre: true } } },
    }),
  ]);

  // Solo lo que ya venció o vence dentro del plazo de aviso de cada plan / documento
  const pendientes = vencimientos.filter((i) => i.estado === "VENCIDO" || i.estado === "PROXIMO");
  const mantenimientos = pendientes.filter((i) => i.clase === "PLAN");
  const docs = pendientes.filter((i) => i.clase === "DOCUMENTO");

  const inactivosConDias = vehiculosInactivos.map((v) => ({
    ...v,
    diasInactivo: Math.max(0, Math.floor((ahora.getTime() - new Date(v.fechaEstado).getTime()) / (1000 * 60 * 60 * 24))),
  }));

  res.json({
    mantenimientos,
    documentos: docs,
    vehiculosInactivos: inactivosConDias,
    alertasCombustible: gastosAnormales,
  });
});

/**
 * GET /reportes/repuestos?periodo=dia|mes|anio|custom&fecha=&mes=&anio=&desde=&hasta=&estado=TODOS|COLOCADO|EN_STOCK&vehiculoId=
 */
reportesRouter.get("/repuestos", async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const { desde, hasta, nombrePeriodo } = parsearPeriodo(q);
  const vehiculoId = q.vehiculoId ? Number(q.vehiculoId) : undefined;
  const estado = q.estado || "TODOS";

  const where: any = {
    OR: [{ categoria: "REPUESTO" }, { esRepuesto: true }],
    fecha: { gte: desde, lte: hasta },
    estado: { not: "RECHAZADO" },
  };

  if (vehiculoId) {
    where.vehiculoId = vehiculoId;
  }

  if (estado === "COLOCADO") {
    where.OR = [
      { categoria: "REPUESTO", estadoRepuesto: "COLOCADO" },
      { esRepuesto: true, estadoRepuesto: "COLOCADO" },
      { categoria: "REPUESTO", estadoRepuesto: null, vehiculoId: { not: null } },
    ];
  } else if (estado === "EN_STOCK") {
    where.OR = [
      { categoria: "REPUESTO", estadoRepuesto: "EN_STOCK" },
      { esRepuesto: true, estadoRepuesto: "EN_STOCK" },
      { categoria: "REPUESTO", vehiculoId: null },
    ];
  }

  const filas = await prisma.gasto.findMany({
    where,
    include: {
      vehiculo: { select: { id: true, codigo: true, nombre: true, tipo: true } },
      registradoPor: { select: { id: true, nombre: true } },
      evidencias: true,
    },
    orderBy: { fecha: "desc" },
  });

  const totalCosto = filas.reduce((acc, r) => acc + Number(r.monto || 0), 0);
  const totalEnStock = filas.filter((r) => r.estadoRepuesto === "EN_STOCK" || !r.vehiculoId).length;
  const totalColocados = filas.length - totalEnStock;

  const costoEnStock = filas
    .filter((r) => r.estadoRepuesto === "EN_STOCK" || !r.vehiculoId)
    .reduce((acc, r) => acc + Number(r.monto || 0), 0);

  // Inventario actual del almacén (sin importar la fecha de compra del período filtrado)
  const enAlmacen = await prisma.gasto.findMany({
    where: {
      OR: [
        { categoria: "REPUESTO", estadoRepuesto: "EN_STOCK" },
        { esRepuesto: true, estadoRepuesto: "EN_STOCK" },
        { categoria: "REPUESTO", vehiculoId: null },
      ],
      estado: { not: "RECHAZADO" },
    },
    select: { id: true, fecha: true, repuestoDetalle: true, descripcion: true, monto: true },
    orderBy: { fecha: "asc" },
  });

  res.json({
    periodo: nombrePeriodo,
    desde: desde.toISOString().split("T")[0],
    hasta: hasta.toISOString().split("T")[0],
    filas,
    totales: {
      totalPiezas: filas.length,
      totalCosto,
      totalEnStock,
      totalColocados,
      costoEnStock,
      costoColocados: totalCosto - costoEnStock,
    },
    stockActual: {
      piezas: enAlmacen.length,
      valor: enAlmacen.reduce((acc, r) => acc + Number(r.monto || 0), 0),
      items: enAlmacen,
    },
  });
});

/**
 * GET /reportes/combustible?periodo=dia|mes|anio|custom&fecha=&mes=&anio=&desde=&hasta=&vehiculoId=
 */
reportesRouter.get("/combustible", async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const { desde, hasta, nombrePeriodo } = parsearPeriodo(q);
  const vehiculoId = q.vehiculoId ? Number(q.vehiculoId) : undefined;

  const where: any = {
    categoria: "COMBUSTIBLE",
    fecha: { gte: desde, lte: hasta },
    estado: { not: "RECHAZADO" },
  };
  if (vehiculoId) where.vehiculoId = vehiculoId;

  const filas = await prisma.gasto.findMany({
    where,
    include: {
      vehiculo: { select: { id: true, codigo: true, nombre: true, tipo: true, medicion: true } },
      registradoPor: { select: { id: true, nombre: true } },
      evidencias: true,
    },
    orderBy: { fecha: "desc" },
  });

  const totalMonto = filas.reduce((acc, g) => acc + Number(g.monto || 0), 0);
  const totalGalones = filas.reduce((acc, g) => acc + Number(g.galones || 0), 0);
  const precioPromedio = totalGalones > 0 ? totalMonto / totalGalones : 0;
  const alertas = filas.filter((g) => g.alertaCombustible).length;

  res.json({
    periodo: nombrePeriodo,
    desde: desde.toISOString().split("T")[0],
    hasta: hasta.toISOString().split("T")[0],
    filas,
    totales: {
      totalCargas: filas.length,
      totalMonto,
      totalGalones,
      precioPromedio,
      alertas,
    },
  });
});

/**
 * GET /reportes/ganancias?periodo=dia|mes|anio|custom&fecha=&mes=&anio=&desde=&hasta=&vehiculoId=&obraId=
 */
reportesRouter.get("/ganancias", async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const { desde, hasta, nombrePeriodo } = parsearPeriodo(q);
  const vehiculoId = q.vehiculoId ? Number(q.vehiculoId) : undefined;
  const obraId = q.obraId ? Number(q.obraId) : undefined;

  const { filas, totales } = await calcularResumen(desde, hasta, vehiculoId, obraId);

  res.json({
    periodo: nombrePeriodo,
    desde: desde.toISOString().split("T")[0],
    hasta: hasta.toISOString().split("T")[0],
    filas,
    totales,
  });
});

/**
 * GET /reportes/trabajadores?periodo=dia|semana|mes|anio|custom&fecha=&mes=&anio=&desde=&hasta=&usuarioId=
 */
reportesRouter.get("/trabajadores", async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const { desde, hasta, nombrePeriodo } = parsearPeriodo(q);
  const usuarioId = q.usuarioId ? Number(q.usuarioId) : undefined;

  const { filas, totales } = await calcularReporteTrabajadores(desde, hasta, usuarioId);

  res.json({
    periodo: nombrePeriodo,
    desde: desde.toISOString().split("T")[0],
    hasta: hasta.toISOString().split("T")[0],
    filas,
    totales,
  });
});

/**
 * GET /reportes/exportar/excel?tipo=repuestos|combustible|ganancias|trabajadores&periodo=dia|semana|mes|anio|custom&fecha=&mes=&anio=&desde=&hasta=&vehiculoId=&usuarioId=&estado=
 */
/**
 * GET /reportes/personal?desde=&hasta=&usuarioId=1,2  -> fichas en JSON (para verlas en pantalla)
 * GET /reportes/personal/pdf?...&fotos=0              -> PDF: resumen + ficha por trabajador con fotos de DNI y licencia
 * GET /reportes/personal/excel?...                    -> Excel: hoja Personal + hoja Incidentes
 */
reportesRouter.get("/personal", async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const rango = rangoPersonal(q);
  const fichas = await fichasPersonal({ ...rango, usuarioIds: idsDe(q), incluirInactivos: q.inactivos === "1" });
  // En pantalla no se exponen rutas de archivos: solo si hay foto
  res.json({ ...rango, fichas: fichas.map((f) => ({ ...f, usuario: { ...f.usuario, fotos: Object.fromEntries(Object.entries(f.usuario.fotos).map(([k, v]) => [k, !!v])) } })) });
});

reportesRouter.get("/personal/pdf", async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const rango = rangoPersonal(q);
  const fichas = await fichasPersonal({ ...rango, usuarioIds: idsDe(q), incluirInactivos: q.inactivos === "1" });
  if (!fichas.length) return res.status(404).json({ error: "No hay trabajadores para el informe" });
  const pdf = await pdfInformePersonal(fichas, rango, q.fotos !== "0");
  const nombre = fichas.length === 1 ? `ficha_${fichas[0].usuario.dni}` : "informe_personal";
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${nombre}_${rango.desde}_${rango.hasta}.pdf"`);
  res.send(pdf);
});

reportesRouter.get("/personal/excel", async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const rango = rangoPersonal(q);
  const fichas = await fichasPersonal({ ...rango, usuarioIds: idsDe(q), incluirInactivos: q.inactivos === "1" });
  const xlsx = await excelInformePersonal(fichas, rango);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="informe_personal_${rango.desde}_${rango.hasta}.xlsx"`);
  res.send(xlsx);
});

/**
 * GET /reportes/vehiculos?desde=&hasta=&vehiculoId=1,2  -> fichas en JSON
 * GET /reportes/vehiculos/pdf?...                        -> PDF: resumen de la flota + informe completo por unidad
 * GET /reportes/vehiculos/excel?...                      -> Excel: Resumen, Gastos, Ingresos, Documentos, Mantenimientos, Taller y paradas, Incidentes
 */
const idsVehiculo = (q: Record<string, string | undefined>) =>
  q.vehiculoId ? String(q.vehiculoId).split(",").map(Number).filter((n) => n > 0) : undefined;

reportesRouter.get("/vehiculos", async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const rango = rangoPersonal(q);
  res.json({ ...rango, fichas: await fichasVehiculos({ ...rango, vehiculoIds: idsVehiculo(q) }) });
});

reportesRouter.get("/vehiculos/pdf", async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const rango = rangoPersonal(q);
  const fichas = await fichasVehiculos({ ...rango, vehiculoIds: idsVehiculo(q) });
  if (!fichas.length) return res.status(404).json({ error: "No hay vehículos para el informe" });
  const pdf = await pdfInformeVehiculos(fichas, rango);
  const nombre = fichas.length === 1 ? `informe_${fichas[0].vehiculo.codigo.replace(/[^\w-]/g, "")}` : "informe_vehiculos";
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${nombre}_${rango.desde}_${rango.hasta}.pdf"`);
  res.send(pdf);
});

reportesRouter.get("/vehiculos/excel", async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const rango = rangoPersonal(q);
  const fichas = await fichasVehiculos({ ...rango, vehiculoIds: idsVehiculo(q) });
  const xlsx = await excelInformeVehiculos(fichas, rango);
  const nombre = fichas.length === 1 ? `informe_${fichas[0].vehiculo.codigo.replace(/[^\w-]/g, "")}` : "informe_vehiculos";
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${nombre}_${rango.desde}_${rango.hasta}.xlsx"`);
  res.send(xlsx);
});

reportesRouter.get("/exportar/excel", async (req, res) => {
  try {
    const q = req.query as Record<string, string | undefined>;
    const tipo = (q.tipo || "ganancias") as "repuestos" | "combustible" | "ganancias" | "trabajadores";
    const { desde, hasta, nombrePeriodo } = parsearPeriodo(q);
    const vehiculoId = q.vehiculoId ? Number(q.vehiculoId) : undefined;
    const obraId = q.obraId ? Number(q.obraId) : undefined;
    const usuarioId = q.usuarioId ? Number(q.usuarioId) : undefined;
    const desdeStr = desde.toISOString().split("T")[0];
    const hastaStr = hasta.toISOString().split("T")[0];

    let buffer: Buffer;
    const filename = `reporte_${tipo}_${desdeStr}.xlsx`;

    if (tipo === "repuestos") {
      const estado = q.estado || "TODOS";
      const where: any = {
        OR: [{ categoria: "REPUESTO" }, { esRepuesto: true }],
        fecha: { gte: desde, lte: hasta },
        estado: { not: "RECHAZADO" },
      };
      if (vehiculoId) where.vehiculoId = vehiculoId;
      if (obraId) where.obraId = obraId;
      if (estado === "COLOCADO") {
        where.OR = [
          { categoria: "REPUESTO", estadoRepuesto: "COLOCADO" },
          { esRepuesto: true, estadoRepuesto: "COLOCADO" },
          { categoria: "REPUESTO", estadoRepuesto: null, vehiculoId: { not: null } },
        ];
      } else if (estado === "EN_STOCK") {
        where.OR = [
          { categoria: "REPUESTO", estadoRepuesto: "EN_STOCK" },
          { esRepuesto: true, estadoRepuesto: "EN_STOCK" },
          { categoria: "REPUESTO", vehiculoId: null },
        ];
      }
      const filas = await prisma.gasto.findMany({
        where,
        include: {
          vehiculo: { select: { codigo: true, nombre: true } },
          registradoPor: { select: { nombre: true } },
        },
        orderBy: { fecha: "desc" },
      });
      buffer = await generarExcelReporte({
        tipo: "repuestos",
        titulo: "Reporte de Compra e Instalación de Repuestos y Stock",
        periodoNombre: nombrePeriodo,
        desde: desdeStr,
        hasta: hastaStr,
        filas,
      });
    } else if (tipo === "combustible") {
      const where: any = {
        categoria: "COMBUSTIBLE",
        fecha: { gte: desde, lte: hasta },
        estado: { not: "RECHAZADO" },
      };
      if (vehiculoId) where.vehiculoId = vehiculoId;
      if (obraId) where.obraId = obraId;
      const filas = await prisma.gasto.findMany({
        where,
        include: {
          vehiculo: { select: { codigo: true, nombre: true } },
          registradoPor: { select: { nombre: true } },
        },
        orderBy: { fecha: "desc" },
      });
      buffer = await generarExcelReporte({
        tipo: "combustible",
        titulo: "Reporte de Abastecimiento y Consumo de Petróleo / Gasolina",
        periodoNombre: nombrePeriodo,
        desde: desdeStr,
        hasta: hastaStr,
        filas,
      });
    } else if (tipo === "trabajadores") {
      const { filas, totales } = await calcularReporteTrabajadores(desde, hasta, usuarioId);
      buffer = await generarExcelReporte({
        tipo: "trabajadores",
        titulo: "Reporte de Horas Trabajadas, Asistencia y Kilometraje por Personal",
        periodoNombre: nombrePeriodo,
        desde: desdeStr,
        hasta: hastaStr,
        filas,
        totales,
      });
    } else {
      const { filas, totales } = await calcularResumen(desde, hasta, vehiculoId, obraId);
      buffer = await generarExcelReporte({
        tipo: "ganancias",
        titulo: "Reporte de Ganancias, Gastos y Rentabilidad por Vehículo",
        periodoNombre: nombrePeriodo,
        desde: desdeStr,
        hasta: hastaStr,
        filas,
        totales,
      });
    }

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (error: any) {
    console.error("Error generando Excel:", error);
    res.status(500).json({ error: "Error al generar reporte Excel", detalle: error.message });
  }
});

/**
 * GET /reportes/exportar/pdf?tipo=repuestos|combustible|ganancias|trabajadores&periodo=dia|semana|mes|anio|custom&fecha=&mes=&anio=&desde=&hasta=&vehiculoId=&usuarioId=&estado=
 */
reportesRouter.get("/exportar/pdf", async (req, res) => {
  try {
    const q = req.query as Record<string, string | undefined>;
    const tipo = (q.tipo || "ganancias") as "repuestos" | "combustible" | "ganancias" | "trabajadores";
    const { desde, hasta, nombrePeriodo } = parsearPeriodo(q);
    const vehiculoId = q.vehiculoId ? Number(q.vehiculoId) : undefined;
    const usuarioId = q.usuarioId ? Number(q.usuarioId) : undefined;
    const desdeStr = desde.toISOString().split("T")[0];
    const hastaStr = hasta.toISOString().split("T")[0];

    let buffer: Buffer;
    const filename = `reporte_${tipo}_${desdeStr}.pdf`;

    if (tipo === "repuestos") {
      const estado = q.estado || "TODOS";
      const where: any = {
        OR: [{ categoria: "REPUESTO" }, { esRepuesto: true }],
        fecha: { gte: desde, lte: hasta },
        estado: { not: "RECHAZADO" },
      };
      if (vehiculoId) where.vehiculoId = vehiculoId;
      if (estado === "COLOCADO") {
        where.OR = [
          { categoria: "REPUESTO", estadoRepuesto: "COLOCADO" },
          { esRepuesto: true, estadoRepuesto: "COLOCADO" },
          { categoria: "REPUESTO", estadoRepuesto: null, vehiculoId: { not: null } },
        ];
      } else if (estado === "EN_STOCK") {
        where.OR = [
          { categoria: "REPUESTO", estadoRepuesto: "EN_STOCK" },
          { esRepuesto: true, estadoRepuesto: "EN_STOCK" },
          { categoria: "REPUESTO", vehiculoId: null },
        ];
      }
      const filas = await prisma.gasto.findMany({
        where,
        include: {
          vehiculo: { select: { codigo: true, nombre: true } },
          registradoPor: { select: { nombre: true } },
        },
        orderBy: { fecha: "desc" },
      });
      buffer = await generarPdfReporte({
        tipo: "repuestos",
        titulo: "Reporte de Compra e Instalación de Repuestos y Stock",
        periodoNombre: nombrePeriodo,
        desde: desdeStr,
        hasta: hastaStr,
        filas,
      });
    } else if (tipo === "combustible") {
      const where: any = {
        categoria: "COMBUSTIBLE",
        fecha: { gte: desde, lte: hasta },
        estado: { not: "RECHAZADO" },
      };
      if (vehiculoId) where.vehiculoId = vehiculoId;
      const filas = await prisma.gasto.findMany({
        where,
        include: {
          vehiculo: { select: { codigo: true, nombre: true } },
          registradoPor: { select: { nombre: true } },
        },
        orderBy: { fecha: "desc" },
      });
      buffer = await generarPdfReporte({
        tipo: "combustible",
        titulo: "Reporte de Abastecimiento y Consumo de Petróleo / Gasolina",
        periodoNombre: nombrePeriodo,
        desde: desdeStr,
        hasta: hastaStr,
        filas,
      });
    } else if (tipo === "trabajadores") {
      const { filas, totales } = await calcularReporteTrabajadores(desde, hasta, usuarioId);
      buffer = await generarPdfReporte({
        tipo: "trabajadores",
        titulo: "Reporte de Horas Trabajadas, Asistencia y Kilometraje por Personal",
        periodoNombre: nombrePeriodo,
        desde: desdeStr,
        hasta: hastaStr,
        filas,
        totales,
      });
    } else {
      const { filas, totales } = await calcularResumen(desde, hasta, vehiculoId);
      buffer = await generarPdfReporte({
        tipo: "ganancias",
        titulo: "Reporte de Ganancias, Gastos y Rentabilidad de Flota",
        periodoNombre: nombrePeriodo,
        desde: desdeStr,
        hasta: hastaStr,
        filas,
        totales,
      });
    }

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
    res.send(buffer);
  } catch (error: any) {
    console.error("Error generando PDF:", error);
    res.status(500).json({ error: "Error al generar reporte PDF", detalle: error.message });
  }
});
