// Filtro de Periodo por FECHAS (fechaInicio / fechaFin, 'YYYY-MM-DD') de los
// listados de Propuestas y Campañas. Cubre meses completos y días exactos.
//
// Criterio: entra lo que esté ACTIVO en algún momento del rango (traslape), el
// mismo que ya usaba el filtro por años. Igual que con años, la inversión es la
// total del registro: no se prorratea por los días del rango.

export interface RangoPeriodo {
  inicio: string;
  fin: string;
}

function esFechaValida(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  // El ida y vuelta descarta fechas que JS "corrige" (2026-02-31 → 3 de marzo).
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** null si falta alguna fecha, no es válida o el rango está invertido. */
export function parseRangoPeriodo(fechaInicio: unknown, fechaFin: unknown): RangoPeriodo | null {
  if (!esFechaValida(fechaInicio) || !esFechaValida(fechaFin) || fechaInicio > fechaFin) return null;
  return { inicio: fechaInicio, fin: fechaFin };
}

/** Traslape de la campaña (`cm`) con el rango. Columnas DATE: fin inclusivo. */
export const SQL_CAMPANIA_EN_RANGO = 'cm.fecha_inicio <= ? AND cm.fecha_fin >= ?';
export const paramsCampaniaEnRango = (r: RangoPeriodo): [string, string] => [r.fin, r.inicio];
