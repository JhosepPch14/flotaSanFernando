import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { hoyLocal } from "../lib/fechas";
import { notificar } from "./notificaciones";
import { estadoLicencia } from "./informePersonal";

/**
 * Vencimientos de cada unidad:
 *  - Planes de mantenimiento (cada X km / horas de horómetro y/o cada X días)
 *  - Documentos con fecha de vencimiento (SOAT, revisión técnica, póliza...)
 *
 * Para km u horas no hay "fecha", así que se estiman los días que faltan con el uso real
 * de la unidad (promedio diario de las jornadas de los últimos 30 días).
 * Se avisa a administradores y encargados `diasAviso` días antes (por defecto 5) y otra vez al vencer.
 */

export type EstadoVencimiento = "VENCIDO" | "PROXIMO" | "AL_DIA" | "SIN_DATOS";

export interface Vencimiento {
  clase: "PLAN" | "DOCUMENTO";
  id: number;
  vehiculo: { id: number; codigo: string; nombre: string; medicion: "KM" | "HORAS"; conductorId: number | null };
  nombre: string;                 // "Cambio de aceite", "SOAT"...
  estado: EstadoVencimiento;
  diasRestantes: number | null;   // negativo = días vencido
  detalle: string;                // texto listo para mostrar
  diasAviso: number;
  // Solo planes:
  intervaloLectura?: number | null;
  intervaloDias?: number | null;
  ultimaLectura?: number;
  ultimaFecha?: string;
  lecturaActual?: number;
  proximaLectura?: number | null;
  restanteLectura?: number | null;
  promedioDiario?: number | null;
  // Fecha límite (de calendario o estimada por uso)
  fechaLimite: string | null;
  // Solo documentos:
  tipoDoc?: string;
  numero?: string | null;
  entidad?: string | null;
  archivoUrl?: string | null;
  // Para no repetir el mismo aviso: cambia cuando se renueva el documento o se hace el mantenimiento
  ciclo: string;
}

const DIA_MS = 86400000;
const NOMBRE_DOC: Record<string, string> = {
  SOAT: "SOAT",
  REVISION_TECNICA: "Revisión técnica",
  TARJETA_PROPIEDAD: "Tarjeta de propiedad",
  POLIZA: "Póliza de seguro",
  OTRO: "Documento",
};

/** Fecha @db.Date (medianoche UTC) del día de hoy en la zona de la empresa */
function hoyDb(): Date {
  return new Date(hoyLocal());
}
function fechaISO(d: Date): string {
  return d.toISOString().slice(0, 10);
}
function fechaCorta(d: Date): string {
  return d.toLocaleDateString("es-PE", { timeZone: "UTC", day: "2-digit", month: "2-digit", year: "numeric" });
}
function diasHasta(d: Date): number {
  return Math.round((d.getTime() - hoyDb().getTime()) / DIA_MS);
}
function textoDias(dias: number): string {
  if (dias < 0) return `venció hace ${-dias} día${dias === -1 ? "" : "s"}`;
  if (dias === 0) return "vence hoy";
  if (dias === 1) return "vence mañana";
  return `faltan ${dias} días`;
}

function clasificar(dias: number | null, diasAviso: number): EstadoVencimiento {
  if (dias === null) return "SIN_DATOS";
  if (dias < 0) return "VENCIDO";
  if (dias <= diasAviso) return "PROXIMO";
  return "AL_DIA";
}

/** Uso promedio por día (km u horas) según las jornadas de los últimos 30 días */
export async function promediosDiarios(vehiculoIds: number[]): Promise<Map<number, number>> {
  const desde = new Date(hoyDb().getTime() - 30 * DIA_MS);
  const registros = await prisma.registroDiario.findMany({
    where: { vehiculoId: { in: vehiculoIds }, fecha: { gte: desde } },
    select: { vehiculoId: true, fecha: true, trabajado: true },
  });
  const porVeh = new Map<number, { total: number; primera: Date }>();
  for (const r of registros) {
    const a = porVeh.get(r.vehiculoId) ?? { total: 0, primera: r.fecha };
    a.total += Number(r.trabajado || 0);
    if (r.fecha < a.primera) a.primera = r.fecha;
    porVeh.set(r.vehiculoId, a);
  }
  const res = new Map<number, number>();
  for (const [id, a] of porVeh) {
    // Días calendario desde la primera jornada (mín. 7 para que un solo día no dispare el promedio)
    const dias = Math.max(7, Math.round((hoyDb().getTime() - a.primera.getTime()) / DIA_MS) + 1);
    if (a.total > 0) res.set(id, a.total / dias);
  }
  return res;
}

