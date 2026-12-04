import { ContratoAlquiler, MotivoTaller, Prisma, TipoInactividad, Vehiculo } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { env } from "../lib/env";
import { notificar } from "./notificaciones";
import { contratoEn, porDiaDeContrato, usoPromedioDiario } from "./contratos";

/**
 * PÉRDIDA = lo que una unidad de alquiler deja de generar mientras no produce:
 *   - en TALLER (avería, mantenimiento, accidente...)
 *   - PARADA (sin obra, sin chofer, clima...)
 * Se calcula día hábil por día hábil con lo que la unidad genera:
 *   ingreso fijado en la estadía > tarifa de la unidad (por día o por mes) > promedio real de sus ingresos.
 *
 * GASTO (repuestos, mantenimiento) es otra cosa: es plata que sale. Se muestra aparte y NUNCA se suma a la pérdida.
 */

export const MOTIVOS: Record<MotivoTaller, string> = {
  AVERIA: "Avería",
  MANTENIMIENTO_PREVENTIVO: "Mantenimiento preventivo",
  MANTENIMIENTO_CORRECTIVO: "Mantenimiento correctivo",
  ACCIDENTE: "Accidente / choque",
  ESPERA_REPUESTOS: "Espera de repuestos",
  REVISION_TECNICA: "Revisión técnica",
  SIN_OBRA: "Sin obra / sin contrato",
  SIN_CHOFER: "Sin chofer u operador",
  CLIMA_O_ACCESO: "Clima / vía cerrada / permisos",
  OTRO: "Otro",
};

/** Estado operativo de la unidad que corresponde a cada tipo de inactividad */
export const TIPO_POR_ESTADO: Record<string, TipoInactividad | undefined> = { EN_TALLER: "TALLER", PARADO: "PARADA" };

const DIA_MS = 86400000;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Fecha AAAA-MM-DD (medianoche UTC) del día local de un instante */
function diaLocal(d: Date): Date {
  return new Date(new Intl.DateTimeFormat("en-CA", { timeZone: env.ZONA_HORARIA }).format(d));
}
const hoyDia = () => diaLocal(new Date());
const esHabil = (d: Date) => env.DIAS_LABORALES.includes(d.getUTCDay());
const claveDia = (d: Date) => d.toISOString().slice(0, 10);

/** Días hábiles del mes al que pertenece una fecha */
function habilesDelMes(d: Date): number {
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  let n = 0;
  for (let x = Date.UTC(y, m, 1); new Date(x).getUTCMonth() === m; x += DIA_MS) if (esHabil(new Date(x))) n++;
  return n || 1;
}

/** Días hábiles entre el día de inicio (incluido) y el de fin (excluido) */
function diasHabiles(ini: Date, finExcluido: Date): Date[] {
  const dias: Date[] = [];
  for (let x = ini.getTime(); x < finExcluido.getTime(); x += DIA_MS) if (esHabil(new Date(x))) dias.push(new Date(x));
  return dias;
}

/** Último día que cuenta como no productivo: la salida no cuenta (ese día ya trabajó); si sigue, hoy sí cuenta */
function finExcluido(fechaSalida: Date | null): Date {
  return fechaSalida ? diaLocal(fechaSalida) : new Date(hoyDia().getTime() + DIA_MS);
}

/** Ingreso promedio por día con ingresos en los 60 días anteriores a una fecha */
async function promedioIngresoDiario(vehiculoId: number, antesDe: Date): Promise<number | null> {
  const dias = await prisma.ingreso.groupBy({
    by: ["fecha"],
    where: { vehiculoId, fecha: { gte: new Date(antesDe.getTime() - 60 * DIA_MS), lt: antesDe } },
    _sum: { monto: true },
  });
  const total = dias.reduce((s, i) => s + Number(i._sum.monto ?? 0), 0);
  return dias.length && total > 0 ? total / dias.length : null;
}

