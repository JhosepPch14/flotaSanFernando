import { ContratoAlquiler, ModalidadTarifa, Vehiculo } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { env } from "../lib/env";
import { notificar } from "./notificaciones";

/**
 * Contratos de alquiler: a qué empresa se alquila cada unidad y a cuánto.
 *  - Con cada jornada cerrada se genera solo el ingreso (horas / km del tablero × tarifa del contrato vigente).
 *  - "Lo que genera la unidad por día" sale del contrato vigente ese día; si no hay contrato, de su historial.
 *  - Al registrar un contrato nuevo (otra empresa, otra tarifa) se cierra el anterior y se compara cuánto
 *    más o menos genera por día; el sistema se ajusta solo desde esa fecha.
 */

const DIA_MS = 86400000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const claveDia = (d: Date) => d.toISOString().slice(0, 10);
const esHabil = (d: Date) => env.DIAS_LABORALES.includes(d.getUTCDay());

export const MODALIDAD_TEXTO: Record<ModalidadTarifa, string> = { HORA: "hora", DIA: "día", MES: "mes", KM: "km" };

function habilesDelMes(d: Date): number {
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  let n = 0;
  for (let x = Date.UTC(y, m, 1); new Date(x).getUTCMonth() === m; x += DIA_MS) if (esHabil(new Date(x))) n++;
  return n || 1;
}

/** Tarifa del contrato en soles */
export function tarifaSoles(c: Pick<ContratoAlquiler, "tarifa" | "moneda" | "tipoCambio">): number {
  return Number(c.tarifa) * (c.moneda === "USD" ? Number(c.tipoCambio ?? 0) : 1);
}

/** Contrato vigente de una unidad en un día */
export function contratoEn<T extends Pick<ContratoAlquiler, "fechaInicio" | "fechaFin">>(contratos: T[], dia: Date): T | null {
  const t = dia.getTime();
  return contratos
    .filter((c) => c.fechaInicio.getTime() <= t && (!c.fechaFin || c.fechaFin.getTime() >= t))
    .sort((a, b) => b.fechaInicio.getTime() - a.fechaInicio.getTime())[0] ?? null;
}

/**
 * Uso promedio por día trabajado (horas o km) según sus jornadas de los últimos 60 días.
 * Sirve para pasar una tarifa por hora / km a "cuánto genera por día".
 */
export async function usoPromedioDiario(vehiculoId: number, antesDe = new Date()): Promise<number | null> {
  const regs = await prisma.registroDiario.findMany({
    where: { vehiculoId, fecha: { gte: new Date(antesDe.getTime() - 60 * DIA_MS), lt: antesDe }, trabajado: { gt: 0 } },
    select: { trabajado: true },
  });
  if (!regs.length) return null;
  return regs.reduce((s, r) => s + Number(r.trabajado), 0) / regs.length;
}

/** Cuánto genera por día hábil un contrato en una fecha (HORA / KM se convierten con el uso promedio) */
export function porDiaDeContrato(c: ContratoAlquiler, dia: Date, usoDiario: number | null): number {
  const t = tarifaSoles(c);
  switch (c.modalidad) {
    case "DIA": return t;
    case "MES": return t / habilesDelMes(dia);
    case "HORA":
    case "KM": {
      // Sin historial de uso se asume el mínimo del contrato o, para horas, una jornada de 8 h
      const uso = Math.max(usoDiario ?? 0, Number(c.minimoPorDia ?? 0)) || (c.modalidad === "HORA" ? 8 : 0);
      return t * uso;
    }
  }
}

/**
 * Genera (o recalcula) el ingreso de una jornada a partir del contrato vigente ese día.
 * Si no hay contrato vigente con ingresos automáticos, no hace nada. Nunca lanza error: una falla aquí
 * no debe impedir que el conductor cierre su jornada.
 */
