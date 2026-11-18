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