export type FuenteIngreso = "ESTADIA" | "CONTRATO" | "TARIFA_DIA" | "TARIFA_MES" | "PROMEDIO" | "SIN_DATOS" | "NO_APLICA";

/**
 * Cuánto genera la unidad en un día hábil dado, en este orden:
 *   1. monto fijado para esa estadía
 *   2. contrato de alquiler vigente ese día (se ajusta solo cuando cambia de cliente / tarifa)
 *   3. tarifa manual de la unidad (por día o por mes, repartida en los días hábiles)
 *   4. promedio de su historial de ingresos
 */
export function crearTarifador(
  v: Vehiculo,
  promedio: number | null,
  fijadoEnEstadia?: number | null,
  contratos: ContratoAlquiler[] = [],
  usoDiario: number | null = null
) {
  const en = (d: Date): { valor: number; fuente: FuenteIngreso; contrato: ContratoAlquiler | null } => {
    if (v.proposito !== "ALQUILER") return { valor: 0, fuente: "NO_APLICA", contrato: null };
    if (fijadoEnEstadia) return { valor: fijadoEnEstadia, fuente: "ESTADIA", contrato: null };
    const c = contratoEn(contratos, d);
    if (c) return { valor: porDiaDeContrato(c, d, usoDiario), fuente: "CONTRATO", contrato: c };
    if (v.tarifaAlquiler && v.tarifaPeriodo === "MES") return { valor: Number(v.tarifaAlquiler) / habilesDelMes(d), fuente: "TARIFA_MES", contrato: null };
    if (v.tarifaAlquiler) return { valor: Number(v.tarifaAlquiler), fuente: "TARIFA_DIA", contrato: null };
    if (promedio) return { valor: promedio, fuente: "PROMEDIO", contrato: null };
    return { valor: 0, fuente: "SIN_DATOS", contrato: null };
  };
  return { porDia: (d: Date) => en(d).valor, fuenteEn: (d: Date) => en(d).fuente, contratoDe: (d: Date) => en(d).contrato };
}

/** Carga contratos, uso promedio e historial de la unidad y arma su tarifador */
async function cargarTarifador(v: Vehiculo, antesDe: Date, fijadoEnEstadia: number | null = null) {
  if (v.proposito !== "ALQUILER") return crearTarifador(v, null);
  const [contratos, uso, promedio] = await Promise.all([
    prisma.contratoAlquiler.findMany({ where: { vehiculoId: v.id } }),
    usoPromedioDiario(v.id, antesDe),
    v.tarifaAlquiler || fijadoEnEstadia ? Promise.resolve(null) : promedioIngresoDiario(v.id, antesDe),
  ]);
  return crearTarifador(v, promedio, fijadoEnEstadia, contratos, uso);
}

const resumenContrato = (c: ContratoAlquiler | null) =>
  c ? { id: c.id, cliente: c.cliente, modalidad: c.modalidad, tarifa: Number(c.tarifa), moneda: c.moneda } : null;

type EstadiaCompleta = Prisma.EstadiaTallerGetPayload<{
  include: { vehiculo: true; registradoPor: { select: { id: true; nombre: true } } };
}>;

