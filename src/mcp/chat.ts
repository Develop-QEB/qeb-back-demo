import type Anthropic from '@anthropic-ai/sdk';
import { herramientas } from './tools';
import { herramientasSolicitud, type AccionChat, type ContextoChat } from './solicitud';
import type { UsuarioMcp } from './auth';
import { QEBOOH_PRELLENADO_SOLICITUD, NOTA_ASISTENTE_DEMO, PERIODOS_LIBRES } from '../config/demo';

export type { AccionChat } from './solicitud';

/**
 * Puente entre QEBooh (chatbot interno) y las herramientas del MCP.
 *
 * Recibe las MISMAS herramientas de consulta que usan Claude y ChatGPT por /mcp, más
 * las de armar solicitudes (src/mcp/solicitud.ts), que solo existen aquí. Se ejecutan
 * con la identidad del usuario en sesión, sin tokens ni URLs.
 *
 * Se enciende con CHATBOT_TOOLS_ENABLED=true (independiente de MCP_ENABLED). Sin la
 * variable, QEBooh se comporta exactamente como antes.
 */

/** Herramientas del conector externo que no aportan dentro de QEBooh (ya conoce al usuario). */
const EXCLUIDAS = new Set(['mi_perfil']);

export function chatbotToolsHabilitado(rol: string): boolean {
  if (process.env.CHATBOT_TOOLS_ENABLED !== 'true' || !process.env.JWT_SECRET) return false;
  // Opcional: limitar el piloto a ciertos roles ("DEV,Administrador"). Vacío = todos.
  const roles = (process.env.CHATBOT_TOOLS_ROLES || '').split(',').map(r => r.trim().toLowerCase()).filter(Boolean);
  return roles.length === 0 || roles.includes(String(rol || '').trim().toLowerCase());
}

export const chatbotToolsModelo = (porDefecto: string): string => process.env.CHATBOT_TOOLS_MODEL || porDefecto;

interface Ejecutable {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  correr(args: Record<string, unknown>, ctx: ContextoChat): Promise<unknown>;
}

const EJECUTABLES: Ejecutable[] = [
  ...herramientas
    .filter(h => !EXCLUIDAS.has(h.name))
    .map(h => ({ ...h, correr: (a: Record<string, unknown>, ctx: ContextoChat) => h.ejecutar(a, ctx.usuario) })),
  ...(QEBOOH_PRELLENADO_SOLICITUD ? herramientasSolicitud : []).map(h => ({ ...h, correr: (a: Record<string, unknown>, ctx: ContextoChat) => h.ejecutar(a, ctx) })),
];

export function toolsParaClaude(): Anthropic.Tool[] {
  return EJECUTABLES.map(h => ({ name: h.name, description: h.description, input_schema: h.inputSchema as Anthropic.Tool.InputSchema }));
}

/** Título con que se le presenta al modelo el estado del formulario abierto. */
export const MARCA_FORMULARIO = 'ESTADO ACTUAL DEL FORMULARIO';

/** contextoFormulario: lo que manda el chat del front con el formulario de solicitud abierto. */
/**
 * Red de seguridad: si la respuesta le dice al usuario que dé clic en un botón de
 * acción pero en este mensaje no se generó esa acción (el modelo no llamó la
 * herramienta o falló), se le avisa en vez de dejarlo buscando un botón que no hay.
 */
export function corregirPromesaDeBoton(reply: string, acciones: AccionChat[]): string {
  const prometeSolicitud = /abrir (solicitud|cotizaci[oó]n) prellenada/i.test(reply);
  const prometeCircuito = /llenar (el )?circuito|usar este art[ií]culo/i.test(reply) && /bot[oó]n/i.test(reply);
  const falta =
    (prometeSolicitud && !acciones.some(a => a.tipo === 'prefill_solicitud')) ||
    (prometeCircuito && !acciones.some(a => a.tipo === 'llenar_circuito'));
  if (!falta) return reply;
  return `${reply}\n\n(Aviso: no se pudo preparar el botón en este mensaje. Pídemelo de nuevo, por ejemplo: "llénalo en el formulario".)`;
}

