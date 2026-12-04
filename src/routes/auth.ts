import { Router } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { firmarToken, requiereAuth } from "../middleware/auth";

export const authRouter = Router();

const loginSchema = z.object({
  dni: z.string().trim().regex(/^\d{8}$/),
  clave: z.string().min(4),
});

// POST /auth/login  { dni, clave }
authRouter.post("/login", async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Datos inválidos" });

  const { dni, clave } = parsed.data;
  const u = await prisma.usuario.findUnique({
    where: { dni },
    include: {
      vehiculosAsignados: {
        where: { activo: true },
        select: { id: true, codigo: true, nombre: true, tipo: true, medicion: true, lecturaActual: true, estadoOperativo: true, ubicacionActual: true },
      },
    },
  });
  if (!u || !u.activo) return res.status(401).json({ error: "DNI o clave incorrectos" });

  const ok = await bcrypt.compare(clave, u.passwordHash);
  if (!ok) return res.status(401).json({ error: "DNI o clave incorrectos" });

  const token = firmarToken({ id: u.id, rol: u.rol, nombre: u.nombre });
  res.json({
    token,
    usuario: {
      id: u.id,
      nombre: u.nombre,
      dni: u.dni,
      celular: u.celular,
      rol: u.rol,
      vehiculosAsignados: u.vehiculosAsignados,
    },
  });
});

// GET /auth/me
authRouter.get("/me", requiereAuth, async (req, res) => {
  const u = await prisma.usuario.findUnique({
    where: { id: req.usuario!.id },
    select: {
      id: true,
      nombre: true,
      dni: true,
      celular: true,
      rol: true,
      vehiculosAsignados: {
        where: { activo: true },
        select: { id: true, codigo: true, nombre: true, tipo: true, medicion: true, lecturaActual: true, estadoOperativo: true, ubicacionActual: true },
      },
    },
  });
  res.json(u);
});

// POST /auth/fcm-token  { token }  -> registra el token push del celular
authRouter.post("/fcm-token", requiereAuth, async (req, res) => {
  const token = String(req.body?.token ?? "");
  if (!token) return res.status(400).json({ error: "Token requerido" });
  await prisma.usuario.update({ where: { id: req.usuario!.id }, data: { fcmToken: token } });
  res.json({ ok: true });
});
