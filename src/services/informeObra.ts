import { prisma } from "../lib/prisma";
import { env } from "../lib/env";
import { MODALIDAD_TEXTO, tarifaSoles } from "./contratos";
import { CATEGORIA_TEXTO } from "./informeVehiculo";
import { FMT_FECHA, FMT_SOLES, fechaExcel, fechaPe, limpiar, nuevoInformePdf, nuevoLibroExcel, r2, soles } from "./pdfInforme";

/**
 * Informe completo de una obra: qué unidades trabajaron y cuánto, quién las operó, lo que generó,
 * lo que se gastó y en qué (por categoría, proveedor y mes), combustible, contratos, el detalle de
 * jornadas, ingresos y gastos, e incidentes (alertas de combustible, gastos rechazados o sin comprobante...).
 */

const fechaDe = (d: Date) => d.toISOString().slice(0, 10);
const diaLocal = (d: Date) => new Date(new Intl.DateTimeFormat("en-CA", { timeZone: env.ZONA_HORARIA }).format(d));
const horaPe = (d: Date | null) => (d ? d.toLocaleTimeString("es-PE", { timeZone: env.ZONA_HORARIA, hour: "2-digit", minute: "2-digit" }) : "—");
const MESES = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Set", "Oct", "Nov", "Dic"];
const TIPO_VEH: Record<string, string> = { CAMIONETA: "Camioneta", CAMION: "Camión", MAQUINARIA: "Maquinaria" };

type Gravedad = "ALTA" | "MEDIA" | "BAJA";
interface IncidenteObra { fecha: string; tipoTexto: string; gravedad: Gravedad; unidad: string | null; detalle: string; monto: number | null; responsable: string | null }

/** Rango por defecto de una obra: desde su inicio (o su primer movimiento) hasta hoy (o su último movimiento si ya cerró) */
async function rangoDeObra(obraId: number) {
  const o = await prisma.obra.findUniqueOrThrow({ where: { id: obraId } });
  const donde = { where: { obraId } };
  const [r, g, i] = await Promise.all([
    prisma.registroDiario.aggregate({ ...donde, _min: { fecha: true }, _max: { fecha: true } }),
    prisma.gasto.aggregate({ ...donde, _min: { fecha: true }, _max: { fecha: true } }),
    prisma.ingreso.aggregate({ ...donde, _min: { fecha: true }, _max: { fecha: true } }),
  ]);
  const hoy = fechaDe(diaLocal(new Date()));
  const minimos = [o.fechaInicio, r._min.fecha, g._min.fecha, i._min.fecha].filter(Boolean).map((d) => fechaDe(d!));
  const maximos = [r._max.fecha, g._max.fecha, i._max.fecha, o.activo ? null : o.fechaFin].filter(Boolean).map((d) => fechaDe(d!));
  const desde = minimos.sort()[0] ?? fechaDe(o.creadoEn);
  const hasta = o.activo ? hoy : maximos.sort().reverse()[0] ?? hoy;
  return { desde, hasta: hasta < desde ? desde : hasta };
}