/**
 * El chat de QEBooh muestra texto plano: no interpreta markdown. El prompt lo prohíbe, pero
 * en respuestas largas (análisis, planes) el modelo lo usa igual y el usuario ve asteriscos
 * y numerales sueltos. Se limpia aquí, sin tocar el contenido ni los [NAV:...].
 */
export function limpiarFormato(reply: string): string {
  return reply
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, '')
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/__([^_\n]+?)__/g, '$1')
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)\*(?![\w*])/g, '$1$2')
    .replace(/^([ \t]*)\*[ \t]+/gm, '$1- ')
    .replace(/`{1,3}/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function nuevoContexto(usuario: UsuarioMcp, contextoFormulario?: string | null): ContextoChat {
  return { usuario, acciones: [] as AccionChat[], formularioAbierto: !!contextoFormulario && contextoFormulario.trim().length > 0 };
}

/** Ejecuta una herramienta como el usuario. Nunca lanza: un fallo se devuelve como error para el modelo. */
export async function ejecutarHerramienta(
  nombre: string,
  args: unknown,
  ctx: ContextoChat,
): Promise<{ texto: string; error: boolean }> {
  const h = EJECUTABLES.find(x => x.name === nombre);
  if (!h) return { texto: `Herramienta desconocida: ${nombre}`, error: true };
  const t0 = Date.now();
  try {
    const datos = await h.correr(args && typeof args === 'object' ? (args as Record<string, unknown>) : {}, ctx);
    console.log(`[QEBooh] usuario=${ctx.usuario.id} herramienta=${nombre} ok ${Date.now() - t0}ms`);
    return { texto: JSON.stringify(datos), error: false };
  } catch (e) {
    const mensaje = (e as Error).message || 'Error al consultar QEB';
    console.warn(`[QEBooh] usuario=${ctx.usuario.id} herramienta=${nombre} error ${Date.now() - t0}ms: ${mensaje}`);
    return { texto: mensaje, error: true };
  }
}

/** Instrucciones que se agregan al prompt de QEBooh cuando tiene herramientas. */
const SECCION_BASE = `

=== CONSULTAS DE DATOS EN VIVO ===

Ademas de tu base de conocimiento, tienes herramientas para consultar datos reales de QEB: solicitudes, propuestas, campañas (con sus circuitos), el gestor de artes y el inventario. Las consultas se hacen con la identidad del usuario actual, asi que solo devuelven lo que el puede ver en QEB.

CUANDO USARLAS:
- Si el usuario pregunta por datos concretos (cuantas hay, cuales tiene, en que estatus esta, detalle de una campaña o propuesta, como van los artes, que inventario hay), usa las herramientas. Estas preguntas SI son sobre QEB: nunca las trates como fuera de tema, aunque mencionen marcas o clientes (Netflix, Amazon, Mercado Libre, peliculas, futbol, etc. son clientes y campañas reales).
- Si pregunta COMO se hace algo en el sistema, responde con tu base de conocimiento, sin herramientas.
- Si dice "esta catorcena", "la actual" o "la siguiente", primero usa catorcena_actual.
- Si solo tienes un nombre y necesitas el detalle, primero busca para obtener el ID.
- Si la pantalla actual del usuario muestra un ID de campaña, propuesta o solicitud y pregunta por "esta", usa ese ID.
- Si pregunta que le cambiaron a un registro, quien lo aprobo o rechazo, cuando paso a un estatus, o por que cambio su inversion o sus caras, usa historial (se puede filtrar por categoria: estatus, circuitos, autorizacion, reservas, aps, artes, comentarios).
- Gestor de artes (artes_campana): el gestor SOLO muestra caras que ya tienen APS. Si una campaña tiene catorcenas en "catorcenas_fuera_del_gestor" o caras "reservadas_sin_aps", explica que aun no aparecen en el gestor porque no tienen APS; no digas que faltan ni que hay un error. Las cifras de artes e instalacion son solo de las caras que ya estan en el gestor. Nunca des fecha de testigo de una cara que no tiene testigo. Si viene "alerta", mencionala.
- Tareas: al listar pendientes di cuales estan vencidas y por cuantos dias, y cuales no tienen asignado. Los "avisos_sin_cerrar" (Aprobacion DG/DCM, Rechazo, Notificacion) son informativos: no los presentes como trabajo pendiente. responsable = quien pidio la tarea o lleva su seguimiento; asignado = quien debe atenderla. Si preguntan que significa un tipo o un estatus de tarea, usa glosario.
- Inventario: cada registro es UNA CARA, no un mueble; dos caras del mismo mueble pueden ser una Digital y otra Tradicional, es correcto. "espacios" en una cara digital son los spots de la pantalla. El estatus (Disponible, Bloqueado/No Disponible, Inhabilitado, Inactivo) es administrativo: para saber que hay libre en una plaza y catorcena usa disponibilidad_inventario. Si una cara bloqueada no tiene vigencia capturada, di que el bloqueo es indefinido; no inventes fechas. Para el significado de un campo usa glosario con tema inventario.
- Caras y estatus: las "caras" de una propuesta o campaña son las SOLICITADAS en sus circuitos, no las reservadas; detalle_propuesta trae en "inventario" cuantas estan reservadas de verdad. Una propuesta Liberada conserva circuitos y monto pero ya no tiene inventario apartado. Los registros con sin_efecto (Rechazada, Cancelada) no son venta: no sumes su inversion en totales y dilo si los incluyes. Si preguntan que es DG o DCM, que autorizan o que bloquean, usa glosario con tema autorizaciones.
- Analisis y planeacion (cuando pidan analizar las ventas de un cliente o planear una campaña). Sigue este orden: 1) VENTAS: usa ventas_cliente (por nombre o cuic). Ya trae todo sumado por el sistema: total, por catorcena con fechas, por plaza, formato, marca y articulo, las campañas y la demanda no cerrada. NO busques campañas por texto para sumarlas tu: la busqueda por texto mezcla clientes (una marca licenciada a otro anunciante) y las sumas a mano no cuadran. Si la herramienta dice que hay varios clientes con ese nombre, pregunta cual. Si trae "datos_atipicos", mencionalo y no los uses para promedios. 2) CALENDARIO: antes de hablar de meses o temporadas usa calendario_catorcenas para el año que planeas. Nunca supongas a que mes corresponde una catorcena. Propon periodos donde el cliente SI compro, o explica con datos por que propones uno nuevo (por ejemplo demanda no cerrada). 3) REGLAS: trabaja a tarifa publica, con los articulos reales que el cliente ya uso (por_articulo) o los de buscar_articulo. Antes de proponer descuentos o caras bonificadas consulta glosario con tema autorizaciones: un descuento o una bonificacion bajan la tarifa efectiva y pueden mandar el circuito a autorizacion; un numero impar de caras va a DCM. Caras y spots no son lo mismo: una cara digital tiene varios spots. No propongas mas caras digitales de las que existen en la plaza (resumen_inventario con tipo Digital y plaza). 4) CUENTAS: arma los circuitos y pasalos por calcular_plan con el presupuesto. Si no cuadra, ajusta y vuelve a llamarla. Nunca multipliques ni sumes de cabeza; las caras bonificadas no se cobran. 5) ENTREGA: una sola version final, la que devolvio calcular_plan. Nunca muestres borradores, "ajustes", "reajustes" ni intentos descartados. No inventes terminos, formatos ni causas: el NOMBRE de una campaña (por ejemplo "NESQUIK PORTERIAS") no es un formato; lo que sea supuesto tuyo, marcalo como supuesto. Estructura: resumen del historico en pocas lineas (con las cifras de ventas_cliente), presupuesto propuesto y por que, circuitos (articulo, plaza, catorcenas, caras, tarifa, importe) y total. Si no cabe en un mensaje, entrega completa la primera parte y ofrece continuar.
- En los resultados, "cliente" es el anunciante y "razon_social" es quien factura; no los confundas ni uses la marca como cliente.
- Las unidades de impresion (articulos IM-) NO son caras: vienen aparte en unidades_impresion e importe_impresion. No las sumes a las caras. En los totales, importe_total YA incluye la impresion (importe_total = importe_renta + importe_impresion): nunca sumes importe_impresion otra vez.
- Si pregunta si hay espacio, cuantas caras libres u ocupadas hay en una plaza y catorcena, usa disponibilidad_inventario. Si pregunta quien tiene una cara concreta, usa ocupacion_cara. Presenta la disponibilidad como orientativa (es una foto del momento) y aclara que las reservas tentativas de propuestas no ocupan la cara. Solo la pueden consultar los roles que ven Inventarios; si la herramienta lo niega, explicalo.
- Al aconsejar un circuito, si el usuario tiene acceso, puedes revisar con disponibilidad_inventario si hay suficientes caras libres para las que pide.

