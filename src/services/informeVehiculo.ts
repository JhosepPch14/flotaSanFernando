import { prisma } from "../lib/prisma";
import { env } from "../lib/env";
import { calcularVencimientos } from "./vencimientos";
import { FMT_FECHA, FMT_SOLES, fechaExcel, fechaPe, limpiar, nuevoInformePdf, nuevoLibroExcel, r2, soles } from "./pdfInforme";
import { inactividadEnRango, sincronizarEstadias } from "./taller";
import { MODALIDAD_TEXTO, tarifaSoles } from "./contratos";

/**
 * Informe completo de cada vehículo en un período: datos, SOAT / revisión técnica y demás documentos,
 * planes de mantenimiento, lo que generó y lo que gastó, combustible y rendimiento, actividad, contratos,
 * mantenimientos realizados, taller y paradas (con la pérdida, aparte de los gastos) e incidentes.
 */

const DIA_MS = 86400000;
const fechaDe = (d: Date) => d.toISOString().slice(0, 10);
const diaLocal = (d: Date) => new Date(new Intl.DateTimeFormat("en-CA", { timeZone: env.ZONA_HORARIA }).format(d));

export const CATEGORIA_TEXTO: Record<string, string> = {
  COMBUSTIBLE: "Combustible", REPUESTO: "Repuestos", MANTENIMIENTO: "Mantenimiento", LLANTAS: "Llantas",
  PEAJE: "Peajes", VIATICO: "Viáticos", LAVADO: "Lavado", SEGURO: "Seguros", OTRO: "Otros",
};
const TIPO_VEH: Record<string, string> = { CAMIONETA: "Camioneta", CAMION: "Camión", MAQUINARIA: "Maquinaria" };
const ESTADO_OP: Record<string, string> = { EN_OBRA: "En obra", EN_TALLER: "En taller", PARADO: "Parada", EN_RUTA: "En ruta" };

type Gravedad = "ALTA" | "MEDIA" | "BAJA";
interface IncidenteVeh { fecha: string; tipo: string; tipoTexto: string; gravedad: Gravedad; detalle: string; monto: number | null; responsable: string | null }

