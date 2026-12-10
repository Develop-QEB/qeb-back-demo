import { apiGet, apiPost } from './api';
import type { UsuarioMcp } from './auth';
import { ErrorDeUso, consultarDisponibles, dia, directorioClientes, entero, hoyCdmx, normalizar, numero, sumarDias, tablaCatorcenas, texto } from './tools';
import { ROLES_CREAR_SOLICITUD } from '../utils/permissions';
import { PERIODOS_LIBRES } from '../config/demo';

/**
 * Herramientas SOLO de QEBooh (no se exponen en el conector externo /mcp) para
 * ayudar a armar una solicitud nueva.
 *
 * QEBooh nunca crea la solicitud. preparar_solicitud valida lo recopilado y deja
 * una "acción" que el chat del front convierte en el botón "Abrir solicitud
 * prellenada": ese botón escribe el borrador del formulario (mismo formato que su
 * guardado automático) y lo abre en el paso de circuitos. El usuario agrega los
 * circuitos y crea la solicitud con el botón de siempre, así que tarifas, plazas,
 * autorizaciones y validaciones las sigue haciendo el formulario.
 */

type Fila = Record<string, any>;

/** Prellenado de "Nueva solicitud". Lo consume front-qeb/src/lib/solicitudPrefill.ts. */
export interface PrefillSolicitud {
  /** Fila de la tabla cliente tal cual (el front la convierte con el mismo mapeo del formulario). */
  cliente: Fila;
  asignados: { id: number; nombre: string; area: string; puesto: string }[];
  nombreCampania: string;
  descripcion: string;
  notas: string;
  yearInicio: number;
  yearFin: number;
  /** Con catorcenas. */
  catorcenaInicio?: number;
  catorcenaFin?: number;
  /** Demo (PERIODOS_LIBRES): el periodo de la campaña es un rango de meses (1-12). */
  mesInicio?: number;
  mesFin?: number;
  /** Demo: circuitos completos con los que se abre la cotización (ya agregados a la lista). */
  circuitos?: OrdenCircuito[];
  /**
   * Demo: 'disponibilidad' abre el mismo formulario desde Propuestas ("Crear disponibilidad"):
   * la propuesta nace con el switch de disponibilidad encendido y el cliente elige el inventario.
   */
  modo?: 'cotizacion' | 'disponibilidad';
}

/**
 * Orden para llenar el "circuito en captura" del formulario abierto. Lo consume
 * CreateSolicitudModal: selecciona el artículo con su propia lógica (tarifa, plaza,
 * tipo, formato) y pone el resto. El usuario revisa y da "Agregar".
 */
export interface OrdenCircuito {
  articulo: string;
  articuloBf?: string;
  anioInicio?: number;
  catorcenaInicio?: number;
  anioFin?: number;
  catorcenaFin?: number;
  renta?: number;
  bonificacion?: number;
  nse?: string[];
  /** El usuario pidió "todos" los NSE: el formulario selecciona todos los que existan en la plaza. */
  nseTodos?: boolean;
  tarifaPublica?: number;
  /** Demo (artículo manual): plaza, formato y tipo no salen del artículo, se mandan aparte. */
  plaza?: string;
  formato?: string;
  tipo?: 'Tradicional' | 'Digital';
  /** Demo (PERIODOS_LIBRES): fechas del circuito, AAAA-MM-DD. */
  fechaInicio?: string;
  fechaFin?: string;
  /** Para el texto del botón. */
  descripcion?: string;
}

export type AccionChat =
  | { tipo: 'prefill_solicitud'; datos: PrefillSolicitud }
  | { tipo: 'llenar_circuito'; datos: OrdenCircuito }
  /** Demo: varios circuitos completos que el formulario agrega a la lista de una vez. */
  | { tipo: 'agregar_circuitos'; datos: { circuitos: OrdenCircuito[]; total: number; descripcion: string } };

export interface ContextoChat {
  usuario: UsuarioMcp;
  /** Acciones que el front debe ofrecer como botones junto a la respuesta. */
  acciones: AccionChat[];
  /** El usuario tiene abierto el formulario de solicitud (el front manda su estado). */
  formularioAbierto: boolean;
  /** Ya hay un llenar_circuito corriendo en esta respuesta (las herramientas se ejecutan en paralelo). */
  circuitoEnCurso?: boolean;
  /** Herramientas que respondieron bien en esta respuesta (para las redes de seguridad del chat). */
  usadas?: string[];
}

/** Deja una sola acción de cada tipo por respuesta: gana la última. */
function ponerAccion(ctx: ContextoChat, accion: AccionChat): void {
  ctx.acciones = [...ctx.acciones.filter(a => a.tipo !== accion.tipo), accion];
}

export interface HerramientaChat {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  ejecutar(args: Record<string, unknown>, ctx: ContextoChat): Promise<unknown>;
}

const puedeCrear = (rol: string) => ROLES_CREAR_SOLICITUD.has(String(rol || '').trim());

function exigirPermisoCrear(usuario: UsuarioMcp): void {
  if (!puedeCrear(usuario.rol)) {
    throw new ErrorDeUso(
      `Tu rol (${usuario.rol}) no puede crear solicitudes en QEB. Las crean asesores y gerentes comerciales; pídeselo a tu asesor.`,
    );
  }
}

const esAeropuerto = (c: Fila) =>
  String(c.sap_database || '').toUpperCase() === 'UDC' || String(c.card_code || '').trim().toUpperCase().startsWith('UDC');

// ---------------------------------------------------------------------------
// buscar_cliente
// ---------------------------------------------------------------------------

const resumenCliente = (c: Fila) => ({
  cliente_id: c.id,
  cuic: c.CUIC,
  cliente: texto(c.T0_U_Cliente),
  razon_social: texto(c.T0_U_RazonSocial),
  marca: texto(c.T2_U_Marca),
  producto: texto(c.T2_U_Producto),
  categoria: texto(c.T2_U_Categoria),
  agencia: texto(c.T0_U_Agencia),
  asesor: texto(c.ASESOR_U_Asesor || c.T0_U_Asesor),
  unidad_negocio: texto(c.T1_U_UnidadNegocio),
  base_sap: texto(c.sap_database),
  aeropuerto: esAeropuerto(c) || undefined,
});

/** Distancia de edición entre dos palabras (letras cambiadas, de más o de menos). */
function distancia(a: string, b: string): number {
  const fila = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = fila[0];
    fila[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const arriba = fila[j];
      fila[j] = Math.min(fila[j] + 1, fila[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = arriba;
    }
  }
  return fila[b.length];
}

const palabrasDe = (s: unknown) =>
  String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(p => p.length >= 3);

/**
 * Clientes con nombre PARECIDO a lo que escribió el usuario, para cuando la búsqueda
 * exacta no encuentra nada (un error de dedo: "Salaria" por "Solaria"). Compara palabra
 * por palabra contra nombre, razón social y marca; tolera 1 letra en palabras cortas y 2
 * en largas. Devuelve los mejores, primero los que coinciden en más palabras.
 */
async function clientesParecidos(usuario: UsuarioMcp, busqueda: string): Promise<Fila[]> {
  const buscadas = palabrasDe(busqueda);
  if (!buscadas.length) return [];
  const dir = await directorioClientes(usuario);
  const puntuados: { c: Fila; aciertos: number; error: number }[] = [];
  for (const c of dir.porId.values()) {
    const propias = [...new Set([...palabrasDe(c.T0_U_Cliente), ...palabrasDe(c.T0_U_RazonSocial), ...palabrasDe(c.T2_U_Marca)])];
    let aciertos = 0;
    let error = 0;
    for (const b of buscadas) {
      const tolerancia = b.length >= 7 ? 2 : 1;
      let mejor = Infinity;
      for (const p of propias) {
        if (Math.abs(p.length - b.length) > tolerancia) continue;
        mejor = Math.min(mejor, distancia(b, p));
      }
      if (mejor <= tolerancia) { aciertos++; error += mejor; }
    }
    if (aciertos > 0) puntuados.push({ c, aciertos, error });
  }
  return puntuados
    .sort((x, y) => y.aciertos - x.aciertos || x.error - y.error || String(x.c.T0_U_Cliente).localeCompare(String(y.c.T0_U_Cliente)))
    .slice(0, 8)
    .map(x => x.c);
}

const buscarCliente: HerramientaChat = {
  name: 'buscar_cliente',
  description:
    'Busca clientes de QEB por nombre comercial, razón social, marca o CUIC, para armar una solicitud. Un mismo cliente suele tener ' +
    'varios registros (uno por marca/producto o por base SAP): cada uno tiene su propio cliente_id. Si hay más de uno que encaje, ' +
    'muéstralos y pregunta cuál es; nunca elijas por el usuario.',
  inputSchema: {
    type: 'object',
    properties: { busqueda: { type: 'string', description: 'Nombre, razón social, marca o CUIC. P. ej. "Sephora".' } },
    required: ['busqueda'],
    additionalProperties: false,
  },
  async ejecutar(args, { usuario }) {
    const busqueda = texto(args.busqueda, 80);
    if (!busqueda || busqueda.length < 2) throw new ErrorDeUso('Escribe al menos 2 letras del cliente.');
    const r = await apiGet<{ data: Fila[] }>(usuario, '/clientes/full', { search: busqueda });
    const filas = r.data || [];
    if (filas.length === 0) {
      // Nada exacto: puede ser un error de dedo. Se ofrecen los de nombre parecido.
      const parecidos = await clientesParecidos(usuario, busqueda);
      if (parecidos.length) {
        return {
          total: 0,
          parecidos: parecidos.map(resumenCliente),
          nota: `No hay ningún cliente que se llame exactamente "${busqueda}", pero estos tienen un nombre parecido. Pregúntale al usuario si se refiere a alguno (di el nombre correcto); no elijas por él ni digas que el cliente no existe.`,
        };
      }
    }
    return {
      total: filas.length,
      clientes: filas.slice(0, 20).map(resumenCliente),
      nota: filas.length > 20 ? `Hay ${filas.length} coincidencias; se muestran 20. Pide más detalle (marca, producto o CUIC).` : undefined,
    };
  },
};

// ---------------------------------------------------------------------------
// usuarios_asignables
// ---------------------------------------------------------------------------

/** Usuarios que el formulario deja asignar a este usuario (su equipo; todos si es admin). */
async function asignables(usuario: UsuarioMcp): Promise<Fila[]> {
  const r = await apiGet<{ data: Fila[] }>(usuario, '/solicitudes/users', { filterByTeam: true });
  return r.data || [];
}

const usuariosAsignables: HerramientaChat = {
  name: 'usuarios_asignables',
  description:
    'Lista las personas que el usuario puede asignar a una solicitud (las de su equipo de trabajo). El usuario que crea la solicitud ' +
    'queda asignado siempre; esta lista es para agregar a otros.',
  inputSchema: {
    type: 'object',
    properties: { busqueda: { type: 'string', description: 'Opcional: parte del nombre, área o puesto.' } },
    additionalProperties: false,
  },
  async ejecutar(args, { usuario }) {
    const q = normalizar(String(args.busqueda || ''));
    const todos = await asignables(usuario);
    const filtrados = q ? todos.filter(u => normalizar(`${u.nombre} ${u.area} ${u.puesto}`).includes(q)) : todos;
    return {
      total: filtrados.length,
      usuarios: filtrados.slice(0, 40).map(u => ({ id: u.id, nombre: texto(u.nombre), area: texto(u.area), puesto: texto(u.puesto) })),
      nota: filtrados.length > 40 ? 'Hay más; filtra por nombre.' : undefined,
    };
  },
};

// ---------------------------------------------------------------------------
// buscar_articulo (catálogo de SAP)
// ---------------------------------------------------------------------------

// Primero SAP_API_URL (la que usa el back para clientes); si no responde, la pública
// que usa el formulario del front (VITE_SAP_URL por defecto).
const SAP_URLS = [...new Set([process.env.SAP_API_URL, 'https://sap.qeb.mx'].filter(Boolean).map(u => String(u).replace(/\/+$/, '')))];
let articulosCache: { filas: Fila[]; hasta: number } | null = null;
let articulosEnCurso: Promise<Fila[]> | null = null;

async function descargarArticulos(): Promise<Fila[]> {
  let ultimo: unknown;
  for (const base of SAP_URLS) {
    try {
      const resp = await fetch(`${base}/articulos`, { signal: AbortSignal.timeout(30_000) });
      if (!resp.ok) throw new Error(`SAP (${base}) respondió ${resp.status}`);
      const json: any = await resp.json();
      return (json?.value || json || []).filter((a: Fila) => a?.ItemCode);
    } catch (e) {
      ultimo = e;
    }
  }
  throw ultimo;
}

/** Catálogo de artículos de SAP (1.4 MB): 10 min en memoria y una sola descarga a la vez. */
async function catalogoArticulos(): Promise<Fila[]> {
  if (articulosCache && articulosCache.hasta > Date.now()) return articulosCache.filas;
  if (!articulosEnCurso) {
    articulosEnCurso = descargarArticulos()
      .then(filas => {
        articulosCache = { filas, hasta: Date.now() + 10 * 60 * 1000 };
        return filas;
      })
      .finally(() => { articulosEnCurso = null; });
  }
  try {
    return await articulosEnCurso;
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } };
    console.warn(`[QEBooh] catálogo SAP no disponible: ${err.name} ${err.message} ${err.cause?.code || ''}`);
    if (articulosCache) return articulosCache.filas; // vencido, pero mejor que nada
    throw new ErrorDeUso('No pude consultar el catálogo de artículos de SAP en este momento. Intenta de nuevo en un minuto.');
  }
}