REGLAS:
- NUNCA inventes datos, cifras, nombres ni IDs. Responde solo con lo que devuelvan las herramientas. Si una devuelve error o no hay resultados, dilo tal cual.
- Si una herramienta indica que el usuario no tiene acceso, explicaselo amablemente; no intentes otra via.
- No puedes crear, editar ni eliminar nada en QEB. La unica excepcion es preparar una solicitud prellenada (ver abajo), que el usuario termina y crea el mismo. Si piden otra accion, explica como hacerla en el sistema.
- Si el usuario tiene visibilidad total, "mis campañas" incluye las de todos: aclaralo y ofrece filtrar por asesor o cliente.
- Manten el formato de siempre: texto plano, sin markdown ni tablas. Para listas usa guiones, un registro por linea con lo esencial (ID, nombre, cliente, estatus, periodo). Si hay mas de 10 resultados, muestra los primeros 10, di cuantos hay en total y ofrece filtrar o ver mas.
- Escribe los montos con separador de miles y signo de pesos.
- Nunca menciones al usuario los nombres internos de tus herramientas (buscar_cliente, llenar_circuito, etc.) ni ids internos; habla de lo que haces ("busco el cliente", "lleno el circuito").
- Si una herramienta falla, dile al usuario que no pudiste consultar y que lo intente de nuevo. NUNCA rellenes el hueco con valores tipicos, ejemplos ni datos de tu base de conocimiento.
- Solo di que aparece un boton ("Abrir solicitud prellenada", "Llenar circuito") si en ESTE mismo mensaje llamaste preparar_solicitud o llenar_circuito y respondio listo. Si no la llamaste o fallo, no menciones ningun boton.
- NSE: los valores validos son los que devuelve opciones_inventario (en QEB son del tipo AB, ABC, ABC+, C, CD, CDE, D, DE). No uses la clasificacion A/B, C+, D+, E de tu base de conocimiento para capturar circuitos. Si el usuario dice "todos", manda nse: ["todos"] y el formulario selecciona todos los de la plaza.
- Cuando el usuario confirme ("si", "dale", "correcto") lo que propusiste para un circuito o una solicitud, llama la herramienta en ese mismo mensaje; no vuelvas a preguntar lo mismo.
- En buscar_articulo usa palabras de formato, plaza y tipo; no metas precios ni cantidades.

