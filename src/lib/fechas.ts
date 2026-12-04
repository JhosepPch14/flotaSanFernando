import path from "path";
import { env } from "./env";

/** Fecha de hoy (AAAA-MM-DD) en la zona horaria de la empresa, no en UTC. */
export function hoyLocal(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: env.ZONA_HORARIA }).format(new Date());
}

/** URL pública de un archivo subido, sin importar dónde esté UPLOADS_DIR ni desde dónde se arranque el proceso. */
export function urlDeUpload(rutaArchivo: string): string {
  const relativa = path.relative(path.resolve(env.UPLOADS_DIR), path.resolve(rutaArchivo)).replace(/\\/g, "/");
  return `/uploads/${relativa}`;
}