export async function fichaObra(obraId: number, rango?: { desde?: string; hasta?: string }) {
  const defecto = await rangoDeObra(obraId);
  const desde = rango?.desde || defecto.desde, hasta = rango?.hasta || defecto.hasta;
  const dDesde = new Date(desde), dHasta = new Date(hasta);
  const enRango = { obraId, fecha: { gte: dDesde, lte: dHasta } };
  const hoy = fechaDe(diaLocal(new Date()));

  const selVeh = { select: { id: true, codigo: true, nombre: true, tipo: true, medicion: true, consumoEsperado: true } } as const;
  const [obra, registros, gastos, ingresos, contratos] = await Promise.all([
    prisma.obra.findUniqueOrThrow({
      where: { id: obraId },
      include: { vehiculos: { where: { activo: true, estadoOperativo: "EN_OBRA" }, select: { id: true, codigo: true, nombre: true }, orderBy: { codigo: "asc" } } },
    }),
    prisma.registroDiario.findMany({ where: enRango, include: { vehiculo: selVeh, usuario: { select: { id: true, nombre: true } } }, orderBy: [{ fecha: "asc" }, { vehiculoId: "asc" }] }),
    prisma.gasto.findMany({
      where: enRango,
      include: { vehiculo: selVeh, registradoPor: { select: { id: true, nombre: true } }, revisadoPor: { select: { nombre: true } }, _count: { select: { evidencias: true } } },
      orderBy: { fecha: "asc" },
    }),
    prisma.ingreso.findMany({ where: enRango, include: { vehiculo: selVeh, contrato: { select: { cliente: true } } }, orderBy: { fecha: "asc" } }),
    prisma.contratoAlquiler.findMany({ where: { obraId }, include: { vehiculo: selVeh }, orderBy: { fechaInicio: "desc" } }),
  ]);

  // ── Dinero ──
  const validos = gastos.filter((g) => g.estado !== "RECHAZADO");
  const suma = <T extends { monto: unknown }>(l: T[]) => r2(l.reduce((s, x) => s + Number(x.monto), 0));
  const totalGastos = suma(validos);
  const totalIngresos = suma(ingresos);
  const utilidad = r2(totalIngresos - totalGastos);
  const gastoPorCategoria = Object.keys(CATEGORIA_TEXTO)
    .map((c) => { const de = validos.filter((g) => g.categoria === c); return { texto: CATEGORIA_TEXTO[c], cantidad: de.length, monto: suma(de) }; })
    .filter((c) => c.cantidad > 0)
    .sort((a, b) => b.monto - a.monto);
  const proveedores = new Map<string, { nombre: string; ruc: string | null; cantidad: number; monto: number; categorias: Set<string> }>();
  for (const g of validos) {
    const nombre = limpiar(g.proveedor) || "Sin proveedor indicado";
    const p = proveedores.get(nombre.toLowerCase()) ?? { nombre, ruc: g.rucProveedor, cantidad: 0, monto: 0, categorias: new Set<string>() };
    p.cantidad++; p.monto = r2(p.monto + Number(g.monto)); p.categorias.add(CATEGORIA_TEXTO[g.categoria]);
    if (!p.ruc && g.rucProveedor) p.ruc = g.rucProveedor;
    proveedores.set(nombre.toLowerCase(), p);
  }
  const gastoPorProveedor = [...proveedores.values()].sort((a, b) => b.monto - a.monto).map((p) => ({ ...p, categorias: [...p.categorias].join(", ") }));

  // ── Por mes ──
  const meses = new Map<string, { mes: string; ingresos: number; gastos: number; jornadas: number }>();
  const mesDe = (d: Date) => { const k = fechaDe(d).slice(0, 7); if (!meses.has(k)) meses.set(k, { mes: `${MESES[Number(k.slice(5)) - 1]} ${k.slice(0, 4)}`, ingresos: 0, gastos: 0, jornadas: 0 }); return meses.get(k)!; };
  ingresos.forEach((i) => { const m = mesDe(i.fecha); m.ingresos = r2(m.ingresos + Number(i.monto)); });
  validos.forEach((g) => { const m = mesDe(g.fecha); m.gastos = r2(m.gastos + Number(g.monto)); });
  registros.forEach((r) => { mesDe(r.fecha).jornadas++; });
  const porMes = [...meses.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, m]) => ({ ...m, utilidad: r2(m.ingresos - m.gastos) }));

  // ── Unidades que trabajaron ──
  type Veh = NonNullable<(typeof registros)[number]["vehiculo"]>;
  const vehs = new Map<number, Veh>();
  [...registros, ...gastos, ...ingresos, ...contratos].forEach((x) => { if (x.vehiculo) vehs.set(x.vehiculo.id, x.vehiculo); });
  const ahora = new Set(obra.vehiculos.map((v) => v.id));
  const unidades = [...vehs.values()].sort((a, b) => a.codigo.localeCompare(b.codigo)).map((v) => {
    const regs = registros.filter((r) => r.vehiculoId === v.id);
    const gs = validos.filter((g) => g.vehiculoId === v.id);
    const cargas = gs.filter((g) => g.categoria === "COMBUSTIBLE");
    const galones = r2(cargas.reduce((s, g) => s + Number(g.galones ?? 0), 0));
    const trabajado = r2(regs.reduce((s, r) => s + Number(r.trabajado), 0));
    const unidad = v.medicion === "KM" ? "km" : "h";
    const rendimiento = galones && trabajado ? (v.medicion === "KM" ? `${r2(trabajado / galones)} km/gal` : `${r2(galones / trabajado)} gal/h`) : null;
    const generado = suma(ingresos.filter((i) => i.vehiculoId === v.id));
    const gastado = suma(gs);
    const dias = [...new Set(regs.map((r) => fechaDe(r.fecha)))].sort();
    return {
      id: v.id, codigo: v.codigo, nombre: v.nombre, tipo: TIPO_VEH[v.tipo] ?? v.tipo, medicion: v.medicion, unidad,
      jornadas: regs.length, primerDia: dias[0] ?? null, ultimoDia: dias[dias.length - 1] ?? null,
      trabajado, horasJornada: r2(regs.reduce((s, r) => s + Number(r.horasJornada ?? 0), 0)),
      galones, gastoCombustible: suma(cargas), rendimiento,
      esperado: v.consumoEsperado ? `${Number(v.consumoEsperado)} ${v.medicion === "KM" ? "km/gal" : "gal/h"}` : null,
      generado, gastado, utilidad: r2(generado - gastado),
      operadores: [...new Set(regs.map((r) => r.usuario.nombre))],
      enObraAhora: ahora.has(v.id),
    };
  });

  // ── Personal ──
  const personas = new Map<number, { nombre: string; jornadas: number; horas: number; unidades: Set<string>; dias: Set<string>; gastos: number; montoGastos: number }>();
  const persona = (u: { id: number; nombre: string }) => {
    if (!personas.has(u.id)) personas.set(u.id, { nombre: u.nombre, jornadas: 0, horas: 0, unidades: new Set(), dias: new Set(), gastos: 0, montoGastos: 0 });
    return personas.get(u.id)!;
  };
  registros.forEach((r) => { const p = persona(r.usuario); p.jornadas++; p.horas = r2(p.horas + Number(r.horasJornada ?? 0)); p.unidades.add(r.vehiculo.codigo); p.dias.add(fechaDe(r.fecha)); });
  validos.forEach((g) => { const p = persona(g.registradoPor); p.gastos++; p.montoGastos = r2(p.montoGastos + Number(g.monto)); });
  const personal = [...personas.values()].sort((a, b) => b.jornadas - a.jornadas || b.montoGastos - a.montoGastos)
    .map((p) => ({ ...p, dias: p.dias.size, unidades: [...p.unidades].sort().join(", ") }));

  // ── Combustible ──
  const cargas = validos.filter((g) => g.categoria === "COMBUSTIBLE");
  const galones = r2(cargas.reduce((s, g) => s + Number(g.galones ?? 0), 0));
  const montoComb = suma(cargas);
  const combustible = { cargas: cargas.length, galones, monto: montoComb, precioPromedio: galones ? r2(montoComb / galones) : null, alertas: gastos.filter((g) => g.alertaCombustible).length };

  // ── Actividad ──
  const diasConTrabajo = new Set([...registros.map((r) => fechaDe(r.fecha)), ...ingresos.map((i) => fechaDe(i.fecha))]);
  const horasMaquina = r2(unidades.filter((u) => u.medicion === "HORAS").reduce((s, u) => s + u.trabajado, 0));
  const kmRecorridos = r2(unidades.filter((u) => u.medicion === "KM").reduce((s, u) => s + u.trabajado, 0));
  const duracionDias = Math.floor((new Date(hasta).getTime() - new Date(desde).getTime()) / 86400000) + 1;

  // ── Incidentes ──
  const incidentes: IncidenteObra[] = [];
  for (const g of gastos) {
    const base = { fecha: fechaDe(g.fecha), unidad: g.vehiculo?.codigo ?? null, monto: Number(g.monto), responsable: g.registradoPor.nombre };
    const que = `${CATEGORIA_TEXTO[g.categoria]}${g.descripcion ? " - " + g.descripcion : ""}`;
    if (g.alertaCombustible) incidentes.push({ ...base, tipoTexto: "Alerta de combustible", gravedad: "ALTA", detalle: limpiar(g.diagnosticoIA || "Consumo o precio de combustible fuera de lo normal").slice(0, 260) });
    if (g.estado === "RECHAZADO") incidentes.push({ ...base, tipoTexto: "Gasto rechazado", gravedad: "MEDIA", detalle: limpiar(`${que}${g.comentarioRevision ? ". Motivo: " + g.comentarioRevision : ""}`) });
    else {
      if (g.tipoDocumento === "NINGUNO" || (!g.numeroDocumento && g._count.evidencias === 0)) incidentes.push({ ...base, tipoTexto: "Gasto sin comprobante", gravedad: "BAJA", detalle: limpiar(que) });
      if (g.estado === "PENDIENTE") incidentes.push({ ...base, tipoTexto: "Gasto pendiente de aprobar", gravedad: "BAJA", detalle: limpiar(que) });
    }
  }
  // (las observaciones de cada jornada van en la tabla de jornadas, no son incidentes)
  for (const r of registros) {
    if (r.horaInicio && !r.horaFin && fechaDe(r.fecha) < hoy) {
      incidentes.push({ fecha: fechaDe(r.fecha), unidad: r.vehiculo.codigo, monto: null, responsable: r.usuario.nombre, tipoTexto: "Jornada sin cerrar", gravedad: "MEDIA", detalle: `Inició a las ${horaPe(r.horaInicio)} y no registró el fin de la jornada` });
    }
  }
  incidentes.sort((a, b) => b.fecha.localeCompare(a.fecha));

  return {
    obra: {
      id: obra.id, nombre: obra.nombre, cliente: obra.cliente, ubicacion: obra.ubicacion, responsable: obra.responsable, telefono: obra.telefono,
      fechaInicio: obra.fechaInicio ? fechaDe(obra.fechaInicio) : null, fechaFin: obra.fechaFin ? fechaDe(obra.fechaFin) : null,
      activa: obra.activo, notas: obra.notas, unidadesAhora: obra.vehiculos.map((v) => `${v.codigo} - ${v.nombre}`),
    },
    periodo: { desde, hasta, duracionDias },
    dinero: {
      totalIngresos, totalGastos, utilidad, margen: totalIngresos ? r2((utilidad / totalIngresos) * 100) : null,
      aprobado: suma(gastos.filter((g) => g.estado === "APROBADO")), pendiente: suma(gastos.filter((g) => g.estado === "PENDIENTE")),
      rechazado: suma(gastos.filter((g) => g.estado === "RECHAZADO")),
      gastoPorDia: diasConTrabajo.size ? r2(totalGastos / diasConTrabajo.size) : null,
      gastoPorCategoria, gastoPorProveedor,
      sinUnidad: suma(validos.filter((g) => !g.vehiculoId)),
    },
    actividad: { jornadas: registros.length, diasConTrabajo: diasConTrabajo.size, horasMaquina, kmRecorridos, horasJornada: r2(registros.reduce((s, r) => s + Number(r.horasJornada ?? 0), 0)) },
    combustible,
    porMes,
    unidades,
    personal,
    contratos: contratos.map((c) => ({
      unidad: `${c.vehiculo.codigo} - ${c.vehiculo.nombre}`, cliente: c.cliente,
      tarifa: `${c.moneda === "USD" ? "US$" : "S/"} ${Number(c.tarifa).toFixed(2)}/${MODALIDAD_TEXTO[c.modalidad]}`, tarifaSoles: r2(tarifaSoles(c)),
      inicio: fechaDe(c.fechaInicio), fin: c.fechaFin ? fechaDe(c.fechaFin) : null, vigente: !c.fechaFin || fechaDe(c.fechaFin) >= hoy,
      generado: suma(ingresos.filter((i) => i.contratoId === c.id)),
    })),
    jornadas: registros.map((r) => ({
      fecha: fechaDe(r.fecha), unidad: r.vehiculo.codigo, operador: r.usuario.nombre, inicio: horaPe(r.horaInicio), fin: horaPe(r.horaFin),
      horas: r.horasJornada != null ? Number(r.horasJornada) : null, lecturaInicial: Number(r.lecturaInicial), lecturaFinal: Number(r.lecturaFinal),
      trabajado: Number(r.trabajado), medida: r.vehiculo.medicion === "KM" ? "km" : "h", observaciones: limpiar(r.observaciones),
    })),
    ingresos: ingresos.map((i) => ({ fecha: fechaDe(i.fecha), unidad: i.vehiculo.codigo, concepto: limpiar(i.concepto), cliente: i.contrato?.cliente ?? obra.cliente, documento: i.documento, monto: Number(i.monto), automatico: i.automatico })),
    gastos: gastos.map((g) => ({
      fecha: fechaDe(g.fecha), unidad: g.vehiculo?.codigo ?? null, categoria: CATEGORIA_TEXTO[g.categoria], detalle: limpiar(g.repuestoDetalle || g.descripcion || ""),
      proveedor: g.proveedor, ruc: g.rucProveedor, documento: [g.tipoDocumento, g.numeroDocumento].filter(Boolean).join(" "), fotos: g._count.evidencias,
      galones: g.galones ? Number(g.galones) : null, precioGalon: g.precioGalon ? Number(g.precioGalon) : null,
      monto: Number(g.monto), moneda: g.moneda, montoOriginal: g.montoOriginal ? Number(g.montoOriginal) : null, tipoCambio: g.tipoCambio ? Number(g.tipoCambio) : null,
      estado: g.estado, revisadoPor: g.revisadoPor?.nombre ?? null, comentario: g.comentarioRevision, registradoPor: g.registradoPor.nombre,
    })),
    incidentes,
    resumenIncidentes: { total: incidentes.length, alta: incidentes.filter((i) => i.gravedad === "ALTA").length, media: incidentes.filter((i) => i.gravedad === "MEDIA").length, baja: incidentes.filter((i) => i.gravedad === "BAJA").length },
  };
}

