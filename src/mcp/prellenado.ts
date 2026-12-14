import type { HerramientaMcp } from './tools';
import { herramientasSolicitud, type ContextoChat } from './solicitud';
import { SECCION_BASE, SECCION_COTIZACION_DEMO } from './chat';
import { guardarPrefill, PREFILL_VIDA_HORAS } from './prefill';
import { APP_URL } from '../config/appUrl';
import { PERIODOS_LIBRES, QEBOOH_PRELLENADO_SOLICITUD } from '../config/demo';

/**
 * Prellenado de cotizaciones desde el conector externo (/mcp): Claude y ChatGPT arman la
 * cotización igual que QEBooh.
 *
 * Son las MISMAS herramientas de QEBooh (src/mcp/solicitud.ts) y las MISMAS reglas
 * (src/mcp/chat.ts): aquí solo se adaptan a un cliente que no tiene el chat del front.
 *  - En vez del botón "Abrir cotización prellenada", preparar_solicitud guarda el
 *    prellenado (src/mcp/prefill.ts) y devuelve un enlace al front.
 *  - No se ofrecen las herramientas que necesitan el formulario abierto en pantalla
 *    (agregar_circuitos, llenar_circuito): los circuitos van dentro de preparar_solicitud.
 *
 * Igual que en QEBooh, nada se crea desde aquí: el usuario abre el enlace, revisa y crea.
 * Se enciende y apaga con el mismo interruptor: QEBOOH_PRELLENADO_SOLICITUD.
 */

/** Necesitan el formulario abierto en el navegador del usuario: no aplican fuera de QEBooh. */
const SOLO_CON_FORMULARIO = new Set(['agregar_circuitos', 'llenar_circuito']);

const TITULOS: Record<string, string> = {
  buscar_cliente: 'Buscar cliente',
  usuarios_asignables: 'Usuarios asignables',
  opciones_inventario: 'Opciones de inventario',
  sugerir_circuitos: 'Sugerir circuitos',
  calcular_circuitos: 'Calcular circuitos',
  buscar_articulo: 'Buscar artículo',
  evaluar_circuito: 'Evaluar circuito',
  preparar_solicitud: PERIODOS_LIBRES ? 'Preparar cotización prellenada' : 'Preparar solicitud prellenada',
};

const entre = (s: string, desde: string, hasta: string): string => {
  const i = s.indexOf(desde);
  if (i < 0) return '';
  const j = s.indexOf(hasta, i);
  return (j < 0 ? s.slice(i) : s.slice(i, j)).trim();
};

/** Las reglas de QEBooh para armar una cotización, tal cual, sin la parte del formulario abierto. */
const REGLAS_QEBOOH = PERIODOS_LIBRES
  ? [
      entre(SECCION_COTIZACION_DEMO, '=== ARMAR UNA COTIZACION NUEVA CON EL USUARIO ===', '=== AYUDA MIENTRAS CAPTURA EL FORMULARIO ==='),
      entre(SECCION_COTIZACION_DEMO, 'RECOMENDACIONES (se proactivo, como un asesor):', 'AGREGAR CIRCUITOS (con el formulario abierto):'),
    ].filter(Boolean).join('\n\n')
  : entre(SECCION_BASE, '=== ARMAR UNA SOLICITUD NUEVA CON EL USUARIO ===', '=== AYUDA MIENTRAS CAPTURA EL FORMULARIO ===');