export async function evaluarEstadia(e: EstadiaCompleta) {
  const v = e.vehiculo;
  const inicio = diaLocal(e.fechaIngreso);
  const fin = finExcluido(e.fechaSalida);
  const dias = diasHabiles(inicio, fin);

  const tarifa = await cargarTarifador(v, inicio, e.ingresoDiario ? Number(e.ingresoDiario) : null);
  const perdida = r2(dias.reduce((s, d) => s + tarifa.porDia(d), 0));
  const diaRef = e.fechaSalida ? diaLocal(e.fechaSalida) : hoyDia();
  const fuente = tarifa.fuenteEn(diaRef);
  const ingresoDiarioHoy = fuente === "NO_APLICA" || fuente === "SIN_DATOS" ? null : r2(tarifa.porDia(diaRef));

  // Gastos del período: se informan APARTE, no forman parte de la pérdida
  const gastos = await prisma.gasto.findMany({
    where: {
      vehiculoId: v.id,
      fecha: { gte: inicio, lte: diaLocal(e.fechaSalida ?? new Date()) },
      estado: { not: "RECHAZADO" },
      OR: [{ categoria: { in: ["REPUESTO", "MANTENIMIENTO", "LLANTAS"] } }, { esRepuesto: true }],
    },
    select: { id: true, fecha: true, categoria: true, descripcion: true, repuestoDetalle: true, monto: true },
    orderBy: { fecha: "asc" },
  });

  const hoy = hoyDia();
  const retrasoDias = !e.fechaSalida && e.fechaSalidaEstimada && e.fechaSalidaEstimada < hoy
    ? Math.round((hoy.getTime() - e.fechaSalidaEstimada.getTime()) / DIA_MS) : 0;

  return {
    id: e.id,
    tipo: e.tipo,
    vehiculo: { id: v.id, codigo: v.codigo, nombre: v.nombre, tipo: v.tipo, proposito: v.proposito, conductorId: v.conductorId },
    motivo: e.motivo,
    motivoTexto: MOTIVOS[e.motivo],
    detalle: e.detalle,
    taller: e.taller,
    fechaIngreso: e.fechaIngreso.toISOString(),
    fechaSalidaEstimada: e.fechaSalidaEstimada ? claveDia(e.fechaSalidaEstimada) : null,
    fechaSalida: e.fechaSalida ? e.fechaSalida.toISOString() : null,
    abierta: !e.fechaSalida,
    retrasoDias,
    notaSalida: e.notaSalida,
    registradoPor: e.registradoPor?.nombre ?? null,
    diasCalendario: Math.max(0, Math.round((fin.getTime() - inicio.getTime()) / DIA_MS)),
    diasHabiles: dias.length,
    esAlquiler: v.proposito === "ALQUILER",
    fuenteIngreso: fuente,
    contrato: resumenContrato(tarifa.contratoDe(diaRef)),
    ingresoDiario: ingresoDiarioHoy,
    ingresoDiarioFijado: e.ingresoDiario ? Number(e.ingresoDiario) : null,
    perdida,                                                     // ingreso dejado de generar
    gastoPeriodo: r2(gastos.reduce((s, g) => s + Number(g.monto), 0)), // aparte: plata que salió
    gastos: gastos.map((g) => ({ ...g, monto: Number(g.monto), fecha: claveDia(g.fecha) })),
  };
}

export type EstadiaEvaluada = Awaited<ReturnType<typeof evaluarEstadia>>;

const incluir = { vehiculo: true, registradoPor: { select: { id: true, nombre: true } } } as const;

/**
 * Taller y paradas de una unidad recortados a un rango de días (para informes): solo cuentan los días hábiles
 * que caen dentro del rango, valorizados con lo que la unidad generaba en cada uno.
 */
