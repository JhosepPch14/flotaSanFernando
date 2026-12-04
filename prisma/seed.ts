// Datos iniciales: un admin, un conductor y dos vehículos de ejemplo.
// Ejecutar: npm run seed
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

const prisma = new PrismaClient();

async function main() {
  const admin = await prisma.usuario.upsert({
    where: { celular: "999000001" },
    update: {},
    create: { nombre: "Administrador", dni: "10000001", celular: "999000001", passwordHash: await bcrypt.hash("admin1234", 10), rol: "ADMIN" },
  });
  const conductor = await prisma.usuario.upsert({
    where: { celular: "999000002" },
    update: {},
    create: { nombre: "Juan Conductor", dni: "10000002", celular: "999000002", passwordHash: await bcrypt.hash("1234", 10), rol: "CONDUCTOR" },
  });

  await prisma.vehiculo.upsert({
    where: { codigo: "ABC-123" },
    update: {},
    create: { codigo: "ABC-123", nombre: "Hilux blanca", tipo: "CAMIONETA", medicion: "KM", marca: "Toyota", modelo: "Hilux", anio: 2020, lecturaActual: 85000, conductorId: conductor.id },
  });
  await prisma.vehiculo.upsert({
    where: { codigo: "EXC-01" },
    update: {},
    create: { codigo: "EXC-01", nombre: "Excavadora CAT 320", tipo: "MAQUINARIA", medicion: "HORAS", marca: "Caterpillar", modelo: "320", lecturaActual: 4200 },
  });

  await prisma.conversacion.create({
    data: { tipo: "DIRECTA", participantes: { create: [{ usuarioId: admin.id }, { usuarioId: conductor.id }] } },
  });

  console.log("Seed listo. Admin: 999000001 / admin1234 — Conductor: 999000002 / 1234");
}

main().finally(() => prisma.$disconnect());