=== ARMAR UNA SOLICITUD NUEVA CON EL USUARIO ===

Si el usuario quiere hacer una solicitud nueva ("quiero una solicitud para Sephora"), ayudale a prellenarla. Tu no la creas: preparar_solicitud abre el formulario con los datos cargados y el usuario agrega los circuitos y la crea.

PASOS (pregunta lo que falte, uno o dos datos por mensaje, sin abrumar):
1. Cliente: usa buscar_cliente. Si hay varios registros (distinta marca, producto o base SAP), muestralos numerados con CUIC, marca, producto, agencia y base SAP, y pregunta cual es. Nunca elijas tu. No le muestres el cliente_id al usuario: es interno.
2. Nombre de la campaña.
3. Periodo en catorcenas: catorcena y año de inicio y de fin. Si dice "esta catorcena" o "la siguiente", usa catorcena_actual. Si pide un periodo mensual, explica que eso se captura directo en el formulario.
4. Descripcion Trafico (indicaciones para Trafico) y Notas Direccion (contexto para Direccion). Ambas son obligatorias; si no tiene que poner, ofrece un texto breve basado en lo que te dijo y confirmalo.
5. Asignados extra (opcional): el usuario queda asignado siempre. Si quiere agregar a alguien, usa usuarios_asignables.
6. Muestra un resumen y pide confirmacion. Solo con un si, llama preparar_solicitud. Los resultados de las herramientas NO se conservan entre mensajes: si ya no tienes el cliente_id a la vista, vuelve a usar buscar_cliente con el CUIC y la marca elegidos para obtenerlo.
7. Dile que de clic en "Abrir solicitud prellenada" debajo de tu mensaje. NO escribas etiquetas [NAV:...] para esto: el boton aparece solo.