export async function inactividadEnRango(v: Vehiculo, desde: Date, hasta: Date) {
  const finRango = new Date(Math.min(hasta.getTime() + DIA_MS, hoyDia().getTime() + DIA_MS)); // excluido
  const estadias = await prisma.estadiaTaller.findMany({
    where: {
      vehiculoId: v.id,
      fechaIngreso: { lt: new Date(finRango.getTime() + 5 * 3600 * 1000) }, // medianoche de Perú en UTC
      OR: [{ fechaSalida: null }, { fechaSalida: { gte: desde } }],
    },
    include: incluir,
    orderBy: { fechaIngreso: "asc" },
  });
  let diasTaller = 0, diasParada = 0, perdidaTaller = 0, perdidaParada = 0;
  const lista = [];
  for (const e of estadias) {
    const ini = new Date(Math.max(diaLocal(e.fechaIngreso).getTime(), desde.getTime()));
    const fin = new Date(Math.min(finExcluido(e.fechaSalida).getTime(), finRango.getTime()));
    const dias = diasHabiles(ini, fin);
    const tarifa = await cargarTarifador(v, diaLocal(e.fechaIngreso), e.ingresoDiario ? Number(e.ingresoDiario) : null);
    const perdida = r2(dias.reduce((s, d) => s + tarifa.porDia(d), 0));
    if (e.tipo === "TALLER") { diasTaller += dias.length; perdidaTaller += perdida; } else { diasParada += dias.length; perdidaParada += perdida; }
    lista.push({
      id: e.id, tipo: e.tipo, motivo: e.motivo, motivoTexto: MOTIVOS[e.motivo], detalle: e.detalle, taller: e.taller,
      fechaIngreso: e.fechaIngreso.toISOString(), fechaSalida: e.fechaSalida ? e.fechaSalida.toISOString() : null,
      fechaSalidaEstimada: e.fechaSalidaEstimada ? claveDia(e.fechaSalidaEstimada) : null, notaSalida: e.notaSalida,
      diasHabilesEnRango: dias.length, perdidaEnRango: perdida,
      retrasoDias: !e.fechaSalida && e.fechaSalidaEstimada && e.fechaSalidaEstimada < hoyDia()
        ? Math.round((hoyDia().getTime() - e.fechaSalidaEstimada.getTime()) / DIA_MS) : 0,
    });
  }
  return { diasTaller, diasParada, perdidaTaller: r2(perdidaTaller), perdidaParada: r2(perdidaParada), estadias: lista };
}

/**
 * Unidades EN_TALLER o PARADAS sin registro abierto (movidas antes de existir este control):
 * se les abre uno desde la fecha en que cambiaron de estado, con el motivo por completar.
 */
export async function sincronizarEstadias() {
  for (const [estado, tipo] of [["EN_TALLER", "TALLER"], ["PARADO", "PARADA"]] as const) {
    const sinRegistro = await prisma.vehiculo.findMany({
      where: { activo: true, estadoOperativo: estado, estadiasTaller: { none: { fechaSalida: null, tipo } } },
    });
    for (const v of sinRegistro) {
      // Si tenía uno abierto de otro tipo (p. ej. pasó de taller a parada por fuera del panel), se cierra
      await prisma.estadiaTaller.updateMany({ where: { vehiculoId: v.id, fechaSalida: null }, data: { fechaSalida: v.fechaEstado } });
      await prisma.estadiaTaller.create({
        data: { vehiculoId: v.id, tipo, motivo: "OTRO", detalle: "Motivo no registrado (cambió de estado antes de este control)", taller: v.ubicacionActual, fechaIngreso: v.fechaEstado },
      });
    }
  }
}

/** Abre el registro al entrar a taller o quedar parada, y avisa a control cuánto se deja de generar */
export async function abrirEstadia(
  vehiculoId: number,
  tipo: TipoInactividad,
  datos: { motivo: MotivoTaller; detalle?: string | null; taller?: string | null; fechaSalidaEstimada?: string | null },
  usuario: { id: number; nombre: string }
) {
  const creada = await prisma.estadiaTaller.create({
    data: {
      vehiculoId,
      tipo,
      motivo: datos.motivo,
      detalle: datos.detalle ?? null,
      taller: datos.taller ?? null,
      fechaSalidaEstimada: datos.fechaSalidaEstimada ? new Date(datos.fechaSalidaEstimada) : null,
      fechaIngreso: new Date(),
      registradoPorId: usuario.id,
    },
    include: incluir,
  });
  const ev = await evaluarEstadia(creada);

  const jefes = await prisma.usuario.findMany({ where: { rol: { in: ["ADMIN", "ENCARGADO"] }, activo: true }, select: { id: true } });
  const costo = ev.ingresoDiario ? ` Deja de generar ~S/ ${ev.ingresoDiario.toLocaleString("es-PE", { minimumFractionDigits: 2 })} por cada día hábil sin trabajar.` : "";
  const titulo = tipo === "TALLER" ? `🔧 ${ev.vehiculo.codigo} entró a taller: ${ev.motivoTexto}` : `⏸️ ${ev.vehiculo.codigo} quedó parada: ${ev.motivoTexto}`;
  for (const j of jefes) {
    await notificar(j.id, "MANTENIMIENTO", titulo,
      `${ev.vehiculo.nombre}${datos.detalle ? ` — ${datos.detalle}` : ""}. Registró: ${usuario.nombre}.${costo}`,
      { estadiaId: ev.id, vehiculoId, taller: true });
  }
  return ev;
}