export async function fichasVehiculos(opts: { vehiculoIds?: number[]; desde: string; hasta: string }) {
  const dDesde = new Date(opts.desde), dHasta = new Date(opts.hasta);
  const tDesde = new Date(`${opts.desde}T00:00:00.000-05:00`), tHasta = new Date(`${opts.hasta}T23:59:59.999-05:00`);
  const hoy = diaLocal(new Date());
  await sincronizarEstadias();

  const vehiculos = await prisma.vehiculo.findMany({
    where: opts.vehiculoIds?.length ? { id: { in: opts.vehiculoIds } } : { activo: true },
    include: { conductor: { select: { id: true, nombre: true, celular: true, licenciaNumero: true, licenciaCategoria: true, licenciaVencimiento: true } } },
    orderBy: { codigo: "asc" },
  });
  const vencimientos = await calcularVencimientos(vehiculos.map((v) => v.id));

  const fichas = [];
  for (const v of vehiculos) {
    const unidad = v.medicion === "KM" ? "km" : "h";
    const [registros, gastos, ingresos, mantenimientos, contratos, documentos, fallas] = await Promise.all([
      prisma.registroDiario.findMany({ where: { vehiculoId: v.id, fecha: { gte: dDesde, lte: dHasta } }, include: { usuario: { select: { nombre: true } } }, orderBy: { fecha: "asc" } }),
      prisma.gasto.findMany({
        where: { vehiculoId: v.id, fecha: { gte: dDesde, lte: dHasta } },
        include: { registradoPor: { select: { nombre: true } }, _count: { select: { evidencias: true } } },
        orderBy: { fecha: "asc" },
      }),
      prisma.ingreso.findMany({ where: { vehiculoId: v.id, fecha: { gte: dDesde, lte: dHasta } }, include: { obra: { select: { nombre: true, cliente: true } }, contrato: { select: { cliente: true } } }, orderBy: { fecha: "asc" } }),
      prisma.mantenimiento.findMany({ where: { vehiculoId: v.id, fecha: { gte: dDesde, lte: dHasta } }, include: { plan: { select: { nombre: true } }, registradoPor: { select: { nombre: true } } }, orderBy: { fecha: "asc" } }),
      prisma.contratoAlquiler.findMany({ where: { vehiculoId: v.id }, include: { obra: { select: { nombre: true } } }, orderBy: { fechaInicio: "desc" } }),
      prisma.documentoVehiculo.findMany({ where: { vehiculoId: v.id }, orderBy: [{ tipo: "asc" }, { fechaVencimiento: "desc" }] }),
      prisma.notificacion.findMany({
        where: { tipo: "MANTENIMIENTO", creadoEn: { gte: tDesde, lte: tHasta }, data: { path: "$.vehiculoId", equals: v.id } },
        select: { creadoEn: true, cuerpo: true, data: true },
      }),
    ]);
    const inactividad = await inactividadEnRango(v, dDesde, dHasta);

    // ── Dinero ──
    const validos = gastos.filter((g) => g.estado !== "RECHAZADO");
    const gastoPorCategoria = Object.keys(CATEGORIA_TEXTO)
      .map((c) => {
        const de = validos.filter((g) => g.categoria === c);
        return { categoria: c, texto: CATEGORIA_TEXTO[c], cantidad: de.length, monto: r2(de.reduce((s, g) => s + Number(g.monto), 0)) };
      })
      .filter((c) => c.cantidad > 0)
      .sort((a, b) => b.monto - a.monto);
    const totalGastos = r2(validos.reduce((s, g) => s + Number(g.monto), 0));
    const totalIngresos = r2(ingresos.reduce((s, i) => s + Number(i.monto), 0));
    const utilidad = r2(totalIngresos - totalGastos);

    // ── Combustible y rendimiento ──
    const cargas = validos.filter((g) => g.categoria === "COMBUSTIBLE");
    const galones = r2(cargas.reduce((s, g) => s + Number(g.galones ?? 0), 0));
    const trabajado = r2(registros.reduce((s, r) => s + Number(r.trabajado), 0));
    const rendimiento = galones && trabajado ? (v.medicion === "KM" ? r2(trabajado / galones) : r2(galones / trabajado)) : null;

    // ── Actividad (días hábiles hasta hoy) ──
    const fin = new Date(Math.min(dHasta.getTime(), hoy.getTime()));
    const conTrabajo = new Set([...registros.map((r) => fechaDe(r.fecha)), ...ingresos.map((i) => fechaDe(i.fecha))]);
    let habiles = 0, productivos = 0;
    for (let t = dDesde.getTime(); t <= fin.getTime(); t += DIA_MS) {
      const d = new Date(t);
      if (!env.DIAS_LABORALES.includes(d.getUTCDay())) continue;
      habiles++;
      if (conTrabajo.has(fechaDe(d))) productivos++;
    }

    // ── Documentos y planes (estado de hoy) ──
    const susVenc = vencimientos.filter((x) => x.vehiculo.id === v.id);

    // ── Incidentes ──
    const incidentes: IncidenteVeh[] = [];
    for (const g of gastos) {
      if (g.alertaCombustible) incidentes.push({ fecha: fechaDe(g.fecha), tipo: "ALERTA_COMBUSTIBLE", tipoTexto: "Alerta de combustible", gravedad: "ALTA", detalle: limpiar(g.diagnosticoIA || "Consumo o precio de combustible fuera de lo normal").slice(0, 260), monto: Number(g.monto), responsable: g.registradoPor.nombre });
      if (g.estado === "RECHAZADO") incidentes.push({ fecha: fechaDe(g.fecha), tipo: "GASTO_RECHAZADO", tipoTexto: "Gasto rechazado", gravedad: "MEDIA", detalle: limpiar(`${CATEGORIA_TEXTO[g.categoria]}${g.descripcion ? " - " + g.descripcion : ""}${g.comentarioRevision ? ". Motivo: " + g.comentarioRevision : ""}`), monto: Number(g.monto), responsable: g.registradoPor.nombre });
      else if (g.tipoDocumento === "NINGUNO" || (!g.numeroDocumento && g._count.evidencias === 0)) incidentes.push({ fecha: fechaDe(g.fecha), tipo: "SIN_COMPROBANTE", tipoTexto: "Gasto sin comprobante", gravedad: "BAJA", detalle: limpiar(`${CATEGORIA_TEXTO[g.categoria]}${g.descripcion ? " - " + g.descripcion : ""}`), monto: Number(g.monto), responsable: g.registradoPor.nombre });
    }
    for (const e of inactividad.estadias) {
      const fecha = fechaDe(diaLocal(new Date(e.fechaIngreso)));
      if (e.motivo === "ACCIDENTE") incidentes.push({ fecha, tipo: "ACCIDENTE", tipoTexto: "Accidente / choque", gravedad: "ALTA", detalle: limpiar(e.detalle || "Ingresó a taller por accidente"), monto: null, responsable: null });
      else if (e.motivo === "AVERIA") incidentes.push({ fecha, tipo: "AVERIA", tipoTexto: "Avería (entró a taller)", gravedad: "MEDIA", detalle: limpiar(e.detalle || "Falla mecánica / eléctrica"), monto: null, responsable: null });
      if (e.retrasoDias > 0) incidentes.push({ fecha: fechaDe(hoy), tipo: "RETRASO_TALLER", tipoTexto: e.tipo === "TALLER" ? "Retraso en taller" : "Parada más larga de lo previsto", gravedad: "MEDIA", detalle: `Debía volver el ${e.fechaSalidaEstimada}; lleva ${e.retrasoDias} día(s) de retraso`, monto: null, responsable: null });
    }
    const vistas = new Set<string>();
    for (const f of fallas) {
      const d = f.data as any;
      const clave = f.creadoEn.toISOString().slice(0, 16);
      if (!d?.averia || vistas.has(clave)) continue;
      vistas.add(clave);
      incidentes.push({ fecha: fechaDe(diaLocal(f.creadoEn)), tipo: "FALLA_REPORTADA", tipoTexto: "Falla reportada por el conductor", gravedad: "MEDIA", detalle: limpiar(f.cuerpo).slice(0, 220), monto: null, responsable: d.reportadoPor ?? null });
    }
    for (const x of susVenc) {
      if (x.estado !== "VENCIDO" && x.estado !== "PROXIMO") continue;
      incidentes.push({
        fecha: x.fechaLimite ?? fechaDe(hoy),
        tipo: x.clase === "DOCUMENTO" ? (x.estado === "VENCIDO" ? "DOCUMENTO_VENCIDO" : "DOCUMENTO_POR_VENCER") : (x.estado === "VENCIDO" ? "MANTENIMIENTO_VENCIDO" : "MANTENIMIENTO_PROXIMO"),
        tipoTexto: `${x.nombre} ${x.estado === "VENCIDO" ? (x.clase === "DOCUMENTO" ? "vencido" : "vencido / pendiente") : "por vencer"}`,
        gravedad: x.estado === "VENCIDO" ? "ALTA" : "MEDIA", detalle: limpiar(x.detalle), monto: null, responsable: null,
      });
    }
    incidentes.sort((a, b) => b.fecha.localeCompare(a.fecha));

    fichas.push({
      vehiculo: {
        id: v.id, codigo: v.codigo, nombre: v.nombre, tipo: TIPO_VEH[v.tipo] ?? v.tipo, marca: v.marca, modelo: v.modelo, anio: v.anio,
        combustible: v.combustible, medicion: v.medicion, unidad, lecturaActual: Number(v.lecturaActual),
        estado: ESTADO_OP[v.estadoOperativo] ?? v.estadoOperativo, ubicacion: v.ubicacionActual, proposito: v.proposito === "ALQUILER" ? "Alquiler" : "Administración de obra",
        consumoEsperado: v.consumoEsperado ? Number(v.consumoEsperado) : null, activo: v.activo,
        conductor: v.conductor ? { nombre: v.conductor.nombre, celular: v.conductor.celular, licencia: v.conductor.licenciaNumero ? `${v.conductor.licenciaNumero}${v.conductor.licenciaCategoria ? " · " + v.conductor.licenciaCategoria : ""}` : null } : null,
      },
      documentos: documentos.map((d) => {
        const venc = susVenc.find((x) => x.clase === "DOCUMENTO" && x.id === d.id);
        return { tipo: d.tipo, nombre: venc?.nombre ?? d.tipo.replace("_", " "), numero: d.numero, entidad: d.entidad, inicio: d.fechaInicio ? fechaDe(d.fechaInicio) : null, vence: d.fechaVencimiento ? fechaDe(d.fechaVencimiento) : null, vigenteRegistro: d.activo, estado: d.activo ? venc?.estado ?? "SIN_DATOS" : "HISTORICO", detalle: d.activo ? venc?.detalle ?? "" : "Reemplazado por una renovación" };
      }),
      planes: susVenc.filter((x) => x.clase === "PLAN").map((p) => ({ nombre: p.nombre, estado: p.estado, detalle: p.detalle, fechaLimite: p.fechaLimite, intervalo: [p.intervaloLectura ? `cada ${p.intervaloLectura.toLocaleString("es-PE")} ${unidad}` : "", p.intervaloDias ? `cada ${p.intervaloDias} días` : ""].filter(Boolean).join(" o ") })),
      dinero: { totalIngresos, totalGastos, utilidad, margen: totalIngresos ? r2((utilidad / totalIngresos) * 100) : null, gastoPorCategoria, gastosRechazados: r2(gastos.filter((g) => g.estado === "RECHAZADO").reduce((s, g) => s + Number(g.monto), 0)) },
      perdidas: { diasTaller: inactividad.diasTaller, diasParada: inactividad.diasParada, perdidaTaller: inactividad.perdidaTaller, perdidaParada: inactividad.perdidaParada, total: r2(inactividad.perdidaTaller + inactividad.perdidaParada) },
      combustible: { cargas: cargas.length, galones, monto: r2(cargas.reduce((s, g) => s + Number(g.monto), 0)), rendimiento, rendimientoTexto: rendimiento == null ? null : v.medicion === "KM" ? `${rendimiento} km/gal` : `${rendimiento} gal/h`, esperado: v.consumoEsperado ? `${Number(v.consumoEsperado)} ${v.medicion === "KM" ? "km/gal" : "gal/h"}` : null, alertas: gastos.filter((g) => g.alertaCombustible).length },
      actividad: { jornadas: registros.length, trabajado, horasJornada: r2(registros.reduce((s, r) => s + Number(r.horasJornada ?? 0), 0)), diasHabiles: habiles, diasProductivos: productivos, utilizacion: habiles ? Math.round((productivos / habiles) * 100) : 0, operadores: [...new Set(registros.map((r) => r.usuario.nombre))] },
      contratos: contratos.map((c) => ({
        cliente: c.cliente, obra: c.obra?.nombre ?? null, tarifa: `${c.moneda === "USD" ? "US$" : "S/"} ${Number(c.tarifa).toFixed(2)}/${MODALIDAD_TEXTO[c.modalidad]}`, tarifaSoles: r2(tarifaSoles(c)),
        inicio: fechaDe(c.fechaInicio), fin: c.fechaFin ? fechaDe(c.fechaFin) : null, vigente: !c.fechaFin || c.fechaFin >= hoy,
        generadoEnPeriodo: r2(ingresos.filter((i) => i.contratoId === c.id).reduce((s, i) => s + Number(i.monto), 0)),
      })),
      ingresos: ingresos.map((i) => ({ fecha: fechaDe(i.fecha), concepto: limpiar(i.concepto), cliente: i.contrato?.cliente ?? i.obra?.cliente ?? null, obra: i.obra?.nombre ?? null, monto: Number(i.monto), automatico: i.automatico })),
      gastos: gastos.map((g) => ({ fecha: fechaDe(g.fecha), categoria: CATEGORIA_TEXTO[g.categoria], detalle: limpiar(g.repuestoDetalle || g.descripcion || ""), proveedor: g.proveedor, documento: [g.tipoDocumento, g.numeroDocumento].filter(Boolean).join(" "), monto: Number(g.monto), moneda: g.moneda, montoOriginal: g.montoOriginal ? Number(g.montoOriginal) : null, galones: g.galones ? Number(g.galones) : null, estado: g.estado, registradoPor: g.registradoPor.nombre })),
      mantenimientos: mantenimientos.map((m) => ({ fecha: fechaDe(m.fecha), tipo: m.tipo, plan: m.plan?.nombre ?? null, lectura: Number(m.lecturaEn), taller: m.taller, tecnico: m.tecnico, moneda: m.moneda, montoOriginal: m.montoOriginal ? Number(m.montoOriginal) : null, tipoCambio: m.tipoCambio ? Number(m.tipoCambio) : null, montoSoles: Number(m.montoSoles ?? 0), descripcion: m.descripcion })),
      inactividad: inactividad.estadias,
      incidentes,
      resumenIncidentes: { total: incidentes.length, alta: incidentes.filter((i) => i.gravedad === "ALTA").length, media: incidentes.filter((i) => i.gravedad === "MEDIA").length, baja: incidentes.filter((i) => i.gravedad === "BAJA").length },
    });
  }
  return fichas;
}

