import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import path from "path";
import fs from "fs";

export interface OpcionesReporteExport {
  tipo: "repuestos" | "combustible" | "ganancias" | "trabajadores";
  titulo: string;
  periodoNombre: string;
  desde: string;
  hasta: string;
  filas: any[];
  totales?: Record<string, any>;
}

/**
 * Limpia cualquier caracter especial o emoji no soportado por fuentes estándar
 */
function limpiarTextoPdf(texto: any): string {
  if (texto === null || texto === undefined) return "";
  return String(texto)
    .replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2300}-\u{23FF}]/gu, "")
    .replace(/[^\x20-\x7E\xA0-\xFF\u0100-\u017F\u00C0-\u00FF]/g, "")
    .trim();
}

/**
 * Helper para aplicar bordes y relleno a un rango de celdas (útil para celdas combinadas)
 */
function estilizarRangoExcel(
  ws: ExcelJS.Worksheet,
  rango: string,
  fondoArgb?: string,
  bordeArgb: string = "FFCBD5E1"
) {
  const [inicio, fin] = rango.split(":");
  const c1 = inicio.charCodeAt(0) - 64;
  const r1 = parseInt(inicio.slice(1));
  const c2 = (fin || inicio).charCodeAt(0) - 64;
  const r2 = parseInt((fin || inicio).slice(1));

  for (let r = r1; r <= r2; r++) {
    for (let c = c1; c <= c2; c++) {
      const cell = ws.getCell(r, c);
      if (fondoArgb) {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: fondoArgb } };
      }
      cell.border = {
        top: { style: "thin", color: { argb: bordeArgb } },
        left: { style: "thin", color: { argb: bordeArgb } },
        bottom: { style: "thin", color: { argb: bordeArgb } },
        right: { style: "thin", color: { argb: bordeArgb } },
      };
    }
  }
}

/**
 * Genera un archivo Excel (.xlsx) de nivel corporativo premium con:
 * - Logo oficial de Inmobiliaria y Constructora San Fernando S.A.C.
 * - Membrete ejecutivo y metadatos de emisión
 * - Tarjetas KPI resumen de alto impacto gerencial
 * - Cuadros y bordes definidos ("cuadriculado") en todas las celdas
 * - Anchos de columna holgados para legibilidad total sin textos cortados
 * - Formato contable de moneda peruana (S/ #,##0.00), combustible (#,##0.00 gal)
 * - Badges estilizados de colores suaves para estados y diagnósticos
 * - Fila de totales consolidada con doble subrayado financiero
 * - Paneles inmovilizados (Freeze Panes) y autofiltros activos
 */