/** Cierra el registro abierto (la unidad volvió a producir o cambió de tipo de inactividad) */
export async function cerrarEstadia(vehiculoId: number, nota?: string | null) {
  const abierta = await prisma.estadiaTaller.findFirst({ where: { vehiculoId, fechaSalida: null }, orderBy: { id: "desc" } });
  if (!abierta) return null;
  // Las fallas reportadas que se atendían en esta estadía quedan resueltas al volver a trabajar
  await prisma.reporteFalla.updateMany({
    where: { estadiaId: abierta.id, estado: "EN_ATENCION" },
    data: { estado: "RESUELTA", notaResolucion: nota || "La unidad salió de taller", atendidoEn: new Date() },
  });
  return prisma.estadiaTaller.update({ where: { id: abierta.id }, data: { fechaSalida: new Date(), notaSalida: nota ?? null } });
}

/** Unidades sin producir ahora + historial de salidas del período */
export async function resumenTaller(desde: Date, hasta: Date) {
  await sincronizarEstadias();
  const [abiertas, cerradas] = await Promise.all([
    prisma.estadiaTaller.findMany({ where: { fechaSalida: null, vehiculo: { activo: true } }, include: incluir, orderBy: { fechaIngreso: "asc" } }),
    prisma.estadiaTaller.findMany({ where: { fechaSalida: { not: null, gte: desde, lte: hasta } }, include: incluir, orderBy: { fechaSalida: "desc" } }),
  ]);
  const ahora = await Promise.all(abiertas.map(evaluarEstadia));
  const historial = await Promise.all(cerradas.map(evaluarEstadia));
  const todas = [...ahora, ...historial];
  const suma = (l: EstadiaEvaluada[], f: (e: EstadiaEvaluada) => number) => r2(l.reduce((s, e) => s + f(e), 0));

  const porMotivo = (Object.keys(MOTIVOS) as MotivoTaller[])
    .map((motivo) => {
      const de = todas.filter((e) => e.motivo === motivo);
      return { motivo, texto: MOTIVOS[motivo], veces: de.length, diasHabiles: de.reduce((s, e) => s + e.diasHabiles, 0), perdida: suma(de, (e) => e.perdida), gasto: suma(de, (e) => e.gastoPeriodo) };
    })
    .filter((m) => m.veces > 0)
    .sort((a, b) => b.perdida - a.perdida);

  const enTaller = ahora.filter((e) => e.tipo === "TALLER");
  const paradas = ahora.filter((e) => e.tipo === "PARADA");
  return {
    totales: {
      enTaller: enTaller.length,
      paradas: paradas.length,
      perdiendoPorDia: r2(ahora.reduce((s, e) => s + (e.ingresoDiario ?? 0), 0)),
      perdidaTaller: suma(todas.filter((e) => e.tipo === "TALLER"), (e) => e.perdida),
      perdidaParada: suma(todas.filter((e) => e.tipo === "PARADA"), (e) => e.perdida),
      perdidaTotal: suma(todas, (e) => e.perdida),
      diasHabiles: todas.reduce((s, e) => s + e.diasHabiles, 0),
      gastoTaller: suma(todas, (e) => e.gastoPeriodo), // informativo, NO es pérdida
    },
    enTaller,
    paradas,
    historial,
    porMotivo,
  };
}