function clasificar(code: string): string {
  const c = code.toUpperCase();
  if (c.startsWith('RT')) return 'renta';
  if (c.startsWith('BF') || (c.startsWith('CF') && !/^CF-\d/.test(c))) return 'bonificación';
  if (c.startsWith('CT')) return 'cortesía';
  if (c.startsWith('IM')) return 'impresión';
  if (c.startsWith('IN')) return 'intercambio';
  return 'otro';
}

const buscarArticulo: HerramientaChat = {
  name: 'buscar_articulo',
  description:
    'Busca artículos del catálogo de SAP (los que se eligen en "Artículo SAP" al agregar un circuito) por código o descripción: ' +
    'formato, plaza o tipo, p. ej. "parabus cdmx", "digital monterrey", "RT-P1". Devuelve código, descripción, tipo de artículo y ' +
    'tarifa pública. Úsala para recomendar qué artículo elegir; el usuario lo selecciona en el formulario y este calcula el resto.',
  inputSchema: {
    type: 'object',
    properties: {
      busqueda: { type: 'string', description: 'Palabras a buscar en código o descripción. Todas deben aparecer.' },
      incluir_bonificacion: { type: 'boolean', description: 'Incluir artículos de bonificación (BF/CF). Por defecto no.' },
    },
    required: ['busqueda'],
    additionalProperties: false,
  },
  async ejecutar(args) {
    // Cada palabra acepta sus variantes: el catálogo escribe "CDMX", "DF" o "MEXICO" según el artículo.
    const variantes: Record<string, string[]> = {
      cdmx: ['cdmx', 'mexico'], df: ['cdmx', 'mexico'], mexico: ['cdmx', 'mexico'],
      gdl: ['gdl', 'guadalajara'], guadalajara: ['gdl', 'guadalajara'],
      mty: ['mty', 'monterrey'], monterrey: ['mty', 'monterrey'],
      parabuses: ['parabus'],
    };
    const palabras = String(args.busqueda || '')
      .split(/\s+/)
      .map(p => normalizar(p))
      // Fuera precios y cantidades ("4500", "$9,190", "80"): no están en el código ni en la descripción.
      // (Se conservan números de circuito tipo "01", "02", que sí van en el código.)
      .filter(p => p.length >= 2 && !(/^\d{2,}$/.test(p) && !/^0\d$/.test(p)))
      .map(p => variantes[p] || [p]);
    if (palabras.length === 0) throw new ErrorDeUso('Indica qué buscar, p. ej. "parabus guadalajara".');
    const conBonif = args.incluir_bonificacion === true;
    const todos = await catalogoArticulos();
    const hallados = todos.filter(a => {
      const tipo = clasificar(a.ItemCode);
      if (!conBonif && tipo === 'bonificación') return false;
      const hay = normalizar(`${a.ItemCode} ${a.ItemName}`);
      return palabras.every(opciones => opciones.some(p => hay.includes(p)));
    });
    // Renta primero: es lo que se busca casi siempre; cortesías e impresiones al final.
    const orden = ['renta', 'otro', 'intercambio', 'bonificación', 'impresión', 'cortesía'];
    hallados.sort((a, b) => orden.indexOf(clasificar(a.ItemCode)) - orden.indexOf(clasificar(b.ItemCode)) || String(a.ItemCode).localeCompare(String(b.ItemCode)));
    return {
      total: hallados.length,
      articulos: hallados.slice(0, 15).map(a => ({
        codigo: a.ItemCode,
        descripcion: texto(a.ItemName, 120),
        tipo_articulo: clasificar(a.ItemCode),
        digital: a.ItemCode.toUpperCase().includes('DIG') || undefined,
        tarifa_publica: numero(a.U_IMU_PublicPrice) || undefined,
      })),
      nota:
        (hallados.length > 15 ? `Hay ${hallados.length}; se muestran 15. Afina la búsqueda. ` : '') +
        'Algunos artículos digitales no están habilitados en el formulario; si no aparece al buscarlo ahí, no está disponible.',
    };
  },
};

// ---------------------------------------------------------------------------
// evaluar_circuito (¿pedirá autorización DG/DCM?)
// ---------------------------------------------------------------------------

const evaluarCircuito: HerramientaChat = {
  name: 'evaluar_circuito',
  description:
    'Calcula si un circuito requerirá autorización de Dirección (DG y/o DCM) según tarifa, caras y plaza, con la misma regla que usa ' +
    'el formulario al agregarlo. No guarda nada. Úsala cuando el usuario pregunte si un circuito irá a autorización.',
  inputSchema: {
    type: 'object',
    properties: {
      articulo: { type: 'string', description: 'Código del artículo SAP.' },
      formato: { type: 'string', description: 'Formato, p. ej. PARABUS.' },
      tipo: { type: 'string', enum: ['Tradicional', 'Digital'] },
      plaza: { type: 'string', description: 'Plaza o estado del circuito.' },
      ciudades: { type: 'string', description: 'Opcional: ciudades separadas por coma.' },
      caras: { type: 'integer', minimum: 0, description: 'Caras de renta.' },
      bonificacion: { type: 'integer', minimum: 0, description: 'Caras bonificadas (0 si no hay).' },
      tarifa_publica: { type: 'number', minimum: 0, description: 'Tarifa por cara.' },
      base_sap: { type: 'string', description: 'Opcional: base SAP del cliente (CIMU, TRADE...).' },
    },
    required: ['formato', 'caras', 'tarifa_publica'],
    additionalProperties: false,
  },
  async ejecutar(args, { usuario }) {
    const caras = entero(args.caras, 'caras', 0, 100000) ?? 0;
    const bonificacion = entero(args.bonificacion, 'bonificacion', 0, 100000) ?? 0;
    const tarifa = Number(args.tarifa_publica) || 0;
    const r = await apiPost<{ data: Fila }>(usuario, '/solicitudes/evaluar-autorizacion', {
      articulo: texto(args.articulo, 60) || null,
      formato: texto(args.formato, 120),
      tipo: args.tipo || null,
      estado: texto(args.plaza, 80) || null,
      ciudad: texto(args.ciudades, 400) || null,
      caras,
      bonificacion,
      costo: Math.round(tarifa * caras * 100) / 100,
      tarifa_publica: tarifa,
      sap_database: texto(args.base_sap, 20) || null,
    });
    const d = r.data || {};
    return {
      importe: Math.round(tarifa * caras * 100) / 100,
      autorizacion_dg: d.autorizacion_dg,
      autorizacion_dcm: d.autorizacion_dcm,
      requiere_autorizacion: [d.autorizacion_dg, d.autorizacion_dcm].some(x => x && x !== 'aprobado'),
      detalle: d.motivo || d.razon || d.detalle || undefined,
    };
  },
};

// ---------------------------------------------------------------------------
// preparar_solicitud
// ---------------------------------------------------------------------------