export type FichaObra = Awaited<ReturnType<typeof fichaObra>>;

// ─────────────────────────── PDF ───────────────────────────

export async function pdfInformeObra(f: FichaObra): Promise<Buffer> {
  const { encabezado, seccion, nota, tabla, kpis, datos, barras, terminar } = nuevoInformePdf({ periodo: f.periodo, pie: `Informe de obra: ${limpiar(f.obra.nombre)}` });
  const o = f.obra, d = f.dinero, a = f.actividad;
  encabezado(`INFORME DE OBRA: ${o.nombre}`, o.cliente ?? undefined);

  seccion("Datos de la obra");
  datos([
    ["Obra", o.nombre], ["Cliente / empresa", o.cliente ?? "—"], ["Ubicación", o.ubicacion ?? "—"], ["Estado", o.activa ? "Activa" : "Cerrada"],
    ["Responsable / residente", o.responsable ?? "—"], ["Teléfono", o.telefono ?? "—"], ["Fecha de inicio", fechaPe(o.fechaInicio)], ["Fecha de fin", o.fechaFin ? fechaPe(o.fechaFin) : "Sin definir"],
    ["Días del informe", `${f.periodo.duracionDias} días`], ["Días con trabajo", `${a.diasConTrabajo} días`], ["Unidades que trabajaron", String(f.unidades.length)], ["Unidades ahora", String(o.unidadesAhora.length)],
  ]);
  if (o.unidadesAhora.length) nota(`Trabajando ahora en la obra: ${o.unidadesAhora.join(", ")}.`, "#047857");
  if (o.notas) nota(`Notas: ${limpiar(o.notas)}`);

  seccion("Resumen económico");
  kpis([
    { lbl: "Generó (ingresos)", val: soles(d.totalIngresos), color: "#059669", sub: `${f.ingresos.length} ingreso(s)` },
    { lbl: "Se gastó", val: soles(d.totalGastos), color: "#2563EB", sub: `${f.gastos.filter((g) => g.estado !== "RECHAZADO").length} gasto(s)` },
    { lbl: "Utilidad", val: soles(d.utilidad), color: d.utilidad >= 0 ? "#059669" : "#DC2626", sub: d.margen != null ? `Margen ${d.margen}%` : "Sin ingresos registrados" },
    { lbl: "Gasto por día de trabajo", val: d.gastoPorDia != null ? soles(d.gastoPorDia) : "—", color: "#7C3AED", sub: `${a.diasConTrabajo} día(s) con trabajo` },
  ]);
  kpis([
    { lbl: "Jornadas", val: String(a.jornadas), color: "#0F172A", sub: `${a.horasJornada.toLocaleString("es-PE")} h de turno` },
    { lbl: "Horas de máquina", val: `${a.horasMaquina.toLocaleString("es-PE")} h`, color: "#0F172A", sub: "Según horómetros" },
    { lbl: "Km recorridos", val: `${a.kmRecorridos.toLocaleString("es-PE")} km`, color: "#0F172A", sub: "Según odómetros" },
    { lbl: "Combustible", val: `${f.combustible.galones.toLocaleString("es-PE")} gal`, color: "#D97706", sub: soles(f.combustible.monto) },
  ]);
  datos([["Gastos aprobados", soles(d.aprobado)], ["Pendientes de aprobar", soles(d.pendiente)], ["Rechazados (no se suman)", soles(d.rechazado)], ["Gastos sin unidad", soles(d.sinUnidad)]]);

  seccion("¿En qué se gastó?");
  if (d.gastoPorCategoria.length) {
    barras(d.gastoPorCategoria.map((c) => ({ lbl: c.texto, val: c.monto, txt: `${soles(c.monto)} (${d.totalGastos ? Math.round((c.monto / d.totalGastos) * 100) : 0}%)` })));
    tabla([{ t: "CATEGORÍA", w: 260, bold: true }, { t: "CANTIDAD", w: 80, align: "center" }, { t: "MONTO", w: 100, align: "right" }, { t: "% DEL GASTO", w: 83, align: "right" }],
      d.gastoPorCategoria.map((c) => [c.texto, c.cantidad, soles(c.monto), d.totalGastos ? `${r2((c.monto / d.totalGastos) * 100)}%` : "—"]),
      ["TOTAL", String(d.gastoPorCategoria.reduce((s, c) => s + c.cantidad, 0)), soles(d.totalGastos), "100%"]);
  } else nota("No hay gastos registrados para esta obra en el periodo.");

  if (f.porMes.length > 1) {
    seccion("Mes a mes");
    tabla([{ t: "MES", w: 90, bold: true }, { t: "JORNADAS", w: 70, align: "center" }, { t: "GENERÓ", w: 120, align: "right" }, { t: "GASTÓ", w: 120, align: "right" }, { t: "UTILIDAD", w: 123, align: "right", bold: true }],
      f.porMes.map((m) => [m.mes, m.jornadas, soles(m.ingresos), soles(m.gastos), soles(m.utilidad)]),
      ["TOTAL", String(a.jornadas), soles(d.totalIngresos), soles(d.totalGastos), soles(d.utilidad)]);
  }

  seccion(`Unidades que trabajaron en la obra (${f.unidades.length})`);
  if (f.unidades.length) {
    tabla([{ t: "UNIDAD", w: 105, bold: true }, { t: "JORN.", w: 34, align: "center" }, { t: "PERIODO", w: 82 }, { t: "TRABAJADO", w: 58, align: "right" }, { t: "COMBUSTIBLE", w: 68, align: "right" }, { t: "GENERÓ", w: 60, align: "right" }, { t: "GASTÓ", w: 58, align: "right" }, { t: "UTILIDAD", w: 58, align: "right", bold: true }],
      f.unidades.map((u) => [`${u.codigo} - ${u.nombre}${u.enObraAhora ? " (ahora)" : ""}`, u.jornadas, u.primerDia ? `${fechaPe(u.primerDia)} - ${fechaPe(u.ultimoDia)}` : "Sin jornadas",
        `${u.trabajado.toLocaleString("es-PE")} ${u.unidad}`, u.galones ? `${u.galones} gal${u.rendimiento ? `\n${u.rendimiento}` : ""}` : "—", soles(u.generado), soles(u.gastado), soles(u.utilidad)]),
      ["TOTAL", String(a.jornadas), null, null, `${f.combustible.galones} gal`, soles(f.unidades.reduce((s, u) => s + u.generado, 0)), soles(f.unidades.reduce((s, u) => s + u.gastado, 0)), soles(f.unidades.reduce((s, u) => s + u.utilidad, 0))]);
    const conOperador = f.unidades.filter((u) => u.operadores.length);
    if (conOperador.length) nota(`Operadores por unidad: ${conOperador.map((u) => `${u.codigo}: ${u.operadores.join(", ")}`).join(" | ")}.`);
    if (d.sinUnidad) nota(`Además hay ${soles(d.sinUnidad)} en gastos de la obra que no son de una unidad en particular.`);
  } else nota("Ninguna unidad registró jornadas, gastos ni ingresos en esta obra en el periodo.");

  seccion(`Personal que trabajó en la obra (${f.personal.length})`);
  if (f.personal.length) {
    tabla([{ t: "TRABAJADOR", w: 140, bold: true }, { t: "JORNADAS", w: 55, align: "center" }, { t: "DÍAS", w: 45, align: "center" }, { t: "HORAS DE TURNO", w: 70, align: "right" }, { t: "UNIDADES OPERADAS", w: 115 }, { t: "GASTOS REGISTRADOS", w: 98, align: "right" }],
      f.personal.map((p) => [p.nombre, p.jornadas, p.dias, `${p.horas.toLocaleString("es-PE")} h`, p.unidades || "—", p.gastos ? `${p.gastos} · ${soles(p.montoGastos)}` : "—"]));
  } else nota("Sin personal registrado en la obra en el periodo.");

  seccion("Combustible");
  datos([
    ["Cargas", String(f.combustible.cargas)], ["Galones", `${f.combustible.galones.toLocaleString("es-PE")} gal`],
    ["Total pagado", soles(f.combustible.monto)], ["Precio promedio", f.combustible.precioPromedio != null ? `${soles(f.combustible.precioPromedio)} / gal` : "—"],
  ]);
  const conRend = f.unidades.filter((u) => u.rendimiento);
  if (conRend.length) nota(`Rendimiento: ${conRend.map((u) => `${u.codigo} ${u.rendimiento}${u.esperado ? ` (esperado ${u.esperado})` : ""}`).join(" | ")}.`);
  if (f.combustible.alertas) nota(`Hubo ${f.combustible.alertas} alerta(s) de combustible: ver la sección de incidentes.`, "#B91C1C");

  if (d.gastoPorProveedor.length) {
    seccion(`Proveedores (${d.gastoPorProveedor.length})`);
    tabla([{ t: "PROVEEDOR", w: 170, bold: true }, { t: "RUC", w: 75 }, { t: "COMPRÓ", w: 140 }, { t: "VECES", w: 45, align: "center" }, { t: "MONTO", w: 93, align: "right" }],
      d.gastoPorProveedor.map((p) => [p.nombre, p.ruc ?? "—", p.categorias, p.cantidad, soles(p.monto)]));
  }

  seccion(`Contratos de alquiler en la obra (${f.contratos.length})`);
  if (f.contratos.length) {
    tabla([{ t: "UNIDAD", w: 120, bold: true }, { t: "EMPRESA", w: 115 }, { t: "TARIFA", w: 85 }, { t: "VIGENCIA", w: 113 }, { t: "GENERÓ (PERIODO)", w: 90, align: "right" }],
      f.contratos.map((c) => [c.unidad, c.cliente, c.tarifa, `${fechaPe(c.inicio)} - ${c.fin ? fechaPe(c.fin) : "vigente"}`, soles(c.generado)]));
  } else nota("Sin contratos de alquiler vinculados a esta obra.");

  if (f.jornadas.length) {
    seccion(`Jornadas (${f.jornadas.length})`);
    tabla([{ t: "FECHA", w: 50 }, { t: "UNIDAD", w: 52, bold: true }, { t: "OPERADOR", w: 95 }, { t: "HORARIO", w: 62 }, { t: "LECTURAS", w: 92 }, { t: "TRABAJADO", w: 52, align: "right" }, { t: "OBSERVACIONES", w: 120 }],
      f.jornadas.map((j) => [fechaPe(j.fecha), j.unidad, j.operador, `${j.inicio} - ${j.fin}${j.horas != null ? `\n${j.horas} h` : ""}`,
        `${j.lecturaInicial.toLocaleString("es-PE")} - ${j.lecturaFinal.toLocaleString("es-PE")}`, `${j.trabajado.toLocaleString("es-PE")} ${j.medida}`, j.observaciones || "—"]));
  }

  if (f.ingresos.length) {
    seccion(`Ingresos (${f.ingresos.length})`);
    tabla([{ t: "FECHA", w: 52 }, { t: "UNIDAD", w: 52, bold: true }, { t: "CONCEPTO", w: 225 }, { t: "CLIENTE / DOC.", w: 116 }, { t: "MONTO", w: 78, align: "right" }],
      f.ingresos.map((i) => [fechaPe(i.fecha), i.unidad, `${i.concepto}${i.automatico ? " (auto)" : ""}`, [i.cliente, i.documento].filter(Boolean).join(" · ") || "—", soles(i.monto)]),
      [null, null, "TOTAL", null, soles(d.totalIngresos)]);
  }

  if (f.gastos.length) {
    seccion(`Detalle de gastos (${f.gastos.length})`);
    tabla([{ t: "FECHA", w: 48 }, { t: "UNIDAD", w: 44, bold: true }, { t: "CATEGORÍA", w: 56 }, { t: "DETALLE", w: 112 }, { t: "PROVEEDOR / DOC.", w: 96 }, { t: "REGISTRÓ", w: 60 }, { t: "ESTADO", w: 47, chip: true }, { t: "MONTO", w: 60, align: "right" }],
      f.gastos.map((g) => [fechaPe(g.fecha), g.unidad ?? "Obra", g.categoria, `${g.detalle || "—"}${g.galones ? ` (${g.galones} gal)` : ""}${g.estado === "RECHAZADO" && g.comentario ? `\nMotivo: ${limpiar(g.comentario)}` : ""}`,
        [g.proveedor, g.documento].filter(Boolean).join(" · ") || "Sin comprobante", g.registradoPor, g.estado, g.moneda === "USD" && g.montoOriginal ? `${soles(g.monto)}\n(US$ ${g.montoOriginal})` : soles(g.monto)]),
      [null, null, null, "TOTAL (sin rechazados)", null, null, null, soles(d.totalGastos)]);
  }

  const ri = f.resumenIncidentes;
  seccion(`Incidentes: ${ri.total}${ri.total ? ` (${ri.alta} graves, ${ri.media} medios, ${ri.baja} leves)` : ""}`);
  if (f.incidentes.length) {
    tabla([{ t: "FECHA", w: 50 }, { t: "GRAV.", w: 48, chip: true }, { t: "TIPO", w: 95, bold: true }, { t: "UNIDAD", w: 45 }, { t: "DETALLE", w: 165 }, { t: "RESPONSABLE", w: 70 }, { t: "MONTO", w: 50, align: "right" }],
      f.incidentes.map((i) => [fechaPe(i.fecha), i.gravedad, i.tipoTexto, i.unidad ?? "—", i.detalle, i.responsable ?? "—", i.monto != null ? soles(i.monto) : ""]));
  } else nota("Sin incidentes en el periodo.", "#047857");

  return terminar();
}

