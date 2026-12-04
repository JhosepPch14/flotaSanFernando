import "dotenv/config";

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Falta la variable de entorno ${name} (revisa tu .env)`);
  return v;
}

export const env = {
  DATABASE_URL: req("DATABASE_URL"),
  JWT_SECRET: req("JWT_SECRET"),
  JWT_EXPIRES: process.env.JWT_EXPIRES ?? "30d",
  PORT: Number(process.env.PORT ?? 4000),
  CORS_ORIGINS: (process.env.CORS_ORIGINS ?? "http://localhost:5173").split(",").map((s) => s.trim()),
  UPLOADS_DIR: process.env.UPLOADS_DIR ?? "./uploads",
  // Documentos personales (DNI, licencias): NO se sirven públicamente, solo por la API con sesión de control
  PRIVADOS_DIR: process.env.PRIVADOS_DIR ?? "./privado",
  GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? "",
  GEMINI_MODEL: process.env.GEMINI_MODEL ?? "gemini-2.5-flash",
  FIREBASE_SERVICE_ACCOUNT: process.env.FIREBASE_SERVICE_ACCOUNT ?? "",
  // Control de asistencia: hora de entrada, minutos de tolerancia y días laborables (0=domingo ... 6=sábado)
  HORA_ENTRADA: process.env.HORA_ENTRADA ?? "08:00",
  TOLERANCIA_MINUTOS: Number(process.env.TOLERANCIA_MINUTOS ?? 15),
  DIAS_LABORALES: (process.env.DIAS_LABORALES ?? "1,2,3,4,5,6").split(",").map((s) => Number(s.trim())),
  ZONA_HORARIA: process.env.ZONA_HORARIA ?? "America/Lima",
};
