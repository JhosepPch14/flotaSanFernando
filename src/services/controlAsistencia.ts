import { prisma } from "../lib/prisma";
import { env } from "../lib/env";
import { notificar } from "./notificaciones";

/**
 * Control de asistencia: si a la hora límite (entrada + tolerancia, ej. 08:00 + 15 min = 08:15)
 * un trabajador no ha marcado "Iniciar jornada", se le notifica a él y a los administradores/encargados.
 * Revisa cada minuto; cada día se avisa una sola vez por trabajador (se deduplica en BD,
 * así que reiniciar el servidor no repite avisos).
 */

/** Fecha y hora actuales en la zona horaria de la empresa (por defecto America/Lima). */
export function ahoraLocal(d = new Date()) {
  const partes = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: env.ZONA_HORARIA,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
    }).formatToParts(d).map((p) => [p.type, p.value])
  );
  const dias: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    fecha: `${partes.year}-${partes.month}-${partes.day}`, // "2026-10-17"
    minutos: Number(partes.hour) * 60 + Number(partes.minute), // minutos desde medianoche
    diaSemana: dias[partes.weekday as string],
  };
}

function aMinutos(hhmm: string) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + (m || 0);
}

function aHHMM(min: number) {
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

/** Minuto del día a partir del cual se considera tardanza (ej. 08:15 -> 495). */
export function minutoLimite() {
  return aMinutos(env.HORA_ENTRADA) + env.TOLERANCIA_MINUTOS;
}

export function esDiaLaboral(diaSemana: number) {
  return env.DIAS_LABORALES.includes(diaSemana);
}

async function controles() {
  return prisma.usuario.findMany({ where: { rol: { in: ["ADMIN", "ENCARGADO"] }, activo: true }, select: { id: true } });
}

/** Revisa quién no marcó inicio de jornada hoy y notifica. Devuelve la lista de faltantes. */
export async function revisarAsistencia() {
  const { fecha, minutos, diaSemana } = ahoraLocal();
  if (!esDiaLaboral(diaSemana) || minutos < minutoLimite()) return [];

  const fechaDb = new Date(fecha); // las fechas @db.Date se guardan como medianoche UTC
  const limite = aHHMM(minutoLimite());

  const conductores = await prisma.usuario.findMany({
    where: { rol: "CONDUCTOR", activo: true },
    select: { id: true, nombre: true, vehiculosAsignados: { where: { activo: true }, select: { id: true, codigo: true } } },
  });

  const faltantes: { id: number; nombre: string; unidad: string | null }[] = [];
  for (const c of conductores) {
    const idsVeh = c.vehiculosAsignados.map((v) => v.id);
    const marco = await prisma.registroDiario.findFirst({
      where: {
        fecha: fechaDb,
        horaInicio: { not: null },
        OR: [{ usuarioId: c.id }, ...(idsVeh.length ? [{ vehiculoId: { in: idsVeh } }] : [])],
      },
      select: { id: true },
    });
    if (marco) continue;

    // ¿Ya se le avisó hoy?
    const yaAvisado = await prisma.notificacion.findFirst({
      where: { usuarioId: c.id, tipo: "TARDANZA", data: { path: "$.fecha", equals: fecha } },
      select: { id: true },
    });
    if (yaAvisado) continue;

    faltantes.push({ id: c.id, nombre: c.nombre, unidad: c.vehiculosAsignados[0]?.codigo ?? null });
  }

  if (!faltantes.length) return [];

  const jefes = await controles();
  for (const f of faltantes) {
    await notificar(
      f.id, "TARDANZA", "⏰ No has marcado tu inicio de jornada",
      `Son más de las ${limite} y aún no registras tu inicio de jornada. Márcalo ahora desde la app.`,
      { fecha, conductorId: f.id }
    );
    for (const j of jefes) {
      await notificar(
        j.id, "TARDANZA", `⏰ ${f.nombre} no marcó su entrada`,
        `${f.nombre}${f.unidad ? ` (${f.unidad})` : ""} no registró su inicio de jornada hasta las ${limite} (${fecha}).`,
        { fecha, conductorId: f.id }
      );
    }
  }
  console.log(`[asistencia] ${fecha}: ${faltantes.length} trabajador(es) sin marcar a las ${limite}`);
  return faltantes;
}

/** Al marcar después de la hora límite, avisa a los jefes a qué hora llegó realmente. */
export async function avisarMarcaTardia(conductorId: number, nombre: string, horaInicio: Date) {
  const { fecha, minutos, diaSemana } = ahoraLocal(horaInicio);
  if (!esDiaLaboral(diaSemana) || minutos <= minutoLimite()) return;
  const retraso = minutos - aMinutos(env.HORA_ENTRADA);
  for (const j of await controles()) {
    await notificar(
      j.id, "TARDANZA", `🕒 ${nombre} marcó tarde`,
      `${nombre} registró su inicio de jornada a las ${aHHMM(minutos)} (${retraso} min después de las ${env.HORA_ENTRADA}).`,
      { fecha, conductorId, retrasoMin: retraso }
    );
  }
}

export function iniciarControlAsistencia() {
  let enCurso = false;
  const tick = async () => {
    if (enCurso) return;
    enCurso = true;
    try {
      await revisarAsistencia();
    } catch (e) {
      console.error("[asistencia] error al revisar:", (e as Error).message);
    } finally {
      enCurso = false;
    }
  };
  setInterval(tick, 60_000);
  tick();
  console.log(
    `[asistencia] control activo: entrada ${env.HORA_ENTRADA}, tolerancia ${env.TOLERANCIA_MINUTOS} min, zona ${env.ZONA_HORARIA}`
  );
}
