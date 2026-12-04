import fs from "fs";
import { GoogleGenAI } from "@google/genai";
import { env } from "../lib/env";

const ai = env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: env.GEMINI_API_KEY }) : null;

export interface DatosBoleta {
  fecha?: string;            // AAAA-MM-DD
  hora?: string;             // HH:MM
  monto?: number;            // total en soles (S/.)
  categoria?: string;        // COMBUSTIBLE | REPUESTO | MANTENIMIENTO | LLANTAS | PEAJE | VIATICO | LAVADO | SEGURO | OTRO
  galones?: number;          // total de galones abastecidos
  precioGalon?: number;      // costo unitario por galón
  tipoDocumento?: string;    // BOLETA | FACTURA | RECIBO | TICKET
  numeroDocumento?: string;  // serie-numero (ej. B001-001248)
  rucProveedor?: string;     // RUC de 11 dígitos
  proveedor?: string;        // Nombre comercial / razón social del grifo o local de abastecimiento (ej. Primax Estación Moche)
  descripcion?: string;      // Tipo de combustible (ej. Diesel B5 S-50, Gasolina Regular)
  confianza?: number;        // 0 a 1
  observacion?: string;
}

const PROMPT = `Eres un asistente contable y perito de combustible para una empresa de construcción, camionetas y maquinaria pesada en Perú.
Analiza la foto del ticket, boleta electrónica, factura o recibo emitido por el grifo o estación de servicios.
Extrae con la máxima precisión posible todos los datos clave y devuelve SOLO un JSON con la siguiente estructura:
{
  "fecha": "AAAA-MM-DD",
  "hora": "HH:MM",
  "monto": número total pagado en soles (S/.),
  "categoria": "COMBUSTIBLE" (o "REPUESTO" si es una tienda de autopartes/ferretería),
  "galones": número de galones abastecidos (si la boleta está en litros, conviértelo dividiendo litros entre 3.7854),
  "precioGalon": precio unitario en soles por galón (ejemplo: 17.80 o 18.50),
  "tipoDocumento": "BOLETA" o "FACTURA" o "TICKET",
  "numeroDocumento": "serie y número del comprobante (ej. B001-001248)",
  "rucProveedor": "RUC de 11 dígitos del grifo o razón social",
  "proveedor": "Nombre comercial y ubicación del grifo o local de abastecimiento (ej. Primax Estación Moche, Repsol Panamericana, Pecsa Trujillo, Petroperu)",
  "descripcion": "Tipo de combustible (ej. Diesel B5 S-50, Gasolina Regular, Gasolina Premium)",
  "confianza": número de 0.0 a 1.0 según la legibilidad
}
Reglas matemáticas:
- Si tienes el total (monto) y los galones, precioGalon = monto / galones.
- Si tienes el total (monto) y precioGalon, galones = monto / precioGalon.
- Devuelve SOLO el JSON sin texto explicativo ni bloques markdown.`;

/** Envía la foto a Gemini y devuelve los campos sugeridos para registrar el gasto. */
export async function leerBoleta(rutaArchivo: string, mime: string): Promise<DatosBoleta> {
  if (!ai) {
    return {
      confianza: 0,
      observacion: "GEMINI_API_KEY no configurada en .env",
    };
  }
  const data = fs.readFileSync(rutaArchivo).toString("base64");

  const resp = await ai.models.generateContent({
    model: env.GEMINI_MODEL,
    contents: [{ role: "user", parts: [{ text: PROMPT }, { inlineData: { mimeType: mime, data } }] }],
    config: { responseMimeType: "application/json", temperature: 0 },
  });

  const texto = resp.text ?? "{}";
  return JSON.parse(texto) as DatosBoleta;
}

/** Redacta observaciones para un informe a partir de cifras ya calculadas. */
export async function resumirInforme(datos: unknown): Promise<string> {
  if (!ai) return "";
  const resp = await ai.models.generateContent({
    model: env.GEMINI_MODEL,
    contents: `Eres analista de flota. Con estos datos en JSON, redacta en español 4 a 6 observaciones breves y útiles
para el dueño del negocio: qué vehículo rinde mejor y peor, consumos anormales, gastos sin sustento, utilidad por unidad.
No repitas todas las cifras, solo las relevantes. Datos: ${JSON.stringify(datos)}`,
  });
  return resp.text ?? "";
}

export interface DatosTablero {
  lectura?: number;
  tipoMedicion?: "KM" | "HORAS";
  confianza?: number;
  observacion?: string;
}

const PROMPT_TABLERO = `Eres un sistema especializado en visión artificial para flotas de camionetas y maquinaria pesada en obras de construcción.
Analiza la foto del tablero de un vehículo o máquina pesada (odómetro digital, odómetro analógico u horómetro).
Tu tarea es extraer el número de lectura acumulada del tablero (kilometraje en camionetas u horas acumuladas en maquinaria pesada).
Devuelve SOLO un JSON con la siguiente estructura:
{
  "lectura": número exacto (ejemplo: 85240 o 4200.5, sin letras ni símbolos),
  "tipoMedicion": "KM" si es odómetro o "HORAS" si es horómetro,
  "confianza": número del 0.0 al 1.0 según la claridad de la foto,
  "observacion": "descripción breve del número detectado en el tablero"
}
Si la imagen no tiene números legibles de odómetro/horómetro, devuelve: { "lectura": null, "confianza": 0, "observacion": "No se detectó lectura legible" }.`;

/** Envía la foto del tablero a Gemini para extraer automáticamente el kilometraje o las horas. */
export async function leerTablero(rutaArchivo: string, mime: string): Promise<DatosTablero> {
  if (!ai) {
    return {
      lectura: undefined,
      confianza: 0,
      observacion: "GEMINI_API_KEY no configurada en .env. Puedes escribir el kilometraje manualmente.",
    };
  }
  const data = fs.readFileSync(rutaArchivo).toString("base64");

  const resp = await ai.models.generateContent({
    model: env.GEMINI_MODEL,
    contents: [{ role: "user", parts: [{ text: PROMPT_TABLERO }, { inlineData: { mimeType: mime, data } }] }],
    config: { responseMimeType: "application/json", temperature: 0 },
  });

  const texto = resp.text ?? "{}";
  return JSON.parse(texto) as DatosTablero;
}