/**
 * Análisis mensual por unidad de alquiler: cuánto debería generar (por día y por mes), cuánto generó,
 * cuántos días hábiles trabajó, estuvo en taller, parada o sin registro, y cuánto se perdió.
 */
export async function analisisMensual(mes: string /* AAAA-MM */) {
  const [y, m] = mes.split("-").map(Number);
  const inicio = new Date(Date.UTC(y, m - 1, 1));
  const finMes = new Date(Date.UTC(y, m, 1));
  const hoy = hoyDia();
  const corte = finMes.getTime() <= hoy.getTime() + DIA_MS ? finMes : new Date(hoy.getTime() + DIA_MS); // mes en curso: hasta hoy
  const diasDelMes = diasHabiles(inicio, finMes);
  const diasHastaHoy = diasHabiles(inicio, corte);

  await sincronizarEstadias();
  const vehiculos = await prisma.vehiculo.findMany({ where: { activo: true, proposito: "ALQUILER" }, orderBy: { codigo: "asc" } });
  const ids = vehiculos.map((v) => v.id);
  const [estadias, registros, ingresos] = await Promise.all([
    prisma.estadiaTaller.findMany({
      where: { vehiculoId: { in: ids }, fechaIngreso: { lt: corte }, OR: [{ fechaSalida: null }, { fechaSalida: { gte: inicio } }] },
    }),
    prisma.registroDiario.findMany({ where: { vehiculoId: { in: ids }, fecha: { gte: inicio, lt: finMes } }, select: { vehiculoId: true, fecha: true } }),
    prisma.ingreso.findMany({ where: { vehiculoId: { in: ids }, fecha: { gte: inicio, lt: finMes } }, select: { vehiculoId: true, fecha: true, monto: true } }),
  ]);

  const fila = async (v: Vehiculo) => {
    const tarifa = await cargarTarifador(v, corte);
    const trabajo = new Set([
      ...registros.filter((r) => r.vehiculoId === v.id).map((r) => claveDia(r.fecha)),
      ...ingresos.filter((i) => i.vehiculoId === v.id).map((i) => claveDia(i.fecha)),
    ]);
    // Cada registro valoriza sus días igual que en su tarjeta (promedio previo a su inicio o el monto fijado en él)
    const susEstadias = await Promise.all(estadias.filter((e) => e.vehiculoId === v.id).map(async (e) => {
      const ini = diaLocal(e.fechaIngreso);
      return { tipo: e.tipo, ini: ini.getTime(), fin: finExcluido(e.fechaSalida).getTime(), tarifa: await cargarTarifador(v, ini, e.ingresoDiario ? Number(e.ingresoDiario) : null) };
    }));

    let taller = 0, parada = 0, productivos = 0, sinRegistro = 0, perdidaTaller = 0, perdidaParada = 0, posiblePerdida = 0;
    for (const d of diasHastaHoy) {
      const t = d.getTime();
      const enEst = susEstadias.filter((e) => e.ini <= t && t < e.fin);
      const valor = tarifa.porDia(d);
      const enTallerEse = enEst.find((e) => e.tipo === "TALLER");
      if (enTallerEse) { taller++; perdidaTaller += enTallerEse.tarifa.porDia(d); }
      else if (enEst.length) { parada++; perdidaParada += enEst[0].tarifa.porDia(d); }
      else if (trabajo.has(claveDia(d))) productivos++;
      else { sinRegistro++; posiblePerdida += valor; }
    }

    // Referencia: lo que genera hoy (o al cierre del mes); el mes suma día a día, así que respeta cambios de contrato
    const diaRef = diasHastaHoy[diasHastaHoy.length - 1] ?? inicio;
    const fuente = tarifa.fuenteEn(diaRef);
    const refDia = fuente === "SIN_DATOS" ? null : r2(tarifa.porDia(diaRef));
    const refMes = fuente === "SIN_DATOS" ? null : r2(diasDelMes.reduce((s, d) => s + tarifa.porDia(d), 0));
    const ingresoReal = r2(ingresos.filter((i) => i.vehiculoId === v.id).reduce((s, i) => s + Number(i.monto), 0));
    return {
      vehiculo: { id: v.id, codigo: v.codigo, nombre: v.nombre, tipo: v.tipo, tarifaAlquiler: v.tarifaAlquiler ? Number(v.tarifaAlquiler) : null, tarifaPeriodo: v.tarifaPeriodo },
      fuenteIngreso: fuente,
      contrato: resumenContrato(tarifa.contratoDe(diaRef)),
      ingresoReferenciaDia: refDia,
      ingresoReferenciaMes: refMes,
      ingresoReal,
      diasHabilesMes: diasDelMes.length,
      diasEvaluados: diasHastaHoy.length,
      diasProductivos: productivos,
      diasTaller: taller,
      diasParada: parada,
      diasSinRegistro: sinRegistro,
      utilizacion: diasHastaHoy.length ? Math.round((productivos / diasHastaHoy.length) * 100) : 0,
      perdidaTaller: r2(perdidaTaller),
      perdidaParada: r2(perdidaParada),
      perdidaTotal: r2(perdidaTaller + perdidaParada),
      posiblePerdidaSinRegistro: r2(posiblePerdida), // días hábiles sin jornada ni ingreso y sin motivo: revisar
    };
  };
  const filas = await Promise.all(vehiculos.map(fila));

  const suma = (k: keyof (typeof filas)[number]) => r2(filas.reduce((s, f) => s + (Number(f[k]) || 0), 0));
  return {
    mes,
    diasHabilesMes: diasDelMes.length,
    diasEvaluados: diasHastaHoy.length,
    totales: {
      ingresoReferenciaMes: suma("ingresoReferenciaMes"),
      ingresoReal: suma("ingresoReal"),
      perdidaTaller: suma("perdidaTaller"),
      perdidaParada: suma("perdidaParada"),
      perdidaTotal: suma("perdidaTotal"),
      posiblePerdidaSinRegistro: suma("posiblePerdidaSinRegistro"),
    },
    unidades: filas,
  };
}