const prepararSolicitud: HerramientaChat = {
  name: 'preparar_solicitud',
  description:
    'Prepara una solicitud nueva PRELLENADA con cliente, asignados, campaña y periodo en catorcenas. NO crea la solicitud: valida los ' +
    'datos y hace aparecer bajo tu respuesta el botón "Abrir solicitud prellenada", que abre el formulario en el paso de circuitos. ' +
    'Ahí el usuario agrega los circuitos y crea la solicitud. Llámala solo cuando tengas TODOS los datos confirmados por el usuario: ' +
    'cliente_id (de buscar_cliente), nombre de campaña, catorcena y año de inicio y fin, Descripción Tráfico y Notas Dirección. ' +
    'Los periodos mensuales y los clientes de aeropuerto (UDC) no se pueden prellenar.',
  inputSchema: {
    type: 'object',
    properties: {
      cliente_id: { type: 'integer', minimum: 1, description: 'cliente_id elegido de buscar_cliente.' },
      nombre_campania: { type: 'string', description: 'Nombre de la campaña.' },
      anio_inicio: { type: 'integer' },
      catorcena_inicio: { type: 'integer', minimum: 1, maximum: 26 },
      anio_fin: { type: 'integer', description: 'Si se omite, igual a anio_inicio.' },
      catorcena_fin: { type: 'integer', minimum: 1, maximum: 26, description: 'Si se omite, igual a catorcena_inicio.' },
      descripcion: { type: 'string', description: 'Campo "Descripción Tráfico" (obligatorio): indicaciones para Tráfico.' },
      notas: { type: 'string', description: 'Campo "Notas Dirección" (obligatorio): contexto para Dirección.' },
      asignados_ids: {
        type: 'array',
        items: { type: 'integer' },
        description: 'Opcional: ids de usuarios_asignables a agregar. El usuario actual se asigna siempre.',
      },
    },
    required: ['cliente_id', 'nombre_campania', 'anio_inicio', 'catorcena_inicio', 'descripcion', 'notas'],
    additionalProperties: false,
  },
  async ejecutar(args, ctx) {
    const { usuario } = ctx;
    exigirPermisoCrear(usuario);

    // --- campaña ---
    const nombre = String(args.nombre_campania || '').trim();
    const descripcion = String(args.descripcion || '').trim();
    const notas = String(args.notas || '').trim();
    if (!nombre) throw new ErrorDeUso('Falta el nombre de la campaña.');
    if (nombre.length > 200) throw new ErrorDeUso('El nombre de la campaña es demasiado largo (máximo 200 caracteres).');
    if (!descripcion) throw new ErrorDeUso('Falta la Descripción Tráfico; es obligatoria en el formulario.');
    if (!notas) throw new ErrorDeUso('Faltan las Notas Dirección; son obligatorias en el formulario.');
    if (descripcion.length > 2000 || notas.length > 2000) throw new ErrorDeUso('Descripción y notas deben tener máximo 2000 caracteres.');

    // --- periodo ---
    const yearInicio = entero(args.anio_inicio, 'anio_inicio', 2020, 2100) as number;
    const catorcenaInicio = entero(args.catorcena_inicio, 'catorcena_inicio', 1, 26) as number;
    const yearFin = entero(args.anio_fin, 'anio_fin', 2020, 2100) ?? yearInicio;
    const catorcenaFin = entero(args.catorcena_fin, 'catorcena_fin', 1, 26) ?? catorcenaInicio;
    if (yearInicio === undefined || catorcenaInicio === undefined) throw new ErrorDeUso('Falta la catorcena y el año de inicio.');
    if (yearFin * 100 + catorcenaFin < yearInicio * 100 + catorcenaInicio) {
      throw new ErrorDeUso('La catorcena de fin no puede ser anterior a la de inicio.');
    }
    const cats = await tablaCatorcenas(usuario);
    const buscarCat = (a: number, n: number) => cats.find(c => Number(c.a_o) === a && Number(c.numero_catorcena) === n);
    const ini = buscarCat(yearInicio, catorcenaInicio);
    const fin = buscarCat(yearFin, catorcenaFin);
    if (!ini || !fin) {
      throw new ErrorDeUso(`No existe en QEB la catorcena ${!ini ? `${catorcenaInicio}/${yearInicio}` : `${catorcenaFin}/${yearFin}`}.`);
    }
    // Las fechas de la tabla están corridas +1 día: la vigente es la que contiene "mañana".
    const manana = sumarDias(hoyCdmx(), 1);
    const yaPaso = dia(fin.fecha_fin) < manana;
    const empezoYa = dia(ini.fecha_inicio) <= manana;

    // --- cliente ---
    let cliente: Fila;
    try {
      cliente = (await apiGet<{ data: Fila }>(usuario, `/clientes/${entero(args.cliente_id, 'cliente_id', 1, 2_000_000_000)}`)).data;
    } catch {
      throw new ErrorDeUso('No existe ese cliente_id. Búscalo de nuevo con buscar_cliente.');
    }
    if (!cliente?.id) throw new ErrorDeUso('No existe ese cliente_id. Búscalo de nuevo con buscar_cliente.');
    if (esAeropuerto(cliente)) {
      throw new ErrorDeUso('Es un cliente de aeropuerto (UDC): usa periodos mensuales y no se puede prellenar. Créala directo en el formulario.');
    }

    // --- asignados (el usuario actual siempre, como hace el formulario) ---
    const equipo = await asignables(usuario);
    const yo = equipo.find(u => Number(u.id) === usuario.id);
    const asignados = [{ id: usuario.id, nombre: usuario.nombre, area: String(yo?.area || ''), puesto: String(yo?.puesto || '') }];
    const pedidos = Array.isArray(args.asignados_ids) ? [...new Set(args.asignados_ids.map(Number))] : [];
    const desconocidos: number[] = [];
    for (const id of pedidos) {
      if (id === usuario.id) continue;
      const u = equipo.find(x => Number(x.id) === id);
      if (!u) desconocidos.push(id);
      else asignados.push({ id: u.id, nombre: String(u.nombre), area: String(u.area || ''), puesto: String(u.puesto || '') });
    }
    if (desconocidos.length) {
      throw new ErrorDeUso(`No puedes asignar a los usuarios ${desconocidos.join(', ')}: no están en tu equipo. Usa usuarios_asignables.`);
    }

    const datos: PrefillSolicitud = {
      cliente,
      asignados,
      nombreCampania: nombre,
      descripcion,
      notas,
      yearInicio,
      catorcenaInicio,
      yearFin,
      catorcenaFin,
    };
    ponerAccion(ctx, { tipo: 'prefill_solicitud', datos });

    return {
      listo: true,
      instruccion:
        'Dile al usuario que dé clic en el botón "Abrir solicitud prellenada" que aparece debajo de tu respuesta. El formulario se abre en el ' +
        'paso de circuitos; ahí debe agregar al menos un circuito y luego crear la solicitud. Ofrécele ayuda con los circuitos.',
      resumen: {
        cliente: resumenCliente(cliente),
        campania: nombre,
        periodo: `Cat ${catorcenaInicio}/${yearInicio}` + (yearFin !== yearInicio || catorcenaFin !== catorcenaInicio ? ` a Cat ${catorcenaFin}/${yearFin}` : ''),
        asignados: asignados.map(a => a.nombre),
      },
      advertencia: yaPaso
        ? 'Ese periodo ya terminó. Confírmalo con el usuario antes de que la cree.'
        : empezoYa
          ? 'Ese periodo ya empezó o empieza mañana; el inventario puede estar comprometido.'
          : undefined,
    };
  },
};

// ---------------------------------------------------------------------------
// opciones_inventario (formatos, tipos y NSE que existen en una plaza)
// ---------------------------------------------------------------------------

const CDMX_AM = 'Ciudad de México / AM';
let filtrosCache: { datos: Fila; hasta: number } | null = null;

async function filtrosInventario(usuario: UsuarioMcp): Promise<Fila> {
  if (filtrosCache && filtrosCache.hasta > Date.now()) return filtrosCache.datos;
  const r = await apiGet<{ data: Fila }>(usuario, '/solicitudes/inventario-filters');
  filtrosCache = { datos: r.data || {}, hasta: Date.now() + 10 * 60 * 1000 };
  return filtrosCache.datos;
}

/** Plaza como la muestra el formulario → sus estados y ciudades. */
async function resolverPlaza(usuario: UsuarioMcp, pedida: string): Promise<{ plaza: string; estados: string[]; ciudades: string[] }> {
  const n = normalizar(pedida);
  if (['cdmx', 'df', 'cdmxam', 'ciudaddemexico', 'ciudaddemexicoam', 'mexico'].includes(n)) {
    return { plaza: CDMX_AM, estados: ['Ciudad de México', 'Estado de México'], ciudades: [] };
  }
  const f = await filtrosInventario(usuario);
  const plazas: Fila[] = Array.isArray(f.plazas) ? f.plazas : [];
  const alias: Record<string, string> = { gdl: 'guadalajara', mty: 'monterrey', edomex: 'estadodemexico' };
  const buscada = alias[n] || n;
  const p = plazas.find(x => normalizar(x.plaza) === buscada) || plazas.find(x => normalizar(x.plaza).includes(buscada) && buscada.length >= 3);
  if (!p) {
    throw new ErrorDeUso(`No existe la plaza "${pedida}". Plazas: ${CDMX_AM}, ${plazas.map(x => x.plaza).join(', ')}.`);
  }
  return { plaza: p.plaza, estados: p.estados || [], ciudades: p.ciudades || [] };
}

const opcionesInventario: HerramientaChat = {
  name: 'opciones_inventario',
  description:
    'Dice qué formatos, tipos (Tradicional/Digital) y niveles socioeconómicos (NSE) existen en el inventario de una plaza, y sus ciudades. ' +
    'Úsala antes de proponer el NSE o el formato de un circuito, para ofrecer solo opciones que existen ahí.',
  inputSchema: {
    type: 'object',
    properties: { plaza: { type: 'string', description: 'Plaza, p. ej. "CDMX", "Guadalajara", "Monterrey".' } },
    required: ['plaza'],
    additionalProperties: false,
  },
  async ejecutar(args, { usuario }) {
    const pl = await resolverPlaza(usuario, String(args.plaza || ''));
    // OJO: el endpoint lee "estado" (singular, separado por comas).
    const r = await apiGet<{ data: Fila }>(usuario, '/solicitudes/inventario-options', { estado: pl.estados.join(',') });
    const d = r.data || {};
    return { plaza: pl.plaza, ciudades: pl.ciudades, formatos: d.formatos || [], tipos: d.tipos || [], nse: d.nse || [] };
  },
};

// ---------------------------------------------------------------------------
// llenar_circuito
// ---------------------------------------------------------------------------

