import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { requiereAuth } from "../middleware/auth";
import { hoyLocal } from "../lib/fechas";
import { emitirAControl } from "../socket";
import { rutasTrujillo } from "../scripts/rutasTrujillo";

export const gpsRouter = Router();
gpsRouter.use(requiereAuth);

const pingSchema = z.object({
  latitud: z.number().min(-90).max(90),
  longitud: z.number().min(-180).max(180),
  velocidad: z.number().nonnegative().optional().nullable(),
  precision: z.number().nonnegative().optional().nullable(),
  rumbo: z.number().min(0).max(360).optional().nullable(),
  evento: z.string().optional().default("TURNO_ACTIVO"),
  vehiculoId: z.number().int().positive().optional().nullable(),
});

/** Lecturas con precisión peor que esto (en metros) no mueven la unidad. */
const GPS_PRECISION_MAXIMA = 100;
/** Desplazamientos menores a esto (o a 1.5× la precisión informada, si es mayor) se consideran "temblor" del GPS.
 *  Con GPS satelital (±3-8 m) la unidad se mueve desde ~10 m; con señal mala el margen crece solo. */
const GPS_MARGEN_MINIMO_METROS = 10;
const GPS_FACTOR_PRECISION = 1.5;
/** Precisión asumida cuando el celular no la informa. */
const GPS_PRECISION_DESCONOCIDA = 20;

/** Distancia en metros entre dos coordenadas (fórmula de Haversine). */
function distanciaMetros(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// POST /gps/ping -> llamado silenciosamente por la app móvil del conductor
gpsRouter.post("/ping", async (req, res) => {
  const p = pingSchema.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.flatten() });

  const { latitud, longitud, velocidad, precision, rumbo, evento, vehiculoId: bodyVehId } = p.data;
  const usuarioId = req.usuario!.id;

  // Determinar la unidad asignada a este trabajador
  let targetVehiculoId = bodyVehId;
  if (!targetVehiculoId) {
    const vehiculoAsignado = await prisma.vehiculo.findFirst({
      where: { conductorId: usuarioId, activo: true },
    });
    if (vehiculoAsignado) {
      targetVehiculoId = vehiculoAsignado.id;
    }
  }

  if (!targetVehiculoId) {
    return res.status(400).json({ error: "El trabajador no tiene una unidad asignada para transmitir GPS." });
  }

  const ahora = new Date();

  const actual = await prisma.vehiculo.findUnique({
    where: { id: targetVehiculoId },
    select: { latitud: true, longitud: true, ultimaConexionGps: true },
  });
  const tienePosicion = actual?.latitud != null && actual?.longitud != null;

  // Lectura demasiado imprecisa (típico bajo techo o con ubicación por red): no mueve la unidad,
  // solo confirma que el celular sigue conectado.
  if (tienePosicion && precision != null && precision > GPS_PRECISION_MAXIMA) {
    await prisma.vehiculo.update({ where: { id: targetVehiculoId }, data: { ultimaConexionGps: ahora } });
    return res.json({ ok: true, vehiculoId: targetVehiculoId, timestamp: ahora.toISOString(), ignorado: "precision" });
  }

  // Con la unidad quieta el GPS "tiembla": cada lectura cae unos metros en otro lado. Si la nueva
  // lectura está dentro del margen de error respecto a la posición actual, la unidad se queda
  // anclada donde está (no se mueve en el mapa ni ensucia el recorrido) y la velocidad es 0.
  let latFinal = latitud;
  let lngFinal = longitud;
  let velocidadFinal = velocidad ?? null;
  if (tienePosicion) {
    const latAnt = Number(actual!.latitud);
    const lngAnt = Number(actual!.longitud);
    const metros = distanciaMetros(latAnt, lngAnt, latitud, longitud);
    const margen = Math.max(GPS_MARGEN_MINIMO_METROS, (precision ?? GPS_PRECISION_DESCONOCIDA) * GPS_FACTOR_PRECISION);
    if (metros <= margen) {
      latFinal = latAnt;
      lngFinal = lngAnt;
      velocidadFinal = 0;
    } else if (!velocidadFinal && actual!.ultimaConexionGps) {
      // Muchos celulares no informan la velocidad: se estima con la distancia recorrida
      const segundos = (ahora.getTime() - actual!.ultimaConexionGps.getTime()) / 1000;
      velocidadFinal = segundos >= 3 && segundos <= 180
        ? Math.min(200, Number(((metros / segundos) * 3.6).toFixed(1)))
        : 0;
    }
  }

  // Actualizar última posición del vehículo
  await prisma.vehiculo.update({
    where: { id: targetVehiculoId },
    data: {
      latitud: latFinal,
      longitud: lngFinal,
      velocidad: velocidadFinal ?? 0,
      rumbo: rumbo ?? null,
      ultimaConexionGps: ahora,
    },
  });

  // Guardar en el historial de ruta
  const registro = await prisma.historialUbicacion.create({
    data: {
      vehiculoId: targetVehiculoId,
      usuarioId,
      latitud: latFinal,
      longitud: lngFinal,
      velocidad: velocidadFinal,
      precision: precision ?? null,
      rumbo: rumbo ?? null,
      evento: evento || "TURNO_ACTIVO",
      creadoEn: ahora,
    },
  });

  // Aviso inmediato al mapa en vivo de la web (sin esperar su refresco periódico)
  emitirAControl("gps:posicion", {
    vehiculoId: targetVehiculoId,
    latitud: latFinal,
    longitud: lngFinal,
    velocidad: velocidadFinal ?? 0,
    rumbo: rumbo ?? null,
    precision: precision ?? null,
    timestamp: ahora.toISOString(),
  });

  res.json({
    ok: true,
    vehiculoId: targetVehiculoId,
    timestamp: ahora.toISOString(),
    id: registro.id,
  });
});