export async function generarExcelReporte(opts: OpcionesReporteExport): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Inmobiliaria y Constructora San Fernando S.A.C.";
  wb.created = new Date();

  const wsName =
    opts.tipo === "repuestos"
      ? "Repuestos y Stock"
      : opts.tipo === "combustible"
      ? "Control Petróleo"
      : opts.tipo === "trabajadores"
      ? "Horas y Asistencia"
      : "Rentabilidad Flota";

  const totalCols = opts.tipo === "repuestos" ? 9 : opts.tipo === "combustible" ? 10 : 12;
  const lastColLetter = opts.tipo === "repuestos" ? "I" : opts.tipo === "combustible" ? "J" : "L";

  const ws = wb.addWorksheet(wsName, {
    views: [{ state: "frozen", ySplit: 9, showGridLines: true }],
    pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });

  // 1. Alturas de filas iniciales
  ws.getRow(1).height = 25; // Nombre empresa
  ws.getRow(2).height = 20; // Sistema / Subtítulo
  ws.getRow(3).height = 18; // Nombre de reporte y período
  ws.getRow(4).height = 18; // Rango de fechas y fecha de emisión
  ws.getRow(5).height = 10; // Separador
  ws.getRow(6).height = 16; // Títulos tarjetas KPI
  ws.getRow(7).height = 24; // Valores tarjetas KPI
  ws.getRow(8).height = 10; // Separador
  ws.getRow(9).height = 28; // Cabecera de la tabla

  // 2. Caja del Logo Oficial (A1:B4)
  ws.mergeCells("A1:B4");
  for (let r = 1; r <= 4; r++) {
    for (let c = 1; c <= 2; c++) {
      const cell = ws.getCell(r, c);
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFFFF" } };
    }
  }

  const logoPath = path.join(process.cwd(), "public", "assets", "logo_san_fernando.png");
  if (fs.existsSync(logoPath)) {
    try {
      const logoId = wb.addImage({
        filename: logoPath,
        extension: "png",
      });
      ws.addImage(logoId, {
        tl: { col: 0.15, row: 0.2 },
        ext: { width: 145, height: 62 },
        editAs: "oneCell",
      });
    } catch (e) {
      console.warn("No se pudo agregar logo a Excel:", e);
    }
  }

  // 3. Membrete Institucional (C1:XX1 a C4:XX4)
  ws.mergeCells(`C1:${lastColLetter}1`);
  const c1 = ws.getCell("C1");
  c1.value = "INMOBILIARIA Y CONSTRUCTORA SAN FERNANDO S.A.C.";
  c1.font = { name: "Arial", size: 13.5, bold: true, color: { argb: "FF0F172A" } };
  c1.alignment = { vertical: "middle" };

  ws.mergeCells(`C2:${lastColLetter}2`);
  const c2 = ws.getCell("C2");
  c2.value = "SISTEMA DE GESTIÓN OPERATIVA DE FLOTA & MAQUINARIA PESADA";
  c2.font = { name: "Arial", size: 10, bold: true, color: { argb: "FF0284C7" } };
  c2.alignment = { vertical: "middle" };

  ws.mergeCells(`C3:${lastColLetter}3`);
  const c3 = ws.getCell("C3");
  c3.value = `${opts.titulo.toUpperCase()} | PERÍODO: ${opts.periodoNombre.toUpperCase()}`;
  c3.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FF334155" } };
  c3.alignment = { vertical: "middle" };

  ws.mergeCells(`C4:${lastColLetter}4`);
  const c4 = ws.getCell("C4");
  c4.value = `Rango: ${opts.desde} al ${opts.hasta}   |   Fecha de Emisión: ${new Date().toLocaleString("es-PE")}   |   DOCUMENTO OFICIAL AUDITADO`;
  c4.font = { name: "Arial", size: 8.5, italic: true, color: { argb: "FF64748B" } };
  c4.alignment = { vertical: "middle" };

  // Línea decorativa inferior del membrete en fila 4
  for (let c = 1; c <= totalCols; c++) {
    const cell = ws.getCell(4, c);
    const existingBorder = cell.border || {};
    cell.border = { ...existingBorder, bottom: { style: "medium", color: { argb: "FF0284C7" } } };
  }

  // Helper para crear tarjetas KPI
  function crearKpiCard(
    rTitulo: string,
    rValor: string,
    titulo: string,
    valor: string | number,
    numFmt: string | null,
    bgHex: string,
    borderHex: string,
    textHex: string
  ) {
    ws.mergeCells(rTitulo);
    ws.mergeCells(rValor);

    const [tCell] = rTitulo.split(":");
    const [vCell] = rValor.split(":");

    const ct = ws.getCell(tCell);
    ct.value = titulo.toUpperCase();
    ct.font = { name: "Arial", size: 8, bold: true, color: { argb: "FF475569" } };
    ct.alignment = { horizontal: "center", vertical: "middle" };

    const cv = ws.getCell(vCell);
    cv.value = valor;
    if (numFmt && typeof valor === "number") cv.numFmt = numFmt;
    cv.font = { name: "Arial", size: 12, bold: true, color: { argb: textHex } };
    cv.alignment = { horizontal: "center", vertical: "middle" };

    estilizarRangoExcel(ws, rTitulo, bgHex, borderHex);
    estilizarRangoExcel(ws, rValor, bgHex, borderHex);
  }

  // Estilos de cabecera de tabla
  const headerRowIdx = 9;
  const headerRow = ws.getRow(headerRowIdx);
  const headerStyle = {
    fill: { type: "pattern" as const, pattern: "solid" as const, fgColor: { argb: "FF0F172A" } },
    font: { name: "Arial", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } },
    alignment: { vertical: "middle" as const, horizontal: "center" as const, wrapText: true },
    border: {
      top: { style: "thin" as const, color: { argb: "FF334155" } },
      left: { style: "thin" as const, color: { argb: "FF334155" } },
      bottom: { style: "medium" as const, color: { argb: "FF0284C7" } },
      right: { style: "thin" as const, color: { argb: "FF334155" } },
    },
  };

  const cellBorder = {
    top: { style: "thin" as const, color: { argb: "FFCBD5E1" } },
    left: { style: "thin" as const, color: { argb: "FFCBD5E1" } },
    bottom: { style: "thin" as const, color: { argb: "FFCBD5E1" } },
    right: { style: "thin" as const, color: { argb: "FFCBD5E1" } },
  };

  // 4. Lógica por tipo de reporte
  if (opts.tipo === "repuestos") {
    let totalCosto = 0;
    let enStockCount = 0;
    opts.filas.forEach((r) => {
      const isStock = r.estadoRepuesto === "EN_STOCK" || !r.vehiculoId;
      if (isStock) enStockCount++;
      totalCosto += Number(r.monto || 0);
    });
    const colocadosCount = opts.filas.length - enStockCount;

    // Tarjetas KPI
    crearKpiCard("A6:B6", "A7:B7", "Inversión Total", totalCosto, '"S/ " #,##0.00', "FFFEF2F2", "FFFECACA", "FF991B1B");
    crearKpiCard("C6:D6", "C7:D7", "Piezas en Stock", `${enStockCount} Unidades`, null, "FFFEF3C7", "FFFDE68A", "FFB45309");
    crearKpiCard("E6:F6", "E7:F7", "Piezas Instaladas", `${colocadosCount} Unidades`, null, "FFD1FAE5", "FFA7F3D0", "FF065F46");
    crearKpiCard("G6:I6", "G7:I7", "Total Comprobantes", `${opts.filas.length} Auditados`, null, "FFF0F9FF", "FFBAE6FD", "FF0284C7");

    const headers = [
      "#",
      "Fecha de Compra",
      "Repuesto / Pieza",
      "Estado Asignación",
      "Unidad Asignada",
      "Proveedor / Tienda",
      "Nº Comprobante",
      "Costo Total (S/.)",
      "Registrado Por",
    ];

    ws.columns = [
      { key: "num", width: 6 },
      { key: "fecha", width: 16 },
      { key: "pieza", width: 36 },
      { key: "estado", width: 22 },
      { key: "unidad", width: 30 },
      { key: "proveedor", width: 28 },
      { key: "doc", width: 20 },
      { key: "costo", width: 22 },
      { key: "usuario", width: 24 },
    ];

    headers.forEach((h, i) => {
      const cell = headerRow.getCell(i + 1);
      cell.value = h;
      cell.style = headerStyle;
    });

    opts.filas.forEach((r, idx) => {
      const rowIdx = headerRowIdx + 1 + idx;
      const row = ws.getRow(rowIdx);
      row.height = 23;

      const isEven = idx % 2 === 0;
      const bgRow = isEven ? "FFFFFFFF" : "FFF8FAFC";
      const isStock = r.estadoRepuesto === "EN_STOCK" || !r.vehiculoId;

      row.getCell(1).value = idx + 1;
      row.getCell(1).alignment = { horizontal: "center", vertical: "middle" };

      row.getCell(2).value = new Date(r.fecha).toLocaleDateString("es-PE");
      row.getCell(2).alignment = { horizontal: "center", vertical: "middle" };

      row.getCell(3).value = r.repuestoDetalle || r.descripcion || "Repuesto";
      row.getCell(3).alignment = { horizontal: "left", vertical: "middle" };

      const estadoCell = row.getCell(4);
      estadoCell.value = isStock ? "EN STOCK" : "COLOCADO";
      estadoCell.alignment = { horizontal: "center", vertical: "middle" };
      estadoCell.font = { name: "Arial", size: 9, bold: true, color: { argb: isStock ? "FF92400E" : "FF065F46" } };
      estadoCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: isStock ? "FFFEF3C7" : "FFD1FAE5" } };

      row.getCell(5).value = isStock ? "EN ALMACÉN" : r.vehiculo ? `${r.vehiculo.codigo} - ${r.vehiculo.nombre}` : "—";
      row.getCell(5).alignment = { horizontal: "left", vertical: "middle" };

      row.getCell(6).value = r.proveedor || "—";
      row.getCell(6).alignment = { horizontal: "left", vertical: "middle" };

      row.getCell(7).value = r.numeroDocumento || "—";
      row.getCell(7).alignment = { horizontal: "center", vertical: "middle" };

      const costoCell = row.getCell(8);
      costoCell.value = Number(r.monto || 0);
      costoCell.numFmt = '"S/ " #,##0.00';
      costoCell.alignment = { horizontal: "right", vertical: "middle" };
      costoCell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FF0F172A" } };

      row.getCell(9).value = r.registradoPor ? r.registradoPor.nombre : "—";
      row.getCell(9).alignment = { horizontal: "left", vertical: "middle" };

      for (let c = 1; c <= 9; c++) {
        const cell = row.getCell(c);
        cell.border = cellBorder;
        if (c !== 4) {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: bgRow } };
        }
      }
    });

    // Fila de Totales
    const totalRowIdx = headerRowIdx + 1 + opts.filas.length;
    const totalRow = ws.getRow(totalRowIdx);
    totalRow.height = 28;

    totalRow.getCell(1).value = "TOTALES";
    totalRow.getCell(1).alignment = { horizontal: "center", vertical: "middle" };
    totalRow.getCell(3).value = `Total Piezas: ${opts.filas.length} (${enStockCount} en Stock, ${colocadosCount} Colocados)`;
    totalRow.getCell(3).alignment = { horizontal: "left", vertical: "middle" };
    totalRow.getCell(7).value = "TOTAL INVERTIDO:";
    totalRow.getCell(7).alignment = { horizontal: "right", vertical: "middle" };

    const tCostCell = totalRow.getCell(8);
    tCostCell.value = totalCosto;
    tCostCell.numFmt = '"S/ " #,##0.00';
    tCostCell.alignment = { horizontal: "right", vertical: "middle" };
    tCostCell.font = { name: "Arial", size: 10.5, bold: true, color: { argb: "FF34D399" } };

    for (let c = 1; c <= 9; c++) {
      const cell = totalRow.getCell(c);
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
      cell.border = {
        top: { style: "thin", color: { argb: "FF0284C7" } },
        left: { style: "thin", color: { argb: "FF334155" } },
        bottom: { style: "double", color: { argb: "FFFFFFFF" } },
        right: { style: "thin", color: { argb: "FF334155" } },
      };
      if (c !== 8) {
        cell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } };
      }
    }

    ws.autoFilter = "A9:I9";

  } else if (opts.tipo === "combustible") {
    let totalMonto = 0;
    let totalGalones = 0;
    let conAlerta = 0;

    opts.filas.forEach((g) => {
      totalMonto += Number(g.monto || 0);
      totalGalones += Number(g.galones || 0);
      if (g.alertaCombustible) conAlerta++;
    });

    const precioPromedio = totalGalones > 0 ? totalMonto / totalGalones : 0;
    const sinAlerta = opts.filas.length - conAlerta;

    // Tarjetas KPI
    crearKpiCard("A6:C6", "A7:C7", "Gasto Total Combustible", totalMonto, '"S/ " #,##0.00', "FFFEF2F2", "FFFECACA", "FF991B1B");
    crearKpiCard("D6:E6", "D7:E7", "Volumen Abastecido", `${totalGalones.toFixed(2)} gal`, null, "FFFFFBEB", "FFFDE68A", "FFB45309");
    crearKpiCard("F6:G6", "F7:G7", "Precio Promedio / Galón", precioPromedio, '"S/ " #,##0.00', "FFF0F9FF", "FFBAE6FD", "FF0284C7");
    crearKpiCard("H6:J6", "H7:J7", "Control de Consumo", `${sinAlerta} Normales | ${conAlerta} Por revisar`, null, "FFECFDF5", "FFA7F3D0", "FF065F46");

    const headers = [
      "#",
      "Fecha Carga",
      "Código / Placa",
      "Nombre / Modelo Vehículo",
      "Estación / Grifo de Abastecimiento",
      "Nº Boleta / Factura",
      "Galones Cargados",
      "Precio por Galón",
      "Monto Total (S/.)",
      "Control de Consumo",
    ];

    ws.columns = [
      { key: "num", width: 6 },
      { key: "fecha", width: 16 },
      { key: "codigo", width: 16 },
      { key: "nombre", width: 30 },
      { key: "grifo", width: 34 },
      { key: "doc", width: 22 },
      { key: "galones", width: 18 },
      { key: "precio", width: 20 },
      { key: "monto", width: 22 },
      { key: "auditoria", width: 24 },
    ];

    headers.forEach((h, i) => {
      const cell = headerRow.getCell(i + 1);
      cell.value = h;
      cell.style = headerStyle;
    });

    opts.filas.forEach((g, idx) => {
      const rowIdx = headerRowIdx + 1 + idx;
      const row = ws.getRow(rowIdx);
      row.height = 23;

      const isEven = idx % 2 === 0;
      const bgRow = isEven ? "FFFFFFFF" : "FFF8FAFC";

      row.getCell(1).value = idx + 1;
      row.getCell(1).alignment = { horizontal: "center", vertical: "middle" };

      row.getCell(2).value = new Date(g.fecha).toLocaleDateString("es-PE");
      row.getCell(2).alignment = { horizontal: "center", vertical: "middle" };

      const codCell = row.getCell(3);
      codCell.value = g.vehiculo ? g.vehiculo.codigo : `ID ${g.vehiculoId}`;
      codCell.alignment = { horizontal: "center", vertical: "middle" };
      codCell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FF0F172A" } };

      row.getCell(4).value = g.vehiculo?.nombre || "—";
      row.getCell(4).alignment = { horizontal: "left", vertical: "middle" };

      row.getCell(5).value = g.proveedor || "Grifo no especificado";
      row.getCell(5).alignment = { horizontal: "left", vertical: "middle" };

      row.getCell(6).value = g.numeroDocumento || "—";
      row.getCell(6).alignment = { horizontal: "center", vertical: "middle" };

      const galCell = row.getCell(7);
      galCell.value = Number(g.galones || 0);
      galCell.numFmt = '#,##0.00 "gal"';
      galCell.alignment = { horizontal: "right", vertical: "middle" };

      const preCell = row.getCell(8);
      preCell.value = Number(g.precioGalon || 0);
      preCell.numFmt = '"S/ " #,##0.00';
      preCell.alignment = { horizontal: "right", vertical: "middle" };

      const monCell = row.getCell(9);
      monCell.value = Number(g.monto || 0);
      monCell.numFmt = '"S/ " #,##0.00';
      monCell.alignment = { horizontal: "right", vertical: "middle" };
      monCell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FF0F172A" } };

      const audCell = row.getCell(10);
      audCell.alignment = { horizontal: "center", vertical: "middle" };
      if (g.alertaCombustible) {
        audCell.value = "POR REVISAR";
        audCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } };
        audCell.font = { name: "Arial", size: 9, bold: true, color: { argb: "FF991B1B" } };
      } else {
        audCell.value = "NORMAL";
        audCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFD1FAE5" } };
        audCell.font = { name: "Arial", size: 9, bold: true, color: { argb: "FF065F46" } };
      }

      for (let c = 1; c <= 10; c++) {
        const cell = row.getCell(c);
        cell.border = cellBorder;
        if (c !== 10) {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: bgRow } };
        }
      }
    });

    // Fila de Totales
    const totalRowIdx = headerRowIdx + 1 + opts.filas.length;
    const totalRow = ws.getRow(totalRowIdx);
    totalRow.height = 28;

    totalRow.getCell(1).value = "TOTALES";
    totalRow.getCell(1).alignment = { horizontal: "center", vertical: "middle" };
    totalRow.getCell(5).value = "TOTALES CONSOLIDADOS:";
    totalRow.getCell(5).alignment = { horizontal: "right", vertical: "middle" };

    const tGalCell = totalRow.getCell(7);
    tGalCell.value = totalGalones;
    tGalCell.numFmt = '#,##0.00 "gal"';
    tGalCell.alignment = { horizontal: "right", vertical: "middle" };
    tGalCell.font = { name: "Arial", size: 10, bold: true, color: { argb: "FFFFFFFF" } };

    const tMonCell = totalRow.getCell(9);
    tMonCell.value = totalMonto;
    tMonCell.numFmt = '"S/ " #,##0.00';
    tMonCell.alignment = { horizontal: "right", vertical: "middle" };
    tMonCell.font = { name: "Arial", size: 10.5, bold: true, color: { argb: "FF34D399" } };

    for (let c = 1; c <= 10; c++) {
      const cell = totalRow.getCell(c);
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
      cell.border = {
        top: { style: "thin", color: { argb: "FF0284C7" } },
        left: { style: "thin", color: { argb: "FF334155" } },
        bottom: { style: "double", color: { argb: "FFFFFFFF" } },
        right: { style: "thin", color: { argb: "FF334155" } },
      };
      if (c !== 9) {
        cell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } };
      }
    }

    ws.autoFilter = "A9:J9";

  } else if (opts.tipo === "trabajadores") {
    // REPORTE DE HORAS TRABAJADAS, ASISTENCIA Y KILOMETRAJE POR TRABAJADOR
    let totalHoras = 0;
    let totalKm = 0;
    let totalDiasTrab = 0;
    let totalDiasSinRep = 0;
    let alDiaCount = 0;
    let conFaltasCount = 0;

    opts.filas.forEach((f) => {
      totalHoras += Number(f.horasTrabajadas || 0);
      totalKm += Number(f.kmRecorridos || 0);
      totalDiasTrab += Number(f.diasTrabajados || 0);
      totalDiasSinRep += Number(f.diasSinReportar || 0);
      if (f.diasInactivo <= 1) alDiaCount++;
      else conFaltasCount++;
    });

    // 4 Tarjetas KPI
    crearKpiCard("A6:C6", "A7:C7", "Total Horas Trabajadas", `${totalHoras.toFixed(1)} hrs`, null, "FFECFDF5", "FFA7F3D0", "FF065F46");
    crearKpiCard("D6:F6", "D7:F7", "Kilómetros Recorridos", `${totalKm.toLocaleString()} KM`, null, "FFF0F9FF", "FFBAE6FD", "FF0284C7");
    crearKpiCard("G6:I6", "G7:I7", "Días Laborados Totales", `${totalDiasTrab} Jornadas`, null, "FFFFFBEB", "FFFDE68A", "FFB45309");
    crearKpiCard("J6:L6", "J7:L7", "Estado Asistencia Personal", `${alDiaCount} Al Día | ${conFaltasCount} Con Faltas`, null, "FFFDF2F8", "FFFBCFE8", "FF9D174D");

    const headers = [
      "#",
      "Trabajador / Operador",
      "Rol / Cargo",
      "Celular",
      "Unidad Asignada",
      "Modelo de Unidad",
      "Días Trabajados",
      "Días Sin Reportar",
      "Horas Trabajadas",
      "KM Recorridos",
      "Último Registro",
      "Diagnóstico Asistencia",
    ];

    ws.columns = [
      { key: "num", width: 6 },
      { key: "nombre", width: 28 },
      { key: "rol", width: 16 },
      { key: "celular", width: 16 },
      { key: "codigo", width: 18 },
      { key: "vehiculo", width: 26 },
      { key: "diasTrab", width: 18 },
      { key: "diasSin", width: 18 },
      { key: "horas", width: 20 },
      { key: "km", width: 20 },
      { key: "ultimo", width: 18 },
      { key: "diagnostico", width: 24 },
    ];

    headers.forEach((h, i) => {
      const cell = headerRow.getCell(i + 1);
      cell.value = h;
      cell.style = headerStyle;
    });

    opts.filas.forEach((f, idx) => {
      const rowIdx = headerRowIdx + 1 + idx;
      const row = ws.getRow(rowIdx);
      row.height = 23;

      const isEven = idx % 2 === 0;
      const bgRow = isEven ? "FFFFFFFF" : "FFF8FAFC";

      row.getCell(1).value = idx + 1;
      row.getCell(1).alignment = { horizontal: "center", vertical: "middle" };

      const nomCell = row.getCell(2);
      nomCell.value = f.nombre;
      nomCell.alignment = { horizontal: "left", vertical: "middle" };
      nomCell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FF0F172A" } };

      row.getCell(3).value = f.rol === "CONDUCTOR" ? "OPERADOR" : f.rol;
      row.getCell(3).alignment = { horizontal: "center", vertical: "middle" };

      row.getCell(4).value = f.celular || "—";
      row.getCell(4).alignment = { horizontal: "center", vertical: "middle" };

      const codCell = row.getCell(5);
      codCell.value = f.unidadCodigo || "SIN UNIDAD";
      codCell.alignment = { horizontal: "center", vertical: "middle" };
      codCell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FF0284C7" } };

      row.getCell(6).value = f.unidadNombre || "—";
      row.getCell(6).alignment = { horizontal: "left", vertical: "middle" };

      const dTrabCell = row.getCell(7);
      dTrabCell.value = `${f.diasTrabajados} días`;
      dTrabCell.alignment = { horizontal: "center", vertical: "middle" };
      dTrabCell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FF059669" } };

      const dSinCell = row.getCell(8);
      dSinCell.value = f.diasSinReportar > 0 ? `${f.diasSinReportar} días` : "0 días";
      dSinCell.alignment = { horizontal: "center", vertical: "middle" };
      dSinCell.font = { name: "Arial", size: 9.5, bold: f.diasSinReportar > 0, color: { argb: f.diasSinReportar > 0 ? "FFDC2626" : "FF64748B" } };

      const horasCell = row.getCell(9);
      horasCell.value = `${Number(f.horasTrabajadas).toFixed(1)} hrs`;
      horasCell.alignment = { horizontal: "right", vertical: "middle" };
      horasCell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FF0F172A" } };

      const kmCell = row.getCell(10);
      kmCell.value = f.kmRecorridos > 0 ? `${f.kmRecorridos.toLocaleString()} km` : "—";
      kmCell.alignment = { horizontal: "right", vertical: "middle" };
      kmCell.font = { name: "Arial", size: 9.5, color: { argb: "FF334155" } };

      row.getCell(11).value = f.ultimoReporte ? new Date(f.ultimoReporte).toLocaleDateString("es-PE") : "Sin registro";
      row.getCell(11).alignment = { horizontal: "center", vertical: "middle" };

      const diagCell = row.getCell(12);
      diagCell.alignment = { horizontal: "center", vertical: "middle" };
      if (f.diasInactivo === 0) {
        diagCell.value = "AL DÍA (HOY)";
        diagCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFD1FAE5" } };
        diagCell.font = { name: "Arial", size: 9, bold: true, color: { argb: "FF065F46" } };
      } else if (f.diasInactivo === 1) {
        diagCell.value = "REPORTÓ AYER";
        diagCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE0F2FE" } };
        diagCell.font = { name: "Arial", size: 9, bold: true, color: { argb: "FF0369A1" } };
      } else if (f.diasInactivo <= 3) {
        diagCell.value = `${f.diasInactivo} DÍAS SIN REPORTAR`;
        diagCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF3C7" } };
        diagCell.font = { name: "Arial", size: 9, bold: true, color: { argb: "FF92400E" } };
      } else {
        diagCell.value = f.diasInactivo >= 999 ? "SIN REGISTROS" : `${f.diasInactivo} DÍAS INACTIVO`;
        diagCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } };
        diagCell.font = { name: "Arial", size: 9, bold: true, color: { argb: "FF991B1B" } };
      }

      for (let c = 1; c <= 12; c++) {
        const cell = row.getCell(c);
        cell.border = cellBorder;
        if (c !== 12) {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: bgRow } };
        }
      }
    });

    // Fila de Totales
    const totalRowIdx = headerRowIdx + 1 + opts.filas.length;
    const totalRow = ws.getRow(totalRowIdx);
    totalRow.height = 28;

    totalRow.getCell(1).value = "TOTALES";
    totalRow.getCell(1).alignment = { horizontal: "center", vertical: "middle" };
    totalRow.getCell(5).value = "CONSOLIDADO DE PERSONAL:";
    totalRow.getCell(5).alignment = { horizontal: "right", vertical: "middle" };

    const tDTrabCell = totalRow.getCell(7);
    tDTrabCell.value = `${totalDiasTrab} días`;
    tDTrabCell.alignment = { horizontal: "center", vertical: "middle" };
    tDTrabCell.font = { name: "Arial", size: 10, bold: true, color: { argb: "FF34D399" } };

    const tDSinCell = totalRow.getCell(8);
    tDSinCell.value = `${totalDiasSinRep} días`;
    tDSinCell.alignment = { horizontal: "center", vertical: "middle" };
    tDSinCell.font = { name: "Arial", size: 10, bold: true, color: { argb: "FFF87171" } };

    const tHorasCell = totalRow.getCell(9);
    tHorasCell.value = `${totalHoras.toFixed(1)} hrs`;
    tHorasCell.alignment = { horizontal: "right", vertical: "middle" };
    tHorasCell.font = { name: "Arial", size: 10.5, bold: true, color: { argb: "FF34D399" } };

    const tKmCell = totalRow.getCell(10);
    tKmCell.value = `${totalKm.toLocaleString()} km`;
    tKmCell.alignment = { horizontal: "right", vertical: "middle" };
    tKmCell.font = { name: "Arial", size: 10, bold: true, color: { argb: "FFFFFFFF" } };

    const tDiagCell = totalRow.getCell(12);
    tDiagCell.value = alDiaCount >= conFaltasCount ? "OPERATIVO" : "ALERTA ASISTENCIA";
    tDiagCell.alignment = { horizontal: "center", vertical: "middle" };
    tDiagCell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FF34D399" } };

    for (let c = 1; c <= 12; c++) {
      const cell = totalRow.getCell(c);
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
      cell.border = {
        top: { style: "thin", color: { argb: "FF0284C7" } },
        left: { style: "thin", color: { argb: "FF334155" } },
        bottom: { style: "double", color: { argb: "FFFFFFFF" } },
        right: { style: "thin", color: { argb: "FF334155" } },
      };
      if (c !== 7 && c !== 8 && c !== 9 && c !== 10 && c !== 12) {
        cell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } };
      }
    }

    ws.autoFilter = "A9:L9";

  } else {
    // GANANCIAS Y RENTABILIDAD POR VEHICULO
    let totalIngreso = 0;
    let totalCombustible = 0;
    let totalRepuestos = 0;
    let totalGasto = 0;
    let rentablesCount = 0;
    let supervisionCount = 0;
    let perdidasCount = 0;

    opts.filas.forEach((f) => {
      totalIngreso += Number(f.ingreso || 0);
      totalCombustible += Number(f.gastoCombustible || 0);
      totalRepuestos += Number(f.gastoRepuestos || 0);
      totalGasto += Number(f.gastoTotal || 0);

      if (f.proposito === "ADMINISTRACION_OBRA") {
        supervisionCount++;
      } else if (f.utilidad >= 0) {
        rentablesCount++;
      } else {
        perdidasCount++;
      }
    });

    const totalUtilidad = totalIngreso - totalGasto;

    // Tarjetas KPI de Alto Impacto Gerencial
    crearKpiCard("A6:C6", "A7:C7", "Ingresos Totales Flota", totalIngreso, '"S/ " #,##0.00', "FFECFDF5", "FFA7F3D0", "FF065F46");
    crearKpiCard("D6:F6", "D7:F7", "Costo Operativo Total", totalGasto, '"S/ " #,##0.00', "FFFEF2F2", "FFFECACA", "FF991B1B");
    crearKpiCard("G6:I6", "G7:I7", "Utilidad Neta Total", totalUtilidad, '"S/ " #,##0.00', totalUtilidad >= 0 ? "FFF0FDF4" : "FFFEF2F2", totalUtilidad >= 0 ? "FF86EFAC" : "FFFECACA", totalUtilidad >= 0 ? "FF047857" : "FF991B1B");
    crearKpiCard("J6:L6", "J7:L7", "Diagnóstico General", `${rentablesCount} Rentables | ${supervisionCount} Supervisión`, null, "FFF0F9FF", "FFBAE6FD", "FF0284C7");

    const headers = [
      "#",
      "Código / Placa",
      "Nombre / Modelo de Unidad",
      "Tipo Unidad",
      "Propósito Operativo",
      "Horas / KM Trabajados",
      "Ingresos Totales (S/.)",
      "Gasto Petróleo (S/.)",
      "Gasto Repuestos (S/.)",
      "Gasto Total Operativo (S/.)",
      "Utilidad Neta (S/.)",
      "Diagnóstico Rentabilidad",
    ];

    ws.columns = [
      { key: "num", width: 6 },
      { key: "codigo", width: 16 },
      { key: "nombre", width: 32 },
      { key: "tipo", width: 16 },
      { key: "proposito", width: 22 },
      { key: "trabajado", width: 22 },
      { key: "ingreso", width: 22 },
      { key: "combustible", width: 22 },
      { key: "repuestos", width: 22 },
      { key: "total", width: 24 },
      { key: "utilidad", width: 24 },
      { key: "diagnostico", width: 24 },
    ];

    headers.forEach((h, i) => {
      const cell = headerRow.getCell(i + 1);
      cell.value = h;
      cell.style = headerStyle;
    });

    opts.filas.forEach((f, idx) => {
      const rowIdx = headerRowIdx + 1 + idx;
      const row = ws.getRow(rowIdx);
      row.height = 23;

      const isEven = idx % 2 === 0;
      const bgRow = isEven ? "FFFFFFFF" : "FFF8FAFC";

      row.getCell(1).value = idx + 1;
      row.getCell(1).alignment = { horizontal: "center", vertical: "middle" };

      const codCell = row.getCell(2);
      codCell.value = f.codigo;
      codCell.alignment = { horizontal: "center", vertical: "middle" };
      codCell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FF0F172A" } };

      row.getCell(3).value = f.nombre;
      row.getCell(3).alignment = { horizontal: "left", vertical: "middle" };

      row.getCell(4).value = f.tipo;
      row.getCell(4).alignment = { horizontal: "center", vertical: "middle" };

      row.getCell(5).value = f.proposito === "ADMINISTRACION_OBRA" ? "Supervisión Obra" : "Alquiler Maquinaria";
      row.getCell(5).alignment = { horizontal: "left", vertical: "middle" };

      row.getCell(6).value = `${f.trabajado} ${f.medicion}`;
      row.getCell(6).alignment = { horizontal: "right", vertical: "middle" };

      const ingCell = row.getCell(7);
      ingCell.value = Number(f.ingreso || 0);
      ingCell.numFmt = '"S/ " #,##0.00';
      ingCell.alignment = { horizontal: "right", vertical: "middle" };
      ingCell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FF059669" } };

      const combCell = row.getCell(8);
      combCell.value = Number(f.gastoCombustible || 0);
      combCell.numFmt = '"S/ " #,##0.00';
      combCell.alignment = { horizontal: "right", vertical: "middle" };

      const repCell = row.getCell(9);
      repCell.value = Number(f.gastoRepuestos || 0);
      repCell.numFmt = '"S/ " #,##0.00';
      repCell.alignment = { horizontal: "right", vertical: "middle" };

      const gasCell = row.getCell(10);
      gasCell.value = Number(f.gastoTotal || 0);
      gasCell.numFmt = '"S/ " #,##0.00';
      gasCell.alignment = { horizontal: "right", vertical: "middle" };
      gasCell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FFDC2626" } };

      const utilCell = row.getCell(11);
      utilCell.value = Number(f.utilidad || 0);
      utilCell.numFmt = '"S/ " #,##0.00';
      utilCell.alignment = { horizontal: "right", vertical: "middle" };
      utilCell.font = {
        name: "Arial",
        size: 9.5,
        bold: true,
        color: { argb: f.utilidad >= 0 ? "FF059669" : "FFDC2626" },
      };

      const diagCell = row.getCell(12);
      diagCell.alignment = { horizontal: "center", vertical: "middle" };
      if (f.proposito === "ADMINISTRACION_OBRA") {
        diagCell.value = "SUPERVISIÓN";
        diagCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE0F2FE" } };
        diagCell.font = { name: "Arial", size: 9, bold: true, color: { argb: "FF0369A1" } };
      } else if (f.utilidad >= 0) {
        diagCell.value = "RENTABLE";
        diagCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFD1FAE5" } };
        diagCell.font = { name: "Arial", size: 9, bold: true, color: { argb: "FF065F46" } };
      } else {
        diagCell.value = "EN PÉRDIDA";
        diagCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } };
        diagCell.font = { name: "Arial", size: 9, bold: true, color: { argb: "FF991B1B" } };
      }

      for (let c = 1; c <= 12; c++) {
        const cell = row.getCell(c);
        cell.border = cellBorder;
        if (c !== 12) {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: bgRow } };
        }
      }
    });

    // Fila de Totales
    const totalRowIdx = headerRowIdx + 1 + opts.filas.length;
    const totalRow = ws.getRow(totalRowIdx);
    totalRow.height = 28;

    totalRow.getCell(1).value = "TOTALES";
    totalRow.getCell(1).alignment = { horizontal: "center", vertical: "middle" };
    totalRow.getCell(5).value = "CONSOLIDADO DE FLOTA:";
    totalRow.getCell(5).alignment = { horizontal: "right", vertical: "middle" };

    const tIngCell = totalRow.getCell(7);
    tIngCell.value = totalIngreso;
    tIngCell.numFmt = '"S/ " #,##0.00';
    tIngCell.alignment = { horizontal: "right", vertical: "middle" };
    tIngCell.font = { name: "Arial", size: 10, bold: true, color: { argb: "FF34D399" } };

    const tCombCell = totalRow.getCell(8);
    tCombCell.value = totalCombustible;
    tCombCell.numFmt = '"S/ " #,##0.00';
    tCombCell.alignment = { horizontal: "right", vertical: "middle" };
    tCombCell.font = { name: "Arial", size: 10, bold: true, color: { argb: "FFFFFFFF" } };

    const tRepCell = totalRow.getCell(9);
    tRepCell.value = totalRepuestos;
    tRepCell.numFmt = '"S/ " #,##0.00';
    tRepCell.alignment = { horizontal: "right", vertical: "middle" };
    tRepCell.font = { name: "Arial", size: 10, bold: true, color: { argb: "FFFFFFFF" } };

    const tGasCell = totalRow.getCell(10);
    tGasCell.value = totalGasto;
    tGasCell.numFmt = '"S/ " #,##0.00';
    tGasCell.alignment = { horizontal: "right", vertical: "middle" };
    tGasCell.font = { name: "Arial", size: 10, bold: true, color: { argb: "FFF87171" } };

    const tUtilCell = totalRow.getCell(11);
    tUtilCell.value = totalUtilidad;
    tUtilCell.numFmt = '"S/ " #,##0.00';
    tUtilCell.alignment = { horizontal: "right", vertical: "middle" };
    tUtilCell.font = {
      name: "Arial",
      size: 10.5,
      bold: true,
      color: { argb: totalUtilidad >= 0 ? "FF34D399" : "FFF87171" },
    };

    const tDiagCell = totalRow.getCell(12);
    tDiagCell.value = totalUtilidad >= 0 ? "RENTABLE" : "EN PÉRDIDA";
    tDiagCell.alignment = { horizontal: "center", vertical: "middle" };
    tDiagCell.font = {
      name: "Arial",
      size: 9.5,
      bold: true,
      color: { argb: totalUtilidad >= 0 ? "FF34D399" : "FFF87171" },
    };

    for (let c = 1; c <= 12; c++) {
      const cell = totalRow.getCell(c);
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
      cell.border = {
        top: { style: "thin", color: { argb: "FF0284C7" } },
        left: { style: "thin", color: { argb: "FF334155" } },
        bottom: { style: "double", color: { argb: "FFFFFFFF" } },
        right: { style: "thin", color: { argb: "FF334155" } },
      };
      if (c !== 7 && c !== 8 && c !== 9 && c !== 10 && c !== 11 && c !== 12) {
        cell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } };
      }
    }

    ws.autoFilter = "A9:L9";
  }

  const uint8 = await wb.xlsx.writeBuffer();
  return Buffer.from(uint8);
}

