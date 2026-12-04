import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import path from "path";
import fs from "fs";
import { prisma } from "../lib/prisma";
import { env } from "../lib/env";

/**
 * Informe del personal: datos, DNI y licencia (con fotos), actividad del período e incidentes
 * (alertas de combustible, gastos rechazados o sin comprobante, tardanzas, accidentes, fallas reportadas).
 */

const DIA_MS = 86400000;
const r2 = (n: number) => Math.round(n * 100) / 100;

export const CATEGORIAS_LICENCIA = ["A-I", "A-IIa", "A-IIb", "A-IIIa", "A-IIIb", "A-IIIc", "B-I", "B-IIa", "B-IIb", "B-IIc"];
export const CAMPOS_FOTO = ["dniFotoFrente", "dniFotoReverso", "licenciaFotoFrente", "licenciaFotoReverso"] as const;
export type CampoFoto = (typeof CAMPOS_FOTO)[number];
export const NOMBRE_FOTO: Record<CampoFoto, string> = {
  dniFotoFrente: "DNI (frente)", dniFotoReverso: "DNI (reverso)",
  licenciaFotoFrente: "Licencia (frente)", licenciaFotoReverso: "Licencia (reverso)",
};

/** Ruta absoluta de un archivo privado, sin permitir salir de la carpeta privada */
export function rutaPrivada(relativa: string): string | null {
  const base = path.resolve(env.PRIVADOS_DIR);
  const abs = path.resolve(base, relativa);
  return abs.startsWith(base + path.sep) && fs.existsSync(abs) ? abs : null;
}

export type GravedadIncidente = "ALTA" | "MEDIA" | "BAJA";
export interface Incidente {
  fecha: string;          // AAAA-MM-DD
  tipo: string;           // ALERTA_COMBUSTIBLE, GASTO_RECHAZADO, ...
  tipoTexto: string;
  gravedad: GravedadIncidente;
  detalle: string;
  unidad: string | null;
  monto: number | null;
}

export type EstadoLicencia = "VIGENTE" | "POR_VENCER" | "VENCIDA" | "SIN_DATOS";

/** Estado de la licencia (aviso con 30 días porque renovarla toma tiempo) */
export function estadoLicencia(venc: Date | null, hoy = new Date(new Intl.DateTimeFormat("en-CA", { timeZone: env.ZONA_HORARIA }).format(new Date()))) {
  if (!venc) return { estado: "SIN_DATOS" as EstadoLicencia, diasRestantes: null };
  const dias = Math.round((venc.getTime() - hoy.getTime()) / DIA_MS);
  return { estado: (dias < 0 ? "VENCIDA" : dias <= 30 ? "POR_VENCER" : "VIGENTE") as EstadoLicencia, diasRestantes: dias };
}