const ADAPTACION =
  'EN ESTE CONECTOR (manda sobre las reglas anteriores): no hay botones, ni formulario abierto, ni etiquetas [NAV:...]. Donde las reglas ' +
  'hablen del boton "Abrir cotizacion prellenada", "Abrir disponibilidad prellenada" o "Abrir solicitud prellenada", aqui es el ENLACE que ' +
  'devuelve preparar_solicitud en "enlace": daselo al usuario como link, tal cual, sin modificarlo. Al abrirlo en QEB con su sesion se abre el ' +
  'formulario prellenado; el lo revisa y lo crea. Tu nunca creas nada en QEB. ' +
  (PERIODOS_LIBRES
    ? 'No existen agregar_circuitos ni llenar_circuito: manda SIEMPRE todos los circuitos dentro de preparar_solicitud. Si despues el usuario ' +
      'quiere cambiar algo (caras, fechas, otro formato), vuelve a llamar preparar_solicitud con todo completo y dale el enlace nuevo. '
    : 'No existen llenar_circuito ni la ayuda dentro del formulario: los circuitos los agrega el usuario en el formulario. ') +
  'Solo di que hay un enlace si en ESTE mensaje llamaste preparar_solicitud y devolvio "enlace". Cuando el usuario confirme lo que propusiste, ' +
  `llama la herramienta en ese mismo mensaje. El enlace caduca en ${PREFILL_VIDA_HORAS} horas y solo lo puede abrir el mismo usuario.`;

const REGLAS = `${REGLAS_QEBOOH}\n\n${ADAPTACION}`;

/** Renglón para las instrucciones del servidor; las reglas completas van en preparar_solicitud. */
export const INSTRUCCION_PRELLENADO =
  `Puedes armar ${PERIODOS_LIBRES ? 'cotizaciones y disponibilidades' : 'solicitudes'} prellenadas con preparar_solicitud: no crea nada, devuelve un ` +
  'enlace que el usuario abre en QEB para revisar y crear. Antes de usarla sigue al pie de la letra las reglas de su descripcion.';

export const herramientasPrellenado: HerramientaMcp[] = !QEBOOH_PRELLENADO_SOLICITUD
  ? []
  : herramientasSolicitud
      .filter(h => !SOLO_CON_FORMULARIO.has(h.name))
      .map(h => ({
        name: h.name,
        title: TITULOS[h.name] || h.name,
        description: h.name === 'preparar_solicitud' ? `${h.description}\n\nREGLAS PARA ARMARLA:\n${REGLAS}` : h.description,
        inputSchema: h.inputSchema,
        async ejecutar(args, usuario) {
          const ctx: ContextoChat = { usuario, acciones: [], formularioAbierto: false };
          const resultado = await h.ejecutar(args, ctx);
          const accion = ctx.acciones.find(a => a.tipo === 'prefill_solicitud');
          if (!accion || accion.tipo !== 'prefill_solicitud') return resultado;

          const { datos } = accion;
          const esDisp = datos.modo === 'disponibilidad';
          const que = esDisp ? 'disponibilidad' : PERIODOS_LIBRES ? 'cotización' : 'solicitud';
          const id = await guardarPrefill(usuario.id, datos);
          const n = datos.circuitos?.length || 0;
          return {
            ...(resultado as Record<string, unknown>),
            enlace: `${APP_URL}${esDisp ? '/propuestas' : '/solicitudes'}?prefill=${id}`,
            instruccion:
              `Dale al usuario el enlace de "enlace" tal cual, como link con el texto "Abrir ${que} prellenada". Al abrirlo en QEB con su sesión ` +
              'se abre el formulario en el paso de circuitos' +
              (n
                ? `, ya con los ${n} circuitos agregados: solo revisa y la crea. Muéstrale el resumen por mes y el total con las cifras de "plan". No le pidas capturar circuitos a mano.`
                : PERIODOS_LIBRES
                  ? '. Aún no lleva circuitos: ofrécele armarle TÚ el plan y darle un enlace nuevo que ya los traiga; no le digas que los capture él.'
                  : '; ahí agrega al menos un circuito y la crea.') +
              (esDisp
                ? ' Al crearla, la propuesta nace con el switch de disponibilidad encendido y se abre su panel para enviarle el enlace al cliente, que es quien elige el inventario.'
                : '') +
              ` El enlace caduca en ${PREFILL_VIDA_HORAS} horas y solo funciona con el usuario que lo pidió.`,
          };
        },
      }));
