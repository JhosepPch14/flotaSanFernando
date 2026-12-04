/**
 * SIMULADOR DE GPS EN VIVO — Trujillo
 *
 * Hace exactamente lo mismo que la app móvil del conductor: cada pocos segundos envía
 * POST /gps/ping con su ubicación. Así se prueba la cadena completa:
 *
 *   celular (simulado) ──► POST /gps/ping ──► MySQL (Vehiculo + HistorialUbicacion)
 *                                        └──► socket "gps:posicion" ──► mapa web en vivo
 *
 * Escenarios que se ven en el mapa:
 *   - EN MOVIMIENTO (ONLINE): avanza por calles reales, con paradas en semáforos.
 *   - DETENIDO: maquinaria trabajando en obra (velocidad 0, la señal "tiembla" unos metros).
 *   - SIN SEÑAL (OFFLINE): una unidad deja de transmitir; a los 15 min el panel la marca OFFLINE.
 *
 * Uso (con el backend corriendo en otra terminal: npm run dev):
 *   npm run simular:gps
 *   npm run simular:gps -- --intervalo 3 --acelerar 4
 *   npm run simular:gps -- --vehiculos 2,3,4        (solo esas unidades; útil si la Hilux va con un celular real)
 *   npm run simular:gps -- --sin-velocidad          (no envía velocidad: la calcula el backend por distancia/tiempo)
 */
import { prisma } from "../lib/prisma";
import { env } from "../lib/env";
import { firmarToken } from "../middleware/auth";
import { rutasTrujillo, RutaDemo } from "./rutasTrujillo";

// ── Parámetros de línea de comandos ──
function arg(nombre: string, porDefecto?: string): string | undefined {
  const i = process.argv.indexOf(`--${nombre}`);
  if (i === -1) return porDefecto;
  const v = process.argv[i + 1];
  return v && !v.startsWith("--") ? v : "true";
}
const API = arg("api", `http://localhost:${env.PORT}`)!;
const INTERVALO_SEG = Number(arg("intervalo", "5"));   // cada cuánto "reporta" el celular
const ACELERAR = Number(arg("acelerar", "3"));          // >1 = las unidades avanzan más rápido que en la realidad
const SIN_VELOCIDAD = arg("sin-velocidad") === "true";
const SOLO = arg("vehiculos")?.split(",").map(Number);

type Modo = "RUTA" | "OBRA" | "SIN_SENAL";

/** Qué hace cada tipo de unidad en la demo */
function planPara(tipo: string, indice: number): { ruta: RutaDemo; modo: Modo; factorVel: number } {
  const r = (clave: string) => rutasTrujillo.find((x) => x.clave === clave)!;
  if (tipo === "CAMIONETA") return { ruta: r("anillo"), modo: "RUTA", factorVel: 1 };
  if (tipo === "CAMION") return { ruta: r("salaverry"), modo: "RUTA", factorVel: 0.85 };
  // Maquinaria: la primera trabaja quieta en obra, la segunda se traslada lento, la tercera pierde señal
  const maquinaria: { ruta: RutaDemo; modo: Modo; factorVel: number }[] = [
    { ruta: r("huanchaco"), modo: "OBRA", factorVel: 0 },
    { ruta: r("huacas"), modo: "RUTA", factorVel: 0.45 },
    { ruta: r("milagro"), modo: "SIN_SENAL", factorVel: 0 },
  ];
  return maquinaria[indice % maquinaria.length];
}

// ── Geometría ──
const RAD = Math.PI / 180;
function distanciaMetros(a: [number, number], b: [number, number]): number {
  const dLat = (b[0] - a[0]) * RAD, dLon = (b[1] - a[1]) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}