type PlanConVehiculo = Prisma.PlanMantenimientoGetPayload<{ include: { vehiculo: true } }>;

export function evaluarPlan(p: PlanConVehiculo, promedio: number | null): Vencimiento {
  const v = p.vehiculo;
  const unidad = v.medicion === "KM" ? "km" : "h";
  const lecturaActual = Number(v.lecturaActual);
  const ultimaLectura = Number(p.ultimaLectura);
  const intervaloLectura = p.intervaloLectura === null ? null : Number(p.intervaloLectura);

  const candidatos: { dias: number; fecha: Date; texto: string; sinDias?: boolean }[] = [];
  let proximaLectura: number | null = null;
  let restanteLectura: number | null = null;

  // Por km / horómetro
  if (intervaloLectura) {
    proximaLectura = ultimaLectura + intervaloLectura;
    restanteLectura = Number((proximaLectura - lecturaActual).toFixed(1));
    if (restanteLectura <= 0) {
      const dias = promedio ? -Math.ceil(-restanteLectura / promedio) : 0;
      candidatos.push({
        dias: Math.min(-1, dias),
        fecha: new Date(hoyDb().getTime() + dias * DIA_MS),
        texto: `pasó el límite de ${proximaLectura.toLocaleString("es-PE")} ${unidad} por ${(-restanteLectura).toLocaleString("es-PE")} ${unidad}`,
      });
    } else if (promedio) {
      const dias = Math.floor(restanteLectura / promedio);
      candidatos.push({
        dias,
        fecha: new Date(hoyDb().getTime() + dias * DIA_MS),
        texto: `faltan ${restanteLectura.toLocaleString("es-PE")} ${unidad} (≈${dias} día${dias === 1 ? "" : "s"} al ritmo de ${promedio.toFixed(1)} ${unidad}/día)`,
      });
    } else {
      // Sin jornadas recientes no se puede estimar en días: se avisa al quedar menos del 10% del intervalo
      const dias = restanteLectura <= intervaloLectura * 0.1 ? p.diasAviso : 999;
      candidatos.push({
        dias,
        fecha: new Date(hoyDb().getTime() + dias * DIA_MS),
        texto: `faltan ${restanteLectura.toLocaleString("es-PE")} ${unidad} (sin jornadas recientes para estimar días)`,
        sinDias: true,
      });
    }
  }

  // Por tiempo
  if (p.intervaloDias) {
    const fecha = new Date(p.ultimaFecha.getTime() + p.intervaloDias * DIA_MS);
    const dias = diasHasta(fecha);
    candidatos.push({ dias, fecha, texto: `${textoDias(dias)} (${fechaCorta(fecha)})` });
  }

  // Manda lo que ocurra primero
  candidatos.sort((a, b) => a.dias - b.dias);
  const primero = candidatos[0] ?? null;
  const estado = primero ? clasificar(primero.dias, p.diasAviso) : "SIN_DATOS";

  return {
    clase: "PLAN",
    id: p.id,
    vehiculo: { id: v.id, codigo: v.codigo, nombre: v.nombre, medicion: v.medicion, conductorId: v.conductorId },
    nombre: p.nombre,
    estado,
    diasRestantes: primero && !primero.sinDias ? primero.dias : null,
    detalle: primero ? primero.texto : "Sin intervalo definido",
    diasAviso: p.diasAviso,
    intervaloLectura,
    intervaloDias: p.intervaloDias,
    ultimaLectura,
    ultimaFecha: fechaISO(p.ultimaFecha),
    lecturaActual,
    proximaLectura,
    restanteLectura,
    promedioDiario: promedio ? Number(promedio.toFixed(2)) : null,
    fechaLimite: primero && !primero.sinDias ? fechaISO(primero.fecha) : null,
    ciclo: `${fechaISO(p.ultimaFecha)}|${ultimaLectura}`,
  };
}