export async function generarIngresoDeJornada(registroId: number) {
  try {
    const reg = await prisma.registroDiario.findUnique({ where: { id: registroId }, include: { vehiculo: true, ingresoGenerado: true } });
    if (!reg || !reg.horaFin && Number(reg.trabajado) <= 0) return null;
    // Un ingreso cargado a mano para esa jornada no se toca
    if (reg.ingresoGenerado && !reg.ingresoGenerado.automatico) return reg.ingresoGenerado;
    // Si ese día ya hay un ingreso manual de la unidad (no generado por el sistema), no se duplica
    const manual = await prisma.ingreso.findFirst({
      where: { vehiculoId: reg.vehiculoId, fecha: reg.fecha, automatico: false, registroId: null },
      select: { id: true },
    });
    if (manual) {
      if (reg.ingresoGenerado?.automatico) await prisma.ingreso.delete({ where: { id: reg.ingresoGenerado.id } });
      return null;
    }

    const contratos = await prisma.contratoAlquiler.findMany({ where: { vehiculoId: reg.vehiculoId } });
    const c = contratoEn(contratos, reg.fecha);
    if (!c || !c.generarIngresos || c.modalidad === "MES") {
      // Sin contrato (o mensual, que se cobra aparte): si había uno automático de antes, se quita
      if (reg.ingresoGenerado?.automatico) await prisma.ingreso.delete({ where: { id: reg.ingresoGenerado.id } });
      return null;
    }

    const v = reg.vehiculo;
    const horas = v.medicion === "HORAS" ? Number(reg.trabajado) : Number(reg.horasJornada ?? 0);
    const km = v.medicion === "KM" ? Number(reg.trabajado) : 0;
    let cantidad = c.modalidad === "HORA" ? horas : c.modalidad === "KM" ? km : 1;
    if (c.minimoPorDia && c.modalidad !== "DIA") cantidad = Math.max(cantidad, Number(c.minimoPorDia));
    if (cantidad <= 0) return null;

    const tSoles = tarifaSoles(c);
    const monto = r2(cantidad * tSoles);
    const unidad = MODALIDAD_TEXTO[c.modalidad];
    const concepto = `Alquiler ${v.codigo} a ${c.cliente} — ${c.modalidad === "DIA" ? "1 día" : `${cantidad.toLocaleString("es-PE")} ${unidad === "hora" ? "h" : unidad}`} × ` +
      `${c.moneda === "USD" ? `US$ ${Number(c.tarifa).toFixed(2)} (TC ${Number(c.tipoCambio).toFixed(3)})` : `S/ ${Number(c.tarifa).toFixed(2)}`}/${unidad}`;

    const data = {
      vehiculoId: v.id, obraId: c.obraId ?? reg.obraId, registradoPorId: reg.usuarioId, fecha: reg.fecha,
      concepto, monto, automatico: true, contratoId: c.id, registroId: reg.id, cantidad,
    };
    return reg.ingresoGenerado
      ? prisma.ingreso.update({ where: { id: reg.ingresoGenerado.id }, data })
      : prisma.ingreso.create({ data });
  } catch (e) {
    console.error("[contratos] no se pudo generar el ingreso de la jornada", registroId, (e as Error).message);
    return null;
  }
}

/** Recalcula los ingresos automáticos de las jornadas que caen dentro de un contrato (al crearlo o corregirlo) */
export async function recalcularIngresosContrato(vehiculoId: number, desde: Date, hasta: Date | null) {
  const regs = await prisma.registroDiario.findMany({
    where: { vehiculoId, fecha: { gte: desde, ...(hasta ? { lte: hasta } : {}) } },
    select: { id: true },
  });
  let n = 0;
  for (const r of regs) if (await generarIngresoDeJornada(r.id)) n++;
  return n;
}

/** Ingreso promedio por día con ingresos (historial) en los 60 días anteriores a una fecha */
export async function promedioHistorico(vehiculoId: number, antesDe: Date): Promise<number | null> {
  const dias = await prisma.ingreso.groupBy({
    by: ["fecha"],
    where: { vehiculoId, fecha: { gte: new Date(antesDe.getTime() - 60 * DIA_MS), lt: antesDe } },
    _sum: { monto: true },
  });
  const total = dias.reduce((s, i) => s + Number(i._sum.monto ?? 0), 0);
  return dias.length && total > 0 ? total / dias.length : null;
}

/**
 * Sugerencia para un contrato nuevo a partir del historial: tarifa por hora / km / día que venía cobrando
 * y el último cliente / obra.
 */
