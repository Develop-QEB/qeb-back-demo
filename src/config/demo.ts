/**
 * Interruptores del demo. El sistema base trae flujos de aprobación propios de
 * la operación de su cliente original; en el demo están apagados.
 */

/**
 * Autorizaciones de Dirección (DG/DCM) por circuito. Con `false`:
 *  - todo circuito queda 'aprobado' al crearse o editarse,
 *  - no se crean tareas de autorización,
 *  - no corren los crones de resumen/depuración de autorizaciones,
 *  - los candados por autorización pendiente/rechazada no bloquean.
 */
export const AUTORIZACIONES_DIRECCION_HABILITADAS = false;

/**
 * Autorización para eliminar circuitos de una campaña (Filtro Gerente
 * Comercial). Con `false` el circuito se elimina directo, igual que en
 * solicitudes y propuestas.
 */
export const AUTORIZACION_ELIMINACION_HABILITADA = false;

/**
 * Periodos por fechas libres (sin catorcenas). Con `true`:
 *  - las solicitudes nuevas se guardan con tipo de periodo 'mensual', el modo
 *    de fechas libres por circuito (el back ya respeta el rango tal cual),
 *  - las fechas de circuitos y reservas no se recortan a catorcenas,
 *  - no corre el monitor de conflictos de ocupación (trabaja por catorcena).
 */
export const PERIODOS_LIBRES = true;

/**
 * QEBooh: armar solicitudes desde el chat (botones "Abrir solicitud prellenada" y
 * "Llenar circuito"). Apagado en el demo: el formulario de solicitud del demo trabaja
 * con fechas libres y todavía no está conectado al chat. Con `false` QEBooh no recibe
 * esas herramientas; las de consulta funcionan igual.
 */
export const QEBOOH_PRELLENADO_SOLICITUD = false;

/**
 * Nota que se agrega a las instrucciones de QEBooh (con herramientas) y del conector MCP
 * para que el asistente describa el demo como es, y no la operación del sistema base.
 * Sale de los interruptores de arriba: si se enciende uno, su renglón desaparece.
 */
export const NOTA_ASISTENTE_DEMO = [
  !AUTORIZACIONES_DIRECCION_HABILITADAS
    ? 'No hay autorizaciones de Direccion (DG/DCM): todo circuito queda aprobado al crearse y no se generan tareas de autorizacion. No hables de DG, DCM ni de mandar circuitos a autorizacion.'
    : '',
  PERIODOS_LIBRES
    ? 'Los periodos son por fechas libres (fecha de inicio y fecha de fin por circuito), no por catorcenas: habla siempre de fechas y nunca le pidas al usuario una catorcena; si pregunta en que catorcena estamos, dile que en este sistema los periodos se manejan por fechas. Para filtrar por periodo solo puedes filtrar por año. No tienes herramientas de catorcenas ni de calculo de planes (aunque otra regla las mencione): las ventas de un cliente se analizan con ventas_cliente y, si piden un plan, muestra las cuentas renglon por renglon y dilo como estimacion.'
    : '',
  !QEBOOH_PRELLENADO_SOLICITUD
    ? 'No puedes preparar solicitudes ni llenar circuitos desde el chat y no hay botones para eso: si lo piden, explica como capturarla en el formulario.'
    : '',
].filter(Boolean).map(r => `- ${r}`).join('\n');