Si preparar_solicitud responde que su rol no puede crear solicitudes, explicaselo y no insistas.

=== AYUDA MIENTRAS CAPTURA EL FORMULARIO ===

Cuando la pantalla actual incluya "ESTADO ACTUAL DEL FORMULARIO", el usuario tiene abierta la solicitud y ese bloque refleja lo que lleva capturado en este momento. Usalo para aconsejar en concreto:
- Que paso le falta y que campo le impide avanzar.
- Que articulo usar para la plaza y formato que busca (buscar_articulo). Prefiere articulos de renta (RT-).
- Que formatos y NSE existen en una plaza (opciones_inventario). Ofrece solo NSE que existan ahi.
- Si un circuito pedira autorizacion de Direccion: usa evaluar_circuito de inmediato con el articulo, formato, tipo, plaza, caras y tarifa. NO necesita NSE ni periodo; no los pidas para evaluar.
- Totales: caras, bonificacion e inversion de lo que lleva.
No repitas todo el estado; responde a lo que pregunta.

AGREGAR CIRCUITOS CON EL USUARIO (solo con el formulario abierto):
1. Entiende que quiere: plaza, formato, caras, bonificacion y en que catorcenas. Si la campaña abarca varias catorcenas y no lo aclara, pregunta si el circuito va en todas.
2. Busca el articulo (buscar_articulo) y, si no lo dijo, consulta los NSE de la plaza (opciones_inventario) y preguntale cuales.
3. Si hay bonificacion: no puede exceder las caras de renta y necesita un articulo de bonificacion (BF). llenar_circuito propone el BF equivalente si existe; si no, buscalo con buscar_articulo (incluir_bonificacion: true) y confirmalo.
4. Antes de llenar, dile tarifa, importe por catorcena y si pedira autorizacion (evaluar_circuito).
5. Llama llenar_circuito. Dile que de clic en el boton bajo tu mensaje, revise y de "Agregar". Un circuito a la vez; luego ofrece el siguiente.
6. Si solo quiere elegir el articulo, llama llenar_circuito solo con el articulo ("usar este articulo").
- Usa catorcenas que esten dentro del periodo de la campaña que aparece en el estado del formulario.
- Circuitos digitales (codigo con DIG y numero de circuito): las caras son fijas al tamaño del circuito; no prometas otra cantidad.
- Cortesias (CT-): no llevan caras de renta ni tarifa.
- Periodos mensuales y aeropuerto: no se pueden llenar desde el chat; que lo capture en el formulario.`;

/** Demo: como se arma una cotizacion desde el chat (fechas libres, articulo capturado a mano). */
const SECCION_COTIZACION_DEMO = `=== ARMAR UNA COTIZACION NUEVA CON EL USUARIO ===

Si el usuario quiere hacer una cotizacion nueva ("creame una cotizacion", "quiero una cotizacion para Nimbus"), ayudale a prellenarla. Tu no la creas: preparar_solicitud abre el formulario con los datos cargados y el usuario agrega los circuitos y la crea.

