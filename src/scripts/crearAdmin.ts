/**
 * Crea (o actualiza la clave de) un administrador. Para el primer acceso en el servidor,
 * en lugar del seed de ejemplo con claves débiles.
 *
 * Uso en el servidor (después de npm run build):
 *   node dist/scripts/crearAdmin.js --dni 45678912 --nombre "Juan Pérez" --celular 987654321 --clave "UnaClaveSegura"
 */
import bcrypt from "bcryptjs";
import { prisma } from "../lib/prisma";

function arg(nombre: string): string | undefined {
  const i = process.argv.indexOf(`--${nombre}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

async function main() {
  const dni = arg("dni") ?? "";
  const nombre = arg("nombre") ?? "Administrador";
  const celular = arg("celular") ?? "";
  const clave = arg("clave") ?? "";

  if (!/^\d{8}$/.test(dni)) throw new Error("--dni debe tener 8 dígitos");
  if (!/^\d{9}$/.test(celular)) throw new Error("--celular debe tener 9 dígitos");
  if (clave.length < 8) throw new Error("--clave debe tener al menos 8 caracteres");

  const passwordHash = await bcrypt.hash(clave, 10);
  const u = await prisma.usuario.upsert({
    where: { dni },
    update: { passwordHash, rol: "ADMIN", activo: true },
    create: { dni, nombre, celular, passwordHash, rol: "ADMIN" },
  });
  console.log(`Administrador listo: ${u.nombre} (DNI ${u.dni}). Ya puede iniciar sesión.`);
}

main()
  .catch((e) => {
    console.error("No se pudo crear el administrador:", e.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
