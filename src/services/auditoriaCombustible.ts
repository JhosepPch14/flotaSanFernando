import { prisma } from "../lib/prisma";
import { notificar } from "./notificaciones";
import { env } from "../lib/env";
import { GoogleGenAI } from "@google/genai";

const ai = env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: env.GEMINI_API_KEY }) : null;

export interface ResultadoAuditoria {
  alerta: boolean;
  diagnostico: string;
  rendimientoCalculado?: number;
}

/**
 * Analiza el consumo de combustible de una unidad para detectar consumos anormales
 * que podrían indicar sustracción de petróleo.
 */
export async function auditarConsumoCombustible(params: {
  vehiculoId: number;
  galones: number;
  monto: number;
}): Promise<ResultadoAuditoria> {
  const { vehiculoId, galones, monto } = params;
  if (!galones || galones <= 0) {
    return { alerta: false, diagnostico: "Sin datos suficientes de galones." };
  }

  const vehiculo = await prisma.vehiculo.findUnique({
    where: { id: vehiculoId },
    include: { registros: { orderBy: { fecha: "desc" }, take: 1 } },
  });

  if (!vehiculo) {
    return { alerta: false, diagnostico: "Vehículo no encontrado" };
  }

  const ultimoRegistro = vehiculo.registros[0];
  const trabajado = ultimoRegistro ? Number(ultimoRegistro.trabajado) : 0;

  let alerta = false;
  let diagnostico = "";
  let rendimientoCalculado: number | undefined;

  if (vehiculo.medicion === "KM") {
    // Camioneta / Camión: km recorridos / galones
    if (trabajado > 0) {
      const kmPorGalon = trabajado / galones;
      rendimientoCalculado = Number(kmPorGalon.toFixed(2));
      const esperado = vehiculo.consumoEsperado ? Number(vehiculo.consumoEsperado) : 35; // default 35 km/gal

      // Si el rendimiento es menor al 55% de lo esperado (ej. rinde menos de 18 km/gal en vez de 35)
      if (kmPorGalon < esperado * 0.55) {
        alerta = true;
        diagnostico = `Se cargaron ${galones.toFixed(1)} galones para un recorrido de solo ${trabajado} km (${kmPorGalon.toFixed(1)} km/gal), cuando lo esperado es ~${esperado} km/gal. Algo no cuadra: podría haber sustracción de petróleo o una fuga. Conviene revisarlo.`;
      } else {
        diagnostico = `Consumo normal: ${kmPorGalon.toFixed(1)} km/galón (Esperado: ${esperado} km/gal).`;
      }
    } else {
      diagnostico = `Carga de ${galones.toFixed(1)} galones registrada sin recorrido reportado en el día.`;
    }
  } else {
    // Maquinaria Pesada: galones consumidos / horas trabajadas
    if (trabajado > 0) {
      const galonesPorHora = galones / trabajado;
      rendimientoCalculado = Number(galonesPorHora.toFixed(2));
      const esperadoMax = vehiculo.consumoEsperado ? Number(vehiculo.consumoEsperado) : 4.5; // default 4.5 gal/hora

      // Si consume más del 160% de lo esperado (ej. más de 7.5 galones/hora)
      if (galonesPorHora > esperadoMax * 1.6) {
        alerta = true;
        diagnostico = `Consumo de ${galonesPorHora.toFixed(1)} gal/hora (${galones.toFixed(1)} gal en ${trabajado} horas), por encima del máximo esperado de ${esperadoMax} gal/h. Algo no cuadra: podría haber sustracción de petróleo o una falla mecánica. Conviene revisarlo.`;
      } else {
        diagnostico = `Consumo operativo dentro del rango: ${galonesPorHora.toFixed(1)} gal/hora (Esperado: ~${esperadoMax} gal/h).`;
      }
    } else {
      diagnostico = `Carga de ${galones.toFixed(1)} galones registrada en maquinaria sin horas reportadas.`;
    }
  }

  // Si hay clave de Gemini y se detectó alerta, podemos enriquecer el diagnóstico
  if (alerta && ai) {
    try {
      const prompt = `Actúa como auditor de maquinaria y flotas de transporte en Perú.
Vehículo: ${vehiculo.codigo} (${vehiculo.nombre}, tipo: ${vehiculo.tipo}, combustible: ${vehiculo.combustible}).
Datos del día:
- Trabajo realizado: ${trabajado} ${vehiculo.medicion}
- Combustible cargado: ${galones} galones (Monto: S/ ${monto})
- Rendimiento: ${rendimientoCalculado ?? "N/D"}
Diagnóstico inicial: ${diagnostico}
Redacta en un párrafo corto (máximo 3 líneas) una recomendación precisa para el encargado de obra sobre qué revisar (precintos de tanque, kilometraje adulterado, boleta inflada o fuga).`;

      const resp = await ai.models.generateContent({
        model: env.GEMINI_MODEL,
        contents: prompt,
      });
      if (resp.text) {
        diagnostico += `\nQué revisar:${resp.text.trim()}`;
      }
    } catch (e) {
      console.warn("Fallo análisis IA de combustible:", (e as Error).message);
    }
  }

  // Si hay alerta, notificar a todos los encargados y administradores
  if (alerta) {
    const encargados = await prisma.usuario.findMany({
      where: { rol: { in: ["ADMIN", "ENCARGADO"] }, activo: true },
      select: { id: true },
    });

    for (const enc of encargados) {
      await notificar(
        enc.id,
        "CONSUMO_ANORMAL",
        `⚠️ Consumo inusual de petróleo: ${vehiculo.codigo}`,
        diagnostico,
        { vehiculoId: vehiculo.id, alerta: true }
      );
    }
  }

  return { alerta, diagnostico, rendimientoCalculado };
}