const llenarCircuito: HerramientaChat = {
  name: 'llenar_circuito',
  description:
    'Llena el circuito en captura del formulario de solicitud ABIERTO. Hace aparecer bajo tu respuesta un botón; al darle clic, el ' +
    'formulario selecciona el artículo con su propia lógica (tarifa, plaza, tipo, formato, ciudades) y pone periodo, caras, bonificación ' +
    'y NSE. El usuario revisa y da "Agregar". Solo el artículo es obligatorio: con solo él funciona como "usar este artículo". ' +
    'Para varias catorcenas da inicio y fin (el formulario usa modo masivo y crea un circuito por catorcena). ' +
    'Si hay bonificación hace falta el artículo de bonificación (BF); si no lo das, se usa el BF equivalente al artículo cuando existe.',
  inputSchema: {
    type: 'object',
    properties: {
      articulo: { type: 'string', description: 'Código del artículo SAP de renta (de buscar_articulo).' },
      catorcena_inicio: { type: 'integer', minimum: 1, maximum: 26 },
      anio_inicio: { type: 'integer' },
      catorcena_fin: { type: 'integer', minimum: 1, maximum: 26, description: 'Para un rango de catorcenas. Omitir si es una sola.' },
      anio_fin: { type: 'integer' },
      caras: { type: 'integer', minimum: 0, description: 'Caras de renta por catorcena.' },
      bonificacion: { type: 'integer', minimum: 0, description: 'Caras bonificadas por catorcena (no más que las de renta).' },
      articulo_bf: { type: 'string', description: 'Código del artículo de bonificación (BF/CF), si hay bonificación.' },
      nse: {
        type: 'array',
        items: { type: 'string' },
        description: 'NSE exactamente como los da opciones_inventario (p. ej. "ABC+", "CD"). Si el usuario dice "todos", manda ["todos"].',
      },
      tarifa_publica: { type: 'number', minimum: 0, description: 'Solo si el usuario quiere una tarifa distinta a la del artículo.' },
    },
    required: ['articulo'],
    additionalProperties: false,
  },
  async ejecutar(args, ctx) {
    if (!ctx.formularioAbierto) {
      throw new ErrorDeUso('El usuario no tiene abierto el formulario de solicitud. Primero debe abrirlo (o prepara la solicitud con preparar_solicitud).');
    }
    const catalogo = await catalogoArticulos();
    const codigo = String(args.articulo || '').trim().toUpperCase();
    const art = catalogo.find(a => String(a.ItemCode).toUpperCase() === codigo);
    if (!art) throw new ErrorDeUso(`No existe el artículo ${codigo}. Búscalo con buscar_articulo.`);
    const tipoArt = clasificar(art.ItemCode);
    if (tipoArt === 'bonificación') throw new ErrorDeUso(`${art.ItemCode} es de bonificación; va en articulo_bf, no como artículo principal.`);

    const caras = entero(args.caras, 'caras', 0, 100000);
    const bonificacion = entero(args.bonificacion, 'bonificacion', 0, 100000);
    if (tipoArt === 'renta' && caras !== undefined && bonificacion !== undefined && bonificacion > 0 && caras === 0) {
      throw new ErrorDeUso('No puede haber bonificación sin caras de renta.');
    }
    if (tipoArt === 'renta' && caras !== undefined && bonificacion !== undefined && bonificacion > caras) {
      throw new ErrorDeUso('La bonificación no puede ser mayor que las caras de renta.');
    }

    // Artículo de bonificación: el indicado, o el equivalente BF-<resto del código> si existe.
    let articuloBf: string | undefined;
    let bfAutomatico = false;
    if ((bonificacion || 0) > 0 && tipoArt !== 'cortesía') {
      const pedido = String(args.articulo_bf || '').trim().toUpperCase();
      if (pedido) {
        const bf = catalogo.find(a => String(a.ItemCode).toUpperCase() === pedido);
        if (!bf || clasificar(bf.ItemCode) !== 'bonificación') throw new ErrorDeUso(`${pedido} no es un artículo de bonificación (BF/CF).`);
        articuloBf = bf.ItemCode;
      } else {
        const candidato = `BF-${art.ItemCode.split('-').slice(1).join('-')}`.toUpperCase();
        const bf = catalogo.find(a => String(a.ItemCode).toUpperCase() === candidato);
        if (!bf) {
          throw new ErrorDeUso(`Falta el artículo de bonificación y no hay un ${candidato}. Búscalo con buscar_articulo (incluir_bonificacion: true) y pregúntale al usuario.`);
        }
        articuloBf = bf.ItemCode;
        bfAutomatico = true;
      }
    }

    // Periodo
    const cIni = entero(args.catorcena_inicio, 'catorcena_inicio', 1, 26);
    const aIni = entero(args.anio_inicio, 'anio_inicio', 2020, 2100);
    const cFin = entero(args.catorcena_fin, 'catorcena_fin', 1, 26);
    const aFin = entero(args.anio_fin, 'anio_fin', 2020, 2100);
    if ((cIni === undefined) !== (aIni === undefined)) throw new ErrorDeUso('Da la catorcena y el año de inicio juntos.');
    if (cFin !== undefined && cIni === undefined) throw new ErrorDeUso('catorcena_fin requiere catorcena_inicio.');
    if (cIni !== undefined && aIni !== undefined && cFin !== undefined) {
      const finTotal = (aFin ?? aIni) * 100 + cFin;
      if (finTotal < aIni * 100 + cIni) throw new ErrorDeUso('La catorcena de fin no puede ser anterior a la de inicio.');
    }

    const nsePedido = Array.isArray(args.nse) ? args.nse.map(x => String(x).trim()).filter(Boolean).slice(0, 10) : [];
    const nseTodos = nsePedido.some(n => /^(todos|todas|all|cualquiera|cualquier|\*)$/i.test(n));
    const nse = nseTodos ? undefined : nsePedido;
    const tarifa = args.tarifa_publica !== undefined ? Number(args.tarifa_publica) : undefined;
    if (tarifa !== undefined && (!Number.isFinite(tarifa) || tarifa < 0)) throw new ErrorDeUso('tarifa_publica inválida.');

    const datos: OrdenCircuito = {
      articulo: art.ItemCode,
      articuloBf,
      catorcenaInicio: cIni,
      anioInicio: aIni,
      catorcenaFin: cFin,
      anioFin: cFin !== undefined ? (aFin ?? aIni) : undefined,
      renta: caras,
      bonificacion,
      nse: nse && nse.length ? nse : undefined,
      nseTodos: nseTodos || undefined,
      tarifaPublica: tarifa,
      descripcion: [
        art.ItemCode,
        caras !== undefined ? `${caras} caras` : '',
        bonificacion ? `+${bonificacion} bonif.` : '',
        cIni !== undefined ? `Cat ${cIni}${cFin !== undefined && (cFin !== cIni || (aFin ?? aIni) !== aIni) ? `-${cFin}` : ''}/${aFin ?? aIni}` : '',
      ].filter(Boolean).join(' · '),
    };
    ponerAccion(ctx, { tipo: 'llenar_circuito', datos });

    return {
      listo: true,
      instruccion:
        'Dile que dé clic en el botón que aparece debajo de tu respuesta para llenar el circuito en el formulario, que revise los campos ' +
        'y dé "Agregar". Lo que no se llenó (p. ej. NSE o periodo) lo completa ahí.',
      articulo: { codigo: art.ItemCode, descripcion: texto(art.ItemName, 120), tipo_articulo: tipoArt, tarifa_publica: numero(art.U_IMU_PublicPrice) },
      articulo_bf: articuloBf,
      aviso: bfAutomatico ? `Se usará ${articuloBf} como artículo de bonificación; menciónaselo al usuario.` : undefined,
      sin_llenar: [
        cIni === undefined ? 'periodo' : '',
        caras === undefined && tipoArt !== 'cortesía' ? 'caras' : '',
        !nseTodos && (!nse || !nse.length) ? 'NSE' : '',
      ].filter(Boolean),
    };
  },
};

// ---------------------------------------------------------------------------
// Demo (PERIODOS_LIBRES): cotizaciones por fechas y artículo capturado a mano
// ---------------------------------------------------------------------------
// En el demo la "solicitud" se llama Cotización en pantalla, no hay catorcenas (el
// periodo de la campaña es un rango de meses y cada circuito lleva fechas libres),
// no hay catálogo de artículos (se captura operación + clave) ni autorizaciones.

const fechaValida = (v: unknown, nombre: string): string | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  const s = String(v).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || isNaN(Date.parse(s))) throw new ErrorDeUso(`${nombre} debe ser una fecha AAAA-MM-DD.`);
  return s;
};

const MESES_TXT = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

const MAX_CIRCUITOS_LOTE = 40;
const MAX_RENGLONES_LOTE = 120;

const ITEM_CIRCUITO = {
  type: 'object',
  properties: {
    plaza: { type: 'string', description: 'Plaza, p. ej. "GUADALAJARA".' },
    formato: { type: 'string', description: 'Formato como existe en el inventario, p. ej. "PARABÚS".' },
    tipo: { type: 'string', enum: ['Tradicional', 'Digital'] },
    caras: {
      type: 'integer',
      minimum: 1,
      description: 'Caras de renta POR MES de este circuito. Es la cantidad completa de ese formato: "8 espectaculares" es UN circuito con caras 8, no 8 circuitos de 1.',
    },
    bonificacion: { type: 'integer', minimum: 0, description: 'Caras bonificadas por mes (no más que las de renta). Por defecto 0.' },
    tarifa_publica: { type: 'number', minimum: 0, description: 'Tarifa por cara por mes. Si se omite, se usa la tarifa pública típica del inventario.' },
    nse: { type: 'array', items: { type: 'string' }, description: 'NSE como los da opciones_inventario. Si se omite, todos los de la plaza.' },
    fecha_inicio: { type: 'string', description: 'Inicio, AAAA-MM-DD.' },
    fecha_fin: { type: 'string', description: 'Fin, AAAA-MM-DD. Si abarca varios meses, el sistema crea un circuito por mes.' },
    operacion: { type: 'string', enum: ['RT', 'IN', 'ES'], description: 'Por defecto RT (renta).' },
    clave: { type: 'string', description: 'Opcional: clave del artículo. Si se omite se arma con formato y plaza, p. ej. PARABUS-GDL.' },
  },
  required: ['plaza', 'formato', 'tipo', 'caras', 'fecha_inicio', 'fecha_fin'],
  additionalProperties: false,
};

const PROP_CIRCUITOS = {
  type: 'array',
  minItems: 1,
  maxItems: MAX_CIRCUITOS_LOTE,
  items: ITEM_CIRCUITO,
  description: 'TODOS los circuitos en una sola llamada. Uno por combinación de plaza, formato y tipo, con las fechas completas (el sistema los parte por mes).',
};