type DocConVehiculo = Prisma.DocumentoVehiculoGetPayload<{ include: { vehiculo: true } }>;

export function evaluarDocumento(d: DocConVehiculo): Vencimiento {
  const v = d.vehiculo;
  const dias = d.fechaVencimiento ? diasHasta(d.fechaVencimiento) : null;
  return {
    clase: "DOCUMENTO",
    id: d.id,
    vehiculo: { id: v.id, codigo: v.codigo, nombre: v.nombre, medicion: v.medicion, conductorId: v.conductorId },
    nombre: NOMBRE_DOC[d.tipo] ?? d.tipo,
    estado: clasificar(dias, d.diasAviso),
    diasRestantes: dias,
    detalle: d.fechaVencimiento ? `${textoDias(dias!)} (${fechaCorta(d.fechaVencimiento)})` : "Sin fecha de vencimiento",
    diasAviso: d.diasAviso,
    fechaLimite: d.fechaVencimiento ? fechaISO(d.fechaVencimiento) : null,
    tipoDoc: d.tipo,
    numero: d.numero,
    entidad: d.entidad,
    archivoUrl: d.archivoUrl,
    ciclo: d.fechaVencimiento ? fechaISO(d.fechaVencimiento) : "sin-fecha",
  };
}

const ORDEN: Record<EstadoVencimiento, number> = { VENCIDO: 0, PROXIMO: 1, SIN_DATOS: 2, AL_DIA: 3 };

/** Estado de todos los planes y documentos activos (opcionalmente de ciertas unidades) */
export async function calcularVencimientos(vehiculoIds?: number[]): Promise<Vencimiento[]> {
  const filtroVeh = { activo: true, ...(vehiculoIds ? { id: { in: vehiculoIds } } : {}) };
  const [planes, documentos] = await Promise.all([
    prisma.planMantenimiento.findMany({ where: { activo: true, vehiculo: filtroVeh }, include: { vehiculo: true } }),
    prisma.documentoVehiculo.findMany({ where: { activo: true, vehiculo: filtroVeh }, include: { vehiculo: true } }),
  ]);
  const promedios = await promediosDiarios([...new Set(planes.map((p) => p.vehiculoId))]);

  return [
    ...planes.map((p) => evaluarPlan(p, promedios.get(p.vehiculoId) ?? null)),
    ...documentos.map(evaluarDocumento),
  ].sort((a, b) => ORDEN[a.estado] - ORDEN[b.estado] || (a.diasRestantes ?? 9999) - (b.diasRestantes ?? 9999));
}

/** Envía los avisos pendientes (una sola vez por etapa y por ciclo). Devuelve cuántos avisos nuevos salieron. */
export async function revisarVencimientos(): Promise<number> {
  const items = (await calcularVencimientos()).filter((i) => i.estado === "PROXIMO" || i.estado === "VENCIDO");
  if (!items.length) return 0;

  const jefes = await prisma.usuario.findMany({
    where: { rol: { in: ["ADMIN", "ENCARGADO"] }, activo: true },
    select: { id: true },
  });

  let enviados = 0;
  for (const i of items) {
    const clave = `${i.clase}:${i.id}:${i.estado}:${i.ciclo}`;
    const tipo = i.clase === "PLAN" ? "MANTENIMIENTO" : "DOCUMENTO_VENCE";
    const icono = i.estado === "VENCIDO" ? "🔴" : "🟠";
    const titulo =
      i.estado === "VENCIDO"
        ? `${icono} ${i.vehiculo.codigo}: ${i.nombre} — VENCIDO`
        : i.clase === "PLAN"
          ? `${icono} ${i.vehiculo.codigo}: se acerca ${i.nombre}`
          : `${icono} ${i.vehiculo.codigo}: ${i.nombre} por vencer`;
    const cuerpo = `${i.vehiculo.nombre} — ${i.nombre}: ${i.detalle}.`;

    // Los documentos (SOAT, revisión técnica) también le llegan al conductor asignado
    const destinatarios = new Set(jefes.map((j) => j.id));
    if (i.clase === "DOCUMENTO" && i.vehiculo.conductorId) destinatarios.add(i.vehiculo.conductorId);

    for (const usuarioId of destinatarios) {
      const ya = await prisma.notificacion.findFirst({
        where: { usuarioId, tipo, data: { path: "$.clave", equals: clave } },
        select: { id: true },
      });
      if (ya) continue;
      await notificar(usuarioId, tipo, titulo, cuerpo, {
        clave,
        vehiculoId: i.vehiculo.id,
        ...(i.clase === "PLAN" ? { planId: i.id } : { documentoId: i.id }),
      });
      enviados++;
    }
  }
  if (enviados) console.log(`[vencimientos] ${enviados} aviso(s) enviados`);
  return enviados;
}

