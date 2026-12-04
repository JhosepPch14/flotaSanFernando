import { prisma } from "../lib/prisma";

/** Obra donde trabaja ahora la unidad (si tiene una asignada): las jornadas y gastos quedan a su nombre */
export async function obraActualDe(vehiculoId: number | null | undefined) {
  if (!vehiculoId) return null;
  const v = await prisma.vehiculo.findUnique({ where: { id: vehiculoId }, select: { obraActualId: true } });
  return v?.obraActualId ?? null;
}