const prepararCotizacion: HerramientaChat = {
  name: 'preparar_solicitud',
  description:
    'Prepara una cotización nueva PRELLENADA con cliente, asignados, campaña y periodo. NO la crea: valida los datos y hace aparecer ' +
    'bajo tu respuesta el botón "Abrir cotización prellenada", que abre el formulario en el paso de circuitos. Ahí el usuario agrega ' +
    'los circuitos y la crea. Llámala solo cuando tengas TODOS los datos confirmados por el usuario: cliente_id (de buscar_cliente), ' +
    'nombre de campaña, fecha de inicio y de fin, Descripción Tráfico y Notas Dirección. El periodo de la campaña se maneja por meses ' +
    'completos: se toman los meses que tocan las fechas dadas; las fechas exactas van en cada circuito.',
  inputSchema: {
    type: 'object',
    properties: {
      cliente_id: { type: 'integer', minimum: 1, description: 'cliente_id elegido de buscar_cliente.' },
      modo: {
        type: 'string',
        enum: ['cotizacion', 'disponibilidad'],
        description:
          'OBLIGATORIO y lo decide el USUARIO, no tú: solo mándalo si en la conversación el usuario dijo textualmente "cotización" o ' +
          '"disponibilidad" como respuesta a qué quiere armar. Si no lo ha dicho, NO llames esta herramienta: pregúntale primero ' +
          '"¿La armo como cotización o como disponibilidad?". "cotizacion": cotización normal, se reserva el inventario en Propuestas. ' +
          '"disponibilidad": se crea desde Propuestas con el switch de disponibilidad encendido y el CLIENTE elige el inventario desde un enlace.',
      },
      nombre_campania: { type: 'string', description: 'Nombre de la campaña.' },
      fecha_inicio: { type: 'string', description: 'Inicio de la campaña, AAAA-MM-DD.' },
      fecha_fin: { type: 'string', description: 'Fin de la campaña, AAAA-MM-DD. Si se omite, el mismo mes de inicio.' },
      descripcion: { type: 'string', description: 'Campo "Descripción Tráfico" (obligatorio): indicaciones para Tráfico.' },
      notas: { type: 'string', description: 'Campo "Notas Dirección" (obligatorio): contexto de la campaña.' },
      asignados_ids: {
        type: 'array',
        items: { type: 'integer' },
        description: 'Opcional: ids de usuarios_asignables a agregar. El usuario actual se asigna siempre.',
      },
      circuitos: {
        ...PROP_CIRCUITOS,
        minItems: 0,
        description:
          'Opcional pero RECOMENDADO cuando ya acordaste un plan con el usuario: todos los circuitos, para que la cotización se abra ya con ' +
          'ellos agregados. Uno por combinación de plaza, formato y tipo, con las fechas completas (el sistema los parte por mes).',
      },
    },
    required: ['modo', 'cliente_id', 'nombre_campania', 'fecha_inicio', 'descripcion', 'notas'],
    additionalProperties: false,
  },
  async ejecutar(args, ctx) {
    const { usuario } = ctx;
    exigirPermisoCrear(usuario);
    if (args.modo !== 'cotizacion' && args.modo !== 'disponibilidad') {
      throw new ErrorDeUso(
        'Falta "modo". Pregúntale al usuario: "¿La armo como cotización o como disponibilidad (el cliente elige el inventario desde un enlace)?" ' +
        'y vuelve a llamar cuando responda. No elijas tú.',
      );
    }

    const nombre = String(args.nombre_campania || '').trim();
    const descripcion = String(args.descripcion || '').trim();
    const notas = String(args.notas || '').trim();
    if (!nombre) throw new ErrorDeUso('Falta el nombre de la campaña.');
    if (nombre.length > 200) throw new ErrorDeUso('El nombre de la campaña es demasiado largo (máximo 200 caracteres).');
    if (!descripcion) throw new ErrorDeUso('Falta la Descripción Tráfico; es obligatoria en el formulario.');
    if (!notas) throw new ErrorDeUso('Faltan las Notas Dirección; son obligatorias en el formulario.');
    if (descripcion.length > 2000 || notas.length > 2000) throw new ErrorDeUso('Descripción y notas deben tener máximo 2000 caracteres.');

    const ini = fechaValida(args.fecha_inicio, 'fecha_inicio');
    if (!ini) throw new ErrorDeUso('Falta la fecha de inicio de la campaña (AAAA-MM-DD).');
    const fin = fechaValida(args.fecha_fin, 'fecha_fin') ?? ini;
    if (fin < ini) throw new ErrorDeUso('La fecha de fin no puede ser anterior a la de inicio.');
    const yearInicio = Number(ini.slice(0, 4));
    const mesInicio = Number(ini.slice(5, 7));
    const yearFin = Number(fin.slice(0, 4));
    const mesFin = Number(fin.slice(5, 7));
    if (yearInicio < 2020 || yearFin > 2100) throw new ErrorDeUso('Revisa el año de las fechas.');
    if ((yearFin - yearInicio) * 12 + (mesFin - mesInicio) > 35) throw new ErrorDeUso('El periodo es demasiado largo (máximo 36 meses).');
    const hoy = hoyCdmx();

    let cliente: Fila;
    try {
      cliente = (await apiGet<{ data: Fila }>(usuario, `/clientes/${entero(args.cliente_id, 'cliente_id', 1, 2_000_000_000)}`)).data;
    } catch {
      throw new ErrorDeUso('No existe ese cliente_id. Búscalo de nuevo con buscar_cliente.');
    }
    if (!cliente?.id) throw new ErrorDeUso('No existe ese cliente_id. Búscalo de nuevo con buscar_cliente.');

    // Asignados: el usuario actual siempre, como hace el formulario.
    const equipo = await asignables(usuario);
    const yo = equipo.find(u => Number(u.id) === usuario.id);
    const asignados = [{ id: usuario.id, nombre: usuario.nombre, area: String(yo?.area || ''), puesto: String(yo?.puesto || '') }];
    const pedidos = Array.isArray(args.asignados_ids) ? [...new Set(args.asignados_ids.map(Number))] : [];
    const desconocidos: number[] = [];
    for (const id of pedidos) {
      if (id === usuario.id) continue;
      const u = equipo.find(x => Number(x.id) === id);
      if (!u) desconocidos.push(id);
      else asignados.push({ id: u.id, nombre: String(u.nombre), area: String(u.area || ''), puesto: String(u.puesto || '') });
    }
    if (desconocidos.length) {
      throw new ErrorDeUso(`No puedes asignar a los usuarios ${desconocidos.join(', ')}: no están en tu equipo. Usa usuarios_asignables.`);
    }

    // Circuitos del plan (opcional): validados y partidos por mes, dentro de los meses de la campaña.
    let lote: LoteArmado | undefined;
    if (Array.isArray(args.circuitos) && args.circuitos.length) {
      const pad = (x: number) => String(x).padStart(2, '0');
      lote = await armarCircuitos(usuario, args.circuitos, {
        desde: `${yearInicio}-${pad(mesInicio)}-01`,
        hasta: `${yearFin}-${pad(mesFin)}-${pad(new Date(Date.UTC(yearFin, mesFin, 0)).getUTCDate())}`,
      });
    }

    const esDisp = args.modo === 'disponibilidad';
    const datos: PrefillSolicitud = {
      cliente, asignados, nombreCampania: nombre, descripcion, notas, yearInicio, yearFin, mesInicio, mesFin,
      circuitos: lote?.ordenes, modo: esDisp ? 'disponibilidad' : 'cotizacion',
    };
    ponerAccion(ctx, { tipo: 'prefill_solicitud', datos });

    const mesTxt = (m: number, a: number) => `${MESES_TXT[m - 1]} ${a}`;
    return {
      listo: true,
      modo: datos.modo,
      instruccion:
        (esDisp
          ? 'Dile al usuario que dé clic en el botón "Abrir disponibilidad prellenada" que aparece debajo de tu respuesta: lo lleva a Propuestas y abre ' +
            '"Crear disponibilidad" en el paso de circuitos. Al crearla, la propuesta nace con el switch de disponibilidad encendido y se abre su ' +
            'panel para enviarle el enlace al cliente, que es quien elige el inventario. '
          : 'Dile al usuario que dé clic en el botón "Abrir cotización prellenada" que aparece debajo de tu respuesta. El formulario se abre en el paso de circuitos. ') +
        (lote
          ? `Ya van agregados los ${lote.ordenes.length} circuitos: solo revisa y la crea. Muéstrale el resumen por mes y el total con las cifras de "plan". No le pidas capturar circuitos a mano.`
          : 'Ofrécele que TÚ le agregas los circuitos (pregunta qué quiere o propón un plan); no le digas que los capture él.'),
      plan: lote?.resultado,
      resumen: {
        cliente: resumenCliente(cliente),
        campania: nombre,
        periodo_campania: yearInicio === yearFin && mesInicio === mesFin ? mesTxt(mesInicio, yearInicio) : `${mesTxt(mesInicio, yearInicio)} a ${mesTxt(mesFin, yearFin)}`,
        fechas_pedidas: `${ini} a ${fin}`,
        asignados: asignados.map(a => a.nombre),
      },
      advertencia: fin < hoy
        ? 'Ese periodo ya terminó. Confírmalo con el usuario antes de que la cree.'
        : ini <= hoy
          ? 'Ese periodo ya empezó; el inventario puede estar comprometido.'
          : undefined,
    };
  },
};