const limpiar = (t: unknown) =>
  String(t ?? "")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2300}-\u{23FF}\u{FE0F}]/gu, "")
    .replace(/[*#_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** Arma la ficha completa de cada trabajador para el período */
export async function fichasPersonal(opts: { usuarioIds?: number[]; desde: string; hasta: string; incluirInactivos?: boolean }) {
  const dDesde = new Date(opts.desde), dHasta = new Date(opts.hasta);
  const tDesde = new Date(`${opts.desde}T00:00:00.000-05:00`), tHasta = new Date(`${opts.hasta}T23:59:59.999-05:00`);

  const usuarios = await prisma.usuario.findMany({
    where: {
      ...(opts.usuarioIds?.length ? { id: { in: opts.usuarioIds } } : {}),
      ...(opts.incluirInactivos || opts.usuarioIds?.length ? {} : { activo: true }),
    },
    include: { vehiculosAsignados: { where: { activo: true }, select: { id: true, codigo: true, nombre: true } } },
    orderBy: [{ rol: "asc" }, { nombre: "asc" }],
  });

  const fichas = [];
  for (const u of usuarios) {
    const [registros, gastos, tardanzas, averias] = await Promise.all([
      prisma.registroDiario.findMany({
        where: { usuarioId: u.id, fecha: { gte: dDesde, lte: dHasta } },
        include: { vehiculo: { select: { id: true, codigo: true, medicion: true } } },
      }),
      prisma.gasto.findMany({
        where: { registradoPorId: u.id, fecha: { gte: dDesde, lte: dHasta } },
        include: { vehiculo: { select: { codigo: true } }, _count: { select: { evidencias: true } } },
      }),
      prisma.notificacion.findMany({
        where: { tipo: "TARDANZA", creadoEn: { gte: tDesde, lte: tHasta }, data: { path: "$.conductorId", equals: u.id } },
        select: { data: true, cuerpo: true },
      }),
      prisma.notificacion.findMany({
        where: { tipo: "MANTENIMIENTO", creadoEn: { gte: tDesde, lte: tHasta }, data: { path: "$.reportadoPorId", equals: u.id } },
        select: { creadoEn: true, cuerpo: true, data: true },
      }),
    ]);

    const incidentes: Incidente[] = [];
    const fechaDe = (d: Date) => d.toISOString().slice(0, 10);

    for (const g of gastos) {
      if (g.alertaCombustible) {
        incidentes.push({
          fecha: fechaDe(g.fecha), tipo: "ALERTA_COMBUSTIBLE", tipoTexto: "Alerta de combustible", gravedad: "ALTA",
          detalle: limpiar(g.diagnosticoIA || "Consumo o precio de combustible fuera de lo normal").slice(0, 260),
          unidad: g.vehiculo?.codigo ?? null, monto: Number(g.monto),
        });
      }
      if (g.estado === "RECHAZADO") {
        incidentes.push({
          fecha: fechaDe(g.fecha), tipo: "GASTO_RECHAZADO", tipoTexto: "Gasto rechazado", gravedad: "MEDIA",
          detalle: limpiar(`${g.categoria}${g.descripcion ? " - " + g.descripcion : ""}${g.comentarioRevision ? ". Motivo: " + g.comentarioRevision : ""}`),
          unidad: g.vehiculo?.codigo ?? null, monto: Number(g.monto),
        });
      }
      const sinComprobante = g.tipoDocumento === "NINGUNO" || (!g.numeroDocumento && g._count.evidencias === 0);
      if (sinComprobante && g.estado !== "RECHAZADO") {
        incidentes.push({
          fecha: fechaDe(g.fecha), tipo: "SIN_COMPROBANTE", tipoTexto: "Gasto sin comprobante", gravedad: "BAJA",
          detalle: limpiar(`${g.categoria}${g.descripcion ? " - " + g.descripcion : ""}: sin boleta, factura ni foto`),
          unidad: g.vehiculo?.codigo ?? null, monto: Number(g.monto),
        });
      }
    }

    // Tardanzas: un registro por día (los avisos a cada jefe se repiten)
    const porDia = new Map<string, string>();
    for (const t of tardanzas) {
      const d = t.data as any;
      if (!d?.fecha) continue;
      const previo = porDia.get(d.fecha);
      const texto = d.retrasoMin ? `Marcó su entrada ${d.retrasoMin} min tarde` : "No marcó su inicio de jornada a la hora límite";
      if (!previo || d.retrasoMin) porDia.set(d.fecha, texto);
    }
    for (const [fecha, detalle] of porDia) {
      incidentes.push({ fecha, tipo: "TARDANZA", tipoTexto: "Tardanza / falta de marcación", gravedad: "MEDIA", detalle, unidad: u.vehiculosAsignados[0]?.codigo ?? null, monto: null });
    }

    // Fallas que reportó (un aviso por cada jefe: se agrupan por minuto)
    const averiasVistas = new Set<string>();
    for (const a of averias) {
      const clave = a.creadoEn.toISOString().slice(0, 16);
      if (averiasVistas.has(clave) || !(a.data as any)?.averia) continue;
      averiasVistas.add(clave);
      incidentes.push({
        fecha: fechaDe(new Date(new Intl.DateTimeFormat("en-CA", { timeZone: env.ZONA_HORARIA }).format(a.creadoEn))),
        tipo: "FALLA_REPORTADA", tipoTexto: "Falla reportada por el trabajador", gravedad: "BAJA",
        detalle: limpiar(a.cuerpo).slice(0, 220), unidad: null, monto: null,
      });
    }

    // Accidentes de unidades que manejaba ese día (jornada ese día o el anterior) o tiene asignadas
    const vehIds = [...new Set([...registros.map((r) => r.vehiculoId), ...u.vehiculosAsignados.map((v) => v.id)])];
    if (vehIds.length) {
      const accidentes = await prisma.estadiaTaller.findMany({
        where: { motivo: "ACCIDENTE", vehiculoId: { in: vehIds }, fechaIngreso: { gte: tDesde, lte: tHasta } },
        include: { vehiculo: { select: { id: true, codigo: true, conductorId: true } } },
      });
      for (const a of accidentes) {
        const dia = new Date(new Intl.DateTimeFormat("en-CA", { timeZone: env.ZONA_HORARIA }).format(a.fechaIngreso));
        const manejaba = a.vehiculo.conductorId === u.id || registros.some((r) =>
          r.vehiculoId === a.vehiculoId && (r.fecha.getTime() === dia.getTime() || r.fecha.getTime() === dia.getTime() - DIA_MS));
        if (!manejaba) continue;
        incidentes.push({
          fecha: fechaDe(dia), tipo: "ACCIDENTE", tipoTexto: "Accidente / choque de su unidad", gravedad: "ALTA",
          detalle: limpiar(a.detalle || "La unidad ingresó a taller por accidente"), unidad: a.vehiculo.codigo, monto: null,
        });
      }
    }

    const lic = estadoLicencia(u.licenciaVencimiento);
    if (lic.estado === "VENCIDA" || lic.estado === "POR_VENCER") {
      incidentes.push({
        fecha: fechaDe(u.licenciaVencimiento!), tipo: lic.estado === "VENCIDA" ? "LICENCIA_VENCIDA" : "LICENCIA_POR_VENCER",
        tipoTexto: lic.estado === "VENCIDA" ? "Licencia vencida" : "Licencia por vencer", gravedad: lic.estado === "VENCIDA" ? "ALTA" : "MEDIA",
        detalle: lic.estado === "VENCIDA" ? `Venció hace ${-lic.diasRestantes!} día(s). No debe conducir hasta renovarla.` : `Vence en ${lic.diasRestantes} día(s).`,
        unidad: null, monto: null,
      });
    }
    incidentes.sort((a, b) => b.fecha.localeCompare(a.fecha));

    const faltantes: string[] = [];
    if (!u.dniFotoFrente) faltantes.push("foto del DNI");
    if (u.rol === "CONDUCTOR") {
      if (!u.licenciaNumero) faltantes.push("número de licencia");
      if (!u.licenciaFotoFrente) faltantes.push("foto de la licencia");
    }

    fichas.push({
      usuario: {
        id: u.id, nombre: u.nombre, dni: u.dni, celular: u.celular, rol: u.rol, activo: u.activo, creadoEn: u.creadoEn.toISOString(),
        licencia: {
          numero: u.licenciaNumero, categoria: u.licenciaCategoria,
          emision: u.licenciaEmision ? fechaDe(u.licenciaEmision) : null,
          vencimiento: u.licenciaVencimiento ? fechaDe(u.licenciaVencimiento) : null,
          ...lic,
        },
        fotos: Object.fromEntries(CAMPOS_FOTO.map((c) => [c, u[c] ?? null])) as Record<CampoFoto, string | null>,
      },
      unidades: u.vehiculosAsignados,
      actividad: {
        jornadas: registros.length,
        horasJornada: r2(registros.reduce((s, r) => s + Number(r.horasJornada ?? 0), 0)),
        horasMaquina: r2(registros.filter((r) => r.vehiculo.medicion === "HORAS").reduce((s, r) => s + Number(r.trabajado), 0)),
        kmRecorridos: r2(registros.filter((r) => r.vehiculo.medicion === "KM").reduce((s, r) => s + Number(r.trabajado), 0)),
        gastosRegistrados: gastos.length,
        montoGastos: r2(gastos.reduce((s, g) => s + Number(g.monto), 0)),
      },
      incidentes,
      resumenIncidentes: {
        total: incidentes.length,
        alta: incidentes.filter((i) => i.gravedad === "ALTA").length,
        media: incidentes.filter((i) => i.gravedad === "MEDIA").length,
        baja: incidentes.filter((i) => i.gravedad === "BAJA").length,
      },
      faltantes,
    });
  }
  return fichas;
}

export type FichaPersonal = Awaited<ReturnType<typeof fichasPersonal>>[number];

const ROL_TEXTO: Record<string, string> = { ADMIN: "Administrador", ENCARGADO: "Encargado de obra", CONDUCTOR: "Operador / conductor" };
const LIC_TEXTO: Record<EstadoLicencia, string> = { VIGENTE: "VIGENTE", POR_VENCER: "POR VENCER", VENCIDA: "VENCIDA", SIN_DATOS: "SIN REGISTRAR" };
const LIC_COLOR: Record<EstadoLicencia, [string, string]> = { VIGENTE: ["#D1FAE5", "#065F46"], POR_VENCER: ["#FEF3C7", "#92400E"], VENCIDA: ["#FEE2E2", "#991B1B"], SIN_DATOS: ["#E2E8F0", "#334155"] };
const GRAV_COLOR: Record<GravedadIncidente, [string, string]> = { ALTA: ["#FEE2E2", "#991B1B"], MEDIA: ["#FEF3C7", "#92400E"], BAJA: ["#E0F2FE", "#075985"] };
const fechaPe = (iso: string | null) => (iso ? new Date(iso + "T12:00:00").toLocaleDateString("es-PE") : "—");
const soles = (n: number) => `S/ ${n.toLocaleString("es-PE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** PDF: portada con resumen (si son varios) + una ficha por trabajador, con fotos de DNI y licencia */
export function pdfInformePersonal(fichas: FichaPersonal[], periodo: { desde: string; hasta: string }, conFotos = true): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ margin: 36, size: "A4", bufferPages: true });
      const bufs: Buffer[] = [];
      doc.on("data", (c) => bufs.push(c));
      doc.on("end", () => resolve(Buffer.concat(bufs)));
      doc.on("error", reject);

      const W = doc.page.width, H = doc.page.height, X = 36, ANCHO = W - 72;
      const logo = path.join(process.cwd(), "public", "assets", "logo_san_fernando.png");

      const encabezado = (titulo: string) => {
        doc.rect(X, 36, ANCHO, 66).fill("#0f172a");
        let tx = 50;
        if (fs.existsSync(logo)) {
          doc.roundedRect(44, 42, 104, 54, 6).fill("#FFFFFF");
          try { doc.image(logo, 48, 46, { fit: [96, 46], align: "center", valign: "center" }); } catch {}
          tx = 158;
        }
        doc.fillColor("#F8FAFC").font("Helvetica-Bold").fontSize(9.5).text("INMOBILIARIA Y CONSTRUCTORA SAN FERNANDO S.A.C.", tx, 46, { width: ANCHO - tx + 20 });
        doc.fillColor("#38BDF8").fontSize(12).text(titulo, tx, 61, { width: ANCHO - tx + 20 });
        doc.fillColor("#94A3B8").font("Helvetica").fontSize(8)
          .text(`Periodo: ${fechaPe(periodo.desde)} al ${fechaPe(periodo.hasta)}   |   Emitido: ${new Date().toLocaleString("es-PE", { timeZone: env.ZONA_HORARIA })}`, tx, 80, { width: ANCHO - tx + 20 });
        return 116;
      };
      const seccion = (t: string, y: number) => {
        doc.rect(X, y, ANCHO, 18).fill("#e2e8f0");
        doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(9).text(t.toUpperCase(), X + 8, y + 5);
        return y + 24;
      };
      const chip = (texto: string, x: number, y: number, [bg, fg]: [string, string], w = 80) => {
        doc.roundedRect(x, y, w, 14, 3).fill(bg);
        doc.fillColor(fg).font("Helvetica-Bold").fontSize(7).text(texto, x, y + 3.5, { width: w, align: "center" });
      };
      const dato = (lbl: string, val: string, x: number, y: number, w: number) => {
        doc.fillColor("#64748B").font("Helvetica").fontSize(7.5).text(lbl.toUpperCase(), x, y, { width: w });
        doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(10).text(limpiar(val) || "—", x, y + 10, { width: w, ellipsis: true });
      };
      const asegurar = (y: number, alto: number) => {
        if (y + alto > H - 50) { doc.addPage(); return 40; }
        return y;
      };

      // ── Portada con resumen cuando el informe tiene varias personas ──
      if (fichas.length > 1) {
        let y = encabezado("INFORME DEL PERSONAL");
        y = seccion(`Resumen: ${fichas.length} trabajadores`, y);
        const cols = [{ t: "TRABAJADOR", w: 150 }, { t: "DNI", w: 58 }, { t: "LICENCIA", w: 90 }, { t: "ESTADO LIC.", w: 70 }, { t: "UNIDAD", w: 55 }, { t: "JORNADAS", w: 45 }, { t: "INCIDENTES", w: 55 }];
        doc.font("Helvetica-Bold").fontSize(7.5).fillColor("#334155");
        let cx = X + 4;
        cols.forEach((c) => { doc.text(c.t, cx, y, { width: c.w }); cx += c.w; });
        y += 14;
        fichas.forEach((f, i) => {
          y = asegurar(y, 20);
          if (i % 2) doc.rect(X, y - 3, ANCHO, 18).fill("#f8fafc");
          const lic = f.usuario.licencia;
          let x = X + 4;
          // Una sola línea: los nombres largos se recortan con "…" para no pisar la fila siguiente
          doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(8).text(limpiar(f.usuario.nombre), x, y, { width: cols[0].w - 4, height: 10, ellipsis: true }); x += cols[0].w;
          doc.font("Helvetica").text(f.usuario.dni, x, y); x += cols[1].w;
          doc.text(lic.numero ? `${lic.numero}${lic.categoria ? " · " + lic.categoria : ""}` : "—", x, y, { width: cols[2].w - 4, ellipsis: true }); x += cols[2].w;
          chip(LIC_TEXTO[lic.estado], x, y - 2, LIC_COLOR[lic.estado], 64); x += cols[3].w;
          doc.fillColor("#0f172a").font("Helvetica").fontSize(8).text(f.unidades[0]?.codigo ?? "—", x, y); x += cols[4].w;
          doc.text(String(f.actividad.jornadas), x, y); x += cols[5].w;
          const ri = f.resumenIncidentes;
          doc.fillColor(ri.alta ? "#B91C1C" : ri.total ? "#B45309" : "#047857").font("Helvetica-Bold")
            .text(ri.total ? `${ri.total}${ri.alta ? ` (${ri.alta} graves)` : ""}` : "Ninguno", x, y, { width: cols[6].w + 20 });
          y += 18;
        });
        doc.fillColor("#64748B").font("Helvetica").fontSize(7.5)
          .text("En las páginas siguientes está la ficha de cada trabajador con sus documentos e incidentes.", X, y + 8, { width: ANCHO });
        doc.addPage();
      }

      fichas.forEach((f, idx) => {
        if (idx > 0) doc.addPage();
        const u = f.usuario, lic = u.licencia;
        let y = encabezado("FICHA DEL TRABAJADOR");

        // Datos personales
        y = seccion("Datos personales", y);
        dato("Nombre", u.nombre, X + 6, y, 250);
        dato("Cargo", ROL_TEXTO[u.rol] ?? u.rol, X + 270, y, 140);
        dato("Estado", u.activo ? "Activo" : "De baja", X + 420, y, 100);
        y += 30;
        dato("DNI", u.dni, X + 6, y, 120);
        dato("Celular", u.celular, X + 140, y, 120);
        dato("Unidad asignada", f.unidades.map((v) => `${v.codigo} - ${v.nombre}`).join(", ") || "Sin unidad", X + 270, y, 250);
        y += 36;

        // Licencia
        y = seccion("Licencia de conducir", y);
        dato("N° de licencia", lic.numero ?? "—", X + 6, y, 130);
        dato("Categoría", lic.categoria ?? "—", X + 150, y, 80);
        dato("Emisión", fechaPe(lic.emision), X + 240, y, 90);
        dato("Vencimiento", fechaPe(lic.vencimiento), X + 340, y, 90);
        chip(LIC_TEXTO[lic.estado], X + 440, y + 6, LIC_COLOR[lic.estado], 76);
        y += 36;
        if (f.faltantes.length) {
          doc.fillColor("#B45309").font("Helvetica-Oblique").fontSize(8).text(`Falta registrar: ${f.faltantes.join(", ")}.`, X + 6, y, { width: ANCHO - 12 });
          y += 14;
        }

        // Actividad
        y = seccion("Actividad en el periodo", y);
        const a = f.actividad;
        dato("Jornadas", String(a.jornadas), X + 6, y, 80);
        dato("Horas de jornada", `${a.horasJornada} h`, X + 96, y, 100);
        dato("Horas de máquina", `${a.horasMaquina} h`, X + 206, y, 100);
        dato("Km recorridos", `${a.kmRecorridos.toLocaleString("es-PE")} km`, X + 316, y, 100);
        dato("Gastos registrados", `${a.gastosRegistrados} · ${soles(a.montoGastos)}`, X + 420, y, 110);
        y += 36;

        // Incidentes
        const ri = f.resumenIncidentes;
        y = seccion(`Incidentes en el periodo: ${ri.total}${ri.total ? ` (${ri.alta} graves, ${ri.media} medios, ${ri.baja} leves)` : ""}`, y);
        if (!f.incidentes.length) {
          doc.fillColor("#047857").font("Helvetica-Bold").fontSize(9).text("Sin incidentes registrados en el periodo.", X + 6, y);
          y += 18;
        } else {
          doc.fillColor("#334155").font("Helvetica-Bold").fontSize(7.5);
          doc.text("FECHA", X + 6, y).text("GRAVEDAD", X + 62, y).text("TIPO", X + 122, y).text("DETALLE", X + 250, y).text("MONTO", X + 452, y, { width: 68, align: "right" });
          y += 13;
          f.incidentes.forEach((i, k) => {
            doc.font("Helvetica").fontSize(7.5);
            const alto = Math.max(16, doc.heightOfString(i.detalle + (i.unidad ? ` (${i.unidad})` : ""), { width: 196 }) + 6);
            y = asegurar(y, alto);
            if (k % 2) doc.rect(X, y - 3, ANCHO, alto).fill("#f8fafc");
            doc.fillColor("#0f172a").text(fechaPe(i.fecha), X + 6, y);
            chip(i.gravedad, X + 62, y - 2, GRAV_COLOR[i.gravedad], 50);
            doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(7.5).text(i.tipoTexto, X + 122, y, { width: 124 });
            doc.font("Helvetica").text(i.detalle + (i.unidad ? ` (${i.unidad})` : ""), X + 250, y, { width: 196 });
            doc.text(i.monto != null ? soles(i.monto) : "", X + 452, y, { width: 68, align: "right" });
            y += alto;
          });
          y += 6;
        }

        // Fotos de documentos
        if (conFotos) {
          const fotos = CAMPOS_FOTO.map((c) => ({ campo: c, ruta: u.fotos[c] ? rutaPrivada(u.fotos[c]!) : null }));
          if (fotos.some((p) => p.ruta)) {
            y = asegurar(y, 190);
            y = seccion("Documentos", y);
            const anchoFoto = (ANCHO - 18) / 2, altoFoto = 150;
            fotos.forEach((p, k) => {
              const col = k % 2;
              if (col === 0 && k > 0) y += altoFoto + 26;
              if (col === 0) y = asegurar(y, altoFoto + 26);
              const fx = X + col * (anchoFoto + 18);
              doc.fillColor("#334155").font("Helvetica-Bold").fontSize(8).text(NOMBRE_FOTO[p.campo], fx, y);
              doc.roundedRect(fx, y + 12, anchoFoto, altoFoto, 4).lineWidth(0.6).stroke("#CBD5E1");
              const ext = p.ruta ? path.extname(p.ruta).toLowerCase() : "";
              if (p.ruta && [".jpg", ".jpeg", ".png"].includes(ext)) {
                try { doc.image(p.ruta, fx + 4, y + 16, { fit: [anchoFoto - 8, altoFoto - 8], align: "center", valign: "center" }); }
                catch { doc.fillColor("#94A3B8").font("Helvetica").fontSize(8).text("No se pudo leer la imagen", fx, y + 12 + altoFoto / 2, { width: anchoFoto, align: "center" }); }
              } else {
                doc.fillColor("#94A3B8").font("Helvetica").fontSize(8)
                  .text(p.ruta ? "Formato no imprimible (ver en el sistema)" : "No registrada", fx, y + 12 + altoFoto / 2, { width: anchoFoto, align: "center" });
              }
            });
            y += altoFoto + 26;
          }
        }
      });

      // Pie con número de página
      const rango = doc.bufferedPageRange();
      for (let i = rango.start; i < rango.start + rango.count; i++) {
        doc.switchToPage(i);
        // Se escribe dentro del margen inferior: sin bajar el margen, PDFKit abriría una página en blanco
        const margenInferior = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        doc.fillColor("#94A3B8").font("Helvetica").fontSize(7)
          .text(`Documento confidencial - contiene datos personales. Página ${i + 1} de ${rango.count}`, X, H - 30, { width: ANCHO, align: "center", lineBreak: false });
        doc.page.margins.bottom = margenInferior;
      }
      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

/** Excel: hoja "Personal" (un trabajador por fila) + hoja "Incidentes" (detalle) */
export async function excelInformePersonal(fichas: FichaPersonal[], periodo: { desde: string; hasta: string }): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Inmobiliaria y Constructora San Fernando S.A.C.";
  wb.created = new Date();
  const borde = { top: { style: "thin" }, left: { style: "thin" }, bottom: { style: "thin" }, right: { style: "thin" } } as ExcelJS.Borders;
  const titulo = (ws: ExcelJS.Worksheet, texto: string, ultima: string) => {
    ws.mergeCells(`A1:${ultima}1`);
    ws.getCell("A1").value = "INMOBILIARIA Y CONSTRUCTORA SAN FERNANDO S.A.C.";
    ws.getCell("A1").font = { bold: true, size: 13, color: { argb: "FF0F172A" } };
    ws.mergeCells(`A2:${ultima}2`);
    ws.getCell("A2").value = `${texto} — Periodo ${fechaPe(periodo.desde)} al ${fechaPe(periodo.hasta)} — Emitido ${new Date().toLocaleString("es-PE", { timeZone: env.ZONA_HORARIA })}`;
    ws.getCell("A2").font = { bold: true, size: 10, color: { argb: "FF0284C7" } };
  };
  const cabecera = (ws: ExcelJS.Worksheet, fila: number, cols: { h: string; w: number }[]) => {
    cols.forEach((c, i) => {
      ws.getColumn(i + 1).width = c.w;
      const cell = ws.getCell(fila, i + 1);
      cell.value = c.h;
      cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
      cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
      cell.border = borde;
    });
    ws.getRow(fila).height = 30;
    ws.views = [{ state: "frozen", ySplit: fila }];
    ws.autoFilter = { from: { row: fila, column: 1 }, to: { row: fila, column: cols.length } };
  };
  const colorEstado: Record<string, string> = { VIGENTE: "FFD1FAE5", POR_VENCER: "FFFEF3C7", VENCIDA: "FFFEE2E2", SIN_DATOS: "FFE2E8F0", ALTA: "FFFEE2E2", MEDIA: "FFFEF3C7", BAJA: "FFE0F2FE" };

  const ws = wb.addWorksheet("Personal");
  titulo(ws, "INFORME DEL PERSONAL", "Q");
  const cols = [
    { h: "Trabajador", w: 30 }, { h: "Cargo", w: 20 }, { h: "Estado", w: 10 }, { h: "DNI", w: 11 }, { h: "Celular", w: 12 },
    { h: "N° licencia", w: 14 }, { h: "Categoría", w: 10 }, { h: "Emisión", w: 12 }, { h: "Vencimiento", w: 12 }, { h: "Estado licencia", w: 15 },
    { h: "Fotos DNI / licencia", w: 18 }, { h: "Unidad asignada", w: 24 }, { h: "Jornadas", w: 10 }, { h: "Horas jornada", w: 12 },
    { h: "Incidentes", w: 11 }, { h: "Graves", w: 9 }, { h: "Falta registrar", w: 32 },
  ];
  cabecera(ws, 4, cols);
  fichas.forEach((f, i) => {
    const u = f.usuario, l = u.licencia;
    const fotos = `${u.fotos.dniFotoFrente ? "DNI ✓" : "DNI ✗"} / ${u.fotos.licenciaFotoFrente ? "Lic. ✓" : "Lic. ✗"}`;
    const row = ws.addRow([
      u.nombre, ROL_TEXTO[u.rol] ?? u.rol, u.activo ? "Activo" : "Baja", u.dni, u.celular,
      l.numero ?? "", l.categoria ?? "", l.emision ? new Date(l.emision + "T12:00:00") : "", l.vencimiento ? new Date(l.vencimiento + "T12:00:00") : "",
      LIC_TEXTO[l.estado], fotos, f.unidades.map((v) => `${v.codigo} - ${v.nombre}`).join(", "),
      f.actividad.jornadas, f.actividad.horasJornada, f.resumenIncidentes.total, f.resumenIncidentes.alta, f.faltantes.join(", "),
    ]);
    row.eachCell({ includeEmpty: true }, (c) => { c.border = borde; c.alignment = { vertical: "middle", wrapText: true }; });
    row.getCell(8).numFmt = row.getCell(9).numFmt = "dd/mm/yyyy";
    row.getCell(10).fill = { type: "pattern", pattern: "solid", fgColor: { argb: colorEstado[l.estado] } };
    if (f.resumenIncidentes.alta) row.getCell(16).font = { bold: true, color: { argb: "FFB91C1C" } };
    if (i % 2) [1, 2, 3, 4, 5].forEach((n) => (row.getCell(n).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } }));
  });

  const wi = wb.addWorksheet("Incidentes");
  titulo(wi, "INCIDENTES DEL PERSONAL", "G");
  cabecera(wi, 4, [{ h: "Fecha", w: 12 }, { h: "Trabajador", w: 30 }, { h: "Gravedad", w: 10 }, { h: "Tipo", w: 30 }, { h: "Detalle", w: 70 }, { h: "Unidad", w: 12 }, { h: "Monto (S/)", w: 13 }]);
  const todas = fichas.flatMap((f) => f.incidentes.map((i) => ({ ...i, nombre: f.usuario.nombre }))).sort((a, b) => b.fecha.localeCompare(a.fecha));
  if (!todas.length) wi.addRow(["", "Sin incidentes en el periodo"]);
  todas.forEach((i) => {
    const row = wi.addRow([new Date(i.fecha + "T12:00:00"), i.nombre, i.gravedad, i.tipoTexto, i.detalle, i.unidad ?? "", i.monto ?? ""]);
    row.eachCell({ includeEmpty: true }, (c) => { c.border = borde; c.alignment = { vertical: "top", wrapText: true }; });
    row.getCell(1).numFmt = "dd/mm/yyyy";
    row.getCell(7).numFmt = '"S/" #,##0.00';
    row.getCell(3).fill = { type: "pattern", pattern: "solid", fgColor: { argb: colorEstado[i.gravedad] } };
  });

  return Buffer.from(await wb.xlsx.writeBuffer());
}
