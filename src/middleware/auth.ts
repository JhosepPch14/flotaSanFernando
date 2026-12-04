import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { Rol } from "@prisma/client";
import { env } from "../lib/env";

export interface TokenPayload {
  id: number;
  rol: Rol;
  nombre: string;
}

declare global {
  namespace Express {
    interface Request {
      usuario?: TokenPayload;
    }
  }
}

export function firmarToken(p: TokenPayload): string {
  return jwt.sign(p, env.JWT_SECRET, { expiresIn: env.JWT_EXPIRES as jwt.SignOptions["expiresIn"] });
}

export function verificarToken(token: string): TokenPayload {
  return jwt.verify(token, env.JWT_SECRET) as TokenPayload;
}

/** Exige sesión válida (header Authorization: Bearer <token>) */
export function requiereAuth(req: Request, res: Response, next: NextFunction) {
  const h = req.headers.authorization;
  if (!h?.startsWith("Bearer ")) return res.status(401).json({ error: "No autenticado" });
  try {
    req.usuario = verificarToken(h.slice(7));
    next();
  } catch {
    return res.status(401).json({ error: "Sesión inválida o vencida" });
  }
}

/** Exige uno de los roles indicados */
export function requiereRol(...roles: Rol[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.usuario) return res.status(401).json({ error: "No autenticado" });
    if (!roles.includes(req.usuario.rol)) return res.status(403).json({ error: "Sin permiso" });
    next();
  };
}

export const soloControl = requiereRol("ADMIN", "ENCARGADO");
