import express from "express";
import http from "http";
import cors from "cors";
import helmet from "helmet";
import path from "path";
import { env } from "./lib/env";
import { iniciarSocket } from "./socket";
import { authRouter } from "./routes/auth";
import { usuariosRouter } from "./routes/usuarios";
import { vehiculosRouter } from "./routes/vehiculos";
import { registrosRouter } from "./routes/registros";
import { gastosRouter } from "./routes/gastos";
import { chatRouter } from "./routes/chat";
import { reportesRouter } from "./routes/reportes";
import { gpsRouter } from "./routes/gps";
import { notificacionesRouter } from "./routes/notificaciones";
import { mantenimientoRouter } from "./routes/mantenimiento";
import { iniciarControlAsistencia } from "./services/controlAsistencia";
import { iniciarControlVencimientos } from "./services/vencimientos";
import { tallerRouter } from "./routes/taller";
import { contratosRouter } from "./routes/contratos";
import { obrasRouter } from "./routes/obras";
import { iniciarControlTaller } from "./services/taller";

const app = express();
app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: "cross-origin" } }));
app.use(cors({ origin: env.CORS_ORIGINS, credentials: true }));
app.use(express.json({ limit: "2mb" }));

// Fotos de boletas servidas de forma estática
app.use("/uploads", express.static(path.resolve(env.UPLOADS_DIR)));

// Servir aplicación web frontend
app.use(express.static(path.resolve(__dirname, "../public")));

app.get("/api/health", (_req, res) => res.json({ ok: true, servicio: "flota-api" }));
app.use("/auth", authRouter);
app.use("/usuarios", usuariosRouter);
app.use("/vehiculos", vehiculosRouter);
app.use("/registros", registrosRouter);
app.use("/gastos", gastosRouter);
app.use("/chat", chatRouter);
app.use("/reportes", reportesRouter);
app.use("/gps", gpsRouter);
app.use("/notificaciones", notificacionesRouter);
app.use("/mantenimiento", mantenimientoRouter);
app.use("/taller", tallerRouter);
app.use("/contratos", contratosRouter);
app.use("/obras", obrasRouter);

// Manejo de errores general
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  res.status(err.status ?? 500).json({ error: err.message ?? "Error interno" });
});

const server = http.createServer(app);
iniciarSocket(server);

server.listen(env.PORT, () => {
  console.log(`API de flota escuchando en http://localhost:${env.PORT}`);
  iniciarControlAsistencia();
  iniciarControlVencimientos();
  iniciarControlTaller();
});