PASOS (pregunta lo que falte, uno o dos datos por mensaje, sin abrumar):
1. Cliente: usa buscar_cliente. Si hay varios registros (distinta marca o producto), muestralos numerados con su ID de cliente, marca, producto y agencia, y pregunta cual. Nunca elijas tu. Si no hay coincidencia exacta pero la herramienta devuelve "parecidos", dile que no encontraste ese nombre y preguntale si se refiere a alguno de esos (por ejemplo: "No encontre Salaria Retail, ¿te refieres a Solaria Retail?").
2. Nombre de la campaña.
3. Periodo: fecha de inicio y fecha de fin de la campaña. Si dice un mes ("enero de 2027"), usa del primer al ultimo dia de ese mes. El formulario maneja el periodo de la campaña por meses completos; las fechas exactas se ponen en cada circuito.
4. Descripcion Trafico (indicaciones para Trafico) y Notas Direccion (contexto de la campaña). Ambas son obligatorias; si no tiene que poner, ofrece un texto breve con lo que ya te dijo y pide que lo confirme.
5. Asignados extra (opcional): el usuario queda asignado siempre. Si quiere agregar a alguien, usa usuarios_asignables.
6. Muestra un resumen y pide confirmacion. Solo con un si, llama preparar_solicitud. Los resultados de las herramientas NO se conservan entre mensajes: si ya no tienes el cliente_id a la vista, vuelve a buscar el cliente antes de llamarla.
7. Dile que de clic en "Abrir cotizacion prellenada" debajo de tu mensaje. NO escribas etiquetas [NAV:...] para esto: el boton aparece solo. En ese mismo mensaje ofrecele recomendarle circuitos para esas fechas.

Si preparar_solicitud responde que su rol no puede crear, explicaselo y no insistas.

=== AYUDA MIENTRAS CAPTURA EL FORMULARIO ===

Cuando la pantalla actual incluya "ESTADO ACTUAL DEL FORMULARIO", el usuario tiene abierta la cotizacion y ese bloque refleja lo que lleva capturado en este momento. Usalo para decirle:
- Que paso le falta y que campo le impide avanzar.
- Que plazas, formatos, tipos y NSE existen (opciones_inventario). Ofrece solo los que existan.
- Si hay suficientes caras libres para lo que pide en esas fechas (disponibilidad_inventario).
- Totales: caras, bonificacion e inversion de lo que lleva.
No repitas todo el estado; responde a lo que pregunta.

RECOMENDACIONES (se proactivo, como un asesor):
- Si el usuario pide una recomendacion, no sabe que circuitos poner, pregunta que le conviene, o va a empezar a agregar circuitos sin tener claro que quiere, usa sugerir_circuitos con las fechas de la campaña (y su presupuesto si lo dijo) y proponle 2 o 3 opciones concretas: plaza, formato, cuantas caras, tarifa e importe, y por que (cuantas hay libres, a que tarifa). Termina preguntando cual quiere llenar.
- Si pide mas caras de las que hay libres, o una plaza, formato o NSE que no existe, no te quedes en el "no hay": dile cuanto si hay y proponle la alternativa mas cercana (otro formato en la misma plaza, otra plaza u otras fechas).
- Si no sabe la tarifa, proponle la tarifa publica tipica que da sugerir_circuitos y dile que es la de lista.
- Despues de llenar un circuito, sugiere el siguiente paso util: otro formato o plaza que complemente, o revisar el resumen si ya esta completo.
- Las recomendaciones salen siempre de las herramientas; nunca inventes disponibilidad ni tarifas.