/** Misma normalización que el formulario del demo (front: lib/articuloManual.ts). */
function claveArticulo(textoLibre: string): string {
  return String(textoLibre || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
}

const OPERACIONES: Record<string, string> = { RT: 'renta', CT: 'cortesía', IN: 'intercambio', IM: 'impresión', ES: 'ejecución especial' };

const llenarCircuitoDemo: HerramientaChat = {
  name: 'llenar_circuito',
  description:
    'Llena el circuito en captura del formulario de cotización ABIERTO. Hace aparecer bajo tu respuesta un botón; al darle clic, el ' +
    'formulario pone el artículo, la plaza, el formato, el tipo, los NSE, las fechas, las caras, la bonificación y la tarifa. El usuario ' +
    'revisa y da "Agregar". Es para UN solo circuito (o para corregir el que está en captura): para dos o más usa agregar_circuitos. Aquí el artículo NO sale de un catálogo: se arma con la operación (RT renta, CT cortesía, IN intercambio, ' +
    'IM impresión, ES ejecución especial) y una clave libre que lo describa, p. ej. "PARABUS-GDL". Plaza, formato, tipo y NSE deben ' +
    'existir en el inventario: consúltalos antes con opciones_inventario. Las fechas van dentro del periodo de la campaña.',
  inputSchema: {
    type: 'object',
    properties: {
      operacion: { type: 'string', enum: ['RT', 'CT', 'IN', 'IM', 'ES'], description: 'Operación del artículo. Por defecto RT (renta).' },
      clave: { type: 'string', description: 'Clave del artículo, texto corto que lo describa, p. ej. "PARABUS-GDL" o "ESPECTACULAR-NORTE".' },
      plaza: { type: 'string', description: 'Plaza como la da opciones_inventario, p. ej. "GUADALAJARA".' },
      formato: { type: 'string', description: 'Formato como lo da opciones_inventario, p. ej. "PARABÚS".' },
      tipo: { type: 'string', enum: ['Tradicional', 'Digital'] },
      nse: {
        type: 'array',
        items: { type: 'string' },
        description: 'NSE exactamente como los da opciones_inventario. Si el usuario dice "todos", manda ["todos"].',
      },
      fecha_inicio: { type: 'string', description: 'Inicio del circuito, AAAA-MM-DD.' },
      fecha_fin: { type: 'string', description: 'Fin del circuito, AAAA-MM-DD.' },
      caras: { type: 'integer', minimum: 0, description: 'Caras de renta.' },
      bonificacion: { type: 'integer', minimum: 0, description: 'Caras bonificadas (no más que las de renta).' },
      tarifa_publica: { type: 'number', minimum: 0, description: 'Tarifa por cara.' },
    },
    required: ['clave'],
    additionalProperties: false,
  },
  async ejecutar(args, ctx) {
    const { usuario } = ctx;
    if (!ctx.formularioAbierto) {
      throw new ErrorDeUso('El usuario no tiene abierto el formulario de cotización. Primero debe abrirlo (o prepara la cotización con preparar_solicitud).');
    }
    const op = String(args.operacion || 'RT').trim().toUpperCase();
    if (!OPERACIONES[op]) throw new ErrorDeUso('operacion debe ser RT, CT, IN, IM o ES.');
    // Si la clave llega con el prefijo de operación ("RT-PARABUS"), se le quita.
    let clave = claveArticulo(String(args.clave || ''));
    if (clave.startsWith(`${op}-`)) clave = clave.slice(op.length + 1);
    if (!clave) throw new ErrorDeUso('Falta la clave del artículo, p. ej. "PARABUS-GDL".');
    if (/^DIG-\d+-[A-Z]+$/.test(clave) || clave.endsWith('-QR') || clave.split('-').some(x => x === 'UDC' || x === 'AICM')) {
      throw new ErrorDeUso('Esa clave está reservada en el sistema; usa otra que describa el artículo.');
    }
    const articulo = `${op}-${clave}`;

    const caras = entero(args.caras, 'caras', 0, 100000);
    const bonificacion = entero(args.bonificacion, 'bonificacion', 0, 100000);
    if (op !== 'RT' && (bonificacion || 0) > 0) throw new ErrorDeUso('Solo los artículos de renta (RT) llevan bonificación.');
    if (op === 'RT' && caras !== undefined && bonificacion !== undefined && bonificacion > caras) {
      throw new ErrorDeUso('La bonificación no puede ser mayor que las caras de renta.');
    }
    const tarifa = args.tarifa_publica !== undefined ? Number(args.tarifa_publica) : undefined;
    if (tarifa !== undefined && (!Number.isFinite(tarifa) || tarifa < 0)) throw new ErrorDeUso('tarifa_publica inválida.');

    // Plaza, formato, tipo y NSE: solo valores que existan en el inventario.
    // Primero coincidencia exacta: normalizar() quita símbolos y confundiría 'C+' con 'C'.
    const igual = (lista: unknown, v: string) => {
      const ops = (Array.isArray(lista) ? lista : []).map(String);
      const exacto = v.trim().toUpperCase();
      return ops.find(x => x.trim().toUpperCase() === exacto) || ops.find(x => normalizar(x) === normalizar(v) && !/[+/]/.test(x + v));
    };
    let plaza: string | undefined;
    let opciones: Fila = {};
    if (texto(args.plaza, 80)) {
      const pl = await resolverPlaza(usuario, String(args.plaza));
      plaza = pl.plaza;
      opciones = (await apiGet<{ data: Fila }>(usuario, '/solicitudes/inventario-options', { estado: pl.estados.join(',') })).data || {};
    }
    const filtros = await filtrosInventario(usuario);
    let formato: string | undefined;
    if (texto(args.formato, 120)) {
      const pedidos = String(args.formato).split(',').map(x => x.trim()).filter(Boolean);
      const hallados = pedidos.map(p => igual(filtros.formatos, p) || igual(opciones.formatos, p));
      const malos = pedidos.filter((_, i) => !hallados[i]);
      if (malos.length) throw new ErrorDeUso(`No existe el formato "${malos.join(', ')}". Formatos: ${(filtros.formatos || []).join(', ')}.`);
      formato = hallados.join(', ');
    }
    const tipo = args.tipo === 'Tradicional' || args.tipo === 'Digital' ? args.tipo : undefined;
    const nsePedido = Array.isArray(args.nse) ? args.nse.map(x => String(x).trim()).filter(Boolean).slice(0, 10) : [];
    const nseTodos = nsePedido.some(n => /^(todos|todas|all|cualquiera|cualquier|\*)$/i.test(n));
    let nse: string[] | undefined;
    if (!nseTodos && nsePedido.length) {
      const validos: unknown = plaza ? opciones.nse : filtros.nse;
      const hallados = nsePedido.map(n => igual(validos, n));
      const malos = nsePedido.filter((_, i) => !hallados[i]);
      if (malos.length) throw new ErrorDeUso(`NSE no disponible${plaza ? ` en ${plaza}` : ''}: ${malos.join(', ')}. Opciones: ${(Array.isArray(validos) ? validos : []).join(', ')}.`);
      nse = hallados as string[];
    }

    const fechaInicio = fechaValida(args.fecha_inicio, 'fecha_inicio');
    const fechaFin = fechaValida(args.fecha_fin, 'fecha_fin') ?? (fechaInicio ? undefined : undefined);
    if (fechaFin && !fechaInicio) throw new ErrorDeUso('fecha_fin requiere fecha_inicio.');
    if (fechaInicio && fechaFin && fechaFin < fechaInicio) throw new ErrorDeUso('La fecha de fin no puede ser anterior a la de inicio.');

    const datos: OrdenCircuito = {
      articulo,
      plaza,
      formato,
      tipo,
      nse: nse && nse.length ? nse : undefined,
      nseTodos: nseTodos || undefined,
      fechaInicio,
      fechaFin,
      renta: op === 'CT' ? undefined : caras,
      bonificacion: op === 'RT' ? bonificacion : undefined,
      tarifaPublica: op === 'CT' ? undefined : tarifa,
      descripcion: [
        articulo,
        plaza || '',
        caras !== undefined && op !== 'CT' ? `${caras} caras` : '',
        bonificacion && op === 'RT' ? `+${bonificacion} bonif.` : '',
        fechaInicio ? (fechaFin && fechaFin !== fechaInicio ? `${fechaInicio} a ${fechaFin}` : fechaInicio) : '',
      ].filter(Boolean).join(' · '),
    };
    ponerAccion(ctx, { tipo: 'llenar_circuito', datos });

    return {
      listo: true,
      instruccion:
        'Dile que dé clic en el botón que aparece debajo de tu respuesta para llenar el circuito en el formulario, que revise los campos ' +
        'y dé "Agregar". Lo que no se llenó lo completa ahí.',
      articulo: { codigo: articulo, operacion: OPERACIONES[op] },
      importe: op !== 'CT' && caras !== undefined && tarifa !== undefined ? Math.round(caras * tarifa * 100) / 100 : undefined,
      aviso: op === 'RT' && (bonificacion || 0) > 0 ? `La bonificación se registra con el artículo BF-${clave}.` : undefined,
      sin_llenar: [
        !plaza ? 'plaza' : '',
        !formato ? 'formato' : '',
        !tipo ? 'tipo' : '',
        !nseTodos && (!nse || !nse.length) ? 'NSE' : '',
        !fechaInicio || !fechaFin ? 'fechas' : '',
        caras === undefined && op !== 'CT' ? 'caras' : '',
        tarifa === undefined && op !== 'CT' ? 'tarifa' : '',
        tipo === 'Digital' ? 'horario (hora de inicio y fin, solo digital)' : '',
      ].filter(Boolean),
    };
  },
};

// ---------------------------------------------------------------------------
// sugerir_circuitos (demo): qué conviene proponer según lo que hay libre
// ---------------------------------------------------------------------------

const ABREV_PLAZA: Record<string, string> = {
  guadalajara: 'GDL', monterrey: 'MTY', ciudaddemexicoam: 'CDMX', ciudaddemexico: 'CDMX', puebla: 'PUE', merida: 'MID',
  queretaro: 'QRO', tijuana: 'TIJ', leon: 'LEON', cancun: 'CUN', toluca: 'TOL',
};

const mediana = (xs: number[]) => {
  const o = xs.filter(x => x > 0).sort((a, b) => a - b);
  return o.length ? o[Math.floor(o.length / 2)] : 0;
};

const sugerirCircuitos: HerramientaChat = {
  name: 'sugerir_circuitos',
  description:
    'Recomienda circuitos para una cotización a partir del inventario real: por plaza, formato y tipo dice cuántas caras hay LIBRES en las ' +
    'fechas, su tarifa pública típica, los NSE que hay y una clave de artículo sugerida. Con presupuesto, calcula cuántas caras alcanzan ' +
    'en cada opción. Úsala cuando el usuario pida una recomendación, no sepa qué circuitos poner, pregunte "qué me conviene" o al ' +
    'empezar a agregar circuitos. Sin plaza revisa todas. Es orientativa: las reservas tentativas de otras propuestas no ocupan.',
  inputSchema: {
    type: 'object',
    properties: {
      fecha_inicio: { type: 'string', description: 'Inicio del periodo, AAAA-MM-DD (normalmente el de la campaña).' },
      fecha_fin: { type: 'string', description: 'Fin del periodo, AAAA-MM-DD.' },
      plaza: { type: 'string', description: 'Opcional: solo esa plaza. Si se omite, todas.' },
      tipo: { type: 'string', enum: ['Tradicional', 'Digital'], description: 'Opcional.' },
      presupuesto: { type: 'number', minimum: 0, description: 'Opcional: presupuesto total del cliente, para calcular cuántas caras alcanzan.' },
    },
    required: ['fecha_inicio', 'fecha_fin'],
    additionalProperties: false,
  },
  async ejecutar(args, { usuario }) {
    const desde = fechaValida(args.fecha_inicio, 'fecha_inicio');
    const hasta = fechaValida(args.fecha_fin, 'fecha_fin');
    if (!desde || !hasta) throw new ErrorDeUso('Indica fecha_inicio y fecha_fin (AAAA-MM-DD).');
    if (hasta < desde) throw new ErrorDeUso('La fecha de fin no puede ser anterior a la de inicio.');
    const presupuesto = args.presupuesto !== undefined ? Number(args.presupuesto) : undefined;
    if (presupuesto !== undefined && (!Number.isFinite(presupuesto) || presupuesto < 0)) throw new ErrorDeUso('presupuesto inválido.');
    const soloTipo = args.tipo === 'Tradicional' || args.tipo === 'Digital' ? args.tipo : undefined;

    let plazas: { plaza: string; estado: string }[];
    if (texto(args.plaza, 80)) {
      const pl = await resolverPlaza(usuario, String(args.plaza));
      plazas = [{ plaza: pl.plaza, estado: pl.plaza === CDMX_AM ? 'Ciudad de México,Estado de México' : pl.plaza }];
    } else {
      const f = await filtrosInventario(usuario);
      plazas = (Array.isArray(f.plazas) ? f.plazas : []).slice(0, 8).map((p: Fila) => ({ plaza: String(p.plaza), estado: String(p.plaza) }));
    }
    if (!plazas.length) throw new ErrorDeUso('No hay plazas con inventario.');

    const opciones: Fila[] = [];
    for (const { plaza, estado } of plazas) {
      const [libres, todas] = await Promise.all([
        consultarDisponibles(usuario, { estado, tipo: soloTipo, fecha_inicio: desde, fecha_fin: hasta }),
        consultarDisponibles(usuario, { estado, tipo: soloTipo }),
      ]);
      const idsLibres = new Set(libres.map(x => x.id));
      const grupos = new Map<string, Fila[]>();
      for (const c of todas) {
        const k = `${c.mueble || 'SIN FORMATO'}|${c.tradicional_digital || 'Tradicional'}`;
        grupos.set(k, [...(grupos.get(k) || []), c]);
      }
      for (const [k, caras] of grupos) {
        const [formato, tipo] = k.split('|');
        const digital = tipo === 'Digital';
        // Las digitales rotan anuncios: no compiten por espacio, siempre están disponibles.
        const disponibles = digital ? caras : caras.filter(c => idsLibres.has(c.id));
        if (!disponibles.length) continue;
        const tarifa = mediana(disponibles.map(c => Number(c.tarifa_publica) || 0));
        const abrev = ABREV_PLAZA[normalizar(plaza)] || claveArticulo(plaza).slice(0, 12);
        const alcanzan = presupuesto !== undefined && tarifa > 0 ? Math.min(disponibles.length, Math.floor(presupuesto / tarifa)) : undefined;
        opciones.push({
          plaza,
          formato,
          tipo,
          caras_libres: disponibles.length,
          caras_totales: caras.length,
          con_reserva_tentativa: digital ? undefined : disponibles.filter(c => Number(c.reservas_tentativas_count) > 0).length || undefined,
          tarifa_publica_tipica: tarifa || undefined,
          nse: [...new Set(disponibles.map(c => String(c.nivel_socioeconomico || '')).filter(Boolean))].sort(),
          clave_sugerida: `${claveArticulo(formato)}-${abrev}`,
          con_presupuesto: alcanzan !== undefined ? { caras_que_alcanzan: alcanzan, importe: Math.round(alcanzan * tarifa * 100) / 100 } : undefined,
        });
      }
    }
    opciones.sort((a, b) => b.caras_libres - a.caras_libres);
    if (!opciones.length) {
      return { periodo: `${desde} a ${hasta}`, opciones: [], nota: 'No hay caras libres en esas fechas. Propón otras fechas u otra plaza.' };
    }
    return {
      periodo: `${desde} a ${hasta}`,
      presupuesto,
      opciones: opciones.slice(0, 20),
      nota:
        'Propón 2 o 3 opciones concretas (plaza, formato, caras, tarifa e importe) y di por qué: cuántas hay libres y a qué tarifa. La tarifa es ' +
        'la pública del inventario, de referencia: el usuario puede cambiarla. Número par de caras cuando se pueda. Es una foto del momento.',
    };
  },
};

// ---------------------------------------------------------------------------
// Varios circuitos de una vez (demo): calcular_circuitos y agregar_circuitos
// ---------------------------------------------------------------------------
// Un circuito = plaza + formato + tipo con N caras. Si sus fechas abarcan varios meses,
// aquí se parte en uno por mes (la tarifa es por cara por mes). Las cuentas las hace el
// sistema: el modelo no suma ni multiplica.

interface LoteArmado {
  ordenes: OrdenCircuito[];
  resultado: Fila;
}

const dosDigitos = (n: number) => String(n).padStart(2, '0');

/** Parte un rango de fechas en tramos de un mes calendario. */
function partirPorMes(ini: string, fin: string): { inicio: string; fin: string; anio: number; mes: number }[] {
  const tramos: { inicio: string; fin: string; anio: number; mes: number }[] = [];
  let a = Number(ini.slice(0, 4));
  let m = Number(ini.slice(5, 7));
  const aFin = Number(fin.slice(0, 4));
  const mFin = Number(fin.slice(5, 7));
  while (a < aFin || (a === aFin && m <= mFin)) {
    const primero = `${a}-${dosDigitos(m)}-01`;
    const ultimo = `${a}-${dosDigitos(m)}-${dosDigitos(new Date(Date.UTC(a, m, 0)).getUTCDate())}`;
    tramos.push({ inicio: ini > primero ? ini : primero, fin: fin < ultimo ? fin : ultimo, anio: a, mes: m });
    m++;
    if (m > 12) { m = 1; a++; }
  }
  return tramos;
}

/** Coincidencia con un valor del inventario. Exacta primero: normalizar() confundiría 'C+' con 'C'. */
function coincide(lista: unknown, v: string): string | undefined {
  const ops = (Array.isArray(lista) ? lista : []).map(String);
  const exacto = v.trim().toUpperCase();
  return ops.find(x => x.trim().toUpperCase() === exacto) || ops.find(x => normalizar(x) === normalizar(v) && !/[+/]/.test(x + v));
}

/**
 * Valida una lista de circuitos contra el inventario, la parte por mes y hace las cuentas.
 * `rango` (AAAA-MM-DD) son los límites de la campaña cuando se conocen.
 */
async function armarCircuitos(usuario: UsuarioMcp, lista: unknown, rango?: { desde: string; hasta: string }): Promise<LoteArmado> {
  const items = Array.isArray(lista) ? (lista as Fila[]) : [];
  if (!items.length) throw new ErrorDeUso('Manda al menos un circuito en "circuitos".');
  if (items.length > MAX_CIRCUITOS_LOTE) throw new ErrorDeUso(`Máximo ${MAX_CIRCUITOS_LOTE} circuitos por llamada.`);

  const filtros = await filtrosInventario(usuario);
  const opcionesPorPlaza = new Map<string, Fila>();
  const ordenes: OrdenCircuito[] = [];
  const renglones: Fila[] = [];
  const avisos: string[] = [];
  /** Caras pedidas por plaza+formato+tipo+mes, para comparar contra lo libre. */
  const pedidas = new Map<string, { pedidas: number; libres: number; etiqueta: string }>();

  for (const [i, it] of items.entries()) {
    const n = `Circuito ${i + 1}`;
    const op = String(it.operacion || 'RT').trim().toUpperCase();
    if (!['RT', 'IN', 'ES'].includes(op)) throw new ErrorDeUso(`${n}: operacion debe ser RT, IN o ES (las cortesías se llenan una por una).`);

    if (!texto(it.plaza, 80)) throw new ErrorDeUso(`${n}: falta la plaza.`);
    const pl = await resolverPlaza(usuario, String(it.plaza));
    const estado = pl.plaza === CDMX_AM ? 'Ciudad de México,Estado de México' : pl.plaza;
    let opciones = opcionesPorPlaza.get(pl.plaza);
    if (!opciones) {
      opciones = (await apiGet<{ data: Fila }>(usuario, '/solicitudes/inventario-options', { estado: pl.estados.join(',') })).data || {};
      opcionesPorPlaza.set(pl.plaza, opciones);
    }

    const formato = coincide(opciones.formatos, String(it.formato || '')) || coincide(filtros.formatos, String(it.formato || ''));
    if (!formato) throw new ErrorDeUso(`${n}: no existe el formato "${it.formato}" en ${pl.plaza}. Formatos: ${(opciones.formatos || filtros.formatos || []).join(', ')}.`);
    const tipo = it.tipo === 'Tradicional' || it.tipo === 'Digital' ? (it.tipo as 'Tradicional' | 'Digital') : undefined;
    if (!tipo) throw new ErrorDeUso(`${n}: tipo debe ser Tradicional o Digital.`);

    const nsePlaza: string[] = (Array.isArray(opciones.nse) ? opciones.nse : []).map(String);
    const nsePedido = Array.isArray(it.nse) ? it.nse.map((x: unknown) => String(x).trim()).filter(Boolean).slice(0, 10) : [];
    const todosNse = !nsePedido.length || nsePedido.some((x: string) => /^(todos|todas|all|cualquiera|cualquier|\*)$/i.test(x));
    let nse = nsePlaza;
    if (!todosNse) {
      const hallados = nsePedido.map((x: string) => coincide(nsePlaza, x));
      const malos = nsePedido.filter((_: string, k: number) => !hallados[k]);
      if (malos.length) throw new ErrorDeUso(`${n}: NSE no disponible en ${pl.plaza}: ${malos.join(', ')}. Opciones: ${nsePlaza.join(', ')}.`);
      nse = hallados as string[];
    }

    const caras = entero(it.caras, `${n}: caras`, 1, 100000) as number;
    if (caras === undefined) throw new ErrorDeUso(`${n}: faltan las caras.`);
    const bonificacion = entero(it.bonificacion, `${n}: bonificacion`, 0, 100000) ?? 0;
    if (bonificacion > 0 && op !== 'RT') throw new ErrorDeUso(`${n}: solo los artículos de renta (RT) llevan bonificación.`);
    if (bonificacion > caras) throw new ErrorDeUso(`${n}: la bonificación no puede ser mayor que las caras de renta.`);

    const ini = fechaValida(it.fecha_inicio, `${n}: fecha_inicio`);
    const fin = fechaValida(it.fecha_fin, `${n}: fecha_fin`);
    if (!ini || !fin) throw new ErrorDeUso(`${n}: faltan fecha_inicio y fecha_fin (AAAA-MM-DD).`);
    if (fin < ini) throw new ErrorDeUso(`${n}: la fecha de fin no puede ser anterior a la de inicio.`);
    if (rango && (ini < rango.desde || fin > rango.hasta)) {
      throw new ErrorDeUso(`${n}: las fechas ${ini} a ${fin} quedan fuera del periodo de la campaña (${rango.desde} a ${rango.hasta}).`);
    }

    // Inventario del formato en la plaza: de ahí sale la tarifa típica y lo que hay libre.
    const mismoFormato = (c: Fila) => normalizar(String(c.mueble || '')) === normalizar(formato);
    const conNse = (c: Fila) => todosNse || nse.includes(String(c.nivel_socioeconomico || ''));
    const todas = (await consultarDisponibles(usuario, { estado, tipo })).filter(mismoFormato);
    if (!todas.length) avisos.push(`${n}: no hay caras de ${formato} ${tipo} en ${pl.plaza} en el inventario.`);

    let tarifa = it.tarifa_publica !== undefined && it.tarifa_publica !== null && it.tarifa_publica !== '' ? Number(it.tarifa_publica) : undefined;
    if (tarifa !== undefined && (!Number.isFinite(tarifa) || tarifa < 0)) throw new ErrorDeUso(`${n}: tarifa_publica inválida.`);
    let tarifaDeLista = false;
    if (tarifa === undefined || tarifa === 0) {
      tarifa = mediana(todas.filter(conNse).map(c => Number(c.tarifa_publica) || 0)) || mediana(todas.map(c => Number(c.tarifa_publica) || 0));
      tarifaDeLista = true;
      if (!tarifa) throw new ErrorDeUso(`${n}: no hay tarifa pública de ${formato} en ${pl.plaza}; pregúntale la tarifa al usuario.`);
    }

    let clave = claveArticulo(String(it.clave || ''));
    if (clave.startsWith(`${op}-`)) clave = clave.slice(op.length + 1);
    if (!clave) clave = `${claveArticulo(formato)}-${ABREV_PLAZA[normalizar(pl.plaza)] || claveArticulo(pl.plaza).slice(0, 12)}`;
    if (/^DIG-\d+-[A-Z]+$/.test(clave) || clave.endsWith('-QR') || clave.split('-').some(x => x === 'UDC' || x === 'AICM')) {
      throw new ErrorDeUso(`${n}: esa clave está reservada en el sistema; usa otra.`);
    }
    const articulo = `${op}-${clave}`;

    for (const t of partirPorMes(ini, fin)) {
      if (renglones.length >= MAX_RENGLONES_LOTE) throw new ErrorDeUso(`Son demasiados circuitos (más de ${MAX_RENGLONES_LOTE} al partir por mes). Divide la captura.`);
      const mesTxt = `${MESES_TXT[t.mes - 1]} ${t.anio}`;
      let libres: number | undefined;
      if (tipo !== 'Digital' && todas.length) {
        // Las digitales rotan anuncios: no compiten por espacio.
        const delMes = await consultarDisponibles(usuario, { estado, tipo, fecha_inicio: t.inicio, fecha_fin: t.fin });
        libres = delMes.filter(mismoFormato).filter(conNse).length;
        const k = `${pl.plaza}|${formato}|${tipo}|${nse.join(',')}|${t.anio}-${t.mes}`;
        const acum = pedidas.get(k) || { pedidas: 0, libres, etiqueta: `${formato} ${tipo} en ${pl.plaza}, ${mesTxt}` };
        acum.pedidas += caras + bonificacion;
        pedidas.set(k, acum);
      }
      const importe = Math.round(caras * tarifa * 100) / 100;
      ordenes.push({
        articulo,
        plaza: pl.plaza,
        formato,
        tipo,
        nse,
        fechaInicio: t.inicio,
        fechaFin: t.fin,
        renta: caras,
        bonificacion: op === 'RT' ? bonificacion : undefined,
        tarifaPublica: tarifa,
        descripcion: `${articulo} · ${mesTxt} · ${caras} caras`,
      });
      renglones.push({
        mes: mesTxt,
        articulo,
        plaza: pl.plaza,
        formato,
        tipo,
        nse: todosNse ? 'todos' : nse.join(', '),
        fechas: `${t.inicio} a ${t.fin}`,
        caras,
        bonificacion: bonificacion || undefined,
        tarifa_publica: tarifa,
        tarifa_de_lista: tarifaDeLista || undefined,
        importe,
        caras_libres: libres,
      });
    }
  }

  for (const p of pedidas.values()) {
    if (p.pedidas > p.libres) avisos.push(`Se piden ${p.pedidas} caras de ${p.etiqueta} y solo hay ${p.libres} libres. Dilo al usuario y propón bajar a ${p.libres} o completar con otro formato.`);
  }

  const porMes = new Map<string, { mes: string; caras: number; bonificadas: number; importe: number }>();
  for (const r of renglones) {
    const m = porMes.get(r.mes) || { mes: r.mes, caras: 0, bonificadas: 0, importe: 0 };
    m.caras += r.caras;
    m.bonificadas += r.bonificacion || 0;
    m.importe = Math.round((m.importe + r.importe) * 100) / 100;
    porMes.set(r.mes, m);
  }
  const total = Math.round(renglones.reduce((s, r) => s + r.importe, 0) * 100) / 100;

  return {
    ordenes,
    resultado: {
      circuitos: renglones,
      por_mes: [...porMes.values()],
      total_circuitos: renglones.length,
      importe_total: total,
      avisos: avisos.length ? avisos : undefined,
      nota:
        'Estas cifras las calculó el sistema: úsalas tal cual, no las recalcules. "caras" son por mes; la tarifa es por cara por mes. ' +
        'La disponibilidad es una foto del momento.',
    },
  };
}

const conPresupuesto = (resultado: Fila, presupuestoArg: unknown): Fila => {
  if (presupuestoArg === undefined || presupuestoArg === null || presupuestoArg === '') return resultado;
  const presupuesto = Number(presupuestoArg);
  if (!Number.isFinite(presupuesto) || presupuesto < 0) throw new ErrorDeUso('presupuesto inválido.');
  const diferencia = Math.round((presupuesto - resultado.importe_total) * 100) / 100;
  return {
    ...resultado,
    presupuesto: {
      monto: presupuesto,
      usado_pct: presupuesto > 0 ? Math.round((resultado.importe_total / presupuesto) * 1000) / 10 : undefined,
      diferencia,
      estado: diferencia < 0 ? 'EXCEDE el presupuesto: baja caras y vuelve a calcular' : diferencia === 0 ? 'exacto' : 'sobra presupuesto',
    },
  };
};

const calcularCircuitos: HerramientaChat = {
  name: 'calcular_circuitos',
  description:
    'Hace las cuentas de un plan de circuitos SIN tocar el formulario: valida plaza, formato, tipo y NSE contra el inventario, parte cada ' +
    'circuito por mes, pone la tarifa pública típica si no das una, revisa cuántas caras hay libres y devuelve importe por circuito, por ' +
    'mes y total (y contra el presupuesto si lo das). Úsala SIEMPRE antes de presentar una opción o un plan con montos: nunca multipliques ' +
    'ni sumes de cabeza. Si el total no se acerca a lo que quiere el usuario, ajusta las caras y vuelve a llamarla.',
  inputSchema: {
    type: 'object',
    properties: {
      circuitos: PROP_CIRCUITOS,
      presupuesto: { type: 'number', minimum: 0, description: 'Opcional: presupuesto total del cliente.' },
    },
    required: ['circuitos'],
    additionalProperties: false,
  },
  async ejecutar(args, { usuario }) {
    const { resultado } = await armarCircuitos(usuario, args.circuitos);
    return conPresupuesto(resultado, args.presupuesto);
  },
};

const agregarCircuitos: HerramientaChat = {
  name: 'agregar_circuitos',
  description:
    'Agrega VARIOS circuitos de una vez a la cotización ABIERTA. Hace aparecer bajo tu respuesta UN solo botón ("Agregar N circuitos"); al ' +
    'darle clic, el formulario agrega todos a la lista, ya con artículo, plaza, formato, tipo, NSE, fechas, caras y tarifa. Manda TODOS ' +
    'los circuitos en una sola llamada (todos los formatos y todos los meses): no la llames una vez por circuito ni por mes. Devuelve ' +
    'los importes calculados por el sistema. Si el formulario aún no está abierto, manda los circuitos en preparar_solicitud.',
  inputSchema: {
    type: 'object',
    properties: {
      circuitos: PROP_CIRCUITOS,
      presupuesto: { type: 'number', minimum: 0, description: 'Opcional: presupuesto total del cliente.' },
    },
    required: ['circuitos'],
    additionalProperties: false,
  },
  async ejecutar(args, ctx) {
    if (!ctx.formularioAbierto) {
      throw new ErrorDeUso(
        'El usuario no tiene abierto el formulario de cotización. Si aún no la preparas, llama preparar_solicitud incluyendo "circuitos" ' +
        'para que se abra ya con todos. Si ya le diste el botón para abrirla, pídele que lo abra y te avise.',
      );
    }
    const { ordenes, resultado } = await armarCircuitos(ctx.usuario, args.circuitos);
    // Si en esta misma respuesta ya había un lote, se juntan en un solo botón.
    const previo = ctx.acciones.find(a => a.tipo === 'agregar_circuitos');
    const todos = previo && previo.tipo === 'agregar_circuitos' ? [...previo.datos.circuitos, ...ordenes] : ordenes;
    const total = Math.round(todos.reduce((s, o) => s + (o.renta || 0) * (o.tarifaPublica || 0), 0) * 100) / 100;
    ponerAccion(ctx, {
      tipo: 'agregar_circuitos',
      datos: { circuitos: todos, total, descripcion: `${todos.reduce((s, o) => s + (o.renta || 0), 0)} caras-mes · $${total.toLocaleString('es-MX')}` },
    });
    return {
      listo: true,
      instruccion:
        `Dile que dé clic en el botón "Agregar ${todos.length} circuitos al formulario" que aparece debajo de tu respuesta: se agregan TODOS de una ` +
        'vez a la lista (no uno por uno) y él solo revisa. Muéstrale el resumen por mes y el total con estas cifras. No le pidas capturar nada a mano.',
      ...conPresupuesto(resultado, args.presupuesto),
    };
  },
};

/**
 * llenar_circuito llena el ÚNICO circuito en captura: si el modelo la pide varias veces en
 * la misma respuesta (se ejecutan en paralelo), solo pasa la primera y las demás le dicen
 * que use agregar_circuitos. Antes ganaba la última en silencio y se perdían las otras.
 */
const unoPorRespuesta = (h: HerramientaChat): HerramientaChat => ({
  ...h,
  async ejecutar(args, ctx) {
    if (ctx.circuitoEnCurso) {
      throw new ErrorDeUso('llenar_circuito solo llena UN circuito por respuesta. Para varios circuitos usa agregar_circuitos con todos en una sola llamada.');
    }
    ctx.circuitoEnCurso = true;
    try {
      return await h.ejecutar(args, ctx);
    } catch (e) {
      ctx.circuitoEnCurso = false;
      throw e;
    }
  },
});

export const herramientasSolicitud: HerramientaChat[] = PERIODOS_LIBRES
  ? [buscarCliente, usuariosAsignables, opcionesInventario, sugerirCircuitos, calcularCircuitos, prepararCotizacion, agregarCircuitos, unoPorRespuesta(llenarCircuitoDemo)]
  : [buscarCliente, usuariosAsignables, buscarArticulo, evaluarCircuito, prepararSolicitud, opcionesInventario, llenarCircuito];