// GET /gps/en-vivo -> panel admin: lista todas las unidades con última ubicación y estado
gpsRouter.get("/en-vivo", async (_req, res) => {
  const vehiculos = await prisma.vehiculo.findMany({
    where: { activo: true },
    include: {
      conductor: { select: { id: true, nombre: true, celular: true } },
      gastos: {
        where: { categoria: "COMBUSTIBLE" },
        select: { monto: true, galones: true },
      },
    },
    orderBy: { codigo: "asc" },
  });

  const ahoraMs = Date.now();

  const procesados = vehiculos.map((v) => {
    let estadoGps: "ONLINE" | "DETENIDO" | "OFFLINE" = "OFFLINE";
    let minutosSinReporte: number | null = null;

    if (v.ultimaConexionGps) {
      const diffMs = ahoraMs - new Date(v.ultimaConexionGps).getTime();
      minutosSinReporte = Math.max(0, Math.floor(diffMs / (1000 * 60)));

      if (minutosSinReporte <= 3) {
        estadoGps = (Number(v.velocidad || 0) > 3) ? "ONLINE" : "DETENIDO";
      } else if (minutosSinReporte <= 15) {
        estadoGps = "DETENIDO";
      } else {
        estadoGps = "OFFLINE";
      }
    }

    const totalGalones = v.gastos.reduce((s, g) => s + Number(g.galones || 0), 0);
    const totalGastoCombustible = v.gastos.reduce((s, g) => s + Number(g.monto || 0), 0);

    return {
      id: v.id,
      codigo: v.codigo,
      nombre: v.nombre,
      tipo: v.tipo,
      medicion: v.medicion,
      marca: v.marca,
      modelo: v.modelo,
      combustible: v.combustible,
      estadoOperativo: v.estadoOperativo,
      ubicacionActual: v.ubicacionActual,
      conductor: v.conductor,
      latitud: v.latitud ? Number(v.latitud) : null,
      longitud: v.longitud ? Number(v.longitud) : null,
      velocidad: v.velocidad ? Number(v.velocidad) : 0,
      rumbo: v.rumbo ? Number(v.rumbo) : null,
      ultimaConexionGps: v.ultimaConexionGps ? v.ultimaConexionGps.toISOString() : null,
      estadoGps,
      minutosSinReporte,
      totalGalones: Number(totalGalones.toFixed(1)),
      totalGastoCombustible: Number(totalGastoCombustible.toFixed(2)),
    };
  });

  res.json(procesados);
});

