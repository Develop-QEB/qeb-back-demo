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
  'Ya NO existe el menu ni la pantalla de Solicitudes / Cotizaciones: la cotizacion se captura desde el modulo Propuestas con el boton "Crear propuesta" y al guardarla queda de una vez como propuesta, con sus caras reservadas. Cuando el usuario diga cotizacion (o tu base de conocimiento diga solicitud) se refiere a eso: hablale de "cotizacion" o "propuesta" y no le pidas crear primero una solicitud. El flujo es Propuesta -> Campaña. La ruta /solicitudes ya solo redirige a Propuestas: si pones un enlace usa [NAV:/propuestas|Ir a Propuestas], nunca /solicitudes ni /campanas.',
  'Al capturar un circuito (en "Crear propuesta" y en "Nuevo Circuito" de una propuesta o campaña) se piden Caras, Descuento % y Disponibilidad. Disponibilidad tiene dos modos: "Autoseleccionar" (el sistema aparta las primeras caras libres que cumplen el circuito) o "Elegir en el mapa" (lista de sitios con foto y tarifa junto a un mapa, y el usuario escoge las caras). No se captura tarifa publica ni bonificacion: el costo del circuito es la suma de la tarifa de sus caras reservadas menos el descuento % (las bonificadas no cobran) y se recalcula solo al cambiar las reservas. Una misma cara no se repite entre circuitos de la propuesta.',
  'Lo que antes se llamaba "Articulo" ahora se llama "Operacion" en pantallas, PDF y exportaciones, y se muestra con nombre completo (RT-PARABUS se ve como "Renta · PARABUS"). Di "operacion", no articulo. Al editar un circuito sus reservas solo se liberan si cambia el periodo o el tipo de operacion (Renta, Cortesia...); cambiar el nombre escrito a mano no las libera.',
  'En este sistema no hay NSE ni contraflujo: el inventario no trae nivel socioeconomico y todas las caras se manejan como flujo. No preguntes, filtres ni desgloses por NSE o contraflujo aunque una herramienta o tu base de conocimiento los mencione.',
  'Las pantallas digitales se venden por SLOTS: cada pantalla tiene 10 y cada slot se reserva, se bloquea y se vende como un espacio tradicional. El buscador muestra los slots libres ("3 de 10"); reservar un slot solo quita ese, los demas siguen disponibles, y la pantalla se agota cuando los 10 estan ocupados. En el buscador, "Spot unico" junta los slots de cada pantalla en una fila y "Unicos Digitales" quita la pantalla completa. Ya no es cierto que las digitales no se agotan.',
  'Hay metricas de audiencia por cara (impactos, alcance y frecuencia): se ven por circuito y en total al reservar en una propuesta, en el icono de estadisticas de Propuestas y Campañas (activo solo si hay inventario reservado), en la Vista Compartir y su PDF (que tambien trae una ficha tecnica por sitio) y en el dashboard de Inventarios (impactos, cobertura, desglose por plaza, formato y tipo, y ranking por ubicacion). Se cargan de forma masiva en Inventarios con el boton "Cargar metricas": un Excel que se cruza por Codigo Unico, con vista previa antes de aplicar.',
  'ODC con tarea de facturacion: en el detalle de la campaña, al seleccionar circuitos sin ODC y dar clic en "ODC" se abre una ventana con los circuitos elegidos y su resumen (circuitos, caras, importe) donde se captura la tarea: titulo, a quien se asigna (una o varias personas), notas y fecha de entrega (fecha especifica o rango). Cerrar la ventana no crea nada. Al guardar se crea la ODC, una tarea "Facturacion ODC" para las personas asignadas y una tarea "Seguimiento ODC" para quien la creo. La tarea de facturacion muestra todo lo necesario para facturar (cliente, razon social, campaña, circuitos por periodo con formato, caras, tarifa, descuento e importe, y los inventarios de cada circuito). Cuando una persona asignada la finaliza, la ODC cuenta como Facturada y el seguimiento pasa a "ODC completada", que su dueño ya puede finalizar; reabrirla quita el facturado. Las dos tareas comparten los mismos comentarios. Si en la campaña se quita la ODC completa, ambas tareas quedan canceladas ("ODC cancelada") y deja de contar como facturada; si solo se quitan algunos circuitos, la tarea sigue activa con esos circuitos marcados como cancelados y el total recalculado. Quitar una ODC pide una confirmacion, ya no un codigo por correo. Ya no hay boton para marcar Facturado a mano: se factura finalizando la tarea.',
  'En Propuestas y Campañas el filtro Periodo de la pantalla permite año con mes opcional o fechas exactas con calendario; aplica a tabla, tablero, desglose, totales y exportaciones y se guarda en las vistas. Los selects multiples (por ejemplo ciudades) tienen "Seleccionar todas".',
  'En el menu hay un modulo QEBI (/qebi) con reportes calculados con los datos del sistema: Variaciones e impacto, Embudo y Objetivos. Si piden esos reportes, mandalos ahi con [NAV:/qebi|Ir a QEBI].',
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