/** Licencias de conducir por vencer (30 días) o vencidas: avisa al trabajador y a control, una vez por etapa */
export async function revisarLicencias(): Promise<number> {
  const conductores = await prisma.usuario.findMany({
    where: { activo: true, licenciaVencimiento: { not: null } },
    select: { id: true, nombre: true, licenciaNumero: true, licenciaVencimiento: true, vehiculosAsignados: { where: { activo: true }, select: { codigo: true } } },
  });
  const jefes = await prisma.usuario.findMany({ where: { rol: { in: ["ADMIN", "ENCARGADO"] }, activo: true }, select: { id: true } });
  let enviados = 0;
  for (const c of conductores) {
    const { estado, diasRestantes } = estadoLicencia(c.licenciaVencimiento);
    if (estado !== "POR_VENCER" && estado !== "VENCIDA") continue;
    const clave = `LICENCIA:${c.id}:${estado}:${fechaISO(c.licenciaVencimiento!)}`;
    const venc = fechaCorta(c.licenciaVencimiento!);
    const unidad = c.vehiculosAsignados[0]?.codigo;
    const avisos = [
      { usuarioId: c.id, titulo: estado === "VENCIDA" ? "🔴 Tu licencia de conducir venció" : "🟠 Tu licencia de conducir está por vencer",
        cuerpo: estado === "VENCIDA" ? `Venció el ${venc}. Renuévala y avisa a tu encargado.` : `Vence el ${venc} (en ${diasRestantes} días). Inicia la renovación.` },
      ...jefes.filter((j) => j.id !== c.id).map((j) => ({ usuarioId: j.id,
        titulo: `${estado === "VENCIDA" ? "🔴" : "🟠"} Licencia de ${c.nombre} ${estado === "VENCIDA" ? "VENCIDA" : "por vencer"}`,
        cuerpo: `${c.nombre}${unidad ? ` (${unidad})` : ""}: licencia ${c.licenciaNumero ?? ""} ${estado === "VENCIDA" ? `venció el ${venc}. No debería conducir.` : `vence el ${venc} (en ${diasRestantes} días).`}` })),
    ];
    for (const a of avisos) {
      const ya = await prisma.notificacion.findFirst({ where: { usuarioId: a.usuarioId, tipo: "DOCUMENTO_VENCE", data: { path: "$.clave", equals: clave } }, select: { id: true } });
      if (ya) continue;
      await notificar(a.usuarioId, "DOCUMENTO_VENCE", a.titulo, a.cuerpo, { clave, licenciaDe: c.id });
      enviados++;
    }
  }
  return enviados;
}

/** Revisa al arrancar y luego cada hora */
export function iniciarControlVencimientos() {
  let enCurso = false;
  const tick = async () => {
    if (enCurso) return;
    enCurso = true;
    try {
      await revisarVencimientos();
      await revisarLicencias();
    } catch (e) {
      console.error("[vencimientos] error al revisar:", (e as Error).message);
    } finally {
      enCurso = false;
    }
  };
  setTimeout(tick, 10_000);
  setInterval(tick, 60 * 60 * 1000);
  console.log("[vencimientos] control activo: SOAT, documentos y mantenimientos (revisión cada hora)");
}