// GET /gps/historial/:vehiculoId?fecha=YYYY-MM-DD -> trazado del recorrido del día
gpsRouter.get("/historial/:vehiculoId", async (req, res) => {
  const vehiculoId = Number(req.params.vehiculoId);
  const fechaStr = (req.query.fecha as string) || hoyLocal();

  // El día se corta en hora de Perú (UTC-5, sin horario de verano), no en UTC:
  // si no, desde las 19:00 los puntos caen en el "día siguiente" y el recorrido sale vacío.
  const desde = new Date(`${fechaStr}T00:00:00.000-05:00`);
  const hasta = new Date(`${fechaStr}T23:59:59.999-05:00`);

  const puntos = await prisma.historialUbicacion.findMany({
    where: {
      vehiculoId,
      creadoEn: { gte: desde, lte: hasta },
    },
    include: {
      usuario: { select: { id: true, nombre: true } },
    },
    orderBy: { creadoEn: "asc" },
  });

  const formateados = puntos.map((p) => ({
    id: p.id,
    lat: Number(p.latitud),
    lng: Number(p.longitud),
    velocidad: p.velocidad ? Number(p.velocidad) : 0,
    evento: p.evento,
    hora: p.creadoEn.toLocaleTimeString("es-PE", { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
    fechaHora: p.creadoEn.toISOString(),
    usuario: p.usuario.nombre,
  }));

  res.json({
    vehiculoId,
    fecha: fechaStr,
    totalPuntos: formateados.length,
    puntos: formateados,
  });
});

// GET /gps/auditorias -> puntos de auditoría en mapa (cargas de combustible y registro de jornada)
gpsRouter.get("/auditorias", async (req, res) => {
  const fechaStr = req.query.fecha as string;
  let whereGasto: any = {
    categoria: "COMBUSTIBLE",
    latitud: { not: null },
    longitud: { not: null },
  };
  let whereReg: any = {
    OR: [
      { latitudInicio: { not: null } },
      { latitudFin: { not: null } },
    ],
  };

  if (fechaStr) {
    const fDate = new Date(`${fechaStr}T00:00:00.000Z`);
    whereGasto.fecha = fDate;
    whereReg.fecha = fDate;
  }

  const [cargasCombustible, jornadas] = await Promise.all([
    prisma.gasto.findMany({
      where: whereGasto,
      include: {
        vehiculo: { select: { id: true, codigo: true, nombre: true } },
        registradoPor: { select: { id: true, nombre: true } },
        evidencias: { select: { url: true } },
      },
      orderBy: { creadoEn: "desc" },
      take: 50,
    }),
    prisma.registroDiario.findMany({
      where: whereReg,
      include: {
        vehiculo: { select: { id: true, codigo: true, nombre: true } },
        usuario: { select: { id: true, nombre: true } },
      },
      orderBy: { creadoEn: "desc" },
      take: 50,
    }),
  ]);

  const auditorias = [
    ...cargasCombustible.map((g) => ({
      tipo: "CARGA_COMBUSTIBLE",
      id: g.id,
      vehiculo: g.vehiculo ? `${g.vehiculo.codigo} - ${g.vehiculo.nombre}` : "Sin unidad",
      vehiculoId: g.vehiculoId,
      operador: g.registradoPor.nombre,
      lat: Number(g.latitud),
      lng: Number(g.longitud),
      monto: Number(g.monto),
      galones: g.galones ? Number(g.galones) : null,
      proveedor: g.proveedor || "Grifo no especificado",
      documento: g.numeroDocumento || "Sin comprobante",
      fecha: g.fecha.toISOString().split("T")[0],
      hora: g.creadoEn.toLocaleTimeString("es-PE", { hour: "2-digit", minute: "2-digit" }),
      fotoUrl: g.evidencias[0]?.url || null,
      alerta: g.alertaCombustible,
    })),
    ...jornadas.flatMap((j) => {
      const items = [];
      if (j.latitudInicio && j.longitudInicio) {
        items.push({
          tipo: "INICIO_JORNADA",
          id: `ini-${j.id}`,
          vehiculo: `${j.vehiculo.codigo} - ${j.vehiculo.nombre}`,
          vehiculoId: j.vehiculoId,
          operador: j.usuario.nombre,
          lat: Number(j.latitudInicio),
          lng: Number(j.longitudInicio),
          lectura: Number(j.lecturaInicial),
          fecha: j.fecha.toISOString().split("T")[0],
          hora: j.horaInicio ? j.horaInicio.toLocaleTimeString("es-PE", { hour: "2-digit", minute: "2-digit" }) : "—",
          fotoUrl: j.fotoTableroInicial || null,
          alerta: false,
        });
      }
      if (j.latitudFin && j.longitudFin) {
        items.push({
          tipo: "FIN_JORNADA",
          id: `fin-${j.id}`,
          vehiculo: `${j.vehiculo.codigo} - ${j.vehiculo.nombre}`,
          vehiculoId: j.vehiculoId,
          operador: j.usuario.nombre,
          lat: Number(j.latitudFin),
          lng: Number(j.longitudFin),
          lectura: Number(j.lecturaFinal),
          trabajado: Number(j.trabajado),
          fecha: j.fecha.toISOString().split("T")[0],
          hora: j.horaFin ? j.horaFin.toLocaleTimeString("es-PE", { hour: "2-digit", minute: "2-digit" }) : "—",
          fotoUrl: j.fotoTableroFinal || null,
          alerta: false,
        });
      }
      return items;
    }),
  ];

  res.json(auditorias);
});

// POST /gps/semilla-demo -> inicializa coordenadas realistas en Trujillo para probar el mapa inmediatamente
// (para ver las unidades moviéndose en vivo usa: npm run simular:gps)
gpsRouter.post("/semilla-demo", async (_req, res) => {
  const vehiculos = await prisma.vehiculo.findMany({ where: { activo: true }, orderBy: { id: "asc" } });
  const ahora = new Date();
  const defaultUsuario = await prisma.usuario.findFirst({ where: { activo: true } });

  // Limpiar historial previo para evitar mezclas con puntos antiguos
  await prisma.historialUbicacion.deleteMany({
    where: { vehiculoId: { in: vehiculos.map((v) => v.id) } },
  });

  for (let i = 0; i < vehiculos.length; i++) {
    const v = vehiculos[i];
    const ruta = rutasTrujillo[i % rutasTrujillo.length];
    // Cada unidad ya recorrió una parte distinta de su ruta (entre 40% y 90%)
    const hasta = Math.max(2, Math.floor(ruta.puntos.length * (0.4 + ((i * 0.13) % 0.5))));
    const recorrido = ruta.puntos.slice(0, hasta).filter((_, k, arr) => k % 4 === 0 || k === arr.length - 1);
    const ult = recorrido[recorrido.length - 1];
    const usuarioRutaId = v.conductorId || defaultUsuario?.id;

    await prisma.vehiculo.update({
      where: { id: v.id },
      data: {
        latitud: ult[0],
        longitud: ult[1],
        velocidad: Math.round(ruta.velMax * 0.8),
        rumbo: null,
        ubicacionActual: ruta.destino,
        ultimaConexionGps: ahora,
      },
    });

    // Guardar los waypoints de la ruta en HistorialUbicacion (un punto por minuto hacia atrás)
    if (usuarioRutaId) {
      await prisma.historialUbicacion.createMany({
        data: recorrido.map((pt, step) => ({
          vehiculoId: v.id,
          usuarioId: usuarioRutaId,
          latitud: pt[0],
          longitud: pt[1],
          velocidad: step === 0 ? 0 : Math.round(ruta.velMax * (0.6 + Math.random() * 0.4)),
          precision: 5.0,
          evento: step === 0 ? "INICIO_JORNADA" : "TURNO_ACTIVO",
          creadoEn: new Date(ahora.getTime() - (recorrido.length - 1 - step) * 60 * 1000),
        })),
      });
    }
  }

  // Auditoría de combustible: carga en un grifo sobre la Av. América (Trujillo)
  const grifo = rutasTrujillo.find((r) => r.clave === "anillo")!.puntos[40];
  const ultGastoComb = await prisma.gasto.findFirst({
    where: { categoria: "COMBUSTIBLE" },
    orderBy: { id: "desc" },
  });
  if (ultGastoComb) {
    await prisma.gasto.update({
      where: { id: ultGastoComb.id },
      data: { latitud: grifo[0], longitud: grifo[1] },
    });
  }

  // Auditoría de jornada: inicio en el centro de Trujillo y fin en la obra de Huanchaco
  const huanchaco = rutasTrujillo.find((r) => r.clave === "huanchaco")!.puntos;
  const ultReg = await prisma.registroDiario.findFirst({ orderBy: { id: "desc" } });
  if (ultReg) {
    await prisma.registroDiario.update({
      where: { id: ultReg.id },
      data: {
        latitudInicio: huanchaco[0][0],
        longitudInicio: huanchaco[0][1],
        latitudFin: huanchaco[huanchaco.length - 1][0],
        longitudFin: huanchaco[huanchaco.length - 1][1],
      },
    });
  }

  res.json({ ok: true, mensaje: "Coordenadas GPS y rutas de demostración en Trujillo generadas con éxito." });
});
