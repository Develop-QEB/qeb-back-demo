/**
 * Texto VISIBLE de los estatus (mensajes, notificaciones, correos). El valor
 * que se guarda en BD y que compara el código no cambia (p.ej. 'Pase a ventas').
 * Espejo de front/src/lib/estatusLabels.ts.
 */
const ESTATUS_PROPUESTA_LABEL: Record<string, string> = {
  'Pase a ventas': 'Confirmar venta',
};

export function etiquetaEstatus(status: string | null | undefined): string {
  if (!status) return '';
  return ESTATUS_PROPUESTA_LABEL[status] ?? status;
}