/**
 * Genera un archivo PDF ejecutivo corporativo con el Logo oficial de San Fernando SAC,
 * encabezado estilizado, badges vectoriales (sin emojis ni caracteres corruptos) y filas cebra.
 */
export function generarPdfReporte(opts: OpcionesReporteExport): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ margin: 36, size: "A4", layout: "landscape" });
      const buffers: Buffer[] = [];

      doc.on("data", (chunk) => buffers.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(buffers)));
      doc.on("error", (err) => reject(err));

      const headerHeight = 72;
      const pageWidth = doc.page.width;
      const pageHeight = doc.page.height;

      // ── Encabezado Corporativo Oscuro ──────────────────────────
      doc.rect(36, 36, pageWidth - 72, headerHeight).fill("#0f172a");

      // ── Colocar Logo Oficial de la Empresa ───────────────────
      const logoPath = path.join(process.cwd(), "public", "assets", "logo_san_fernando.png");
      let textStartX = 50;

      if (fs.existsSync(logoPath)) {
        // Tarjeta blanca limpia para resaltar el logo con sus colores originales
        doc.roundedRect(44, 42, 120, 60, 6).fill("#FFFFFF");
        try {
          doc.image(logoPath, 49, 47, { fit: [110, 50], align: "center", valign: "center" });
        } catch (e) {
          console.warn("No se pudo incrustar el logo en PDF:", e);
        }
        textStartX = 175;
      }

      // Nombre de la empresa en el encabezado
      doc.fillColor("#F8FAFC").fontSize(11).font("Helvetica-Bold")
        .text("INMOBILIARIA Y CONSTRUCTORA SAN FERNANDO S.A.C.", textStartX, 44);

      doc.fillColor("#38BDF8").fontSize(13).font("Helvetica-Bold")
        .text("SISTEMA DE CONTROL DE FLOTA & MAQUINARIA PESADA", textStartX, 60);

      doc.fillColor("#94A3B8").fontSize(9).font("Helvetica")
        .text(`${opts.titulo.toUpperCase()} | PERIODO: ${opts.periodoNombre.toUpperCase()}`, textStartX, 78);

      // Metadatos a la derecha
      const rightX = pageWidth - 260;
      doc.fillColor("#CBD5E1").fontSize(8).font("Helvetica")
        .text(`Rango: ${opts.desde} al ${opts.hasta}`, rightX, 45, { align: "right", width: 215 })
        .text(`Emitido: ${new Date().toLocaleString("es-PE")}`, rightX, 58, { align: "right", width: 215 })
        .fillColor("#38BDF8").font("Helvetica-Bold")
        .text("REPORTE OFICIAL DE OPERACIONES", rightX, 72, { align: "right", width: 215 });

      const startY = 120;

      // ── Tabla según tipo ────────────────────────────────────
      doc.font("Helvetica-Bold").fontSize(8.5).fillColor("#1e293b");

      if (opts.tipo === "repuestos") {
        // Headers
        doc.rect(36, startY, pageWidth - 72, 22).fill("#e2e8f0");
        doc.fillColor("#0f172a");
        doc.text("FECHA", 42, startY + 6);
        doc.text("REPUESTO / PIEZA", 112, startY + 6);
        doc.text("ESTADO", 290, startY + 6);
        doc.text("UNIDAD / COLOCADO EN", 375, startY + 6);
        doc.text("PROVEEDOR / DOC.", 540, startY + 6);
        doc.text("COSTO (S/.)", 680, startY + 6, { align: "right", width: 80 });

        let y = startY + 26;
        let total = 0;
        let enStockCount = 0;

        doc.font("Helvetica").fontSize(8);
        opts.filas.forEach((r, idx) => {
          if (y > pageHeight - 65) {
            doc.addPage({ margin: 36, size: "A4", layout: "landscape" });
            y = 40;
          }
          if (idx % 2 === 1) doc.rect(36, y - 4, pageWidth - 72, 20).fill("#f8fafc");

          const isStock = r.estadoRepuesto === "EN_STOCK" || !r.vehiculoId;
          if (isStock) enStockCount++;
          total += Number(r.monto || 0);

          const fechaStr = new Date(r.fecha).toLocaleDateString("es-PE");
          const piezaStr = limpiarTextoPdf(r.repuestoDetalle || r.descripcion || "Repuesto");
          const unidadStr = isStock ? "EN ALMACEN" : limpiarTextoPdf(r.vehiculo ? `${r.vehiculo.codigo} - ${r.vehiculo.nombre}` : "—");
          const provStr = limpiarTextoPdf(r.proveedor || r.numeroDocumento || "—");

          doc.fillColor("#1e293b")
            .text(fechaStr, 42, y + 2)
            .text(piezaStr, 112, y + 2, { width: 170, ellipsis: true });

          // Badge vectorial limpio sin emojis
          if (isStock) {
            doc.roundedRect(290, y, 74, 15, 3).fill("#FEF3C7");
            doc.fillColor("#92400E").font("Helvetica-Bold").fontSize(7.5)
              .text("EN STOCK", 290, y + 3.5, { width: 74, align: "center" });
          } else {
            doc.roundedRect(290, y, 74, 15, 3).fill("#D1FAE5");
            doc.fillColor("#065F46").font("Helvetica-Bold").fontSize(7.5)
              .text("COLOCADO", 290, y + 3.5, { width: 74, align: "center" });
          }

          doc.font("Helvetica").fontSize(8).fillColor("#1e293b")
            .text(unidadStr, 375, y + 2, { width: 155, ellipsis: true })
            .text(provStr, 540, y + 2, { width: 135, ellipsis: true })
            .font("Helvetica-Bold")
            .text(`S/ ${Number(r.monto).toFixed(2)}`, 680, y + 2, { align: "right", width: 80 })
            .font("Helvetica");

          y += 20;
        });

        // Totales al pie
        doc.rect(36, y, pageWidth - 72, 24).fill("#0f172a");
        doc.fillColor("#fff").font("Helvetica-Bold").fontSize(9);
        doc.text(`TOTALES: ${opts.filas.length} Repuestos (${enStockCount} en Stock, ${opts.filas.length - enStockCount} Colocados en Unidades)`, 50, y + 7);
        doc.text(`S/ ${total.toFixed(2)}`, 680, y + 7, { align: "right", width: 80 });

      } else if (opts.tipo === "combustible") {
        doc.rect(36, startY, pageWidth - 72, 22).fill("#e2e8f0");
        doc.fillColor("#0f172a");
        doc.text("FECHA", 42, startY + 6);
        doc.text("UNIDAD", 105, startY + 6);
        doc.text("GRIFO / LOCAL", 175, startY + 6);
        doc.text("Nº BOLETA", 345, startY + 6);
        doc.text("GALONES", 435, startY + 6, { align: "right", width: 55 });
        doc.text("PRECIO/GAL", 500, startY + 6, { align: "right", width: 65 });
        doc.text("TOTAL (S/.)", 575, startY + 6, { align: "right", width: 75 });
        doc.text("CONSUMO", 670, startY + 6);

        let y = startY + 26;
        let totalMonto = 0;
        let totalGalones = 0;

        doc.font("Helvetica").fontSize(8);
        opts.filas.forEach((g, idx) => {
          if (y > pageHeight - 65) {
            doc.addPage({ margin: 36, size: "A4", layout: "landscape" });
            y = 40;
          }
          if (idx % 2 === 1) doc.rect(36, y - 4, pageWidth - 72, 20).fill("#f8fafc");

          totalMonto += Number(g.monto || 0);
          totalGalones += Number(g.galones || 0);

          const fechaStr = new Date(g.fecha).toLocaleDateString("es-PE");
          const vehCodigo = g.vehiculo ? g.vehiculo.codigo : `ID ${g.vehiculoId}`;
          const grifoStr = limpiarTextoPdf(g.proveedor || "Grifo no especificado");
          const boletaStr = limpiarTextoPdf(g.numeroDocumento || "—");

          doc.fillColor("#1e293b")
            .text(fechaStr, 42, y + 2)
            .text(vehCodigo, 105, y + 2)
            .text(grifoStr, 175, y + 2, { width: 160, ellipsis: true })
            .text(boletaStr, 345, y + 2, { width: 80, ellipsis: true })
            .text(g.galones ? `${Number(g.galones).toFixed(2)} gal` : "—", 435, y + 2, { align: "right", width: 55 })
            .text(g.precioGalon ? `S/ ${Number(g.precioGalon).toFixed(2)}` : "—", 500, y + 2, { align: "right", width: 65 })
            .font("Helvetica-Bold")
            .text(`S/ ${Number(g.monto).toFixed(2)}`, 575, y + 2, { align: "right", width: 75 })
            .font("Helvetica");

          // Badge vectorial de control de consumo
          if (g.alertaCombustible) {
            doc.roundedRect(670, y, 88, 15, 3).fill("#FEE2E2");
            doc.fillColor("#991B1B").font("Helvetica-Bold").fontSize(7.5)
              .text("POR REVISAR", 670, y + 3.5, { width: 88, align: "center" });
          } else {
            doc.roundedRect(670, y, 88, 15, 3).fill("#D1FAE5");
            doc.fillColor("#065F46").font("Helvetica-Bold").fontSize(7.5)
              .text("NORMAL", 670, y + 3.5, { width: 88, align: "center" });
          }

          y += 20;
        });

        // Totales al pie
        doc.rect(36, y, pageWidth - 72, 24).fill("#0f172a");
        doc.fillColor("#fff").font("Helvetica-Bold").fontSize(9);
        doc.text("TOTALES GENERALES DE COMBUSTIBLE:", 50, y + 7);
        doc.text(`${totalGalones.toFixed(2)} gal`, 435, y + 7, { align: "right", width: 55 });
        doc.text(`S/ ${totalMonto.toFixed(2)}`, 575, y + 7, { align: "right", width: 75 });

      } else if (opts.tipo === "ganancias") {
        doc.rect(36, startY, pageWidth - 72, 22).fill("#e2e8f0");
        doc.fillColor("#0f172a");
        doc.text("UNIDAD", 42, startY + 6);
        doc.text("TIPO / PROPÓSITO", 155, startY + 6);
        doc.text("TRABAJADO", 265, startY + 6);
        doc.text("INGRESOS", 340, startY + 6, { align: "right", width: 70 });
        doc.text("PETRÓLEO", 420, startY + 6, { align: "right", width: 70 });
        doc.text("REPUESTOS", 500, startY + 6, { align: "right", width: 70 });
        doc.text("GASTO TOTAL", 580, startY + 6, { align: "right", width: 75 });
        doc.text("UTILIDAD NETA", 665, startY + 6, { align: "right", width: 75 });
        doc.text("ESTADO", 750, startY + 6);

        let y = startY + 26;
        let tIngreso = 0;
        let tGasto = 0;

        doc.font("Helvetica").fontSize(8);
        opts.filas.forEach((f, idx) => {
          if (y > pageHeight - 65) {
            doc.addPage({ margin: 36, size: "A4", layout: "landscape" });
            y = 40;
          }
          if (idx % 2 === 1) doc.rect(36, y - 4, pageWidth - 72, 20).fill("#f8fafc");

          tIngreso += Number(f.ingreso || 0);
          tGasto += Number(f.gastoTotal || 0);

          const nombreVeh = limpiarTextoPdf(`${f.codigo} - ${f.nombre}`);
          const propositoStr = f.proposito === "ADMINISTRACION_OBRA" ? "Supervisión Obra" : "Alquiler Maquinaria";

          doc.fillColor("#1e293b")
            .text(nombreVeh, 42, y + 2, { width: 108, ellipsis: true })
            .text(propositoStr, 155, y + 2, { width: 105, ellipsis: true })
            .text(`${f.trabajado} ${f.medicion}`, 265, y + 2)
            .fillColor("#059669")
            .text(`S/ ${f.ingreso.toFixed(2)}`, 340, y + 2, { align: "right", width: 70 })
            .fillColor("#1e293b")
            .text(`S/ ${f.gastoCombustible.toFixed(2)}`, 420, y + 2, { align: "right", width: 70 })
            .text(`S/ ${f.gastoRepuestos.toFixed(2)}`, 500, y + 2, { align: "right", width: 70 })
            .fillColor("#dc2626")
            .text(`S/ ${f.gastoTotal.toFixed(2)}`, 580, y + 2, { align: "right", width: 75 })
            .font("Helvetica-Bold")
            .fillColor(f.utilidad >= 0 ? "#059669" : "#dc2626")
            .text(`S/ ${f.utilidad.toFixed(2)}`, 665, y + 2, { align: "right", width: 75 })
            .font("Helvetica");

          // Badge de diagnóstico
          if (f.proposito === "ADMINISTRACION_OBRA") {
            doc.roundedRect(748, y, 52, 15, 3).fill("#E0F2FE");
            doc.fillColor("#0369A1").font("Helvetica-Bold").fontSize(7)
              .text("SUPERV.", 748, y + 3.5, { width: 52, align: "center" });
          } else if (f.utilidad >= 0) {
            doc.roundedRect(748, y, 52, 15, 3).fill("#D1FAE5");
            doc.fillColor("#065F46").font("Helvetica-Bold").fontSize(7)
              .text("RENTABLE", 748, y + 3.5, { width: 52, align: "center" });
          } else {
            doc.roundedRect(748, y, 52, 15, 3).fill("#FEE2E2");
            doc.fillColor("#991B1B").font("Helvetica-Bold").fontSize(7)
              .text("DEFICIT", 748, y + 3.5, { width: 52, align: "center" });
          }

          y += 20;
        });

        const tUtilidad = tIngreso - tGasto;
        doc.rect(36, y, pageWidth - 72, 24).fill("#0f172a");
        doc.fillColor("#fff").font("Helvetica-Bold").fontSize(9);
        doc.text("TOTALES GENERALES DE FLOTA:", 50, y + 7);
        doc.fillColor("#34d399").text(`S/ ${tIngreso.toFixed(2)}`, 340, y + 7, { align: "right", width: 70 });
        doc.fillColor("#f87171").text(`S/ ${tGasto.toFixed(2)}`, 580, y + 7, { align: "right", width: 75 });
        doc.fillColor(tUtilidad >= 0 ? "#34d399" : "#f87171").text(`S/ ${tUtilidad.toFixed(2)}`, 665, y + 7, { align: "right", width: 75 });

      } else if (opts.tipo === "trabajadores") {
        doc.rect(36, startY, pageWidth - 72, 22).fill("#e2e8f0");
        doc.fillColor("#0f172a");
        doc.text("TRABAJADOR / OPERADOR", 42, startY + 6);
        doc.text("ROL", 175, startY + 6);
        doc.text("UNIDAD ASIGNADA", 245, startY + 6);
        doc.text("DÍAS TRAB.", 390, startY + 6, { align: "center", width: 60 });
        doc.text("AUSENCIAS", 460, startY + 6, { align: "center", width: 60 });
        doc.text("HORAS", 530, startY + 6, { align: "right", width: 65 });
        doc.text("KM RECORRIDOS", 605, startY + 6, { align: "right", width: 75 });
        doc.text("ESTADO", 700, startY + 6);

        let y = startY + 26;
        let tHoras = 0;
        let tKm = 0;
        let tDias = 0;
        let tAus = 0;

        doc.font("Helvetica").fontSize(8);
        opts.filas.forEach((f, idx) => {
          if (y > pageHeight - 65) {
            doc.addPage({ margin: 36, size: "A4", layout: "landscape" });
            y = 40;
          }
          if (idx % 2 === 1) doc.rect(36, y - 4, pageWidth - 72, 20).fill("#f8fafc");

          tHoras += Number(f.horasTrabajadas || 0);
          tKm += Number(f.kmRecorridos || 0);
          tDias += Number(f.diasTrabajados || 0);
          tAus += Number(f.diasSinReportar || 0);

          const nomTrab = limpiarTextoPdf(f.nombre);
          const rolStr = f.rol === "CONDUCTOR" ? "OPERADOR" : f.rol;
          const unidadStr = limpiarTextoPdf(`${f.unidadCodigo} - ${f.unidadNombre}`);

          doc.fillColor("#1e293b")
            .font("Helvetica-Bold")
            .text(nomTrab, 42, y + 2, { width: 125, ellipsis: true })
            .font("Helvetica")
            .text(rolStr, 175, y + 2, { width: 65 })
            .text(unidadStr, 245, y + 2, { width: 135, ellipsis: true })
            .fillColor("#059669")
            .font("Helvetica-Bold")
            .text(`${f.diasTrabajados} d`, 390, y + 2, { align: "center", width: 60 })
            .fillColor(f.diasSinReportar > 0 ? "#dc2626" : "#64748b")
            .text(`${f.diasSinReportar} d`, 460, y + 2, { align: "center", width: 60 })
            .fillColor("#1e293b")
            .text(`${Number(f.horasTrabajadas).toFixed(1)} hrs`, 530, y + 2, { align: "right", width: 65 })
            .text(f.kmRecorridos > 0 ? `${f.kmRecorridos} km` : "—", 605, y + 2, { align: "right", width: 75 });

          // Badge de asistencia
          if (f.diasInactivo === 0) {
            doc.roundedRect(698, y, 78, 15, 3).fill("#D1FAE5");
            doc.fillColor("#065F46").font("Helvetica-Bold").fontSize(7)
              .text("AL DÍA (HOY)", 698, y + 3.5, { width: 78, align: "center" });
          } else if (f.diasInactivo === 1) {
            doc.roundedRect(698, y, 78, 15, 3).fill("#E0F2FE");
            doc.fillColor("#0369A1").font("Helvetica-Bold").fontSize(7)
              .text("REPORTÓ AYER", 698, y + 3.5, { width: 78, align: "center" });
          } else {
            doc.roundedRect(698, y, 78, 15, 3).fill("#FEE2E2");
            doc.fillColor("#991B1B").font("Helvetica-Bold").fontSize(7)
              .text(`${f.diasInactivo > 30 ? "INACTIVO" : f.diasInactivo + "D SIN REG."}`, 698, y + 3.5, { width: 78, align: "center" });
          }

          y += 20;
        });

        // Totales al pie
        doc.rect(36, y, pageWidth - 72, 24).fill("#0f172a");
        doc.fillColor("#fff").font("Helvetica-Bold").fontSize(9);
        doc.text("TOTALES GENERALES CONSOLIDADOS:", 50, y + 7);
        doc.fillColor("#34d399").text(`${tDias} d`, 390, y + 7, { align: "center", width: 60 });
        doc.fillColor("#f87171").text(`${tAus} d`, 460, y + 7, { align: "center", width: 60 });
        doc.fillColor("#34d399").text(`${tHoras.toFixed(1)} hrs`, 530, y + 7, { align: "right", width: 65 });
        doc.fillColor("#fff").text(`${tKm} km`, 605, y + 7, { align: "right", width: 75 });
      }

      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}
