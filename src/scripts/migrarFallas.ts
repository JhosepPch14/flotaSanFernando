/**
 * MIGRAR FALLAS ANTIGUAS
 *
 * Antes, el reporte de falla del chofer solo se guardaba como notificación (una copia por cada
 * administrador / encargado). Este script las convierte en registros de ReporteFalla, para que
 * aparezcan en "Fallas reportadas" con su foto, ubicación y seguimiento.
 *
 * Se puede correr varias veces: lo que ya fue migrado no se duplica.
 *
 * Uso:  npm run migrar:fallas
 */
import { prisma } from "../lib/prisma";

async function main() {
  const notifs = await prisma.notificacion.findMany({
    where: { data: { path: "$.averia", equals: true } },
    orderBy: { creadoEn: "asc" },
  });

  // Cada reporte llegó como N notificaciones (una por jefe): se agrupan por quién, qué y cuándo (al minuto)
  const grupos = new Map<string, typeof notifs>();
  for (const n of notifs) {
    const d = (n.data ?? {}) as any;
    if (d.reporteFallaId) continue; // ya tiene su reporte
    const clave = `${d.reportadoPorId}|${n.cuerpo}|${n.creadoEn.toISOString().slice(0, 16)}`;
    grupos.set(clave, [...(grupos.get(clave) ?? []), n]);
  }

  let creados = 0;
  for (const lista of grupos.values()) {
    const n = lista[0];
    const d = (n.data ?? {}) as any;
    if (!d.reportadoPorId) continue;
    // Cuerpo: "<chofer> reportó <TIPO> en <unidad>: <descripción>"
    const descripcion = n.cuerpo.split(": ").slice(1).join(": ").trim() || n.cuerpo;
    const reporte = await prisma.reporteFalla.create({
      data: {
        vehiculoId: d.vehiculoId ?? null,
        reportadoPorId: d.reportadoPorId,
        tipo: String(d.tipoAveria || "OTRO").slice(0, 60),
        descripcion,
        fotoUrl: d.fotoUrl ?? null,
        latitud: d.latitud ?? null,
        longitud: d.longitud ?? null,
        creadoEn: n.creadoEn,
      },
    });
    for (const x of lista) {
      await prisma.notificacion.update({ where: { id: x.id }, data: { data: { ...((x.data ?? {}) as object), reporteFallaId: reporte.id } } });
    }
    creados++;
  }
  console.log(`Notificaciones de falla encontradas: ${notifs.length}. Reportes creados: ${creados}.`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