function rumboGrados(a: [number, number], b: [number, number]): number {
  const y = Math.sin((b[1] - a[1]) * RAD) * Math.cos(b[0] * RAD);
  const x = Math.cos(a[0] * RAD) * Math.sin(b[0] * RAD) - Math.sin(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.cos((b[1] - a[1]) * RAD);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}
/** Ruido de unos metros, como el de un GPS de celular real */
function ruido(p: [number, number], metros: number): [number, number] {
  const d = metros / 111320;
  return [p[0] + (Math.random() - 0.5) * 2 * d, p[1] + (Math.random() - 0.5) * 2 * d];
}

interface Unidad {
  id: number;
  codigo: string;
  nombre: string;
  token: string;
  ruta: RutaDemo;
  modo: Modo;
  factorVel: number;
  puntos: [number, number][];   // sentido actual (ida o vuelta)
  tramo: number;                // índice del punto de partida del tramo actual
  avanceTramo: number;          // metros recorridos dentro del tramo
  paradaTicks: number;          // ticks que le quedan detenido (semáforo / descarga)
  motivoParada: string;
  pings: number;
}

async function enviarPing(u: Unidad, pos: [number, number], velocidad: number, rumbo: number | null, evento: string) {
  const res = await fetch(`${API}/gps/ping`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${u.token}` },
    body: JSON.stringify({
      vehiculoId: u.id,
      latitud: Number(pos[0].toFixed(7)),
      longitud: Number(pos[1].toFixed(7)),
      velocidad: SIN_VELOCIDAD ? null : Number(velocidad.toFixed(1)),
      precision: Number((4 + Math.random() * 8).toFixed(1)),
      rumbo: rumbo === null ? null : Number(rumbo.toFixed(0)),
      evento,
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  u.pings++;
}

/** Avanza la unidad por su ruta y devuelve lo que "mediría" el GPS en este instante */
function mover(u: Unidad): { pos: [number, number]; vel: number; rumbo: number | null; estado: string } {
  const actual = () => {
    const a = u.puntos[u.tramo], b = u.puntos[u.tramo + 1] ?? a;
    const largo = distanciaMetros(a, b) || 1;
    const t = Math.min(1, u.avanceTramo / largo);
    return { pos: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t] as [number, number], rumbo: rumboGrados(a, b) };
  };

  if (u.paradaTicks > 0) {
    u.paradaTicks--;
    if (u.paradaTicks === 0 && u.tramo >= u.puntos.length - 1) {
      // Terminó de descargar en destino: emprende el regreso por la misma ruta
      u.puntos = [...u.puntos].reverse();
      u.tramo = 0;
      u.avanceTramo = 0;
    }
    return { pos: ruido(actual().pos, 3), vel: 0, rumbo: null, estado: u.motivoParada };
  }

  // Velocidad de crucero con variación natural del tráfico
  const vel = u.ruta.velMax * u.factorVel * (0.7 + Math.random() * 0.3);
  let metros = (vel / 3.6) * INTERVALO_SEG * ACELERAR;
  while (metros > 0 && u.tramo < u.puntos.length - 1) {
    const largo = distanciaMetros(u.puntos[u.tramo], u.puntos[u.tramo + 1]);
    const resta = largo - u.avanceTramo;
    if (metros < resta) { u.avanceTramo += metros; metros = 0; }
    else { metros -= resta; u.tramo++; u.avanceTramo = 0; }
  }

  const { pos, rumbo } = actual();
  if (u.tramo >= u.puntos.length - 1) {
    u.paradaTicks = 6;
    u.motivoParada = "llegó a destino, descargando";
  } else if (Math.random() < 0.06) {
    u.paradaTicks = 1 + Math.floor(Math.random() * 3);
    u.motivoParada = "semáforo / tráfico";
  }
  return { pos: ruido(pos, 2), vel, rumbo, estado: "en movimiento" };
}

async function main() {
  // Verificar que el backend esté levantado antes de empezar
  try {
    await fetch(`${API}/gps/en-vivo`);
  } catch {
    console.error(`❌ No se pudo conectar a ${API}. Levanta el backend primero con: npm run dev`);
    process.exit(1);
  }

  const vehiculos = await prisma.vehiculo.findMany({
    where: { activo: true, ...(SOLO ? { id: { in: SOLO } } : {}) },
    include: { conductor: true },
    orderBy: { id: "asc" },
  });
  if (!vehiculos.length) {
    console.error("❌ No hay vehículos activos para simular.");
    process.exit(1);
  }
  const admin = await prisma.usuario.findFirst({ where: { rol: "ADMIN", activo: true } });

  const unidades: Unidad[] = [];
  let indiceMaquinaria = 0;
  for (const v of vehiculos) {
    const plan = planPara(v.tipo, v.tipo === "MAQUINARIA" ? indiceMaquinaria++ : 0);
    // El token es el mismo que recibiría el celular al iniciar sesión (conductor asignado o, si no hay, el admin)
    const quien = v.conductor?.activo ? v.conductor : admin;
    if (!quien) continue;
    const token = firmarToken({ id: quien.id, rol: quien.rol, nombre: quien.nombre });

    // Cada unidad arranca en un punto distinto de su ruta para que no salgan todas juntas
    const puntos = plan.ruta.puntos;
    const inicio = plan.modo === "OBRA" ? puntos.length - 1 : Math.floor(Math.random() * puntos.length * 0.3);
    unidades.push({
      id: v.id, codigo: v.codigo, nombre: v.nombre, token,
      ruta: plan.ruta, modo: plan.modo, factorVel: plan.factorVel,
      puntos, tramo: inicio, avanceTramo: 0, paradaTicks: 0, motivoParada: "", pings: 0,
    });

    await prisma.vehiculo.update({ where: { id: v.id }, data: { ubicacionActual: plan.ruta.destino } });

    // Unidad sin señal: se deja su último reporte hace 40 min, para que el panel la muestre OFFLINE
    if (plan.modo === "SIN_SENAL") {
      const p = puntos[Math.floor(puntos.length / 2)];
      await prisma.vehiculo.update({
        where: { id: v.id },
        data: { latitud: p[0], longitud: p[1], velocidad: 0, ultimaConexionGps: new Date(Date.now() - 40 * 60 * 1000) },
      });
    }
  }

  console.log("\n🛰️  SIMULADOR GPS — TRUJILLO");
  console.log(`   API: ${API} | reporte cada ${INTERVALO_SEG}s | velocidad x${ACELERAR}${SIN_VELOCIDAD ? " | velocidad la calcula el backend" : ""}`);
  console.log("   Abre el panel web → GPS en vivo para ver las unidades moverse. Ctrl+C para detener.\n");
  for (const u of unidades) {
    const modo = u.modo === "RUTA" ? "🚚 en ruta" : u.modo === "OBRA" ? "🏗️  trabajando en obra (detenido)" : "📵 sin señal (OFFLINE)";
    console.log(`   ${u.codigo.padEnd(8)} ${u.nombre.padEnd(30)} ${modo} — ${u.ruta.nombre}`);
  }
  console.log("");

  let tick = 0;
  const ciclo = async () => {
    tick++;
    const hora = new Date().toLocaleTimeString("es-PE", { timeZone: env.ZONA_HORARIA });
    const lineas: string[] = [];
    for (const u of unidades) {
      if (u.modo === "SIN_SENAL") continue;
      try {
        if (u.modo === "OBRA") {
          // Excavadora operando: no se traslada, solo "tiembla" la señal
          const pos = ruido(u.puntos[u.puntos.length - 1], 4);
          await enviarPing(u, pos, 0, null, u.pings === 0 ? "INICIO_JORNADA" : "TURNO_ACTIVO");
          lineas.push(`   ${u.codigo.padEnd(8)}   0.0 km/h  trabajando en obra`);
        } else {
          const m = mover(u);
          await enviarPing(u, m.pos, m.vel, m.rumbo, u.pings === 0 ? "INICIO_JORNADA" : "TURNO_ACTIVO");
          const pct = Math.round((u.tramo / (u.puntos.length - 1)) * 100);
          lineas.push(`   ${u.codigo.padEnd(8)} ${m.vel.toFixed(1).padStart(5)} km/h  ${m.estado.padEnd(30)} ${String(pct).padStart(3)}% del tramo  (${m.pos[0].toFixed(5)}, ${m.pos[1].toFixed(5)})`);
        }
      } catch (e) {
        lineas.push(`   ${u.codigo.padEnd(8)} ⚠️  error: ${(e as Error).message}`);
      }
    }
    console.log(`[${hora}] Ping #${tick}`);
    lineas.forEach((l) => console.log(l));
  };

  await ciclo();
  const timer = setInterval(ciclo, INTERVALO_SEG * 1000);

  process.on("SIGINT", async () => {
    clearInterval(timer);
    const total = unidades.reduce((s, u) => s + u.pings, 0);
    console.log(`\n🛑 Simulación detenida. ${total} pings enviados. Las unidades pasarán a DETENIDO (3 min) y luego OFFLINE (15 min).`);
    await prisma.$disconnect();
    process.exit(0);
  });
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
