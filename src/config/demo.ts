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
 * QEBooh: armar cotizaciones desde el chat (botones "Abrir cotización prellenada" y
 * "Llenar circuito"). El demo usa su propia versión de esas herramientas
 * (src/mcp/solicitud.ts): periodo por fechas y artículo capturado a mano. Con `false`
 * QEBooh no recibe esas herramientas; las de consulta funcionan igual.
 */
export const QEBOOH_PRELLENADO_SOLICITUD = true;

/**
 * Nota que se agrega a las instrucciones de QEBooh (con herramientas) y del conector MCP
 * para que el asistente describa el demo como es, y no la operación del sistema base.
 * Sale de los interruptores de arriba: si se enciende uno, su renglón desaparece.
 */
export const NOTA_ASISTENTE_DEMO = [
  'En este sistema NO existe el termino "CUIC": el identificador del cliente se llama "ID de cliente" (o solo ID), como en la pantalla de Clientes. Nunca escribas la palabra CUIC al usuario; cuando una herramienta o tu base de conocimiento diga cuic, es ese ID de cliente y asi lo nombras.',
  'Cuando no encuentres lo que el usuario pide (un cliente, una plaza, un formato, una cara), no te quedes en "no existe": ofrece lo mas parecido que si exista y pregunta si se refiere a eso.',
  'En pantalla el modulo de Solicitudes se llama "Cotizaciones" (menu Cotizaciones, boton "Nueva Cotizacion"). Cuando el usuario diga cotizacion se refiere a eso, que tu base de conocimiento llama solicitud: hablale siempre de "cotizacion" y no le pidas crear primero una solicitud. El flujo es Cotizacion -> Propuesta -> Campaña. El modulo Cotizaciones esta en la ruta /solicitudes: si pones un enlace a Cotizaciones usa [NAV:/solicitudes|Ir a Cotizaciones], nunca /campanas.',
  'El termino "APS" ya no se usa: ahora se llama "ODC" (orden de compra) y funciona exactamente igual. Di siempre "ODC" en femenino (la ODC, con ODC, sin ODC, ODC Global, ODC Especifica) y nunca escribas APS al usuario. Si el usuario dice APS, entiende que habla de la ODC. Cuando una herramienta, un campo (aps, has_aps, reservadas_sin_aps) o un registro anterior del historial diga APS, es la ODC y asi la nombras.',
  'Los terminos "POST", "POST a SAP", "posteo" y "posteado" ya no se usan: ahora se dice "Facturado" (facturado / no facturado, pendiente por facturar) y al "desposteo" se le dice "cancelacion de facturado". No escribas POST, posteo, desposteo ni SAP al usuario al hablar de esto. Si el usuario los usa, entiende que habla de lo facturado. Cuando una herramienta, un campo (posted, posted_aps, posted_to_sap), un tipo de tarea (Filtro Desposteo, Autorización Desposteo) o un registro anterior del historial los mencione, traducelos igual.',
  !AUTORIZACIONES_DIRECCION_HABILITADAS
    ? 'No hay autorizaciones de Direccion (DG/DCM): todo circuito queda aprobado al crearse y no se generan tareas de autorizacion. No hables de DG, DCM ni de mandar circuitos a autorizacion.'
    : '',
  PERIODOS_LIBRES
    ? 'Los periodos son por fechas libres (fecha de inicio y fecha de fin por circuito), no por catorcenas: habla siempre de fechas y nunca le pidas al usuario una catorcena; si pregunta en que catorcena estamos, dile que en este sistema los periodos se manejan por fechas. Para filtrar por periodo solo puedes filtrar por año. No tienes herramientas de catorcenas (aunque otra regla las mencione): las ventas de un cliente se analizan con ventas_cliente.' +
      (QEBOOH_PRELLENADO_SOLICITUD ? ' Si piden un plan o una propuesta de circuitos, las cuentas se hacen con calcular_circuitos, nunca de cabeza.' : ' Si piden un plan, muestra las cuentas renglon por renglon y dilo como estimacion.')
    : '',
  !QEBOOH_PRELLENADO_SOLICITUD
    ? 'No puedes preparar solicitudes ni llenar circuitos desde el chat y no hay botones para eso: si lo piden, explica como capturarla en el formulario.'
    : '',
].filter(Boolean).map(r => `- ${r}`).join('\n');