export type FichaVehiculo = Awaited<ReturnType<typeof fichasVehiculos>>[number];

// ─────────────────────────── PDF ───────────────────────────

export async function pdfInformeVehiculos(fichas: FichaVehiculo[], periodo: { desde: string; hasta: string }): Promise<Buffer> {
  const { encabezado, nuevaPagina, seccion, nota, tabla, kpis, datos, terminar } = nuevoInformePdf({ periodo, pie: "Informe de vehículos" });

    // ── Portada con resumen de la flota ──
    if (fichas.length > 1) {
      encabezado("INFORME GENERAL DE VEHÍCULOS", `${fichas.length} unidades`);
      const t = fichas.reduce((a, f) => ({ ing: a.ing + f.dinero.totalIngresos, gas: a.gas + f.dinero.totalGastos, per: a.per + f.perdidas.total, inc: a.inc + f.resumenIncidentes.total, graves: a.graves + f.resumenIncidentes.alta }), { ing: 0, gas: 0, per: 0, inc: 0, graves: 0 });
      kpis([
        { lbl: "Generó", val: soles(t.ing), color: "#059669" },
        { lbl: "Gastó", val: soles(t.gas), color: "#2563EB" },
        { lbl: "Utilidad", val: soles(t.ing - t.gas), color: t.ing - t.gas >= 0 ? "#059669" : "#DC2626" },
        { lbl: "Pérdida por inactividad", val: soles(t.per), color: "#DB2777", sub: "Dejó de generar (no es gasto)" },
      ]);
      seccion("Resumen por unidad");
      const docEstado = (f: FichaVehiculo, tipo: string) => f.documentos.find((d) => d.tipo === tipo && d.vigenteRegistro)?.estado ?? "SIN_DATOS";
      tabla(
        [{ t: "UNIDAD", w: 110, bold: true }, { t: "ESTADO", w: 52 }, { t: "GENERÓ", w: 64, align: "right" }, { t: "GASTÓ", w: 62, align: "right" }, { t: "UTILIDAD", w: 64, align: "right", bold: true }, { t: "PÉRDIDA", w: 56, align: "right" }, { t: "SOAT", w: 40, chip: true }, { t: "REV. TÉC.", w: 40, chip: true }, { t: "INCID.", w: 35, align: "center" }],
        fichas.map((f) => [`${f.vehiculo.codigo} - ${f.vehiculo.nombre}`, f.vehiculo.estado, soles(f.dinero.totalIngresos), soles(f.dinero.totalGastos), soles(f.dinero.utilidad), soles(f.perdidas.total), docEstado(f, "SOAT"), docEstado(f, "REVISION_TECNICA"), f.resumenIncidentes.total ? `${f.resumenIncidentes.total}${f.resumenIncidentes.alta ? ` (${f.resumenIncidentes.alta}!)` : ""}` : "0"]),
        ["TOTAL", null, soles(t.ing), soles(t.gas), soles(t.ing - t.gas), soles(t.per), null, null, String(t.inc)],
      );
      nota("La pérdida por inactividad es lo que las unidades de alquiler dejaron de generar en taller o paradas; no está incluida en los gastos ni en la utilidad. En las páginas siguientes está el informe completo de cada unidad.");
      nuevaPagina();
    }

    fichas.forEach((f, idx) => {
      if (idx > 0) nuevaPagina();
      const v = f.vehiculo;
      encabezado(`INFORME DE UNIDAD: ${v.codigo} - ${v.nombre}`, `${v.tipo} · ${v.proposito}`);

      seccion("Datos de la unidad");
      datos([
        ["Código / placa", v.codigo], ["Tipo", v.tipo], ["Marca / modelo", [v.marca, v.modelo].filter(Boolean).join(" ") || "—"], ["Año", v.anio ? String(v.anio) : "—"],
        ["Estado actual", v.estado], ["Ubicación", v.ubicacion ?? "—"], [v.medicion === "KM" ? "Odómetro" : "Horómetro", `${v.lecturaActual.toLocaleString("es-PE")} ${v.unidad}`], ["Combustible", v.combustible],
        ["Conductor / operador", v.conductor?.nombre ?? "Sin asignar"], ["Licencia del conductor", v.conductor?.licencia ?? "—"], ["Celular", v.conductor?.celular ?? "—"], ["Propósito", v.proposito],
      ]);

      seccion("Resumen económico del periodo");
      kpis([
        { lbl: "Generó (ingresos)", val: soles(f.dinero.totalIngresos), color: "#059669", sub: `${f.ingresos.length} ingreso(s)` },
        { lbl: "Gastó", val: soles(f.dinero.totalGastos), color: "#2563EB", sub: `${f.gastos.filter((g) => g.estado !== "RECHAZADO").length} gasto(s)` },
        { lbl: "Utilidad", val: soles(f.dinero.utilidad), color: f.dinero.utilidad >= 0 ? "#059669" : "#DC2626", sub: f.dinero.margen != null ? `Margen ${f.dinero.margen}%` : "Sin ingresos" },
        { lbl: "Pérdida por inactividad", val: soles(f.perdidas.total), color: "#DB2777", sub: `${f.perdidas.diasTaller} d taller · ${f.perdidas.diasParada} d parada` },
      ]);
      if (f.dinero.gastoPorCategoria.length) {
        tabla([{ t: "CATEGORÍA DE GASTO", w: 260, bold: true }, { t: "CANTIDAD", w: 80, align: "center" }, { t: "MONTO", w: 100, align: "right" }, { t: "% DEL GASTO", w: 83, align: "right" }],
          f.dinero.gastoPorCategoria.map((c) => [c.texto, c.cantidad, soles(c.monto), f.dinero.totalGastos ? `${r2((c.monto / f.dinero.totalGastos) * 100)}%` : "—"]),
          ["TOTAL GASTOS", String(f.dinero.gastoPorCategoria.reduce((s, c) => s + c.cantidad, 0)), soles(f.dinero.totalGastos), "100%"]);
      }
      if (f.dinero.gastosRechazados) nota(`Además hubo ${soles(f.dinero.gastosRechazados)} en gastos rechazados (no se suman).`);

      seccion("Actividad y combustible");
      datos([
        ["Jornadas", String(f.actividad.jornadas)], [v.medicion === "KM" ? "Km recorridos" : "Horas de máquina", `${f.actividad.trabajado.toLocaleString("es-PE")} ${v.unidad}`],
        ["Horas de jornada", `${f.actividad.horasJornada} h`], ["Utilización", `${f.actividad.utilizacion}% (${f.actividad.diasProductivos} de ${f.actividad.diasHabiles} días hábiles)`],
        ["Cargas de combustible", String(f.combustible.cargas)], ["Galones", `${f.combustible.galones.toLocaleString("es-PE")} gal`],
        ["Rendimiento", f.combustible.rendimientoTexto ?? "—"], ["Esperado", f.combustible.esperado ?? "—"],
      ]);
      if (f.actividad.operadores.length) nota(`Operaron la unidad: ${f.actividad.operadores.join(", ")}.`);

      seccion("Documentos (SOAT, revisión técnica y otros)");
      if (f.documentos.length) {
        tabla([{ t: "DOCUMENTO", w: 95, bold: true }, { t: "N° / ENTIDAD", w: 120 }, { t: "VIGENTE DESDE", w: 65 }, { t: "VENCE", w: 60 }, { t: "ESTADO", w: 66, chip: true }, { t: "SITUACIÓN", w: 117 }],
          f.documentos.map((d) => [d.nombre, [d.numero, d.entidad].filter(Boolean).join(" · ") || "—", fechaPe(d.inicio), fechaPe(d.vence), d.estado, d.detalle]));
      } else nota("No hay SOAT, revisión técnica ni otros documentos registrados para esta unidad.", "#B45309");

      seccion("Planes de mantenimiento");
      if (f.planes.length) {
        tabla([{ t: "MANTENIMIENTO", w: 140, bold: true }, { t: "FRECUENCIA", w: 120 }, { t: "ESTADO", w: 66, chip: true }, { t: "SITUACIÓN", w: 197 }],
          f.planes.map((p) => [p.nombre, p.intervalo, p.estado, p.detalle]));
      } else nota("Sin planes de mantenimiento definidos.", "#B45309");

      seccion(`Mantenimientos realizados en el periodo (${f.mantenimientos.length})`);
      if (f.mantenimientos.length) {
        tabla([{ t: "FECHA", w: 52 }, { t: "MANTENIMIENTO", w: 120, bold: true }, { t: "LECTURA", w: 60, align: "right" }, { t: "DÓNDE / QUIÉN", w: 135 }, { t: "PAGADO", w: 80, align: "right" }, { t: "TOTAL S/", w: 76, align: "right" }],
          f.mantenimientos.map((m) => [fechaPe(m.fecha), `${m.tipo}${m.plan ? " (plan)" : ""}`, `${m.lectura.toLocaleString("es-PE")} ${v.unidad}`, `${m.taller ?? "—"} / ${m.tecnico ?? "—"}`,
            m.moneda === "USD" ? `US$ ${m.montoOriginal?.toFixed(2)} x ${m.tipoCambio?.toFixed(3)}` : soles(m.montoOriginal ?? m.montoSoles), soles(m.montoSoles)]),
          [null, "TOTAL", null, null, null, soles(f.mantenimientos.reduce((s, m) => s + m.montoSoles, 0))]);
      } else nota("Sin mantenimientos registrados en el periodo.");

      seccion(`Taller y paradas en el periodo (pérdida: ${soles(f.perdidas.total)})`);
      if (f.inactividad.length) {
        tabla([{ t: "TIPO", w: 50 }, { t: "MOTIVO", w: 105, bold: true }, { t: "DESDE", w: 58 }, { t: "HASTA", w: 58 }, { t: "DÍAS HÁB.", w: 45, align: "center" }, { t: "DETALLE", w: 132 }, { t: "PÉRDIDA", w: 75, align: "right" }],
          f.inactividad.map((e) => [e.tipo === "TALLER" ? "Taller" : "Parada", e.motivoTexto, fechaPe(fechaDe(diaLocal(new Date(e.fechaIngreso)))), e.fechaSalida ? fechaPe(fechaDe(diaLocal(new Date(e.fechaSalida)))) : "Sigue", e.diasHabilesEnRango, limpiar([e.detalle, e.notaSalida].filter(Boolean).join(". ")) || "—", soles(e.perdidaEnRango)]));
        nota("La pérdida es lo que la unidad dejó de generar esos días; los repuestos o mantenimientos de ese tiempo ya están en los gastos.");
      } else nota("La unidad no estuvo en taller ni parada en el periodo.");

      seccion(`Contratos de alquiler (${f.contratos.length})`);
      if (f.contratos.length) {
        tabla([{ t: "EMPRESA", w: 130, bold: true }, { t: "OBRA", w: 105 }, { t: "TARIFA", w: 85 }, { t: "VIGENCIA", w: 113 }, { t: "GENERÓ (PERIODO)", w: 90, align: "right" }],
          f.contratos.map((c) => [c.cliente, c.obra ?? "—", c.tarifa, `${fechaPe(c.inicio)} - ${c.fin ? fechaPe(c.fin) : "vigente"}`, soles(c.generadoEnPeriodo)]));
      } else nota(v.proposito === "Alquiler" ? "Sin contratos registrados: lo que genera se estima con su historial de ingresos." : "Unidad de administración de obra (no se alquila).");

      if (f.ingresos.length) {
        seccion(`Ingresos del periodo (${f.ingresos.length})`);
        tabla([{ t: "FECHA", w: 55 }, { t: "CONCEPTO", w: 290 }, { t: "CLIENTE", w: 100 }, { t: "MONTO", w: 78, align: "right" }],
          f.ingresos.map((i) => [fechaPe(i.fecha), `${i.concepto}${i.automatico ? " (auto)" : ""}`, i.cliente ?? "—", soles(i.monto)]),
          [null, "TOTAL", null, soles(f.dinero.totalIngresos)]);
      }

      if (f.gastos.length) {
        seccion(`Detalle de gastos (${f.gastos.length})`);
        tabla([{ t: "FECHA", w: 50 }, { t: "CATEGORÍA", w: 65 }, { t: "DETALLE", w: 160 }, { t: "PROVEEDOR / DOC.", w: 110 }, { t: "REGISTRÓ", w: 63 }, { t: "MONTO", w: 75, align: "right" }],
          f.gastos.map((g) => [fechaPe(g.fecha), g.categoria, `${g.detalle || "—"}${g.galones ? ` (${g.galones} gal)` : ""}${g.estado === "RECHAZADO" ? " [RECHAZADO]" : ""}`, [g.proveedor, g.documento].filter(Boolean).join(" · ") || "Sin comprobante", g.registradoPor, g.moneda === "USD" && g.montoOriginal ? `${soles(g.monto)} (US$ ${g.montoOriginal})` : soles(g.monto)]),
          [null, null, "TOTAL (sin rechazados)", null, null, soles(f.dinero.totalGastos)]);
      }

      const ri = f.resumenIncidentes;
      seccion(`Incidentes: ${ri.total}${ri.total ? ` (${ri.alta} graves, ${ri.media} medios, ${ri.baja} leves)` : ""}`);
      if (f.incidentes.length) {
        tabla([{ t: "FECHA", w: 52 }, { t: "GRAV.", w: 50, chip: true }, { t: "TIPO", w: 115, bold: true }, { t: "DETALLE", w: 190 }, { t: "RESPONSABLE", w: 66 }, { t: "MONTO", w: 50, align: "right" }],
          f.incidentes.map((i) => [fechaPe(i.fecha), i.gravedad, i.tipoTexto, i.detalle, i.responsable ?? "—", i.monto != null ? soles(i.monto) : ""]));
      } else nota("Sin incidentes en el periodo.", "#047857");
    });

  return terminar();
}

