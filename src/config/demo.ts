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