export async function sugerenciaDesdeHistorial(vehiculoId: number) {
  const v = await prisma.vehiculo.findUnique({ where: { id: vehiculoId } });
  if (!v) return null;
  const desde = new Date(Date.now() - 90 * DIA_MS);
  const [ingresos, regs, ultimo] = await Promise.all([
    prisma.ingreso.findMany({ where: { vehiculoId, fecha: { gte: desde } }, select: { fecha: true, monto: true } }),
    prisma.registroDiario.findMany({ where: { vehiculoId, fecha: { gte: desde } }, select: { fecha: true, trabajado: true } }),
    prisma.ingreso.findFirst({ where: { vehiculoId }, orderBy: { fecha: "desc" }, include: { obra: true } }),
  ]);
  const montoPorDia = new Map<string, number>();
  ingresos.forEach((i) => montoPorDia.set(claveDia(i.fecha), (montoPorDia.get(claveDia(i.fecha)) ?? 0) + Number(i.monto)));
  // Solo días con ingreso y jornada para sacar la tarifa por unidad trabajada
  let monto = 0, uso = 0;
  for (const r of regs) {
    const m = montoPorDia.get(claveDia(r.fecha));
    if (m && Number(r.trabajado) > 0) { monto += m; uso += Number(r.trabajado); }
  }
  const totalIngresos = [...montoPorDia.values()].reduce((s, x) => s + x, 0);
  return {
    porDia: montoPorDia.size ? r2(totalIngresos / montoPorDia.size) : null,
    porUnidadTrabajada: uso ? r2(monto / uso) : null, // por hora (maquinaria) o por km (vehículos)
    modalidadSugerida: (v.medicion === "HORAS" ? "HORA" : "DIA") as ModalidadTarifa,
    diasConIngreso: montoPorDia.size,
    ultimoCliente: ultimo?.obra?.cliente ?? null,
    ultimaObraId: ultimo?.obraId ?? null,
  };
}

/** Compara un contrato con el anterior de la misma unidad: cuánto más / menos genera por día */
export async function compararConAnterior(c: ContratoAlquiler, v: Vehiculo) {
  const uso = await usoPromedioDiario(v.id, c.fechaInicio);
  const nuevoPorDia = porDiaDeContrato(c, c.fechaInicio, uso);
  const anterior = await prisma.contratoAlquiler.findFirst({
    where: { vehiculoId: v.id, id: { not: c.id }, fechaInicio: { lt: c.fechaInicio } },
    orderBy: { fechaInicio: "desc" },
  });
  let antesPorDia: number | null = null;
  let referencia: "CONTRATO" | "HISTORIAL" | null = null;
  if (anterior) { antesPorDia = porDiaDeContrato(anterior, c.fechaInicio, uso); referencia = "CONTRATO"; }
  else { antesPorDia = await promedioHistorico(v.id, c.fechaInicio); referencia = antesPorDia ? "HISTORIAL" : null; }
  const variacion = antesPorDia ? r2(((nuevoPorDia - antesPorDia) / antesPorDia) * 100) : null;
  return {
    nuevoPorDia: r2(nuevoPorDia),
    antesPorDia: antesPorDia ? r2(antesPorDia) : null,
    diferenciaPorDia: antesPorDia ? r2(nuevoPorDia - antesPorDia) : null,
    variacion,
    referencia,
    anterior: anterior ? { id: anterior.id, cliente: anterior.cliente, modalidad: anterior.modalidad, tarifa: Number(anterior.tarifa), moneda: anterior.moneda } : null,
    usoPromedio: uso ? r2(uso) : null,
  };
}

/** Avisa a control del nuevo contrato y cuánto cambia lo que genera la unidad */
export async function avisarNuevoContrato(c: ContratoAlquiler, v: Vehiculo, comp: Awaited<ReturnType<typeof compararConAnterior>>, quien: string) {
  const jefes = await prisma.usuario.findMany({ where: { rol: { in: ["ADMIN", "ENCARGADO"] }, activo: true }, select: { id: true } });
  const S = (n: number) => `S/ ${n.toLocaleString("es-PE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const tarifa = `${c.moneda === "USD" ? "US$" : "S/"} ${Number(c.tarifa).toFixed(2)}/${MODALIDAD_TEXTO[c.modalidad]}`;
  const flecha = comp.variacion == null ? "" : comp.variacion > 0 ? `📈 +${comp.variacion}%` : comp.variacion < 0 ? `📉 ${comp.variacion}%` : "= igual";
  const cuerpo = `${v.nombre} pasa a ${c.cliente} por ${tarifa} (≈${S(comp.nuevoPorDia)} por día).` +
    (comp.antesPorDia != null
      ? ` Antes generaba ≈${S(comp.antesPorDia)} por día (${comp.referencia === "CONTRATO" ? `contrato con ${comp.anterior?.cliente}` : "según su historial"}): ` +
        `${comp.diferenciaPorDia! >= 0 ? "gana" : "deja de ganar"} ${S(Math.abs(comp.diferenciaPorDia!))} por día.`
      : "") + ` Registró: ${quien}.`;
  for (const j of jefes) {
    await notificar(j.id, "GENERAL", `📄 ${v.codigo}: nuevo contrato con ${c.cliente} ${flecha}`.trim(), cuerpo, { contratoId: c.id, vehiculoId: v.id });
  }
}