// ─────────────────────────── EXCEL ───────────────────────────

export async function excelInformeObra(f: FichaObra): Promise<Buffer> {
  const { hoja, buffer } = nuevoLibroExcel(f.periodo);
  const S = FMT_SOLES, F = FMT_FECHA, fx = fechaExcel;
  const o = f.obra, d = f.dinero, a = f.actividad;
  const titulo = (t: string) => `${t} — ${o.nombre}`;

  const resumen = hoja("Resumen", titulo("INFORME DE OBRA"), [{ h: "Concepto", w: 34 }, { h: "Valor", w: 60 }], [
    ["Obra", o.nombre], ["Cliente / empresa", o.cliente ?? ""], ["Ubicación", o.ubicacion ?? ""], ["Responsable / residente", o.responsable ?? ""], ["Teléfono", o.telefono ?? ""],
    ["Fecha de inicio", o.fechaInicio ? fx(o.fechaInicio) : ""], ["Fecha de fin", o.fechaFin ? fx(o.fechaFin) : "Sin definir"], ["Estado", o.activa ? "Activa" : "Cerrada"],
    ["Unidades trabajando ahora", o.unidadesAhora.join(", ") || "Ninguna"], ["Notas", o.notas ?? ""],
    ["", ""],
    ["Generó (ingresos)", d.totalIngresos], ["Se gastó (sin rechazados)", d.totalGastos], ["Utilidad", d.utilidad], ["Margen %", d.margen ?? ""],
    ["Gastos aprobados", d.aprobado], ["Gastos pendientes de aprobar", d.pendiente], ["Gastos rechazados (no se suman)", d.rechazado], ["Gasto por día de trabajo", d.gastoPorDia ?? ""],
    ["", ""],
    ["Días del informe", f.periodo.duracionDias], ["Días con trabajo", a.diasConTrabajo], ["Jornadas", a.jornadas], ["Horas de turno", a.horasJornada],
    ["Horas de máquina (horómetro)", a.horasMaquina], ["Km recorridos (odómetro)", a.kmRecorridos], ["Unidades que trabajaron", f.unidades.length], ["Personas", f.personal.length],
    ["Cargas de combustible", f.combustible.cargas], ["Galones", f.combustible.galones], ["Pagado en combustible", f.combustible.monto], ["Precio promedio por galón", f.combustible.precioPromedio ?? ""],
    ["Incidentes", `${f.resumenIncidentes.total} (${f.resumenIncidentes.alta} graves, ${f.resumenIncidentes.media} medios, ${f.resumenIncidentes.baja} leves)`],
  ]);
  // Montos del resumen en soles y fechas como fecha
  const enSoles = new Set(["Generó (ingresos)", "Se gastó (sin rechazados)", "Utilidad", "Gastos aprobados", "Gastos pendientes de aprobar", "Gastos rechazados (no se suman)", "Gasto por día de trabajo", "Pagado en combustible", "Precio promedio por galón"]);
  resumen.eachRow((row) => {
    const concepto = String(row.getCell(1).value ?? "");
    if (enSoles.has(concepto)) row.getCell(2).numFmt = S;
    if (concepto.startsWith("Fecha de")) row.getCell(2).numFmt = F;
    row.getCell(2).alignment = { horizontal: "left", vertical: "top", wrapText: true };
  });
  hoja("En qué se gastó", titulo("GASTO POR CATEGORÍA"), [{ h: "Categoría", w: 22 }, { h: "Cantidad", w: 10 }, { h: "Monto (S/)", w: 15, fmt: S }, { h: "% del gasto", w: 12 }],
    d.gastoPorCategoria.map((c) => [c.texto, c.cantidad, c.monto, d.totalGastos ? r2((c.monto / d.totalGastos) * 100) : ""]),
    undefined, ["TOTAL", d.gastoPorCategoria.reduce((s, c) => s + c.cantidad, 0), d.totalGastos, 100]);
  hoja("Mes a mes", titulo("MES A MES"), [{ h: "Mes", w: 12 }, { h: "Jornadas", w: 10 }, { h: "Generó (S/)", w: 15, fmt: S }, { h: "Gastó (S/)", w: 15, fmt: S }, { h: "Utilidad (S/)", w: 15, fmt: S }],
    f.porMes.map((m) => [m.mes, m.jornadas, m.ingresos, m.gastos, m.utilidad]), undefined, ["TOTAL", a.jornadas, d.totalIngresos, d.totalGastos, d.utilidad]);
  hoja("Unidades", titulo("UNIDADES QUE TRABAJARON"), [
    { h: "Código", w: 11 }, { h: "Unidad", w: 28 }, { h: "Tipo", w: 12 }, { h: "En la obra ahora", w: 10 }, { h: "Jornadas", w: 9 }, { h: "Primer día", w: 12, fmt: F }, { h: "Último día", w: 12, fmt: F },
    { h: "Trabajado", w: 11 }, { h: "Medida", w: 8 }, { h: "Horas de turno", w: 10 }, { h: "Galones", w: 10 }, { h: "Combustible (S/)", w: 14, fmt: S }, { h: "Rendimiento", w: 13 }, { h: "Esperado", w: 13 },
    { h: "Generó (S/)", w: 14, fmt: S }, { h: "Gastó (S/)", w: 14, fmt: S }, { h: "Utilidad (S/)", w: 14, fmt: S }, { h: "Operadores", w: 34 },
  ], f.unidades.map((u) => [u.codigo, u.nombre, u.tipo, u.enObraAhora ? "Sí" : "No", u.jornadas, fx(u.primerDia), fx(u.ultimoDia), u.trabajado, u.unidad, u.horasJornada, u.galones, u.gastoCombustible, u.rendimiento ?? "", u.esperado ?? "", u.generado, u.gastado, u.utilidad, u.operadores.join(", ")]));
  hoja("Personal", titulo("PERSONAL"), [{ h: "Trabajador", w: 28 }, { h: "Jornadas", w: 10 }, { h: "Días", w: 8 }, { h: "Horas de turno", w: 12 }, { h: "Unidades operadas", w: 30 }, { h: "Gastos registrados", w: 12 }, { h: "Monto registrado (S/)", w: 16, fmt: S }],
    f.personal.map((p) => [p.nombre, p.jornadas, p.dias, p.horas, p.unidades, p.gastos, p.montoGastos]));
  hoja("Proveedores", titulo("PROVEEDORES"), [{ h: "Proveedor", w: 34 }, { h: "RUC", w: 14 }, { h: "Compró", w: 30 }, { h: "Veces", w: 8 }, { h: "Monto (S/)", w: 15, fmt: S }],
    d.gastoPorProveedor.map((p) => [p.nombre, p.ruc ?? "", p.categorias, p.cantidad, p.monto]));
  hoja("Gastos", titulo("DETALLE DE GASTOS"), [
    { h: "Fecha", w: 12, fmt: F }, { h: "Unidad", w: 10 }, { h: "Categoría", w: 14 }, { h: "Detalle", w: 36 }, { h: "Proveedor", w: 24 }, { h: "RUC", w: 13 }, { h: "Comprobante", w: 18 }, { h: "Fotos", w: 7 },
    { h: "Galones", w: 9 }, { h: "Precio/gal", w: 10 }, { h: "Moneda", w: 8 }, { h: "Monto original", w: 12 }, { h: "Tipo de cambio", w: 10 }, { h: "Monto (S/)", w: 13, fmt: S },
    { h: "Estado", w: 11 }, { h: "Revisó", w: 18 }, { h: "Comentario", w: 26 }, { h: "Registró", w: 22 },
  ], f.gastos.map((g) => [fx(g.fecha), g.unidad ?? "", g.categoria, g.detalle, g.proveedor ?? "", g.ruc ?? "", g.documento || "Sin comprobante", g.fotos, g.galones ?? "", g.precioGalon ?? "", g.moneda, g.montoOriginal ?? "", g.tipoCambio ?? "", g.monto, g.estado, g.revisadoPor ?? "", g.comentario ?? "", g.registradoPor]), 15);
  hoja("Ingresos", titulo("INGRESOS"), [{ h: "Fecha", w: 12, fmt: F }, { h: "Unidad", w: 10 }, { h: "Concepto", w: 50 }, { h: "Cliente", w: 26 }, { h: "Documento", w: 16 }, { h: "Automático", w: 11 }, { h: "Monto (S/)", w: 13, fmt: S }],
    f.ingresos.map((i) => [fx(i.fecha), i.unidad, i.concepto, i.cliente ?? "", i.documento ?? "", i.automatico ? "Sí" : "No", i.monto]), undefined, ["TOTAL", "", "", "", "", "", d.totalIngresos]);
  hoja("Jornadas", titulo("JORNADAS"), [{ h: "Fecha", w: 12, fmt: F }, { h: "Unidad", w: 10 }, { h: "Operador", w: 24 }, { h: "Inicio", w: 8 }, { h: "Fin", w: 8 }, { h: "Horas", w: 8 }, { h: "Lectura inicial", w: 12 }, { h: "Lectura final", w: 12 }, { h: "Trabajado", w: 10 }, { h: "Medida", w: 8 }, { h: "Observaciones", w: 40 }],
    f.jornadas.map((j) => [fx(j.fecha), j.unidad, j.operador, j.inicio, j.fin, j.horas ?? "", j.lecturaInicial, j.lecturaFinal, j.trabajado, j.medida, j.observaciones]));
  hoja("Contratos", titulo("CONTRATOS DE ALQUILER"), [{ h: "Unidad", w: 28 }, { h: "Empresa", w: 26 }, { h: "Tarifa", w: 18 }, { h: "Tarifa en S/", w: 12, fmt: S }, { h: "Desde", w: 12, fmt: F }, { h: "Hasta", w: 12, fmt: F }, { h: "Vigente", w: 9 }, { h: "Generó (S/)", w: 14, fmt: S }],
    f.contratos.map((c) => [c.unidad, c.cliente, c.tarifa, c.tarifaSoles, fx(c.inicio), c.fin ? fx(c.fin) : "Vigente", c.vigente ? "Sí" : "No", c.generado]));
  hoja("Incidentes", titulo("INCIDENTES"), [{ h: "Fecha", w: 12, fmt: F }, { h: "Gravedad", w: 10 }, { h: "Tipo", w: 26 }, { h: "Unidad", w: 10 }, { h: "Detalle", w: 60 }, { h: "Responsable", w: 22 }, { h: "Monto (S/)", w: 13, fmt: S }],
    f.incidentes.map((i) => [fx(i.fecha), i.gravedad, i.tipoTexto, i.unidad ?? "", i.detalle, i.responsable ?? "", i.monto ?? ""]), 2);

  return buffer();
}