// ─────────────────────────── EXCEL ───────────────────────────

export async function excelInformeVehiculos(fichas: FichaVehiculo[], periodo: { desde: string; hasta: string }): Promise<Buffer> {
  const { hoja, buffer } = nuevoLibroExcel(periodo);
  const S = FMT_SOLES, F = FMT_FECHA, d = fechaExcel;
  const docEstado = (f: FichaVehiculo, tipo: string) => f.documentos.find((x) => x.tipo === tipo && x.vigenteRegistro);

  hoja("Resumen", "INFORME DE VEHÍCULOS", [
    { h: "Código", w: 11 }, { h: "Unidad", w: 28 }, { h: "Tipo", w: 12 }, { h: "Estado", w: 11 }, { h: "Conductor", w: 24 },
    { h: "Generó", w: 13, fmt: S }, { h: "Gastó", w: 13, fmt: S }, { h: "Utilidad", w: 13, fmt: S }, { h: "Margen %", w: 10 },
    { h: "Pérdida inactividad", w: 14, fmt: S }, { h: "Días taller", w: 9 }, { h: "Días parada", w: 9 }, { h: "Utilización %", w: 11 },
    { h: "Galones", w: 10 }, { h: "Rendimiento", w: 13 }, { h: "SOAT vence", w: 12, fmt: F }, { h: "Rev. técnica vence", w: 12, fmt: F },
    { h: "Incidentes", w: 10 }, { h: "Graves", w: 8 },
  ], fichas.map((f) => [
    f.vehiculo.codigo, f.vehiculo.nombre, f.vehiculo.tipo, f.vehiculo.estado, f.vehiculo.conductor?.nombre ?? "",
    f.dinero.totalIngresos, f.dinero.totalGastos, f.dinero.utilidad, f.dinero.margen ?? "", f.perdidas.total, f.perdidas.diasTaller, f.perdidas.diasParada,
    f.actividad.utilizacion, f.combustible.galones, f.combustible.rendimientoTexto ?? "", d(docEstado(f, "SOAT")?.vence ?? null), d(docEstado(f, "REVISION_TECNICA")?.vence ?? null),
    f.resumenIncidentes.total, f.resumenIncidentes.alta,
  ]));
  hoja("Gastos", "GASTOS POR VEHÍCULO", [{ h: "Fecha", w: 12, fmt: F }, { h: "Unidad", w: 11 }, { h: "Categoría", w: 14 }, { h: "Detalle", w: 40 }, { h: "Proveedor", w: 24 }, { h: "Comprobante", w: 18 }, { h: "Galones", w: 9 }, { h: "Estado", w: 11 }, { h: "Registró", w: 22 }, { h: "Monto (S/)", w: 13, fmt: S }],
    fichas.flatMap((f) => f.gastos.map((g) => [d(g.fecha), f.vehiculo.codigo, g.categoria, g.detalle, g.proveedor ?? "", g.documento || "Sin comprobante", g.galones ?? "", g.estado, g.registradoPor, g.monto])));
  hoja("Ingresos", "INGRESOS POR VEHÍCULO", [{ h: "Fecha", w: 12, fmt: F }, { h: "Unidad", w: 11 }, { h: "Concepto", w: 55 }, { h: "Cliente", w: 26 }, { h: "Obra", w: 28 }, { h: "Automático", w: 11 }, { h: "Monto (S/)", w: 13, fmt: S }],
    fichas.flatMap((f) => f.ingresos.map((i) => [d(i.fecha), f.vehiculo.codigo, i.concepto, i.cliente ?? "", i.obra ?? "", i.automatico ? "Sí" : "No", i.monto])));
  hoja("Documentos", "SOAT, REVISIÓN TÉCNICA Y PLANES DE MANTENIMIENTO", [{ h: "Unidad", w: 11 }, { h: "Tipo", w: 14 }, { h: "Documento / plan", w: 26 }, { h: "N° / entidad / frecuencia", w: 30 }, { h: "Vence / límite", w: 13, fmt: F }, { h: "Estado", w: 12 }, { h: "Situación", w: 50 }],
    fichas.flatMap((f) => [
      ...f.documentos.map((x) => [f.vehiculo.codigo, "Documento", x.nombre, [x.numero, x.entidad].filter(Boolean).join(" · "), d(x.vence), x.estado, x.detalle]),
      ...f.planes.map((p) => [f.vehiculo.codigo, "Mantenimiento", p.nombre, p.intervalo, d(p.fechaLimite), p.estado, p.detalle]),
    ]), 6);
  hoja("Mantenimientos", "MANTENIMIENTOS REALIZADOS", [{ h: "Fecha", w: 12, fmt: F }, { h: "Unidad", w: 11 }, { h: "Mantenimiento", w: 30 }, { h: "Lectura", w: 11 }, { h: "Dónde", w: 24 }, { h: "Quién", w: 22 }, { h: "Moneda", w: 8 }, { h: "Monto original", w: 13 }, { h: "Tipo de cambio", w: 11 }, { h: "Total (S/)", w: 13, fmt: S }],
    fichas.flatMap((f) => f.mantenimientos.map((m) => [d(m.fecha), f.vehiculo.codigo, m.tipo, m.lectura, m.taller ?? "", m.tecnico ?? "", m.moneda, m.montoOriginal ?? "", m.tipoCambio ?? "", m.montoSoles])));
  hoja("Taller y paradas", "TALLER, PARADAS Y PÉRDIDA (LO QUE DEJÓ DE GENERAR)", [{ h: "Unidad", w: 11 }, { h: "Tipo", w: 9 }, { h: "Motivo", w: 24 }, { h: "Desde", w: 12, fmt: F }, { h: "Hasta", w: 12, fmt: F }, { h: "Días hábiles", w: 10 }, { h: "Detalle", w: 45 }, { h: "Pérdida (S/)", w: 13, fmt: S }],
    fichas.flatMap((f) => f.inactividad.map((e) => [f.vehiculo.codigo, e.tipo === "TALLER" ? "Taller" : "Parada", e.motivoTexto, d(fechaDe(diaLocal(new Date(e.fechaIngreso)))), e.fechaSalida ? d(fechaDe(diaLocal(new Date(e.fechaSalida)))) : "Sigue", e.diasHabilesEnRango, [e.detalle, e.notaSalida].filter(Boolean).join(". "), e.perdidaEnRango])));
  hoja("Incidentes", "INCIDENTES POR VEHÍCULO", [{ h: "Fecha", w: 12, fmt: F }, { h: "Unidad", w: 11 }, { h: "Gravedad", w: 10 }, { h: "Tipo", w: 30 }, { h: "Detalle", w: 60 }, { h: "Responsable", w: 22 }, { h: "Monto (S/)", w: 13, fmt: S }],
    fichas.flatMap((f) => f.incidentes.map((i) => [d(i.fecha), f.vehiculo.codigo, i.gravedad, i.tipoTexto, i.detalle, i.responsable ?? "", i.monto ?? ""])), 3);

  return buffer();
}
