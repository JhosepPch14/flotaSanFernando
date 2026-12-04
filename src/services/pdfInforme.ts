import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import path from "path";
import fs from "fs";
import { env } from "../lib/env";

/**
 * Piezas comunes de los informes (vehículos, obras): encabezado con logo, secciones, tablas con salto
 * de página, tarjetas de KPIs y pie con número de página; y hojas de Excel con el mismo formato.
 */

export const r2 = (n: number) => Math.round(n * 100) / 100;
export const limpiar = (t: unknown) =>
  String(t ?? "").replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2300}-\u{23FF}\u{FE0F}]/gu, "").replace(/[*#_`]/g, "").replace(/\s+/g, " ").trim();
export const fechaPe = (iso: string | null) => (iso ? new Date(iso.slice(0, 10) + "T12:00:00").toLocaleDateString("es-PE") : "—");
export const soles = (n: number) => `S/ ${n.toLocaleString("es-PE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const emitido = () => new Date().toLocaleString("es-PE", { timeZone: env.ZONA_HORARIA });

const ESTADO_CHIP: Record<string, [string, string, string]> = {
  VENCIDO: ["#FEE2E2", "#991B1B", "VENCIDO"], PROXIMO: ["#FEF3C7", "#92400E", "POR VENCER"], AL_DIA: ["#D1FAE5", "#065F46", "AL DÍA"],
  SIN_DATOS: ["#E2E8F0", "#334155", "SIN DATOS"], HISTORICO: ["#F1F5F9", "#64748B", "HISTÓRICO"],
  ALTA: ["#FEE2E2", "#991B1B", "ALTA"], MEDIA: ["#FEF3C7", "#92400E", "MEDIA"], BAJA: ["#E0F2FE", "#075985", "BAJA"],
  APROBADO: ["#D1FAE5", "#065F46", "APROBADO"], PENDIENTE: ["#FEF3C7", "#92400E", "PENDIENTE"], RECHAZADO: ["#FEE2E2", "#991B1B", "RECHAZADO"],
};

export interface Col { t: string; w: number; align?: "left" | "right" | "center"; chip?: boolean; bold?: boolean }

/** Documento A4 con las herramientas de maquetación. `periodo` va en cada encabezado; `pie` al pie de cada página. */
export function nuevoInformePdf(opts: { periodo: { desde: string; hasta: string }; pie: string }) {
  const doc = new PDFDocument({ margin: 36, size: "A4", bufferPages: true });
  const bufs: Buffer[] = [];
  const listo = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (c) => bufs.push(c));
    doc.on("end", () => resolve(Buffer.concat(bufs)));
    doc.on("error", reject);
  });
  const W = doc.page.width, H = doc.page.height, X = 36, ANCHO = W - 72;
  const logo = path.join(process.cwd(), "public", "assets", "logo_san_fernando.png");
  let y = 40;

  const encabezado = (titulo: string, sub?: string) => {
    doc.rect(X, 36, ANCHO, 66).fill("#0f172a");
    let tx = 50;
    if (fs.existsSync(logo)) {
      doc.roundedRect(44, 42, 104, 54, 6).fill("#FFFFFF");
      try { doc.image(logo, 48, 46, { fit: [96, 46], align: "center", valign: "center" }); } catch {}
      tx = 158;
    }
    doc.fillColor("#F8FAFC").font("Helvetica-Bold").fontSize(9.5).text("INMOBILIARIA Y CONSTRUCTORA SAN FERNANDO S.A.C.", tx, 45, { width: ANCHO - tx + 20 });
    doc.fillColor("#38BDF8").fontSize(12).text(limpiar(titulo), tx, 59, { width: ANCHO - tx + 20, height: 15, ellipsis: true });
    doc.fillColor("#94A3B8").font("Helvetica").fontSize(8)
      .text(`${sub ? limpiar(sub) + "   |   " : ""}Periodo: ${fechaPe(opts.periodo.desde)} al ${fechaPe(opts.periodo.hasta)}   |   Emitido: ${emitido()}`, tx, 79, { width: ANCHO - tx + 20 });
    y = 114;
  };
  const nuevaPagina = () => { doc.addPage(); y = 40; };
  const asegurar = (alto: number) => { if (y + alto > H - 50) nuevaPagina(); };
  const seccion = (t: string) => {
    asegurar(48);
    doc.rect(X, y, ANCHO, 18).fill("#e2e8f0");
    doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(9).text(t.toUpperCase(), X + 8, y + 5, { width: ANCHO - 16 });
    y += 24;
  };
  const chip = (clave: string, x: number, yy: number, w: number) => {
    const [bg, fg, txt] = ESTADO_CHIP[clave] ?? ["#E2E8F0", "#334155", clave];
    doc.roundedRect(x, yy, w, 13, 3).fill(bg);
    doc.fillColor(fg).font("Helvetica-Bold").fontSize(6.8).text(txt, x, yy + 3.3, { width: w, align: "center" });
  };
  const nota = (t: string, color = "#64748B") => {
    doc.font("Helvetica-Oblique").fontSize(8);
    const alto = doc.heightOfString(t, { width: ANCHO - 12 }) + 6;
    asegurar(alto);
    doc.fillColor(color).text(t, X + 6, y, { width: ANCHO - 12 });
    y += alto;
  };
  /** Tabla con salto de página, filas de alto variable y fila de total opcional */
  const tabla = (cols: Col[], filas: (string | number | null)[][], total?: (string | null)[]) => {
    const cab = () => {
      doc.font("Helvetica-Bold").fontSize(7.2).fillColor("#334155");
      let cx = X + 4;
      cols.forEach((c) => { doc.text(c.t, cx, y, { width: c.w - 6, align: c.align ?? "left" }); cx += c.w; });
      y += 12;
    };
    asegurar(30);
    cab();
    filas.forEach((f, k) => {
      doc.font("Helvetica").fontSize(7.5);
      const alto = Math.max(15, ...f.map((val, i) => (cols[i].chip ? 13 : doc.heightOfString(String(val ?? "—"), { width: cols[i].w - 6 })))) + 4;
      if (y + alto > H - 50) { nuevaPagina(); cab(); }
      if (k % 2) doc.rect(X, y - 2, ANCHO, alto).fill("#f8fafc");
      let cx = X + 4;
      f.forEach((val, i) => {
        const c = cols[i];
        if (c.chip && val) chip(String(val), cx, y - 1, Math.min(c.w - 6, 62));
        else doc.fillColor("#0f172a").font(c.bold ? "Helvetica-Bold" : "Helvetica").fontSize(7.5).text(String(val ?? "—"), cx, y, { width: c.w - 6, align: c.align ?? "left" });
        cx += c.w;
      });
      y += alto;
    });
    if (total) {
      asegurar(18);
      doc.rect(X, y - 2, ANCHO, 16).fill("#0f172a");
      let cx = X + 4;
      total.forEach((val, i) => { if (val) doc.fillColor("#FFFFFF").font("Helvetica-Bold").fontSize(7.5).text(val, cx, y + 2, { width: cols[i].w - 6, align: cols[i].align ?? "left" }); cx += cols[i].w; });
      y += 18;
    }
    y += 6;
  };
  const kpis = (items: { lbl: string; val: string; color: string; sub?: string }[]) => {
    asegurar(52);
    const w = (ANCHO - (items.length - 1) * 8) / items.length;
    items.forEach((k, i) => {
      const x = X + i * (w + 8);
      doc.roundedRect(x, y, w, 46, 5).fill("#f8fafc");
      doc.rect(x, y, 3, 46).fill(k.color);
      doc.fillColor("#64748B").font("Helvetica-Bold").fontSize(6.8).text(k.lbl.toUpperCase(), x + 9, y + 6, { width: w - 14 });
      doc.fillColor(k.color).font("Helvetica-Bold").fontSize(12).text(k.val, x + 9, y + 17, { width: w - 14 });
      if (k.sub) doc.fillColor("#64748B").font("Helvetica").fontSize(6.8).text(k.sub, x + 9, y + 33, { width: w - 14, height: 10, ellipsis: true });
    });
    y += 54;
  };
  const datos = (pares: [string, string][], porFila = 4) => {
    const w = (ANCHO - 12) / porFila;
    for (let i = 0; i < pares.length; i += porFila) {
      asegurar(30);
      pares.slice(i, i + porFila).forEach(([l, val], k) => {
        const x = X + 6 + k * w;
        doc.fillColor("#64748B").font("Helvetica").fontSize(7).text(l.toUpperCase(), x, y, { width: w - 8 });
        doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(9).text(limpiar(val) || "—", x, y + 9, { width: w - 8, height: 12, ellipsis: true });
      });
      y += 28;
    }
  };
  /** Barras horizontales simples (ej. gasto por categoría) */
  const barras = (items: { lbl: string; val: number; txt: string; color?: string }[]) => {
    const max = Math.max(...items.map((i) => i.val), 1);
    const anchoLbl = 120, anchoTxt = 110, anchoBarra = ANCHO - anchoLbl - anchoTxt - 12;
    items.forEach((it) => {
      asegurar(16);
      doc.fillColor("#0f172a").font("Helvetica").fontSize(7.5).text(limpiar(it.lbl), X + 6, y + 2, { width: anchoLbl - 8, height: 10, ellipsis: true });
      doc.roundedRect(X + anchoLbl, y + 1, anchoBarra, 10, 2).fill("#f1f5f9");
      doc.roundedRect(X + anchoLbl, y + 1, Math.max(2, (it.val / max) * anchoBarra), 10, 2).fill(it.color ?? "#2563EB");
      doc.fillColor("#334155").font("Helvetica-Bold").fontSize(7.5).text(it.txt, X + anchoLbl + anchoBarra + 6, y + 2, { width: anchoTxt, align: "right" });
      y += 15;
    });
    y += 6;
  };

  const terminar = () => {
    const rango = doc.bufferedPageRange();
    for (let i = rango.start; i < rango.start + rango.count; i++) {
      doc.switchToPage(i);
      const mb = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc.fillColor("#94A3B8").font("Helvetica").fontSize(7).text(`${opts.pie} - San Fernando S.A.C. - Página ${i + 1} de ${rango.count}`, X, H - 30, { width: ANCHO, align: "center", lineBreak: false });
      doc.page.margins.bottom = mb;
    }
    doc.end();
    return listo;
  };

  return { doc, X, ANCHO, encabezado, nuevaPagina, seccion, chip, nota, tabla, kpis, datos, barras, terminar };
}

// ─────────────────────────── EXCEL ───────────────────────────

export const FMT_SOLES = '"S/" #,##0.00';
export const FMT_FECHA = "dd/mm/yyyy";
/** ISO (AAAA-MM-DD) → fecha para Excel (al mediodía para que no cambie de día) */
export const fechaExcel = (iso: string | null) => (iso ? new Date(iso.slice(0, 10) + "T12:00:00") : "");

const COLORES_EXCEL: Record<string, string> = {
  VENCIDO: "FFFEE2E2", PROXIMO: "FFFEF3C7", AL_DIA: "FFD1FAE5", ALTA: "FFFEE2E2", MEDIA: "FFFEF3C7", BAJA: "FFE0F2FE",
  RECHAZADO: "FFFEE2E2", PENDIENTE: "FFFEF3C7", APROBADO: "FFD1FAE5",
};

export function nuevoLibroExcel(periodo: { desde: string; hasta: string }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Inmobiliaria y Constructora San Fernando S.A.C.";
  wb.created = new Date();
  const borde = { top: { style: "thin" }, left: { style: "thin" }, bottom: { style: "thin" }, right: { style: "thin" } } as ExcelJS.Borders;

  /** Hoja con título, cabecera fija con filtro y filas; `colorCol` (1-based) pinta la celda según su estado */
  const hoja = (nombre: string, titulo: string, cols: { h: string; w: number; fmt?: string }[], filas: any[][], colorCol?: number, total?: any[]) => {
    const ws = wb.addWorksheet(nombre);
    const ultima = String.fromCharCode(64 + cols.length);
    ws.mergeCells(`A1:${ultima}1`);
    ws.getCell("A1").value = "INMOBILIARIA Y CONSTRUCTORA SAN FERNANDO S.A.C.";
    ws.getCell("A1").font = { bold: true, size: 13, color: { argb: "FF0F172A" } };
    ws.mergeCells(`A2:${ultima}2`);
    ws.getCell("A2").value = `${titulo} — Periodo ${fechaPe(periodo.desde)} al ${fechaPe(periodo.hasta)} — Emitido ${emitido()}`;
    ws.getCell("A2").font = { bold: true, size: 10, color: { argb: "FF0284C7" } };
    cols.forEach((c, i) => {
      ws.getColumn(i + 1).width = c.w;
      const cell = ws.getCell(4, i + 1);
      cell.value = c.h;
      cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
      cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
      cell.border = borde;
    });
    ws.getRow(4).height = 30;
    ws.views = [{ state: "frozen", ySplit: 4 }];
    ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: cols.length } };
    if (!filas.length) ws.addRow(["Sin registros en el periodo"]);
    filas.forEach((f) => {
      const row = ws.addRow(f);
      row.eachCell({ includeEmpty: true }, (c, n) => {
        c.border = borde;
        c.alignment = { vertical: "top", wrapText: true };
        if (cols[n - 1]?.fmt) c.numFmt = cols[n - 1].fmt!;
      });
      if (colorCol && COLORES_EXCEL[f[colorCol - 1]]) row.getCell(colorCol).fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORES_EXCEL[f[colorCol - 1]] } };
    });
    if (total && filas.length) {
      const row = ws.addRow(total);
      row.eachCell({ includeEmpty: true }, (c, n) => {
        c.border = borde;
        c.font = { bold: true, color: { argb: "FFFFFFFF" } };
        c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
        if (cols[n - 1]?.fmt) c.numFmt = cols[n - 1].fmt!;
      });
    }
    return ws;
  };

  return { wb, hoja, buffer: async () => Buffer.from(await wb.xlsx.writeBuffer()) };
}