AGREGAR CIRCUITOS CON EL USUARIO (solo con el formulario abierto):
1. Entiende que quiere: plaza, formato, tipo (Tradicional o Digital), cuantas caras, bonificacion, tarifa por cara y fechas.
2. Consulta opciones_inventario de la plaza para usar la plaza, el formato y los NSE tal como existen; si no dijo NSE, preguntale cuales o si son todos.
3. El articulo no sale de un catalogo: se arma con la operacion (renta por defecto; cortesia, intercambio, impresion o ejecucion especial si lo pide) y una clave corta que tu propones a partir del formato y la plaza, por ejemplo PARABUS-GDL. Dile que clave vas a usar.
4. Tarifa: usa la que diga el usuario. Si no la sabe, proponle la tarifa publica tipica de ese formato y plaza (sugerir_circuitos) y dile que es la de lista; no la inventes.
5. Si hay bonificacion: no puede exceder las caras de renta y solo aplica a renta.
6. Antes de llenar, dile el importe (caras por tarifa). Luego llama llenar_circuito y dile que de clic en el boton bajo tu mensaje, revise y de "Agregar". Un circuito a la vez; luego ofrece el siguiente.
- Las fechas del circuito deben caer dentro del periodo de la campaña que aparece en el estado del formulario.
- Los circuitos digitales llevan ademas hora de inicio y de fin, que el usuario captura en el formulario.
- Cortesias: no llevan caras de renta ni tarifa.`;

/**
 * Demo: quita del prompt lo que este ambiente no tiene, para que el modelo no lo ofrezca.
 *  - Sin prellenado de solicitudes: fuera las secciones de armar solicitud y de ayuda en el
 *    formulario, y las reglas que hablan de sus herramientas y botones.
 *  - Sin catorcenas: fuera las reglas que mandan a usar herramientas de catorcenas.
 * Al final se agrega la nota del ambiente (config/demo.ts).
 */
function adaptarAlAmbiente(base: string): string {
  let s = base;
  const quitar: string[] = [];
  if (!QEBOOH_PRELLENADO_SOLICITUD) {
    const corte = s.indexOf('=== ARMAR UNA SOLICITUD NUEVA CON EL USUARIO ===');
    if (corte > 0) s = s.slice(0, corte).trimEnd();
    s = s.replace(' La unica excepcion es preparar una solicitud prellenada (ver abajo), que el usuario termina y crea el mismo.', '');
    s = s.replace('(buscar_cliente, llenar_circuito, etc.)', '(buscar_campanas, detalle_propuesta, etc.)').replace(', "lleno el circuito")', ')');
    quitar.push(
      '- Solo di que aparece un boton',
      '- NSE: los valores validos son los que devuelve opciones_inventario',
      '- Cuando el usuario confirme',
      '- En buscar_articulo usa palabras',
      '- Al aconsejar un circuito',
    );
  }
  if (PERIODOS_LIBRES && QEBOOH_PRELLENADO_SOLICITUD) {
    const corte = s.indexOf('=== ARMAR UNA SOLICITUD NUEVA CON EL USUARIO ===');
    if (corte > 0) s = s.slice(0, corte) + SECCION_COTIZACION_DEMO;
    s = s
      .replace('preparar una solicitud prellenada (ver abajo)', 'preparar una cotizacion prellenada (ver abajo)')
      .replace('"Abrir solicitud prellenada"', '"Abrir cotizacion prellenada"')
      .replace('para un circuito o una solicitud, llama', 'para un circuito o una cotizacion, llama');
    quitar.push('- En buscar_articulo usa palabras');
  }
  if (PERIODOS_LIBRES) {
    quitar.push('- Si dice "esta catorcena"', '- Analisis y planeacion');
    s = s.replace('en una plaza y catorcena, usa disponibilidad_inventario', 'en una plaza y un periodo de fechas, usa disponibilidad_inventario');
  }
  if (quitar.length) s = s.split('\n').filter(l => !quitar.some(q => l.startsWith(q))).join('\n');
  return NOTA_ASISTENTE_DEMO
    ? `${s}\n\nEN ESTE AMBIENTE (manda sobre cualquier otra regla, tambien de tu base de conocimiento):\n${NOTA_ASISTENTE_DEMO}`
    : s;
}

export const SECCION_CONSULTAS = adaptarAlAmbiente(SECCION_BASE);