/** Avisa una vez cuando una unidad pasa su fecha estimada de salida (revisión cada hora) */
export async function revisarRetrasosTaller() {
  const abiertas = await prisma.estadiaTaller.findMany({ where: { fechaSalida: null, fechaSalidaEstimada: { not: null } }, include: incluir });
  const jefes = await prisma.usuario.findMany({ where: { rol: { in: ["ADMIN", "ENCARGADO"] }, activo: true }, select: { id: true } });
  for (const e of abiertas) {
    const ev = await evaluarEstadia(e);
    if (ev.retrasoDias <= 0) continue;
    const clave = `TALLER_RETRASO:${e.id}:${ev.fechaSalidaEstimada}`;
    const donde = ev.tipo === "TALLER" ? "sigue en taller" : "sigue parada";
    for (const j of jefes) {
      const ya = await prisma.notificacion.findFirst({ where: { usuarioId: j.id, data: { path: "$.clave", equals: clave } }, select: { id: true } });
      if (ya) continue;
      await notificar(j.id, "MANTENIMIENTO",
        `⏰ ${ev.vehiculo.codigo} ${donde} (debía volver el ${new Date(ev.fechaSalidaEstimada + "T12:00:00").toLocaleDateString("es-PE")})`,
        `${ev.motivoTexto}: lleva ${ev.diasHabiles} días hábiles sin trabajar.` +
          (ev.perdida ? ` Se dejó de generar S/ ${ev.perdida.toLocaleString("es-PE", { minimumFractionDigits: 2 })}.` : ""),
        { clave, estadiaId: e.id, vehiculoId: ev.vehiculo.id, taller: true });
    }
  }
}

export function iniciarControlTaller() {
  const tick = () => revisarRetrasosTaller().catch((e) => console.error("[taller] error:", (e as Error).message));
  setTimeout(tick, 15_000);
  setInterval(tick, 60 * 60 * 1000);
}
