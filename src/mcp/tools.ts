import { apiGet, ApiError } from './api';
import type { UsuarioMcp } from './auth';
import { hasFullVisibility } from '../utils/permissions';
import { AUTORIZACIONES_DIRECCION_HABILITADAS, PERIODOS_LIBRES } from '../config/demo';
import { ESTATUS_FIRME, ESTATUS_BLOQUEADO, ESTATUS_TENTATIVO } from '../services/inventario-bloqueo.service';

/**
 * Herramientas del MCP. Fase 1: solo lectura.
 *
 * Reglas para agregar una herramienta:
 *  - Pensarla por intención del usuario, no por endpoint.
 *  - Devolver solo los campos útiles en un chat, nunca el JSON crudo de la API.
 *  - Fijar aquí el tope de resultados; no confiar en el que pida el modelo.
 *  - La descripción es lo que el modelo lee para decidir: escribirla con cuidado.
 */

export interface HerramientaMcp {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  ejecutar(args: Record<string, unknown>, usuario: UsuarioMcp): Promise<unknown>;
}

export interface FilaCatorcena {
  a_o: number;
  numero_catorcena: number;
  fecha_inicio: string;
  fecha_fin: string;
}

export const dia = (iso: string) => String(iso).slice(0, 10);

/** Suma días a una fecha 'YYYY-MM-DD'. */
export function sumarDias(fecha: string, dias: number): string {
  const d = new Date(`${fecha}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

/** Fecha de hoy en CDMX ('YYYY-MM-DD'), sin depender de la zona horaria del servidor. */
export const hoyCdmx = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date());

/**
 * La tabla `catorcenas` guarda las fechas corridas +1 día respecto a la operación real
 * (la catorcena inicia en lunes, la tabla guarda el martes). Por eso:
 *  - la vigente es la que contiene MAÑANA en términos de la tabla
 *    (misma regla que dashboard.controller.getFilterOptions), y
 *  - las fechas reales son las de la tabla menos un día.
 */
const describir = (c: FilaCatorcena) => ({
  catorcena: c.numero_catorcena,
  anio: c.a_o,
  inicia: sumarDias(dia(c.fecha_inicio), -1),
  termina: sumarDias(dia(c.fecha_fin), -1),
});

const catorcenaActual: HerramientaMcp = {
  name: 'catorcena_actual',
  title: 'Catorcena actual',
  description:
    'Devuelve la catorcena vigente hoy en QEB (número, año y fechas reales de lunes a domingo) y la siguiente. ' +
    'Una catorcena es un periodo de 14 días; el año tiene 26. Úsala siempre que el usuario diga "esta catorcena", ' +
    '"la catorcena actual", "la siguiente catorcena" o pregunte en qué catorcena estamos, antes de filtrar por periodo.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  async ejecutar(_args, usuario) {
    const r = await apiGet<{ data: FilaCatorcena[] }>(usuario, '/solicitudes/catorcenas');
    const filas = [...(r.data || [])].sort((a, b) => dia(a.fecha_inicio).localeCompare(dia(b.fecha_inicio)));
    const hoy = hoyCdmx();
    const ref = sumarDias(hoy, 1);
    const i = filas.findIndex(c => dia(c.fecha_inicio) <= ref && dia(c.fecha_fin) >= ref);
    if (i === -1) return { hoy, actual: null, nota: 'No hay una catorcena registrada para la fecha de hoy.' };
    return {
      hoy,
      actual: describir(filas[i]),
      siguiente: filas[i + 1] ? describir(filas[i + 1]) : null,
    };
  },
};

// ---------------------------------------------------------------------------
// Búsquedas en Solicitudes / Propuestas / Campañas
// ---------------------------------------------------------------------------

const POR_PAGINA = 25;
const ESTATUS_TTL_MS = 10 * 60 * 1000;

type Modulo = 'solicitudes' | 'propuestas' | 'campanas';
type Fila = Record<string, any>;

/** Error por un argumento mal dado; su mensaje se le muestra al modelo para que corrija. */
export class ErrorDeUso extends Error {}

export const texto = (v: unknown, max = 160): string | undefined => {
  if (v === null || v === undefined) return undefined;
  const t = String(v).trim();
  if (!t) return undefined;
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
export const numero = (v: unknown): number | undefined => {
  const n = Number(v);
  return v === null || v === undefined || v === '' || !Number.isFinite(n) ? undefined : Math.round(n * 100) / 100;
};
const cat = (n: unknown, anio: unknown) => (n && anio ? `Cat ${n}/${anio}` : undefined);

/** Periodo legible. En catorcenal se dan las catorcenas (las fechas de la BD están corridas +1 día). */
function periodo(tipo: unknown, ini: string | undefined, fin: string | undefined, fIni: unknown, fFin: unknown) {
  if (tipo === 'mensual') {
    const a = fIni ? dia(String(fIni)) : undefined;
    const b = fFin ? dia(String(fFin)) : undefined;
    return a && b ? `${a} a ${b} (mensual)` : undefined;
  }
  if (!ini) return undefined;
  return !fin || fin === ini ? ini : `${ini} a ${fin}`;
}

/** Circuitos pendientes de autorización, solo si hay alguno. */
function autorizacion(r: unknown) {
  const a = (r || {}) as Record<string, number>;
  const out: Record<string, number> = {};
  if (a.pend_dg) out.pendientes_dg = a.pend_dg;
  if (a.pend_dcm) out.pendientes_dcm = a.pend_dcm;
  if (a.correccion) out.en_correccion = a.correccion;
  if (a.rechazado) out.rechazados = a.rechazado;
  return Object.keys(out).length ? out : undefined;
}

// ---- cliente homologado -------------------------------------------------------
//
// En los tres módulos "cliente" y "razon_social" salen del MISMO lugar: el catálogo
// de clientes (tabla cliente), igual que la pantalla de Clientes:
//   cliente      = T0_U_Cliente      (el anunciante)
//   razon_social = T0_U_RazonSocial  (quien factura)
// Antes cada listado daba un campo distinto (la solicitud su copia de la razón
// social, la propuesta T1_U_Cliente, la campaña T0_U_Cliente), así que el mismo
// registro "cambiaba" de cliente según el módulo.

interface DirectorioClientes {
  porId: Map<number, Fila>;
  porCuic: Map<number, Fila[]>;
}
let clientesCache: { dir: DirectorioClientes; hasta: number } | null = null;
let clientesEnCurso: Promise<DirectorioClientes> | null = null;

/** Catálogo de clientes (~600 filas, 420 KB): 10 min en memoria, una sola descarga a la vez. */
export async function directorioClientes(usuario: UsuarioMcp): Promise<DirectorioClientes> {
  if (clientesCache && clientesCache.hasta > Date.now()) return clientesCache.dir;
  if (!clientesEnCurso) {
    clientesEnCurso = apiGet<{ data: Fila[] }>(usuario, '/clientes/full')
      .then(r => {
        const dir: DirectorioClientes = { porId: new Map(), porCuic: new Map() };
        for (const c of r.data || []) {
          dir.porId.set(Number(c.id), c);
          if (c.CUIC != null) {
            const lista = dir.porCuic.get(Number(c.CUIC)) || [];
            lista.push(c);
            dir.porCuic.set(Number(c.CUIC), lista);
          }
        }
        clientesCache = { dir, hasta: Date.now() + ESTATUS_TTL_MS };
        return dir;
      })
      .finally(() => { clientesEnCurso = null; });
  }
  try {
    return await clientesEnCurso;
  } catch {
    // Sin catálogo no se cae la consulta: cada módulo usa lo que traiga su registro.
    return clientesCache?.dir || { porId: new Map(), porCuic: new Map() };
  }
}

/**
 * Cliente del catálogo para un registro. cliente_id es el id del cliente; en ~2% de
 * registros viejos guarda el CUIC, y ahí se desempata por base SAP.
 */
function clienteDe(dir: DirectorioClientes, f: Fila): Fila | undefined {
  const id = Number(f.cliente_id);
  if (Number.isFinite(id) && dir.porId.has(id)) return dir.porId.get(id);
  for (const cuic of [Number(f.cuic), id]) {
    const candidatos = Number.isFinite(cuic) ? dir.porCuic.get(cuic) : undefined;
    if (!candidatos?.length) continue;
    const mismaBase = candidatos.filter(c => f.sap_database && c.sap_database === f.sap_database);
    if (mismaBase.length === 1) return mismaBase[0];
    if (candidatos.length === 1) return candidatos[0];
    // Varias filas con ese CUIC (una por marca/producto): comparten anunciante y razón social.
    const mismos = new Set(candidatos.map(c => `${c.T0_U_Cliente}|${c.T0_U_RazonSocial}`));
    if (mismos.size === 1) return candidatos[0];
  }
  return undefined;
}

/**
 * Texto de búsqueda que trae todo lo de un cliente. Los listados buscan por LIKE y un
 * término numérico lo toman como ID del registro, así que no se puede buscar por CUIC:
 * se buscan su nombre de anunciante y sus razones sociales ("|" = cualquiera de ellos) y
 * el llamador filtra después por CUIC exacto.
 */
function terminosDeCliente(filas: Fila[], modulo: Modulo): string | undefined {
  const t = new Set<string>();
  for (const c of filas) {
    // Campañas y propuestas buscan por nombre de anunciante; solicitudes solo por razón social.
    // No se mandan ambos: la razón social de una agencia coincide con cientos de registros ajenos.
    for (const v of modulo === 'solicitudes' ? [c.T0_U_RazonSocial] : [c.T0_U_Cliente]) {
      const s = String(v ?? '').replace(/\|/g, ' ').trim();
      if (s.length >= 3 && isNaN(Number(s))) t.add(s);
    }
  }
  return t.size ? [...t].slice(0, 8).join('|') : undefined;
}

/** Campos que se devuelven al chat por módulo (la API trae muchos más, pensados para la pantalla). */
/**
 * La propuesta y la campaña se crean junto con la solicitud y quedan "en reposo" hasta que
 * la solicitud se atiende. La pantalla de Propuestas las oculta pidiendo soloAtendidas=true
 * (PropuestasPage.tsx); /propuestas/stats ya trae ese filtro fijo. El MCP debe pedir lo
 * mismo o lista propuestas que en la app todavía no existen. Campañas no lo necesita: el
 * listado ya excluye las 'inactiva'.
 */
const FILTRO_LISTADO: Record<Modulo, Record<string, string>> = {
  solicitudes: {},
  propuestas: { soloAtendidas: 'true' },
  campanas: {},
};

/** Rechazada y Cancelada: el registro quedó sin efecto (sin inventario apartado; su dinero no es venta). */
const sinEfecto = (estatus: unknown) => (/rechazad|cancelad/i.test(String(estatus)) ? true : undefined);

const RECORTE: Record<Modulo, (f: Fila, cli?: Fila) => Fila> = {
  solicitudes: (f, cli) => ({
    id: f.id,
    estatus: f.status,
    campana: texto(f.nombre_campania),
    cliente: texto(cli?.T0_U_Cliente),
    // Sin cliente en el catálogo, la razón social que guardó la solicitud al crearse.
    razon_social: texto(cli?.T0_U_RazonSocial || f.razon_social),
    cuic: numero(f.cuic ?? cli?.CUIC),
    marca: texto(f.marca_nombre),
    producto: texto(f.producto_nombre),
    asesor: texto(f.asesor),
    agencia: texto(f.agencia),
    creada_por: texto(f.nombre_usuario),
    asignados: texto(f.asignado),
    fecha_creacion: f.fecha ? dia(f.fecha) : undefined,
    periodo: periodo(f.tipo_periodo, cat(f.catorcena_inicio, f.anio_inicio), cat(f.catorcena_fin, f.anio_fin), f.periodo_fecha_inicio, f.periodo_fecha_fin),
    formatos: texto(f.formatos),
    presupuesto: numero(f.presupuesto),
    autorizacion: autorizacion(f.autorizacion_resumen),
  }),
  propuestas: (f, cli) => ({
    id: f.id,
    estatus: f.status,
    sin_efecto: sinEfecto(f.status),
    // Liberada: la regla de 30 días le quitó las reservas; "caras" e "inversion" son lo solicitado, no inventario apartado.
    reservas_liberadas: f.status === 'Liberada' ? true : undefined,
    campana: texto(f.campana_nombre),
    cliente: texto(cli?.T0_U_Cliente || f.nombre_comercial),
    razon_social: texto(cli?.T0_U_RazonSocial),
    cuic: numero(f.cuic ?? cli?.CUIC),
    marca: texto(f.marca_nombre || f.marca),
    producto: texto(f.producto),
    asesor: texto(f.asesor),
    agencia: texto(f.agencia),
    creada_por: texto(f.creador_nombre),
    asignados: texto(f.asignado),
    periodo: periodo(f.tipo_periodo, cat(f.catorcena_inicio, f.anio_inicio), cat(f.catorcena_fin, f.anio_fin), f.fecha_inicio, f.fecha_fin),
    formatos: texto(f.formatos),
    caras: numero(f.caras_esperadas_total),
    // "inversion" = suma de los circuitos (con filtro de periodo, solo los de ese periodo).
    // No se usa propuesta.precio: es un valor guardado que no se actualiza con los circuitos.
    inversion: numero(f.inversion),
    autorizacion: autorizacion(f.autorizacion_resumen),
    ultima_actualizacion: f.updated_at ? dia(f.updated_at) : undefined,
  }),
  campanas: (f, cli) => ({
    id: f.id,
    estatus: f.status,
    sin_efecto: sinEfecto(f.status),
    campana: texto(f.nombre),
    cliente: texto(f.cliente_nombre || cli?.T0_U_Cliente),
    razon_social: texto(f.cliente_razon_social || cli?.T0_U_RazonSocial),
    cuic: numero(cli?.CUIC),
    marca: texto(f.T2_U_Marca),
    producto: texto(f.T2_U_Producto),
    asesor: texto(f.T0_U_Asesor),
    agencia: texto(f.T0_U_Agencia),
    unidad_negocio: texto(f.T1_U_UnidadNegocio),
    creada_por: texto(f.creador_nombre),
    periodo: periodo(f.tipo_periodo, cat(f.catorcena_inicio_num, f.catorcena_inicio_anio), cat(f.catorcena_fin_num, f.catorcena_fin_anio), f.fecha_inicio, f.fecha_fin),
    formatos: texto(f.formatos),
    // caras_esperadas_total = caras de los circuitos SIN unidades de impresión (IM-).
    // campania.total_caras es un valor guardado que se desactualiza; solo como respaldo.
    caras: numero(f.caras_esperadas_total) || numero(f.total_caras),
    bonificacion: numero(f.bonificacion) || undefined,
    circuitos: numero(f.circuitos),
    inversion: numero(f.inversion),
    tiene_aps: Boolean(f.has_aps),
    autorizacion: autorizacion(f.autorizacion_resumen),
  }),
};

// ---- estatus: se aceptan nombres aproximados y se resuelven contra los reales ----

export const normalizar = (t: string) =>
  t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

const estatusCache = new Map<string, { lista: string[]; hasta: number }>();

/** Estatus que existen hoy en el módulo para este usuario (de /stats), 10 min en memoria. */
async function estatusReales(usuario: UsuarioMcp, modulo: Modulo): Promise<string[]> {
  const k = `${usuario.id}:${modulo}`;
  const c = estatusCache.get(k);
  if (c && c.hasta > Date.now()) return c.lista;
  const r = await apiGet<{ data: { byStatus?: Record<string, number> } }>(usuario, `/${modulo}/stats`);
  const lista = Object.keys(r.data?.byStatus || {});
  estatusCache.set(k, { lista, hasta: Date.now() + ESTATUS_TTL_MS });
  return lista;
}

/**
 * El mismo estatus se escribe distinto según el módulo ("Ajuste Cto-Cliente" en propuestas,
 * "Ajuste CTO Cliente" en campañas), así que no se le exige al modelo el nombre exacto.
 */
async function resolverEstatus(usuario: UsuarioMcp, modulo: Modulo, pedidos: unknown): Promise<string[]> {
  const lista = (Array.isArray(pedidos) ? pedidos : pedidos ? [pedidos] : []).map(p => String(p).trim()).filter(Boolean);
  if (lista.length === 0) return [];
  const reales = await estatusReales(usuario, modulo);
  const out = new Set<string>();
  for (const p of lista) {
    const n = normalizar(p);
    const exactos = reales.filter(r => normalizar(r) === n);
    const hallados = exactos.length
      ? exactos
      : reales.filter(r => n.length >= 3 && (normalizar(r).includes(n) || n.includes(normalizar(r))));
    if (hallados.length === 0) {
      throw new ErrorDeUso(`No hay ${NOMBRE[modulo]} con estatus "${p}". Estatus con registros: ${reales.join(', ') || 'ninguno'}.`);
    }
    hallados.forEach(h => out.add(h));
  }
  return [...out];
}

// ---- periodo ----

export function entero(v: unknown, nombre: string, min: number, max: number): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new ErrorDeUso(`${nombre} debe ser un entero entre ${min} y ${max}.`);
  return n;
}

function filtroPeriodo(args: Record<string, unknown>): { params: Record<string, number>; descripcion?: string } {
  const c1 = entero(args.catorcena, 'catorcena', 1, 26);
  const a1 = entero(args.anio, 'anio', 2015, 2100);
  const c2 = entero(args.catorcena_fin, 'catorcena_fin', 1, 26);
  const a2 = entero(args.anio_fin, 'anio_fin', 2015, 2100);
  if (c1 === undefined && c2 !== undefined) throw new ErrorDeUso('catorcena_fin requiere catorcena.');
  if (c1 !== undefined && a1 === undefined) {
    throw new ErrorDeUso('Indica también el anio de la catorcena (usa catorcena_actual si el usuario dijo "esta catorcena").');
  }
  if (a1 === undefined) return { params: {} };
  const anioFin = a2 ?? a1;
  if (c1 === undefined) {
    return { params: { yearInicio: a1, yearFin: anioFin }, descripcion: a1 === anioFin ? `año ${a1}` : `${a1} a ${anioFin}` };
  }
  const catFin = c2 ?? c1;
  const ini = `Cat ${c1}/${a1}`;
  const fin = `Cat ${catFin}/${anioFin}`;
  return {
    params: { yearInicio: a1, yearFin: anioFin, catorcenaInicio: c1, catorcenaFin: catFin },
    descripcion: ini === fin ? ini : `${ini} a ${fin}`,
  };
}

const PROPS_PERIODO_CATORCENAS = {
  catorcena: { type: 'integer', minimum: 1, maximum: 26, description: 'Número de catorcena (1 a 26). Requiere anio.' },
  anio: { type: 'integer', description: 'Año, p. ej. 2026. Si va solo, filtra todo el año.' },
  catorcena_fin: { type: 'integer', minimum: 1, maximum: 26, description: 'Para un rango: última catorcena. Si se omite, es la misma que catorcena.' },
  anio_fin: { type: 'integer', description: 'Para un rango que cruza de año: año de catorcena_fin.' },
};

/** Demo (PERIODOS_LIBRES): sin catorcenas, los listados solo se filtran por año. */
const PROPS_PERIODO: Record<string, unknown> = PERIODOS_LIBRES
  ? {
      anio: { type: 'integer', description: 'Año, p. ej. 2027: registros cuyo periodo cae en ese año.' },
      anio_fin: { type: 'integer', description: 'Para un rango de años.' },
    }
  : PROPS_PERIODO_CATORCENAS;

const NOMBRE: Record<Modulo, string> = { solicitudes: 'solicitudes', propuestas: 'propuestas', campanas: 'campañas' };

function crearBusqueda(modulo: Modulo, name: string, title: string, description: string): HerramientaMcp {
  return {
    name,
    title,
    description:
      `${description} Devuelve hasta ${POR_PAGINA} por página, solo de lo que el usuario puede ver en QEB. ` +
      'El estatus se puede dar con nombre aproximado (p. ej. "ajuste cto"). Todos los filtros son opcionales y se combinan. ' +
      'En los resultados, "cliente" es el anunciante y "razon_social" es quien factura (ambos del catálogo de clientes); ' +
      'con filtro de periodo, la cifra de dinero es solo de ese periodo (ver "aviso"). ' +
      '"caras" son las caras SOLICITADAS en los circuitos, no las reservadas en inventario. Los registros con sin_efecto (Rechazada, ' +
      'Cancelada) ya no tienen inventario apartado y su inversión no es venta: no la sumes a totales. reservas_liberadas = propuesta ' +
      'en estatus Liberada (la regla de 30 días le quitó las reservas; conserva sus circuitos y su monto como referencia).',
    inputSchema: {
      type: 'object',
      properties: {
        estatus: { type: 'array', items: { type: 'string' }, description: 'Uno o varios estatus. Si se omite, no filtra por estatus.' },
        busqueda: { type: 'string', description: 'Texto a buscar: cliente, marca, nombre de campaña, asesor, o un ID numérico. Ojo: es búsqueda por texto y trae también registros de OTROS clientes que mencionen la palabra (p. ej. una marca licenciada); para todo lo de un cliente usa cuic.' },
        cuic: { type: 'integer', minimum: 1, description: 'CUIC del cliente: devuelve solo los registros de ese cliente exacto (el CUIC viene en cada resultado de búsqueda).' },
        ...PROPS_PERIODO,
        pagina: { type: 'integer', minimum: 1, description: 'Página de resultados (1 por defecto).' },
      },
      additionalProperties: false,
    },
    async ejecutar(args, usuario) {
      const pagina = entero(args.pagina, 'pagina', 1, 10000) ?? 1;
      const estatus = await resolverEstatus(usuario, modulo, args.estatus);
      const per = filtroPeriodo(args);
      const busqueda = texto(args.busqueda, 100);
      const cuic = entero(args.cuic, 'cuic', 1, 2_000_000_000);
      const dir = await directorioClientes(usuario);
      let filas: Fila[];
      let total: number;
      let paginas: number;
      if (cuic !== undefined) {
        // La API solo busca por texto (LIKE) y no por CUIC: se trae lo que coincide con el
        // nombre del cliente y aquí se deja solo el cliente exacto; la paginación se hace
        // sobre ese resultado ya filtrado.
        const terminos = terminosDeCliente(dir.porCuic.get(cuic) || [], modulo);
        if (!terminos) throw new ErrorDeUso(`No hay ningún cliente con CUIC ${cuic} en el catálogo.`);
        const r = await apiGet<{ data: Fila[] }>(usuario, `/${modulo}`, {
          page: 1,
          limit: 2000,
          status: estatus.length ? estatus.join(',') : undefined,
          search: terminos,
          ...per.params,
          ...FILTRO_LISTADO[modulo],
        });
        const n = busqueda ? normalizar(busqueda) : '';
        const delCliente = (r.data || []).filter(f => {
          if (Number(f.cuic ?? clienteDe(dir, f)?.CUIC) !== cuic) return false;
          return !n || normalizar(JSON.stringify(RECORTE[modulo](f, clienteDe(dir, f)))).includes(n);
        });
        total = delCliente.length;
        paginas = Math.max(1, Math.ceil(total / POR_PAGINA));
        filas = delCliente.slice((pagina - 1) * POR_PAGINA, pagina * POR_PAGINA);
      } else {
        const r = await apiGet<{ data: Fila[]; pagination?: { total: number; totalPages: number } }>(usuario, `/${modulo}`, {
          page: pagina,
          limit: POR_PAGINA,
          status: estatus.length ? estatus.join(',') : undefined,
          search: busqueda,
          ...per.params,
          ...FILTRO_LISTADO[modulo],
        });
        filas = (r.data || []).slice(0, POR_PAGINA);
        paginas = r.pagination?.totalPages ?? 1;
        total = r.pagination?.total ?? filas.length;
      }
      // Con filtro de periodo, la API suma solo los circuitos que caen en ese periodo
      // (en los tres módulos); sin el aviso, la cifra se confunde con el total.
      const CIFRA: Record<Modulo, [string, string, string]> = {
        solicitudes: ['El "presupuesto" de cada solicitud', 'de la solicitud', 'detalle_solicitud'],
        propuestas: ['La "inversion" de cada propuesta', 'de la propuesta', 'detalle_propuesta'],
        campanas: ['La "inversion" de cada campaña', 'de la campaña', 'detalle_campana'],
      };
      return {
        total,
        pagina,
        paginas,
        filtros: { estatus: estatus.length ? estatus : 'todos', periodo: per.descripcion || 'todos', busqueda, cuic },
        aviso: per.descripcion
          ? `${CIFRA[modulo][0]} corresponde solo a ${per.descripcion}, no al total ${CIFRA[modulo][1]} (para el total usa ${CIFRA[modulo][2]}).`
          : undefined,
        [NOMBRE[modulo]]: filas.map(f => RECORTE[modulo](f, clienteDe(dir, f))),
        nota: paginas > pagina ? `Hay más resultados: pide la página ${pagina + 1} o afina los filtros.` : undefined,
      };
    },
  };
}

const buscarSolicitudes = crearBusqueda(
  'solicitudes',
  'buscar_solicitudes',
  'Buscar solicitudes',
  'Busca solicitudes en QEB. Una solicitud es la petición comercial inicial de un asesor para un cliente; al atenderse da origen a una propuesta.',
);
const buscarPropuestas = crearBusqueda(
  'propuestas',
  'buscar_propuestas',
  'Buscar propuestas',
  'Busca propuestas en QEB. Una propuesta es la cotización con circuitos e inventario que se trabaja con el cliente antes de volverse campaña ' +
    '(estatus habituales: Abierto, Ajuste Cto-Cliente, Ajuste Comercial, Ajuste Inventario, Pase a ventas, Atendido, Aprobada).',
);
const buscarCampanas = crearBusqueda(
  'campanas',
  'buscar_campanas',
  'Buscar campañas',
  'Busca campañas en QEB. Una campaña es la propuesta ya vendida, con inventario reservado y seguimiento de artes e instalación ' +
    '(estatus habituales: Aprobada, Por iniciar, Inicializada, finalizada, Ajuste CTO Cliente, Cancelada).',
);

const resumenPorEstatus: HerramientaMcp = {
  name: 'resumen_por_estatus',
  title: 'Resumen por estatus',
  description:
    'Cuenta cuántas solicitudes, propuestas o campañas hay en cada estatus, opcionalmente dentro de un periodo. ' +
    'Úsala para preguntas de "cuántas hay" o "cómo vamos" antes de listar; es más ligera que una búsqueda.',
  inputSchema: {
    type: 'object',
    properties: {
      modulo: { type: 'string', enum: ['solicitudes', 'propuestas', 'campanas'], description: 'Qué contar.' },
      ...PROPS_PERIODO,
    },
    required: ['modulo'],
    additionalProperties: false,
  },
  async ejecutar(args, usuario) {
    const modulo = String(args.modulo) as Modulo;
    if (!RECORTE[modulo]) throw new ErrorDeUso('modulo debe ser solicitudes, propuestas o campanas.');
    const per = filtroPeriodo(args);
    const r = await apiGet<{ data: { total?: number; byStatus?: Record<string, number> } }>(usuario, `/${modulo}/stats`, per.params);
    const porEstatus = r.data?.byStatus || {};
    const sinEfectoTotal = Object.entries(porEstatus).reduce((s, [k, n]) => s + (sinEfecto(k) ? Number(n) || 0 : 0), 0);
    return {
      modulo: NOMBRE[modulo],
      periodo: per.descripcion || 'todos',
      total: r.data?.total,
      por_estatus: porEstatus,
      sin_efecto: sinEfectoTotal || undefined,
      vigentes: r.data?.total !== undefined && sinEfectoTotal ? Number(r.data.total) - sinEfectoTotal : undefined,
      nota: sinEfectoTotal
        ? '"sin_efecto" suma Rechazada y Cancelada: son dos estatus distintos en QEB (Rechazada se pone a mano; Cancelada la pone el sistema al ' +
          'eliminar la solicitud) pero significan lo mismo para el negocio: el registro no siguió. No tienen inventario apartado.'
        : undefined,
    };
  },
};

// ---------------------------------------------------------------------------
// Detalle de una propuesta / campaña con sus circuitos
// ---------------------------------------------------------------------------

const MAX_CIRCUITOS = 60;

const contarFilas = (filas: Fila[], clave: (f: Fila) => unknown): Record<string, number> => {
  const o: Record<string, number> = {};
  for (const f of filas) {
    const k = String(clave(f) ?? '').trim() || 'sin dato';
    o[k] = (o[k] || 0) + 1;
  }
  return o;
};

let catorcenasCache: { filas: FilaCatorcena[]; hasta: number } | null = null;

/** Tabla de catorcenas (chica y casi inmutable): 10 min en memoria, compartida entre usuarios. */
export async function tablaCatorcenas(usuario: UsuarioMcp): Promise<FilaCatorcena[]> {
  if (catorcenasCache && catorcenasCache.hasta > Date.now()) return catorcenasCache.filas;
  const r = await apiGet<{ data: FilaCatorcena[] }>(usuario, '/solicitudes/catorcenas');
  catorcenasCache = { filas: r.data || [], hasta: Date.now() + ESTATUS_TTL_MS };
  return catorcenasCache.filas;
}

/**
 * Trae el registro SOLO si el usuario lo ve en el listado del módulo.
 *
 * Importante: GET /campanas/:id, /propuestas/:id y sus /caras NO validan visibilidad
 * (cualquier usuario autenticado obtiene cualquier id). El listado sí la aplica, así que
 * el detalle se autoriza contra el listado antes de pedir nada por id.
 */
async function filaVisible(usuario: UsuarioMcp, modulo: Modulo, id: number): Promise<Fila> {
  const r = await apiGet<{ data: Fila[] }>(usuario, `/${modulo}`, { search: id, limit: POR_PAGINA, page: 1, ...FILTRO_LISTADO[modulo] });
  const fila = (r.data || []).find(f => Number(f.id) === id);
  if (!fila) throw new ErrorDeUso(`No existe ese registro en ${NOMBRE[modulo]} con ID ${id}, o no tienes acceso a él.`);
  return fila;
}

async function circuitosDe(usuario: UsuarioMcp, modulo: 'propuestas' | 'campanas', id: number, tipoPeriodo: unknown) {
  const [r, cats] = await Promise.all([
    apiGet<{ data: Fila[] }>(usuario, `/${modulo}/${id}/caras`),
    tablaCatorcenas(usuario),
  ]);
  return resumirCircuitos(r.data || [], cats, tipoPeriodo);
}

function resumirCircuitos(caras: Fila[], cats: FilaCatorcena[], tipoPeriodo: unknown) {
  const etiqueta = (c: Fila): string => {
    const ini = c.inicio_periodo ? dia(c.inicio_periodo) : '';
    const fin = c.fin_periodo ? dia(c.fin_periodo) : '';
    if (!ini) return 'sin periodo';
    if (tipoPeriodo === 'mensual') return `${ini} a ${fin}`;
    const a = cats.find(x => dia(x.fecha_inicio) <= ini && dia(x.fecha_fin) >= ini);
    const b = cats.find(x => dia(x.fecha_inicio) <= fin && dia(x.fecha_fin) >= fin);
    if (!a) return `${ini} a ${fin}`;
    const la = `Cat ${a.numero_catorcena}/${a.a_o}`;
    const lb = b ? `Cat ${b.numero_catorcena}/${b.a_o}` : la;
    return la === lb ? la : `${la} a ${lb}`;
  };

  // Los artículos de impresión (IM-) no son caras: su "cantidad" son unidades a imprimir.
  // Se reportan aparte (unidades_impresion, importe_impresion) y NO entran en caras_renta;
  // En los totales, importe_total = importe_renta + importe_impresion: los tres van explícitos
  // para que nadie sume la impresión dos veces y la inversión siga cuadrando.
  // Mismo criterio que caras_esperadas_total en los listados. (Aprobado por Jos, 2026-12.)
  interface Suma {
    circuitos: number;
    caras_renta: number;
    caras_bonificadas: number;
    lineas_impresion?: number;
    unidades_impresion?: number;
    importe_renta: number;
    importe_impresion: number;
    /** renta + impresión: la inversión total. */
    importe_total: number;
  }
  const nueva = (): Suma => ({ circuitos: 0, caras_renta: 0, caras_bonificadas: 0, importe_renta: 0, importe_impresion: 0, importe_total: 0 });
  const sumar = (s: Suma, esImpresion: boolean, cantidad: number, bonif: number, importe: number) => {
    s.circuitos += 1;
    s.importe_total += importe;
    if (esImpresion) {
      s.lineas_impresion = (s.lineas_impresion || 0) + 1;
      s.unidades_impresion = (s.unidades_impresion || 0) + cantidad;
      s.importe_impresion += importe;
    } else {
      s.caras_renta += cantidad;
      s.caras_bonificadas += bonif;
      s.importe_renta += importe;
    }
  };

  const porPeriodo: Record<string, Suma> = {};
  const totales = nueva();
  const lista = caras.map(c => {
    const per = etiqueta(c);
    const esImpresion = String(c.articulo || '').trim().toUpperCase().startsWith('IM');
    const renta = Number(c.caras) || 0;
    const bonif = Number(c.bonificacion) || 0;
    const importe = Number(c.costo) || 0;
    sumar((porPeriodo[per] ||= nueva()), esImpresion, renta, bonif, importe);
    sumar(totales, esImpresion, renta, bonif, importe);
    const pendiente = [c.autorizacion_dg, c.autorizacion_dcm].some(a => a && a !== 'aprobado');
    return {
      articulo: c.articulo,
      es_impresion: esImpresion || undefined,
      formato: texto(c.formato),
      tipo: c.tipo,
      plaza: texto(c.estados),
      ciudades: texto(c.ciudad, 90),
      periodo: per,
      caras_renta: esImpresion ? undefined : renta,
      unidades_impresion: esImpresion ? renta : undefined,
      caras_bonificadas: (!esImpresion && bonif) || undefined,
      flujo: numero(c.caras_flujo),
      contraflujo: numero(c.caras_contraflujo),
      tarifa_publica: numero(c.tarifa_publica),
      importe: numero(importe),
      descuento: numero(c.descuento) || undefined,
      horario: c.hora_inicio && c.hora_fin ? `${c.hora_inicio} a ${c.hora_fin}` : undefined,
      autorizacion: pendiente ? { dg: c.autorizacion_dg, dcm: c.autorizacion_dcm } : undefined,
    };
  });
  for (const p of [totales, ...Object.values(porPeriodo)]) {
    p.importe_renta = Math.round(p.importe_renta * 100) / 100;
    p.importe_impresion = Math.round(p.importe_impresion * 100) / 100;
    p.importe_total = Math.round(p.importe_total * 100) / 100;
  }

  return {
    totales,
    por_periodo: porPeriodo,
    circuitos: lista.slice(0, MAX_CIRCUITOS),
    nota: lista.length > MAX_CIRCUITOS
      ? `Se muestran ${MAX_CIRCUITOS} de ${lista.length} circuitos; los totales y por_periodo sí incluyen todos.`
      : undefined,
  };
}

const SCHEMA_ID = (que: string) => ({
  type: 'object',
  properties: { id: { type: 'integer', minimum: 1, description: `ID de la ${que} (el que devuelven las búsquedas).` } },
  required: ['id'],
  additionalProperties: false,
});

function idDe(args: Record<string, unknown>): number {
  const id = entero(args.id, 'id', 1, 2_000_000_000);
  if (id === undefined) throw new ErrorDeUso('Falta el id.');
  return id;
}

const detalleCampana: HerramientaMcp = {
  name: 'detalle_campana',
  title: 'Detalle de campaña',
  description:
    'Abre una campaña por su ID: datos generales (cliente, marca, asesor, asignados, periodo, ODC, notas) y el desglose de sus circuitos ' +
    '(artículo, formato, plaza, ciudades, catorcena, caras de renta y bonificadas, flujo/contraflujo, tarifa e importe), con totales y ' +
    'Las unidades de impresión (artículos IM-) no cuentan como caras: van aparte en unidades_impresion e importe_impresion. importe_total ya es importe_renta + importe_impresion: no lo vuelvas a sumar. ' +
    'subtotales por catorcena. Úsala para preguntas sobre una campaña concreta. Si solo tienes el nombre, primero usa buscar_campanas.',
  inputSchema: SCHEMA_ID('campaña'),
  async ejecutar(args, usuario) {
    const id = idDe(args);
    const fila = await filaVisible(usuario, 'campanas', id);
    const [det, circ] = await Promise.all([
      apiGet<{ data: Fila }>(usuario, `/campanas/${id}`),
      circuitosDe(usuario, 'campanas', id, fila.tipo_periodo),
    ]);
    const d = det.data || {};
    const dir = await directorioClientes(usuario);
    const { inversion: _inv, caras: _c, circuitos: _n, ...general } = RECORTE.campanas(fila, clienteDe(dir, fila));
    return {
      ...general,
      asignados: texto(d.asignado, 300),
      descripcion: texto(d.descripcion, 300),
      notas: texto(d.notas, 300),
      aps: Array.isArray(d.posted_aps) && d.posted_aps.length ? d.posted_aps : undefined,
      inventario_reservado: numero(d.reservas_count),
      propuesta_id: d.propuesta_id,
      ...circ,
    };
  },
};

const detallePropuesta: HerramientaMcp = {
  name: 'detalle_propuesta',
  title: 'Detalle de propuesta',
  description:
    'Abre una propuesta por su ID: datos generales (cliente, marca, asesor, asignados, periodo, estatus, notas) y el desglose de sus circuitos ' +
    '(artículo, formato, plaza, ciudades, catorcena, caras de renta y bonificadas, tarifa, importe y autorizaciones pendientes), con totales y ' +
    'subtotales por catorcena. Las caras de los circuitos son las SOLICITADAS; "inventario" dice cuántas tienen de verdad una cara reservada ' +
    'hoy (caras_reservadas, por estatus de reserva) y cuántas faltan. Una propuesta Liberada conserva sus circuitos y su monto pero no tiene ' +
    'reservas. Las unidades de impresión (artículos IM-) no cuentan como caras: van aparte en unidades_impresion e importe_impresion. ' +
    'importe_total ya es importe_renta + importe_impresion: no lo vuelvas a sumar. ' +
    'Úsala para preguntas sobre una propuesta concreta. Si solo tienes el nombre, primero usa buscar_propuestas.',
  inputSchema: SCHEMA_ID('propuesta'),
  async ejecutar(args, usuario) {
    const id = idDe(args);
    const fila = await filaVisible(usuario, 'propuestas', id);
    const [det, circ, reservas] = await Promise.all([
      apiGet<{ data: Fila }>(usuario, `/propuestas/${id}`),
      circuitosDe(usuario, 'propuestas', id, fila.tipo_periodo),
      // Reservas vivas de la propuesta (las mismas del modal de reservas de la app).
      apiGet<{ data: Fila[] }>(usuario, `/propuestas/${id}/reservas-modal`).then(r => r.data || []).catch(() => null),
    ]);
    const d = det.data || {};
    const dir = await directorioClientes(usuario);
    const { inversion: _i, caras: _c, asignados: _a, ...general } = RECORTE.propuestas(fila, clienteDe(dir, fila));
    const solicitadas = circ.totales.caras_renta + circ.totales.caras_bonificadas;
    const deRenta = reservas ? reservas.filter(r => !/^IM-/i.test(String(r.articulo || ''))) : null;
    return {
      ...general,
      asignados: texto(fila.asignado, 300),
      descripcion: texto(d.descripcion, 300),
      notas: texto(d.notas, 300),
      campania_id: fila.campania_id,
      solicitud_id: fila.solicitud_id,
      inventario: deRenta
        ? {
            caras_solicitadas: solicitadas,
            caras_reservadas: deRenta.length,
            caras_sin_reservar: Math.max(0, solicitadas - deRenta.length),
            por_estatus_de_reserva: contarFilas(deRenta, r => r.estatus),
            nota:
              fila.status === 'Liberada'
                ? 'Propuesta Liberada: la regla de 30 días le quitó las reservas. Las caras y el monto que muestra son lo solicitado, no inventario apartado.'
                : sinEfecto(fila.status)
                  ? 'Propuesta sin efecto: no tiene inventario apartado.'
                  : 'Reservado/Bonificado = tentativas (no ocupan el espacio frente a otras propuestas). Vendido, Con Arte, Sin Arte = firmes.',
          }
        : undefined,
      ...circ,
    };
  },
};

const detalleSolicitud: HerramientaMcp = {
  name: 'detalle_solicitud',
  title: 'Detalle de solicitud',
  description:
    'Abre una solicitud por su ID: datos generales (cliente, marca, asesor, asignados, periodo, presupuesto, estatus, notas), el desglose de ' +
    'sus circuitos (artículo, formato, plaza, catorcena, caras, tarifa, importe y autorizaciones pendientes) con totales por catorcena, ' +
    'la bitácora de comentarios (compartida con su propuesta y campaña; "origen" dice desde dónde se escribió cada uno) y la bitácora de ' +
    'Notas Dirección. Si "comentarios" viene vacío, la solicitud no tiene comentarios. ' +
    'Las unidades de impresión (artículos IM-) no cuentan como caras: van en unidades_impresion. ' +
    'Si solo tienes el nombre, primero usa buscar_solicitudes.',
  inputSchema: SCHEMA_ID('solicitud'),
  async ejecutar(args, usuario) {
    const id = idDe(args);
    const fila = await filaVisible(usuario, 'solicitudes', id);
    const [det, cats, dir, notasDir] = await Promise.all([
      apiGet<{ data: { solicitud?: Fila; propuesta?: Fila; campania?: Fila; caras?: Fila[]; comentarios?: Fila[] } }>(usuario, `/solicitudes/${id}`),
      tablaCatorcenas(usuario),
      directorioClientes(usuario),
      // Bitácora de Notas Dirección; si falla no tumba el detalle.
      apiGet<{ data: Fila[] }>(usuario, `/solicitudes/${id}/notas-direccion`).then(r => r.data || []).catch(() => null),
    ]);
    const d = det.data || {};
    // Bitácora de comentarios: es UNA por solicitud y la comparten sus etapas; "origen"
    // dice desde dónde se escribió cada uno (solicitud, propuesta, campana o tarea).
    const todos = [...(d.comentarios || [])].sort((a, b) => String(b.creado_en).localeCompare(String(a.creado_en)));
    const comentarios = todos.slice(0, 15).map(c => ({
      autor: texto(c.autor_nombre),
      fecha: c.creado_en ? dia(c.creado_en) : undefined,
      origen: texto(c.origen),
      comentario: texto(c.comentario, 400),
    }));
    return {
      ...RECORTE.solicitudes(fila, clienteDe(dir, fila)),
      asignados: texto(fila.asignado, 300),
      descripcion: texto(d.solicitud?.descripcion, 300),
      notas: texto(d.solicitud?.notas, 300),
      propuesta_id: d.propuesta?.id,
      propuesta_estatus: d.propuesta?.status,
      campania_id: d.campania?.id,
      ...resumirCircuitos(d.caras || [], cats, fila.tipo_periodo),
      // Siempre presentes: [] significa "no tiene", no "no se consultó".
      comentarios,
      total_comentarios: todos.length,
      notas_direccion: notasDir === null
        ? undefined
        : notasDir.slice(-15).map(n => ({
            autor: texto(n.autor_nombre),
            rol: texto(n.autor_rol),
            fecha: n.created_at ? dia(n.created_at) : undefined,
            nota: texto(n.texto, 400),
            inicial: n.origen === 'inicial' || undefined,
          })),
    };
  },
};

// ---------------------------------------------------------------------------
// Gestor de artes (Tareas de Seguimiento de una campaña)
// ---------------------------------------------------------------------------
//
// Cómo funciona el gestor, para no malinterpretar sus números:
//  - SOLO entran las caras que ya tienen APS asignado (rsv.APS > 0). Una cara reservada
//    sin APS no aparece en ninguna pestaña: es normal, no falta ni es error.
//  - Dentro del gestor una cara avanza por etapas y cambia de pestaña: sin arte → con
//    arte (en revisión / aprobado / rechazado) → impresión o programación → instalación
//    → testigo.
//  - "inventario-testigos" NO es una lista de testigos: son las caras ligadas a una tarea
//    de Instalación. Testigo real = la reserva tiene imagen_testigo.
//  - reservas.fecha_testigo se llena con la fecha de CREACIÓN de la reserva (la columna es
//    obligatoria) y solo se vuelve fecha de testigo cuando se sube uno. Sin imagen de
//    testigo, esa fecha no significa nada y no se reporta.

const MAX_LISTA = 50;

const contar = (filas: Fila[], clave: (f: Fila) => unknown): Record<string, number> => {
  const o: Record<string, number> = {};
  for (const f of filas) {
    const k = String(clave(f) ?? '').trim() || 'sin dato';
    o[k] = (o[k] || 0) + 1;
  }
  return o;
};
const catDe = (f: Fila) => (f.numero_catorcena && f.anio_catorcena ? `Cat ${f.numero_catorcena}/${f.anio_catorcena}` : 'sin catorcena');
/** Una fila del gestor puede agrupar varias reservas (p. ej. un "Completo" = flujo + contraflujo). */
const carasDe = (f: Fila) => Math.max(1, Number(f.caras_totales) || 1);
const sumaCaras = (filas: Fila[]) => filas.reduce((s, f) => s + carasDe(f), 0);
const tieneAps = (f: Fila) => String(f.APS ?? '').split(',').some(a => Number(a) > 0);
const tieneTestigo = (f: Fila) => String(f.imagen_testigo ?? '').trim() !== '';

// ---- tareas -----------------------------------------------------------------

/**
 * Tipos que son AVISOS del resultado de algo, no trabajo por hacer. El sistema los crea
 * como tarea "Pendiente" (p. ej. una "Aprobación DG" cada vez que Dirección aprueba) y
 * nada los cierra, así que se acumulan. Se cuentan aparte para que la lista de pendientes
 * muestre solo lo que alguien tiene que atender.
 */
const esAviso = (tipo: string) =>
  /^(aprobaci[oó]n|rechazo) (dg|dcm|dae)$/i.test(tipo) || /^(notificaci[oó]n|menci[oó]n en ticket|rechazo eliminaci[oó]n|recordatorio)$/i.test(tipo);

const estaAbierta = (estatus: unknown) => !/atendid|aprobad|rechaz|complet|finaliz|cancel|resuel/i.test(String(estatus));

/** Las de seguimiento de campaña duran lo que la campaña: su fecha límite real es el fin de la campaña. */
const esSeguimientoCampana = (tipo: string) => /^seguimiento campaña/i.test(tipo);

const diasEntre = (desde: string, hasta: string) =>
  Math.round((new Date(`${hasta}T00:00:00Z`).getTime() - new Date(`${desde}T00:00:00Z`).getTime()) / 86_400_000);

const artesCampana: HerramientaMcp = {
  name: 'artes_campana',
  title: 'Gestor de artes de una campaña',
  description:
    'Estado del gestor de artes (Tareas de Seguimiento) de una campaña. IMPORTANTE para leerlo: el gestor solo muestra las caras que ya ' +
    'tienen ODC asignada; las caras de la campaña sin ODC todavía no aparecen en él (no es un error ni faltan). "cobertura" dice, por ' +
    'catorcena, cuántas caras planeó la campaña, cuántas ya están en el gestor y cuántas esperan ODC. Dentro del gestor cada cara ' +
    'avanza por etapas: sin arte → con arte (en revisión, aprobado o rechazado) → instalación → testigo. Devuelve además el estado de ' +
    'los artes, la instalación (caras en tarea de instalación, instaladas y con testigo real) y las tareas de la campaña: las pendientes ' +
    'que alguien debe atender (con responsable, asignado, fecha límite y si está vencida) separadas de los avisos informativos. ' +
    'Con listar puedes pedir el listado de caras de un grupo (hasta ' + MAX_LISTA + '). Para el significado de tipos y estatus de tarea usa glosario. ' +
    'Úsala para "cómo van los artes", "qué falta por subir", "qué tareas tiene pendientes" de una campaña concreta.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'integer', minimum: 1, description: 'ID de la campaña.' },
      listar: {
        type: 'string',
        enum: ['sin_arte', 'con_arte', 'instalacion', 'sin_aps', 'testigos'],
        description:
          'Opcional: además del resumen, lista las caras de ese grupo. sin_arte/con_arte = caras del gestor; instalacion = caras en tarea de ' +
          'instalación; sin_aps = caras reservadas que aún no entran al gestor. ("testigos" equivale a "instalacion".)',
      },
      catorcena: { type: 'integer', minimum: 1, maximum: 26, description: 'Opcional, con listar: solo esa catorcena. Requiere anio.' },
      anio: { type: 'integer', description: 'Año de la catorcena.' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  async ejecutar(args, usuario) {
    const id = idDe(args);
    const fila = await filaVisible(usuario, 'campanas', id);
    let listar = args.listar ? String(args.listar) : undefined;
    if (listar === 'testigos') listar = 'instalacion';
    if (listar && !['sin_arte', 'con_arte', 'instalacion', 'sin_aps'].includes(listar)) {
      throw new ErrorDeUso('listar debe ser sin_arte, con_arte, instalacion o sin_aps.');
    }
    const c = entero(args.catorcena, 'catorcena', 1, 26);
    const a = entero(args.anio, 'anio', 2015, 2100);
    if (c !== undefined && a === undefined) throw new ErrorDeUso('Indica también el anio de la catorcena.');

    const pedir = (sufijo: string, params: Record<string, string | boolean> = {}) =>
      apiGet<{ data: Fila[] }>(usuario, `/campanas/${id}/${sufijo}`, params).then(r => r.data || []);
    const [conArte, sinArteTodas, instalacion, tareas, circ] = await Promise.all([
      pedir('inventario-arte'),
      // includeWithoutAps: trae también las caras reservadas que aún no tienen APS, para
      // poder decir cuáles faltan por entrar al gestor (la app lo usa en el Versionario).
      pedir('inventario-sin-arte', { includeWithoutAps: true }),
      pedir('inventario-testigos'),
      pedir('tareas'),
      circuitosDe(usuario, 'campanas', id, fila.tipo_periodo).catch(() => null),
    ]);
    const sinArte = sinArteTodas.filter(tieneAps); // en el gestor, sin arte
    const sinAps = sinArteTodas.filter(f => !tieneAps(f)); // reservadas, aún fuera del gestor

    // ---- cobertura: lo planeado por la campaña vs lo que ya está en el gestor ----
    const esMensual = fila.tipo_periodo === 'mensual';
    const enGestorPorCat: Record<string, number> = {};
    const sinApsPorCat: Record<string, number> = {};
    for (const f of [...conArte, ...sinArte]) enGestorPorCat[catDe(f)] = (enGestorPorCat[catDe(f)] || 0) + carasDe(f);
    for (const f of sinAps) sinApsPorCat[catDe(f)] = (sinApsPorCat[catDe(f)] || 0) + carasDe(f);
    const planPorCat: Record<string, number> = {};
    if (circ && !esMensual) {
      for (const [k, v] of Object.entries(circ.por_periodo)) planPorCat[k] = v.caras_renta + v.caras_bonificadas;
    }
    const ordenCat = (k: string) => {
      const m = /^Cat (\d+)\/(\d+)/.exec(k);
      return m ? Number(m[2]) * 100 + Number(m[1]) : 999999;
    };
    const catorcenas = [...new Set([...Object.keys(planPorCat), ...Object.keys(enGestorPorCat), ...Object.keys(sinApsPorCat)])].sort((x, y) => ordenCat(x) - ordenCat(y));
    const porCatorcena = catorcenas.map(k => {
      const planeadas = planPorCat[k];
      const enGestor = enGestorPorCat[k] || 0;
      const esperanAps = sinApsPorCat[k] || 0;
      const estado =
        enGestor > 0 && esperanAps === 0 && (planeadas === undefined || enGestor >= planeadas) ? 'completa en el gestor'
          : enGestor > 0 ? 'parcial en el gestor'
            : esperanAps > 0 ? 'reservada, sin ODC: aún no aparece en el gestor'
              : 'sin caras reservadas';
      return { catorcena: k, caras_planeadas: planeadas, en_gestor: enGestor, reservadas_sin_aps: esperanAps || undefined, estado };
    });
    const fueraDelGestor = porCatorcena.filter(p => p.en_gestor === 0).map(p => p.catorcena);

    // ---- artes (solo caras del gestor) ----
    const artesPorCat: Record<string, { con_arte: number; sin_arte: number }> = {};
    for (const f of conArte) (artesPorCat[catDe(f)] ||= { con_arte: 0, sin_arte: 0 }).con_arte += carasDe(f);
    for (const f of sinArte) (artesPorCat[catDe(f)] ||= { con_arte: 0, sin_arte: 0 }).sin_arte += carasDe(f);
    const revision: Record<string, number> = {};
    for (const f of conArte) {
      const k = String(f.arte_aprobado ?? '').trim() || 'sin dato';
      revision[k] = (revision[k] || 0) + carasDe(f);
    }

    // ---- instalación y testigos ----
    const instaladas = instalacion.filter(f => Number(f.instalado));
    const conTestigo = instalacion.filter(tieneTestigo);
    // Caras marcadas instaladas fuera de una tarea de instalación (se ven en con_arte).
    const idsEnTarea = new Set(instalacion.flatMap(f => String(f.rsv_ids || '').split(',')));
    const instaladasSinTarea = conArte.filter(f => Number(f.instalado) && !String(f.rsv_ids || '').split(',').some(x => idsEnTarea.has(x)));

    // ---- listado opcional ----
    const grupos: Record<string, Fila[]> = { sin_arte: sinArte, con_arte: conArte, instalacion, sin_aps: sinAps };
    let listado: Fila | undefined;
    if (listar) {
      const filtradas = grupos[listar].filter(f => c === undefined || (Number(f.numero_catorcena) === c && Number(f.anio_catorcena) === a));
      listado = {
        grupo: listar,
        total_caras: sumaCaras(filtradas),
        caras: filtradas.slice(0, MAX_LISTA).map(f => ({
          codigo: texto(f.codigo_unico_display || f.codigo_unico),
          ubicacion: texto(f.ubicacion, 80),
          plaza: texto(f.plaza),
          formato: texto(f.mueble),
          cara: texto(f.tipo_de_cara_display || f.tipo_de_cara),
          tipo: texto(f.tradicional_digital),
          catorcena: catDe(f),
          articulo: texto(f.articulo),
          aps: tieneAps(f) ? f.APS : undefined,
          arte: listar === 'sin_aps' ? undefined : texto(f.arte_aprobado),
          instalada: f.instalado === undefined ? undefined : Boolean(Number(f.instalado)),
          motivo_rechazo: texto(f.comentario_rechazo, 200),
          tarea_instalacion: listar === 'instalacion' ? texto(f.tarea_instalacion_estatus) : undefined,
          // fecha_testigo solo vale si hay imagen: sin ella es la fecha en que se creó la reserva.
          tiene_testigo: listar === 'instalacion' ? tieneTestigo(f) : undefined,
          fecha_testigo: tieneTestigo(f) && f.fecha_testigo ? dia(f.fecha_testigo) : undefined,
        })),
        nota: filtradas.length > MAX_LISTA ? `Se muestran ${MAX_LISTA} de ${filtradas.length} filas; filtra por catorcena para ver el resto.` : undefined,
      };
    }

    // ---- tareas ----
    const hoy = hoyCdmx();
    const finCampana = fila.fecha_fin ? dia(fila.fecha_fin) : undefined;
    const abiertas = tareas.filter(t => estaAbierta(t.estatus));
    const avisos = abiertas.filter(t => esAviso(String(t.tipo || '')));
    const porAtender = abiertas.filter(t => !esAviso(String(t.tipo || '')));
    const describir = (t: Fila) => {
      const tipo = String(t.tipo || '');
      const seguimiento = esSeguimientoCampana(tipo);
      // Las de seguimiento duran lo que la campaña: su límite real es el fin de la campaña,
      // no los 7 días con que el sistema las crea.
      const limite = seguimiento && finCampana ? finCampana : t.fecha_fin ? dia(t.fecha_fin) : undefined;
      const vencida = limite !== undefined && limite < hoy;
      return {
        id: t.id,
        tipo: texto(tipo),
        titulo: texto(t.titulo, 100),
        estatus: t.estatus,
        responsable: texto(t.responsable_nombre || t.responsable),
        asignado: texto(t.asignado, 120),
        sin_asignado: !String(t.asignado || '').trim() || undefined,
        fecha_limite: limite,
        limite_es_fin_de_campana: seguimiento && finCampana ? true : undefined,
        vencida,
        dias_vencida: vencida ? diasEntre(limite as string, hoy) : undefined,
      };
    };
    const pendientes = porAtender.map(describir).sort((x, y) => (y.dias_vencida || 0) - (x.dias_vencida || 0));

    return {
      campana: { id, nombre: texto(fila.nombre), estatus: fila.status, cliente: texto(fila.cliente_nombre), asesor: texto(fila.T0_U_Asesor), fecha_fin: finCampana },
      // Una campaña 'finalizada' no se reabre sola: si después se le agrega un periodo futuro, queda finalizada con exhibición pendiente.
      alerta:
        /finalizada/i.test(String(fila.status)) && finCampana !== undefined && finCampana >= hoy
          ? 'La campaña está "finalizada" pero su fecha de fin (' + finCampana + ') aún no llega: tiene periodos vigentes o futuros. Suele pasar cuando se le agrega un periodo después de que el sistema la finalizó; el estatus no se reabre solo y hay que revisarlo en QEB.'
          : undefined,
      como_leer:
        'El gestor solo incluye caras con ODC asignada. Las caras de "reservadas_sin_aps" y las catorcenas de "catorcenas_fuera_del_gestor" ' +
        'todavía no aparecen en ninguna pestaña del gestor: entrarán cuando se les asigne ODC. Las cifras de artes e instalación son solo de caras que ya están en el gestor.',
      cobertura: {
        caras_planeadas: esMensual || !circ ? undefined : Object.values(planPorCat).reduce((s, n) => s + n, 0),
        caras_en_gestor: sumaCaras(conArte) + sumaCaras(sinArte),
        caras_reservadas_sin_aps: sumaCaras(sinAps),
        catorcenas_fuera_del_gestor: fueraDelGestor,
        por_catorcena: porCatorcena,
        nota: esMensual
          ? 'Campaña mensual: el gestor agrupa por catorcena y la campaña por mes, así que no se compara contra lo planeado.'
          : 'caras_planeadas = caras de renta + bonificadas de los circuitos (sin unidades de impresión). Puede diferir de las reservadas si la campaña está incompleta.',
      },
      artes: {
        caras_con_arte: sumaCaras(conArte),
        caras_sin_arte: sumaCaras(sinArte),
        revision_de_arte: revision,
        por_catorcena: artesPorCat,
      },
      instalacion: {
        caras_en_tarea_de_instalacion: sumaCaras(instalacion),
        por_estatus_de_tarea: (() => {
          const o: Record<string, number> = {};
          for (const f of instalacion) {
            const k = String(f.tarea_instalacion_estatus ?? '').trim() || 'sin dato';
            o[k] = (o[k] || 0) + carasDe(f);
          }
          return o;
        })(),
        caras_instaladas: sumaCaras(instaladas) + sumaCaras(instaladasSinTarea),
        caras_con_testigo: sumaCaras(conTestigo),
        nota:
          'Instalada = alguien marcó la cara como instalada en el sistema. Con testigo = tiene foto de testigo cargada. ' +
          'Si ambas están en 0 no hay registro de instalación en el sistema para esta campaña (no significa que físicamente no se instaló).',
      },
      tareas: {
        total: tareas.length,
        por_tipo_y_estatus: contar(tareas, t => `${t.tipo} · ${t.estatus}`),
        pendientes_por_atender: pendientes.length,
        vencidas: pendientes.filter(p => p.vencida).length,
        sin_asignado: pendientes.filter(p => p.sin_asignado).length,
        pendientes: pendientes.slice(0, 30),
        avisos_sin_cerrar: avisos.length
          ? {
              total: avisos.length,
              por_tipo: contar(avisos, t => t.tipo),
              nota: 'Son avisos informativos del resultado de una autorización o notificación (p. ej. "Aprobación DG"). El sistema los deja "Pendiente" hasta que el usuario los cierra; no son trabajo por hacer.',
            }
          : undefined,
        nota:
          (pendientes.length > 30 ? `Se muestran 30 de ${pendientes.length} pendientes, primero las más vencidas. ` : '') +
          'responsable = quien pidió la tarea o lleva su seguimiento; asignado = quien debe atenderla. ' +
          'Las tareas de "Seguimiento Campaña" siguen abiertas mientras la campaña esté activa: su fecha límite aquí es el fin de la campaña. ' +
          'El estatus "Aprobada" en una tarea no es una aprobación de la tarea: el sistema lo pone a todas las tareas de una propuesta cuando la propuesta se aprueba.',
      },
      listado,
    };
  },
};

// ---------------------------------------------------------------------------
// Glosario
// ---------------------------------------------------------------------------
//
// Fuentes: el código de qeb-Back (dónde se crea cada tarea y quién queda como
// responsable/asignado), los estatus que existen en la tabla `tareas` y la lista de tipos
// del manual de QEBooh. Lo marcado "por confirmar" es una lectura del código/datos que
// falta validar con el área.

const GLOSARIO_TAREAS = {
  que_es_una_tarea:
    'Una tarea es un pendiente o un aviso dirigido a una persona, ligado a una solicitud, propuesta o campaña. Se ven en Notificaciones y en ' +
    'Tareas de Seguimiento de la campaña.',
  responsable_y_asignado: {
    responsable: 'Quien pidió la tarea o lleva su seguimiento (el dueño del pendiente).',
    asignado: 'Quien debe atenderla o resolverla.',
    nota:
      'En las tareas de seguimiento y ajuste es la misma persona en ambos campos. Difieren cuando alguien le pide algo a otra área: en una ' +
      '"Autorización DG" el responsable es quien la solicitó y el asignado es el Director. Si "asignado" viene vacío, la tarea no tiene quién la atienda.',
  },
  estatus_de_tarea: {
    Pendiente: 'Creada y sin atender.',
    Atendido: 'La persona asignada ya la atendió o resolvió.',
    Cancelado: 'La tarea ya no aplica. En una "Facturación ODC" significa que la ODC se quitó de la campaña.',
    'ODC completada': 'Solo en "Seguimiento ODC": la ODC ya se facturó y el seguimiento se puede finalizar.',
    'ODC cancelada': 'Solo en "Seguimiento ODC": la ODC se quitó de la campaña; el seguimiento se puede finalizar.',
    Aprobada:
      'NO es una aprobación de la tarea. Cuando una propuesta se aprueba y pasa a campaña, el sistema marca así TODAS las tareas de esa propuesta ' +
      '(las cierra de golpe). Por eso repite el estatus del flujo comercial.',
    Rechazado: 'La autorización o revisión que pedía la tarea fue rechazada.',
    Activo: 'En curso (por confirmar): se usa en impresión, recepción parcial, revisión de artes e instalaciones por rotación.',
    Finalizada: 'Proceso terminado (por confirmar): se usa en recepción, revisión de artes, prueba de color y actividad comercial.',
    Completado: 'Instalación o testigo completado (uso antiguo, casi sin registros).',
    'Notificación nueva': 'Aviso que el usuario aún no abre.',
    relacion_con_el_flujo:
      'El estatus de una tarea es independiente del estatus de la solicitud, propuesta o campaña, salvo "Aprobada" (ver arriba). Una campaña puede ' +
      'estar finalizada y conservar tareas "Pendiente" que nadie cerró.',
  },
  tareas_que_son_avisos:
    'Aprobación DG/DCM, Rechazo DG/DCM, Rechazo Eliminación, Notificación y Mención en Ticket no son trabajo por hacer: informan un resultado. El ' +
    'sistema crea una nueva "Pendiente" cada vez (p. ej. una "Aprobación DG" por cada aprobación de Dirección) y no cierra las anteriores, así que se acumulan.',
  tipos: {
    'Seguimiento Solicitud': 'Para el asesor que creó la solicitud: darle seguimiento. Se crea al crear la solicitud.',
    'Atender Propuesta': 'Para las personas asignadas a la propuesta (Tráfico/analistas): trabajarla. Se crea al atender la solicitud.',
    'Seguimiento Propuesta': 'Para quien creó la solicitud: seguimiento de su propuesta. Se cierra sola ("Atendido") cuando la propuesta se aprueba.',
    'Seguimiento Campaña': 'Para cada analista asignado: dar seguimiento a la campaña mientras esté activa. El sistema la crea con límite de 7 días; su vigencia real es hasta el fin de la campaña.',
    'Seguimiento Campaña UDC': 'Igual que la anterior, para Tráfico en campañas de aeropuerto (UDC).',
    Seguimiento: 'Seguimiento general de un registro (por confirmar a quién va).',
    'Ajuste Cto Cliente': 'Para el asesor comercial: la propuesta o campaña regresó a ajuste con el cliente.',
    'Ajuste Comercial': 'Para el asesor comercial: revisar condiciones comerciales de la propuesta.',
    'Ajuste de Caras': 'Aviso de que se modificaron caras de un circuito y hay que revisarlo (por confirmar quién la atiende).',
    'Ajuste Inventario Bloqueado': 'Para Tráfico: un inventario asignado quedó bloqueado/no disponible y hay que sustituirlo.',
    'Sustituir Inventario': 'Para Tráfico: reemplazar un inventario de la campaña.',
    'Autorización DG': 'Petición al Director General para autorizar circuitos que rebasan umbrales de tarifa o caras. Responsable: quien la pide. Asignado: Director General.',
    'Autorización DCM': 'Igual, para el Director Comercial. Si hay DG y DCM pendientes a la vez, se escala a DG.',
    'Filtro Autorización DG': 'Paso previo: el Gerente Comercial valida antes de que llegue al Director General.',
    'Filtro Autorización DCM': 'Paso previo del Gerente Comercial para DCM (en desuso desde nov-2026).',
    'Aprobación DG': 'AVISO al asesor (y al gerente que filtró): Dirección General aprobó sus circuitos.',
    'Aprobación DCM': 'AVISO al asesor: Dirección Comercial aprobó sus circuitos.',
    'Rechazo DG': 'AVISO al asesor: Dirección General rechazó; debe corregir y reenviar.',
    'Rechazo DCM': 'AVISO al asesor: Dirección Comercial rechazó.',
    'Corrección Autorización': 'Para el asesor: corregir un circuito devuelto por el Gerente Comercial o Dirección.',
    'Filtro Autorización Eliminación': 'El Gerente Comercial valida la eliminación de un circuito de campaña.',
    'Autorización Eliminación': 'Dirección autoriza o rechaza eliminar un circuito de campaña.',
    'Rechazo Eliminación': 'AVISO: se rechazó la eliminación del circuito.',
    'Facturación ODC':
      'Para Facturación (las personas que eligió quien creó la ODC). Nace al crear una ODC en el detalle de la campaña y trae lo necesario para ' +
      'facturarla: cliente, campaña y circuitos por periodo con caras, tarifa, descuento, importe e inventarios. Al finalizarla ("Atendido") la ODC ' +
      'cuenta como Facturada; reabrirla quita el facturado. Queda en "Cancelado" si la ODC se quita de la campaña. Responsable: quien creó la ODC.',
    'Seguimiento ODC':
      'Para quien creó la ODC: seguimiento de su facturación. Sigue "Pendiente" mientras la ODC no se factura; pasa a "ODC completada" cuando ' +
      'Facturación finaliza su tarea, o a "ODC cancelada" si la ODC se quita. Solo entonces su dueño puede finalizarla. Comparte comentarios con ' +
      'la tarea "Facturación ODC" de la misma ODC.',
    'Filtro Desposteo': 'El Gerente Comercial filtra una solicitud de desposteo (cancelar una ODC).',
    'Autorización Desposteo': 'Facturación autoriza el desposteo antes de que TI lo ejecute.',
    'Revisión de artes': 'El analista la crea y Diseño la resuelve: aprobar o rechazar los artes.',
    Correccion: 'Para el analista cuando Diseño rechaza un arte: corregir y volver a subir.',
    'Prueba de Color': 'Solicitud de prueba de color de un circuito.',
    'Seguimiento Prueba de color': 'Para analista y Dirección: seguimiento de una prueba de color enviada al proveedor.',
    'Orden de Impresión': 'Orden para producir el material impreso (artículos de impresión).',
    Impresión: 'Para Compradores y Operaciones: producción del material.',
    Recepción: 'Para Operaciones de la plaza: recibir el material impreso.',
    'Gestión de Recepción Parcial': 'Recepción del material por partes.',
    'Programación para Tráfico': 'Para Tráfico: programar el contenido en pantallas digitales.',
    Instalación: 'Para Operaciones de la plaza: instalar el arte en las caras indicadas. La crea el analista o Tráfico.',
    Testigo: 'Cargar o validar la foto de testigo de la instalación (uso antiguo, casi sin registros).',
    'Actividad Comercial': 'Actividad manual que registra el asesor (lead, propuesta o campaña).',
    Notificación: 'AVISO informativo general.',
    'Mención en Ticket': 'AVISO: te mencionaron en un ticket de soporte.',
    Recordatorio: 'AVISO programado desde una acción manual del historial.',
  },
};

const GLOSARIO_INVENTARIO = {
  que_es_un_registro:
    'Cada registro del inventario es UNA CARA (la superficie donde va un anuncio), no un mueble. Un mueble (un parabús, una columna) tiene ' +
    'varias caras y cada una se vende, se bloquea y se reserva por separado.',
  mueble_con_caras_distintas:
    'Es correcto que dos caras del mismo mueble tengan datos distintos: una puede ser Digital (pantalla) y la otra Tradicional (impresa), ' +
    'con distinto número de espacios, estatus o tarifa. Comparten ubicación, plaza y el número inicial del código.',
  campos: {
    codigo: 'Código único de la cara: número del mueble + cara + plaza (p. ej. 1054_Flujo_Ciudad de México).',
    formato: 'El mueble: PARABUS, COLUMNA, MUPIS, MULTISERVICIO, UNIPOLAR, etc.',
    cara: 'Flujo = de frente al sentido del tránsito; Contraflujo = de espaldas. Flujo2 / Contraflujo2 = segunda cara del mismo lado.',
    tipo: 'Tradicional = anuncio impreso. Digital = pantalla.',
    espacios:
      'Lugares vendibles de la cara. Tradicional: 1 (un solo anuncio por periodo). Digital: son los SPOTS de la pantalla, que rotan anuncios ' +
      'de varios clientes (normalmente 13 o 20).',
    circuito_digital: 'CTO 1 a CTO 5: paquete de pantallas digitales al que pertenece la cara. Solo lo tienen las digitales.',
    sentido: 'Dirección de la vialidad donde está: N-S, S-N, P-O (poniente a oriente), O-P.',
    isla: 'SI/NO: si el parabús es de tipo isla (por confirmar la definición exacta con Operaciones).',
    nse: 'Nivel socioeconómico de la zona: AB, ABC, ABC+, C, CD, CDE, D, DE.',
    tarifa_publica: 'Precio de lista de la cara por periodo.',
    plaza_y_municipio: 'Plaza = ciudad comercial (GUADALAJARA, LEÓN…). El municipio es la demarcación dentro de la plaza.',
  },
  estatus: {
    Disponible: 'La cara se puede vender. No dice si está libre en una fecha: eso es la ocupación por reservas.',
    'Bloqueado / No Disponible': 'Sacada de la venta temporalmente (mismo estatus con dos nombres; "No Disponible" es el nuevo). Puede tener vigencia.',
    Inhabilitado: 'Sacada de la venta sin fecha de regreso.',
    Inactivo: 'Dada de baja del inventario.',
  },
  estatus_vs_ocupacion:
    'El estatus es administrativo. La ocupación (libre u ocupada por una campaña en una catorcena) sale de las reservas: ocupan las vendidas y ' +
    'las bloqueadas por Tráfico; las tentativas de propuestas no ocupan. Las digitales no se agotan: rotan spots.',
};

const GLOSARIO_AUTORIZACIONES = {
  que_son:
    'Algunos circuitos necesitan el visto bueno de Dirección antes de avanzar. La autorización es POR CIRCUITO, no por solicitud completa.',
  quien_autoriza: {
    DG: 'Dirección General. Antes de llegar al Director General pasa por un filtro del Gerente Comercial.',
    DCM: 'Dirección Comercial.',
    escalamiento: 'Si un mismo registro tiene circuitos para DG y para DCM, todos se mandan a DG.',
  },
  que_la_dispara: [
    'Tarifa efectiva (importe entre caras totales, incluidas las bonificadas) dentro de los rangos de la tabla de criterios: un descuento o una bonificación alta bajan la tarifa efectiva.',
    'Número de caras del circuito dentro de los rangos de la tabla de criterios.',
    'Número impar de caras (renta + bonificadas): va a DCM, salvo kioscos y digitales.',
    'Artículos de cortesía (CT-) e intercambio (IN-): siempre a DCM.',
    'Artículos especiales (ESP-/ES-) sin tarifa: a DCM.',
  ],
  que_no_la_requiere: 'Bonificaciones (BF-/CF-), impresión (IM-) y todo lo de aeropuerto (UDC).',
  umbrales:
    'Los rangos de tarifa y de caras no son fijos: dependen del formato, del tipo (Tradicional/Digital) y de la plaza (Ciudad de México, Guadalajara, ' +
    'Monterrey, otras) y se configuran en la tabla de criterios de autorización de QEB.',
  estados_de_un_circuito: {
    aprobado: 'Autorizado, o nunca necesitó autorización (no existe un valor "no requiere").',
    pendiente: 'Esperando la decisión de Dirección.',
    rechazado: 'Dirección lo rechazó; el asesor debe corregirlo y reenviarlo.',
    correccion: 'El Gerente Comercial lo devolvió en el filtro para que el asesor lo corrija.',
  },
  en_los_resultados:
    'El campo "autorizacion" de búsquedas y detalles cuenta circuitos: pendientes_dg, pendientes_dcm, en_correccion y rechazados. Si no aparece, todos están aprobados.',
  que_bloquea: {
    atender_la_solicitud: 'No se puede atender con circuitos pendientes, rechazados o en corrección.',
    reservar_inventario: 'No se puede asignar inventario a un circuito pendiente.',
    pase_a_ventas: 'No se puede poner "Pase a ventas" ni aprobar la propuesta con circuitos pendientes, rechazados o en corrección.',
    asignar_aps: 'No se puede asignar ODC a un circuito que no esté aprobado.',
    rechazar_o_cancelar: 'Con circuitos pendientes tampoco se puede rechazar ni cancelar: primero hay que resolver la autorización.',
  },
};

const glosario: HerramientaMcp = {
  name: 'glosario',
  title: 'Glosario de QEB',
  description:
    'Significados que no se deducen de los datos. tema "tareas": qué es cada tipo de tarea y quién la atiende, qué significa cada estatus de ' +
    'tarea y cómo se relaciona con el estatus de la propuesta o campaña, y la diferencia entre responsable y asignado. tema "inventario": ' +
    'qué es cada campo de una cara (espacios/spots, circuito digital, cara, sentido, isla), los estatus y por qué dos caras del mismo mueble ' +
    'pueden diferir. tema "autorizaciones": qué son DG y DCM, qué circuitos requieren autorización, sus estados y qué bloquean (atender, ' +
    'reservar, pase a ventas, ODC). Úsalo antes de interpretar tareas, inventario o autorizaciones, o cuando pregunten "qué significa" algo.',
  inputSchema: {
    type: 'object',
    properties: {
      tema: { type: 'string', enum: ['tareas', 'inventario', 'autorizaciones'] },
      tipo: { type: 'string', description: 'Opcional, solo con tema "tareas": un tipo de tarea concreto, p. ej. "Aprobación DG".' },
    },
    required: ['tema'],
    additionalProperties: false,
  },
  async ejecutar(args) {
    if (String(args.tema) === 'inventario') return GLOSARIO_INVENTARIO;
    if (String(args.tema) === 'autorizaciones') {
      // Demo: las autorizaciones de Dirección están apagadas (config/demo.ts).
      if (!AUTORIZACIONES_DIRECCION_HABILITADAS) {
        return { nota: 'En este ambiente las autorizaciones de Dirección (DG/DCM) están apagadas: todo circuito queda aprobado al crearse y no se generan tareas de autorización.' };
      }
      return GLOSARIO_AUTORIZACIONES;
    }
    if (String(args.tema) !== 'tareas') throw new ErrorDeUso('Temas disponibles: tareas, inventario, autorizaciones.');
    const pedido = texto(args.tipo, 80);
    if (pedido) {
      const n = normalizar(pedido);
      const hallados = Object.entries(GLOSARIO_TAREAS.tipos).filter(([k]) => normalizar(k) === n || normalizar(k).includes(n));
      if (hallados.length === 0) {
        throw new ErrorDeUso(`No tengo documentado el tipo "${pedido}". Tipos documentados: ${Object.keys(GLOSARIO_TAREAS.tipos).join(', ')}.`);
      }
      return {
        tipos: Object.fromEntries(hallados),
        estatus_de_tarea: GLOSARIO_TAREAS.estatus_de_tarea,
        responsable_y_asignado: GLOSARIO_TAREAS.responsable_y_asignado,
      };
    }
    return {
      ...GLOSARIO_TAREAS,
      nota: 'Lo marcado "por confirmar" es una lectura del código y de los datos que falta validar con el área.',
    };
  },
};


// ---------------------------------------------------------------------------
// Inventarios
// ---------------------------------------------------------------------------

/**
 * Roles que ven el módulo Inventarios en la app. La API de /inventarios no restringe por
 * rol (lo hace el front con canSeeInventarios en front-qeb/src/lib/permissions.ts), así
 * que el MCP replica aquí esa lista para no dar más de lo que da la app.
 * MANTENER SINCRONIZADA con el front: un rol nuevo que deba ver inventarios se agrega aquí.
 */
const ROLES_INVENTARIO = [
  'Administrador', 'DEV', 'Gerente de Trafico', 'Bi Trafico', 'Coordinador de trafico', 'Especialista de trafico',
  'Auxiliar de trafico', 'Director General Adjunto', 'Director Comercial General', 'Director de Mercadotecnia',
  'Director Desarrollo de Nuevos Negocios', 'Gerente Comercial Vía Pública', 'Gerente Comercial Plazas', 'Jefe de BI',
  'Gerente de TI', 'Especialista de TI', 'Analista de TI', 'Jefe de Mejora Continua', 'Analista de Mejora Continua',
].map(normalizar);

function exigirInventario(usuario: UsuarioMcp): void {
  if (!ROLES_INVENTARIO.includes(normalizar(usuario.rol))) {
    throw new ErrorDeUso(`Tu rol (${usuario.rol}) no tiene acceso al módulo de Inventarios en QEB.`);
  }
}

/**
 * Plaza y municipio se capturaron con formas distintas ("LEÓN" / "León", "COYOACAN" /
 * "COYOACÁN"). La base las trata como iguales al filtrar (su collation ignora mayúsculas y
 * acentos), pero al mostrarlas o agruparlas aquí salían como lugares distintos.
 */
const lugar = (v: unknown) => texto(v)?.replace(/\s+/g, ' ').toUpperCase();

/** Etiqueta única por lugar: la forma más frecuente y, en empate, la que lleva acento. */
function etiquetasDeLugar(filas: Fila[], campo: string): (f: Fila) => string {
  const formas = new Map<string, Map<string, number>>();
  for (const f of filas) {
    const v = lugar(f[campo]);
    if (!v) continue;
    const k = normalizar(v);
    const m = formas.get(k) || new Map<string, number>();
    m.set(v, (m.get(v) || 0) + 1);
    formas.set(k, m);
  }
  const acento = (s: string) => (/[ÁÉÍÓÚÑ]/.test(s) ? 1 : 0);
  const canon = new Map<string, string>();
  for (const [k, m] of formas) {
    canon.set(k, [...m.entries()].sort((a, b) => b[1] - a[1] || acento(b[0]) - acento(a[0]))[0][0]);
  }
  return f => canon.get(normalizar(String(f[campo] ?? ''))) || 'sin dato';
}

const recorteInventario = (f: Fila) => ({
  id: f.id,
  codigo: texto(f.codigo_unico),
  ubicacion: texto(f.ubicacion, 100),
  formato: texto(f.mueble),
  cara: texto(f.tipo_de_cara),
  tipo: texto(f.tradicional_digital),
  plaza: lugar(f.plaza),
  municipio: lugar(f.municipio),
  estado: texto(f.estado),
  nse: texto(f.nivel_socioeconomico),
  estatus: texto(f.estatus),
  circuito_digital: texto(f.cto),
});

const buscarInventario: HerramientaMcp = {
  name: 'buscar_inventario',
  title: 'Buscar inventario',
  description:
    'Busca espacios publicitarios (caras de muebles) en el inventario de QEB por texto (código o ubicación), plaza, formato, ' +
    'tipo (Tradicional o Digital) o estatus (Disponible, Bloqueado/No Disponible, Inhabilitado, Inactivo). Devuelve hasta ' + POR_PAGINA +
    ' por página. Cada registro es UNA CARA: un mismo mueble tiene varias caras (Flujo, Contraflujo) y cada una puede ser de tipo distinto ' +
    '(una Digital y otra Tradicional), con su propio estatus. La búsqueda por texto también encuentra por municipio. ' +
    'Ojo: "Disponible" aquí es el estatus administrativo de la cara, NO si está libre u ocupada por una campaña en una catorcena: ' +
    'para eso usa disponibilidad_inventario (por plaza y catorcena) u ocupacion_cara (una cara). ' +
    'Para saber cuántos hay por plaza, formato o tipo usa resumen_inventario.',
  inputSchema: {
    type: 'object',
    properties: {
      busqueda: { type: 'string', description: 'Código del espacio o texto de la ubicación (calle, cruce).' },
      plaza: { type: 'string', description: 'Plaza, p. ej. CIUDAD DE MÉXICO, GUADALAJARA, MONTERREY.' },
      formato: { type: 'string', description: 'Formato o mueble, p. ej. PARABUS, COLUMNA, MUPIS, PANTALLA DIGITAL, UNIPOLAR.' },
      tipo: { type: 'string', enum: ['Tradicional', 'Digital'] },
      estatus: { type: 'string', description: 'Disponible, Bloqueado, Inhabilitado o Inactivo.' },
      pagina: { type: 'integer', minimum: 1 },
    },
    additionalProperties: false,
  },
  async ejecutar(args, usuario) {
    exigirInventario(usuario);
    const pagina = entero(args.pagina, 'pagina', 1, 10000) ?? 1;
    const [plazas, formatos] = await Promise.all([catalogoInventario(usuario, 'plazas'), catalogoInventario(usuario, 'tipos')]);
    const plaza = args.plaza ? elegir(String(args.plaza), plazas, 'plaza') : undefined;
    const formato = args.formato ? elegir(String(args.formato), formatos, 'formato') : undefined;
    const estatus = args.estatus ? elegir(String(args.estatus).replace(/no disponible/i, 'Bloqueado'), ['Disponible', 'Bloqueado', 'Inhabilitado', 'Inactivo'], 'estatus') : undefined;
    const tipo = args.tipo ? elegir(String(args.tipo), ['Tradicional', 'Digital'], 'tipo') : undefined;
    const busqueda = texto(args.busqueda, 100);
    const r = await apiGet<{ data: Fila[]; pagination?: { total: number; totalPages: number } }>(usuario, '/inventarios', {
      page: pagina, limit: POR_PAGINA, search: busqueda, plaza, tipo: formato, estatus, tradicional: tipo,
    });
    const filas = (r.data || []).slice(0, POR_PAGINA);
    const paginas = r.pagination?.totalPages ?? 1;
    return {
      total: r.pagination?.total ?? filas.length,
      pagina,
      paginas,
      filtros: { busqueda, plaza, formato, tipo, estatus },
      inventario: filas.map(recorteInventario),
      nota: paginas > pagina ? `Hay más resultados: pide la página ${pagina + 1} o afina los filtros.` : undefined,
    };
  },
};

const catalogosCache = new Map<string, { lista: string[]; hasta: number }>();

/** Catálogos de plazas y formatos del inventario (10 min en memoria). */
async function catalogoInventario(usuario: UsuarioMcp, cual: 'plazas' | 'tipos'): Promise<string[]> {
  const c = catalogosCache.get(cual);
  if (c && c.hasta > Date.now()) return c.lista;
  const r = await apiGet<{ data: string[] }>(usuario, `/inventarios/${cual}`);
  const lista = (r.data || []).filter(Boolean);
  catalogosCache.set(cual, { lista, hasta: Date.now() + ESTATUS_TTL_MS });
  return lista;
}

/** Resuelve un valor aproximado ("cdmx", "guadalajara", "parabus") contra el catálogo real. */
function elegir(pedido: string, opciones: string[], nombre: string): string {
  const alias: Record<string, string> = { cdmx: 'ciudaddemexico', df: 'ciudaddemexico', gdl: 'guadalajara', mty: 'monterrey', edomex: 'estadodemexico' };
  const n = alias[normalizar(pedido)] || normalizar(pedido);
  const exactos = opciones.filter(o => normalizar(o) === n);
  const hallados = exactos.length ? exactos : opciones.filter(o => n.length >= 3 && normalizar(o).includes(n));
  if (hallados.length === 0) throw new ErrorDeUso(`No existe ${nombre} "${pedido}". Opciones: ${opciones.join(', ')}.`);
  // Con varias coincidencias se prefiere la escrita en mayúsculas (la canónica del catálogo).
  return hallados.find(h => h === h.toUpperCase()) || hallados[0];
}

const resumenInventario: HerramientaMcp = {
  name: 'resumen_inventario',
  title: 'Resumen de inventario',
  description:
    'Totales del inventario de QEB (cada unidad es una cara): cuántas hay en total, por tipo (Tradicional / Digital), por estatus ' +
    'administrativo (Disponible, Bloqueado/No Disponible, Inhabilitado, Inactivo; la suma da el total), por formato y por plaza. ' +
    'Opcionalmente se acota a una plaza, un formato o un tipo (p. ej. digitales de Guadalajara por formato). ' +
    'Úsala para "cuántos parabuses hay", "cuántas pantallas digitales tenemos", "cuánto inventario hay en Guadalajara" y preguntas de volumen. ' +
    'No dice cuántas están libres u ocupadas por campañas: para eso usa disponibilidad_inventario.',
  inputSchema: {
    type: 'object',
    properties: {
      plaza: { type: 'string', description: 'Opcional: solo esa plaza.' },
      formato: { type: 'string', description: 'Opcional: solo ese formato o mueble (PARABUS, COLUMNA…).' },
      tipo: { type: 'string', enum: ['Tradicional', 'Digital'], description: 'Opcional: solo ese tipo.' },
    },
    additionalProperties: false,
  },
  async ejecutar(args, usuario) {
    exigirInventario(usuario);
    const plaza = args.plaza ? elegir(String(args.plaza), await catalogoInventario(usuario, 'plazas'), 'plaza') : undefined;
    const formato = args.formato ? elegir(String(args.formato), await catalogoInventario(usuario, 'tipos'), 'formato') : undefined;
    const tipo = args.tipo ? elegir(String(args.tipo), ['Tradicional', 'Digital'], 'tipo') : undefined;
    const base = { plaza, tipo: formato, tradicional: tipo };
    // /inventarios/stats no desglosa Inhabilitado ni Inactivo (su "bloqueados" los mezcla) ni
    // el tipo, así que esos conteos salen del listado (limit=1: solo interesa el total).
    const contarCon = (extra: Record<string, string>) =>
      apiGet<{ pagination?: { total?: number } }>(usuario, '/inventarios', { ...base, ...extra, limit: 1, page: 1 })
        .then(x => Number(x.pagination?.total) || 0)
        .catch(() => undefined);
    const [r, disponibles, bloqueados, inhabilitados, inactivos, tradicionales, digitales] = await Promise.all([
      apiGet<{ data: Fila }>(usuario, '/inventarios/stats', base),
      contarCon({ estatus: 'Disponible' }),
      contarCon({ estatus: 'Bloqueado' }),
      contarCon({ estatus: 'Inhabilitado' }),
      contarCon({ estatus: 'Inactivo' }),
      tipo && tipo !== 'Tradicional' ? Promise.resolve(0) : contarCon({ tradicional: 'Tradicional' }),
      tipo && tipo !== 'Digital' ? Promise.resolve(0) : contarCon({ tradicional: 'Digital' }),
    ]);
    const d = r.data || {};
    // Las llaves se homologan (mayúsculas) y se suman: "LEÓN" y "León" son la misma plaza.
    const mapa = (lista: unknown, clave: string) => {
      const o: Record<string, number> = {};
      for (const x of Array.isArray(lista) ? (lista as Fila[]) : []) {
        const k = lugar(x[clave]) || 'SIN DATO';
        o[k] = (o[k] || 0) + (Number(x.cantidad) || 0);
      }
      return o;
    };
    const total = Number(d.total) || 0;
    const partes = [disponibles, bloqueados, inhabilitados, inactivos];
    const suma = partes.every(x => x !== undefined) ? (partes as number[]).reduce((a, b) => a + b, 0) : undefined;
    const sinTipo = tradicionales !== undefined && digitales !== undefined ? total - tradicionales - digitales : undefined;
    return {
      filtros: plaza || formato || tipo ? { plaza, formato, tipo } : undefined,
      total,
      por_tipo: {
        Tradicional: tradicionales,
        Digital: digitales,
        sin_tipo_capturado: sinTipo ? sinTipo : undefined,
      },
      por_estatus: {
        Disponible: disponibles ?? d.disponibles,
        'Bloqueado (No Disponible)': bloqueados,
        Inhabilitado: inhabilitados,
        Inactivo: inactivos,
      },
      cuadra: suma === undefined ? undefined : suma === total,
      por_formato: mapa(d.porTipo, 'tipo'),
      por_plaza: mapa(d.porPlaza, 'plaza'),
      nota:
        'Se cuentan caras, no muebles. Una cara digital tiene varios spots (ver "espacios" en detalle_inventario), pero aquí cuenta como una. ' +
        'El estatus es administrativo (si la cara se puede vender), no su ocupación por campañas; para eso usa disponibilidad_inventario.',
    };
  },
};

const ESTATUS_CON_BLOQUEO = /bloquead|no disponible|inhabilitad/i;

const detalleInventario: HerramientaMcp = {
  name: 'detalle_inventario',
  title: 'Detalle de una cara de inventario',
  description:
    'Ficha de una cara del inventario por su ID (sale de buscar_inventario). Campos: codigo; ubicacion y entre_calles; plaza, municipio, ' +
    'estado y codigo_postal; formato (el mueble: PARABUS, COLUMNA…); cara (Flujo = de frente al sentido del tránsito, Contraflujo = de ' +
    'espaldas; Flujo2/Contraflujo2 = segunda cara del mismo lado); tipo (Tradicional = impreso, Digital = pantalla); espacios (lugares ' +
    'vendibles de la cara: 1 en tradicional; en digital son los SPOTS que rotan en la pantalla, normalmente 13 o 20); circuito_digital ' +
    '(CTO 1 a 5: paquete de pantallas digitales al que pertenece; solo digitales); sentido (dirección de la vialidad: N-S, S-N, P-O, O-P); ' +
    'isla (SI/NO: el parabús es de tipo isla); medidas_m (ancho x alto en metros); nse (nivel socioeconómico de la zona); tarifa_publica ' +
    '(precio de lista); coordenadas; estatus (administrativo). Si la cara está bloqueada trae "bloqueo": tipo, vigencia si se capturó, y ' +
    'quién y cuándo la bloqueó. "otras_caras_del_mueble" lista las demás caras del mismo mueble, que pueden ser de otro tipo o estatus.',
  inputSchema: SCHEMA_ID('cara de inventario'),
  async ejecutar(args, usuario) {
    exigirInventario(usuario);
    const id = idDe(args);
    const r = await apiGet<{ data: Fila }>(usuario, `/inventarios/${id}`);
    const f = r.data || {};

    // El tipo de un bloqueo ya aplicado vive en `estatus`; bloqueo_tipo solo se llena mientras
    // el bloqueo está PROGRAMADO (fecha de inicio futura). La vigencia es opcional: sin fechas
    // el bloqueo es indefinido. Quién y cuándo sale del historial de la cara.
    const bloqueada = ESTATUS_CON_BLOQUEO.test(String(f.estatus || ''));
    const programado = !bloqueada && Boolean(f.bloqueo_tipo);
    const prefijo = String(f.codigo_unico || '').split('_')[0];
    const [acciones, hermanas] = await Promise.all([
      bloqueada || programado
        ? apiGet<{ data: Fila[] }>(usuario, `/inventarios/${id}/acciones`, { limit: 200 }).then(x => x.data || []).catch(() => [])
        : Promise.resolve([] as Fila[]),
      prefijo
        ? apiGet<{ data: Fila[] }>(usuario, '/inventarios', { search: `${prefijo}_`, limit: 30, page: 1 }).then(x => x.data || []).catch(() => [])
        : Promise.resolve([] as Fila[]),
    ]);
    const evento = acciones
      .filter(a => a.tipo_evento === 'inventario' && ESTATUS_CON_BLOQUEO.test(String(a.accion || '')) && !/desbloque/i.test(String(a.accion || '')))
      .sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)))[0];
    const desde = f.bloqueo_fecha_inicio ? dia(f.bloqueo_fecha_inicio) : undefined;
    const hasta = f.bloqueo_fecha_fin ? dia(f.bloqueo_fecha_fin) : undefined;

    const otras = hermanas
      .filter(h => Number(h.id) !== id && String(h.codigo_unico || '').split('_')[0] === prefijo && normalizar(String(h.plaza || '')) === normalizar(String(f.plaza || '')))
      .slice(0, 8)
      .map(h => ({ id: h.id, codigo: texto(h.codigo_unico), cara: texto(h.tipo_de_cara), tipo: texto(h.tradicional_digital), estatus: texto(h.estatus) }));

    return {
      ...recorteInventario(f),
      codigo_postal: f.cp || undefined,
      entre_calles: [f.entre_calle_1, f.entre_calle_2].filter(Boolean).join(' y ') || undefined,
      sentido: texto(f.sentido),
      medidas_m: f.ancho && f.alto ? `${f.ancho} x ${f.alto}` : undefined,
      espacios: numero(f.total_espacios),
      espacios_son: f.tradicional_digital === 'Digital' ? 'spots de la pantalla digital' : undefined,
      isla: texto(f.isla),
      tarifa_publica: numero(f.tarifa_publica),
      coordenadas: f.latitud && f.longitud ? { lat: f.latitud, lng: f.longitud } : undefined,
      bloqueo: bloqueada || programado
        ? {
            tipo: programado ? f.bloqueo_tipo : f.estatus,
            situacion: programado ? 'programado: aún no aplica' : 'vigente',
            desde,
            hasta,
            vigencia: desde || hasta ? undefined : 'Sin vigencia capturada: bloqueo indefinido, hasta que alguien lo habilite a mano.',
            bloqueado_por: texto(evento?.usuario_nombre || /^(.+?) (?:bloque|inhabilit|marc)/i.exec(String(evento?.detalles || ''))?.[1], 80),
            fecha_del_bloqueo: evento?.fecha ? fechaHoraMx(evento.fecha, 'Inventario', '') : undefined,
            detalle: texto(evento?.detalles, 200),
          }
        : undefined,
      otras_caras_del_mueble: otras.length ? otras : undefined,
    };
  },
};

// ---------------------------------------------------------------------------
// Disponibilidad y ocupación del inventario
// ---------------------------------------------------------------------------
//
// Cómo guarda QEB la ocupación: inventarios (la cara física) → espacio_inventario
// (sus lugares vendibles: 1 en tradicional, varios en digital) → reservas (quién
// ocupa ese lugar y con qué estatus) → calendario (de qué fecha a qué fecha).
//
// Aquí NO se reimplementa ese cruce: se usan los mismos endpoints que la app.
//  - GET /inventarios/disponibles (buscador de "Asignar inventario"): devuelve las
//    caras utilizables con al menos un espacio libre en el periodo. Bloquean las
//    reservas firmes (vendidas) y las bloqueadas por Tráfico; las tentativas
//    ("Reservado", "Bonificado") NO bloquean. Las digitales salen siempre libres
//    (rotan anuncios, sin competencia por espacio).
//  - GET /inventarios/:id/historial (pestaña de historial de la cara): reservas
//    de una cara con su campaña, cliente, estatus y periodo.
//
// Son consultas pesadas (2-4 MB y 2-3 s por plaza), así que: caché compartida de
// 3 min, una sola consulta en curso por combinación de filtros, y un tope propio
// de consultas por usuario. Al modelo solo se le devuelven conteos y ejemplos.

const DISPO_TTL_MS = 3 * 60 * 1000;
const DISPO_POR_MINUTO = 10;
const dispoCache = new Map<string, { filas: Fila[]; hasta: number }>();
const dispoEnCurso = new Map<string, Promise<Fila[]>>();
const dispoUso = new Map<number, { n: number; hasta: number }>();

/** Tope propio de consultas de ocupación por usuario (además del general del conector). */
function exigirCupoDisponibilidad(usuario: UsuarioMcp): void {
  const ahora = Date.now();
  const u = dispoUso.get(usuario.id);
  if (!u || u.hasta <= ahora) {
    dispoUso.set(usuario.id, { n: 1, hasta: ahora + 60_000 });
    return;
  }
  u.n += 1;
  if (u.n > DISPO_POR_MINUTO) {
    throw new ErrorDeUso('Demasiadas consultas de disponibilidad seguidas; espera un minuto. Es una consulta pesada para el servidor.');
  }
}

export async function consultarDisponibles(usuario: UsuarioMcp, params: Record<string, string | undefined>): Promise<Fila[]> {
  const clave = JSON.stringify(params);
  const c = dispoCache.get(clave);
  if (c && c.hasta > Date.now()) return c.filas;
  let enCurso = dispoEnCurso.get(clave);
  if (!enCurso) {
    enCurso = apiGet<{ data: Fila[] }>(usuario, '/inventarios/disponibles', params)
      .then(r => {
        const filas = r.data || [];
        if (dispoCache.size > 200) dispoCache.clear();
        dispoCache.set(clave, { filas, hasta: Date.now() + DISPO_TTL_MS });
        return filas;
      })
      .finally(() => dispoEnCurso.delete(clave));
    dispoEnCurso.set(clave, enCurso);
  }
  return enCurso;
}

/** Demo (PERIODOS_LIBRES): el periodo se pide por fechas, no por catorcenas. */
const PROPS_FECHAS = {
  fecha_inicio: { type: 'string', description: 'Fecha de inicio del periodo, AAAA-MM-DD.' },
  fecha_fin: { type: 'string', description: 'Fecha de fin, AAAA-MM-DD. Si se omite, es la misma que fecha_inicio.' },
};

function rangoFechas(args: Record<string, unknown>, obligatorio: boolean) {
  const leer = (v: unknown, nombre: string) => {
    if (v === undefined || v === null || v === '') return undefined;
    const s = String(v).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || isNaN(Date.parse(s))) throw new ErrorDeUso(`${nombre} debe ser una fecha AAAA-MM-DD.`);
    return s;
  };
  const desde = leer(args.fecha_inicio, 'fecha_inicio');
  const hasta = leer(args.fecha_fin, 'fecha_fin') ?? desde;
  if (!desde || !hasta) {
    if (obligatorio) throw new ErrorDeUso('Indica el periodo con fecha_inicio y fecha_fin (AAAA-MM-DD).');
    return null;
  }
  if (hasta < desde) throw new ErrorDeUso('La fecha de fin no puede ser anterior a la de inicio.');
  return { desde, hasta, etiqueta: desde === hasta ? desde : `${desde} a ${hasta}` };
}

/** Catorcenas → fechas de la tabla (las mismas que guardan los circuitos y reservas). */
async function rangoCatorcenas(usuario: UsuarioMcp, args: Record<string, unknown>, obligatorio: boolean) {
  if (PERIODOS_LIBRES) return rangoFechas(args, obligatorio);
  const c1 = entero(args.catorcena, 'catorcena', 1, 26);
  const a1 = entero(args.anio, 'anio', 2015, 2100);
  const c2 = entero(args.catorcena_fin, 'catorcena_fin', 1, 26);
  const a2 = entero(args.anio_fin, 'anio_fin', 2015, 2100);
  if (c1 === undefined || a1 === undefined) {
    if (obligatorio) throw new ErrorDeUso('Indica la catorcena y el año (usa catorcena_actual si dijo "esta catorcena").');
    return null;
  }
  const cFin = c2 ?? c1;
  const aFin = a2 ?? a1;
  if (aFin * 100 + cFin < a1 * 100 + c1) throw new ErrorDeUso('La catorcena de fin no puede ser anterior a la de inicio.');
  const cats = await tablaCatorcenas(usuario);
  const ini = cats.find(c => Number(c.a_o) === a1 && Number(c.numero_catorcena) === c1);
  const fin = cats.find(c => Number(c.a_o) === aFin && Number(c.numero_catorcena) === cFin);
  if (!ini || !fin) throw new ErrorDeUso(`No existe la catorcena ${!ini ? `${c1}/${a1}` : `${cFin}/${aFin}`}.`);
  const etiqueta = c1 === cFin && a1 === aFin ? `Cat ${c1}/${a1}` : `Cat ${c1}/${a1} a Cat ${cFin}/${aFin}`;
  return { desde: dia(ini.fecha_inicio), hasta: dia(fin.fecha_fin), etiqueta };
}

const CDMX_AM_ALIAS = ['cdmx', 'df', 'cdmxam', 'ciudaddemexico', 'ciudaddemexicoam', 'mexico'];

const contarPor = (filas: Fila[], clave: (f: Fila) => unknown) => {
  const o: Record<string, number> = {};
  for (const f of filas) {
    const k = String(clave(f) ?? '').trim() || 'sin dato';
    o[k] = (o[k] || 0) + 1;
  }
  return o;
};

const disponibilidadInventario: HerramientaMcp = {
  name: 'disponibilidad_inventario',
  title: 'Disponibilidad de inventario',
  description:
    'Cuántas caras están LIBRES y cuántas OCUPADAS en una plaza y periodo (' + (PERIODOS_LIBRES ? 'fechas' : 'catorcenas') + '), con el mismo cálculo del buscador de ' +
    '"Asignar inventario". Filtra por formato, tipo (Tradicional/Digital) y NSE, y desglosa por NSE, municipio y flujo/contraflujo. ' +
    'Ocupada = tiene reserva vendida o bloqueada por Tráfico en esas fechas; las reservas tentativas de propuestas ("Reservado", ' +
    '"Bonificado") NO ocupan, pero se informa cuántas caras libres las tienen. Las digitales rotan anuncios: siempre aparecen libres. ' +
    'En un rango, "libre" es libre en TODO el rango. Sin formato, desglosa también por formato. ' +
    'Es la herramienta para "qué hay disponible en tal plaza en tal periodo". Es una foto del momento: preséntala como orientativa.',
  inputSchema: {
    type: 'object',
    properties: {
      plaza: { type: 'string', description: 'Plaza, p. ej. "CDMX" (Ciudad de México / AM), "Guadalajara", "Monterrey".' },
      ...(PERIODOS_LIBRES ? PROPS_FECHAS : {
        catorcena: { type: 'integer', minimum: 1, maximum: 26, description: 'Catorcena de inicio. Requiere anio.' },
        anio: { type: 'integer' },
        catorcena_fin: { type: 'integer', minimum: 1, maximum: 26, description: 'Para un rango. Si se omite, solo esa catorcena.' },
        anio_fin: { type: 'integer' },
      }),
      formato: { type: 'string', description: 'Formato o mueble, p. ej. PARABUS, COLUMNA, MUPIS.' },
      tipo: { type: 'string', enum: ['Tradicional', 'Digital'] },
      nse: { type: 'array', items: { type: 'string' }, description: 'NSE exactos, p. ej. ["ABC+"].' },
    },
    required: PERIODOS_LIBRES ? ['plaza', 'fecha_inicio'] : ['plaza', 'catorcena', 'anio'],
    additionalProperties: false,
  },
  async ejecutar(args, usuario) {
    exigirInventario(usuario);
    exigirCupoDisponibilidad(usuario);
    const periodo = (await rangoCatorcenas(usuario, args, true))!;

    const pedida = String(args.plaza || '').trim();
    let estado: string;
    let plazaTxt: string;
    if (CDMX_AM_ALIAS.includes(normalizar(pedida))) {
      // Mismo criterio que el formulario: CDMX + Estado de México (el endpoint excluye Toluca).
      estado = 'Ciudad de México,Estado de México';
      plazaTxt = 'Ciudad de México / AM';
    } else {
      estado = elegir(pedida, await catalogoInventario(usuario, 'plazas'), 'plaza');
      plazaTxt = estado;
    }
    const formato = args.formato ? elegir(String(args.formato), await catalogoInventario(usuario, 'tipos'), 'formato') : undefined;
    const tipo = args.tipo ? elegir(String(args.tipo), ['Tradicional', 'Digital'], 'tipo') : undefined;
    const nse = Array.isArray(args.nse) ? args.nse.map(x => String(x).trim()).filter(Boolean).slice(0, 10) : [];

    const base = { estado, formato, tipo, nse: nse.length ? nse.join(',') : undefined };
    // Sin fechas el endpoint no cruza reservas: devuelve todas las caras utilizables (el total).
    const [libres, todas] = await Promise.all([
      consultarDisponibles(usuario, { ...base, fecha_inicio: periodo.desde, fecha_fin: periodo.hasta }),
      consultarDisponibles(usuario, base),
    ]);

    const esDigital = (f: Fila) => f.tradicional_digital === 'Digital';
    const libresTrad = libres.filter(f => !esDigital(f));
    const todasTrad = todas.filter(f => !esDigital(f));
    const idsLibres = new Set(libresTrad.map(f => f.id));
    const ocupadasTrad = todasTrad.filter(f => !idsLibres.has(f.id));
    const digitales = todas.filter(esDigital).length;

    const desglose = (clave: (f: Fila) => unknown, max: number) => {
      const lib = contarPor(libresTrad, clave);
      const tot = contarPor(todasTrad, clave);
      return Object.keys(tot)
        .sort((a, b) => tot[b] - tot[a])
        .slice(0, max)
        .map(k => ({ valor: k, libres: lib[k] || 0, ocupadas: tot[k] - (lib[k] || 0), total: tot[k] }));
    };

    return {
      plaza: plazaTxt,
      periodo: periodo.etiqueta,
      fechas_tabla: `${periodo.desde} a ${periodo.hasta}`,
      filtros: { formato, tipo, nse: nse.length ? nse : undefined },
      tradicionales: {
        total: todasTrad.length,
        libres: libresTrad.length,
        ocupadas: ocupadasTrad.length,
        libres_con_reserva_tentativa: libresTrad.filter(f => Number(f.reservas_tentativas_count) > 0).length,
      },
      digitales: digitales ? { total: digitales, nota: 'Rotan anuncios: siempre disponibles, no compiten por espacio.' } : undefined,
      por_formato: formato ? undefined : desglose(f => f.mueble, 15),
      por_nse: desglose(f => f.nivel_socioeconomico, 10),
      por_municipio: desglose(etiquetasDeLugar(todasTrad, 'municipio'), 15),
      por_flujo: desglose(f => f.tipo_de_cara, 4),
      ejemplos_libres: libresTrad.slice(0, 8).map(f => ({ id: f.id, codigo: f.codigo_unico, ubicacion: texto(f.ubicacion, 70), nse: f.nivel_socioeconomico })),
      nota:
        'No cuenta caras con estatus Bloqueado/No Disponible, Inhabilitado o Inactivo. Es una foto del momento: otra persona puede reservar ' +
        'en cualquier momento. Para ver quién ocupa una cara concreta usa ocupacion_cara.',
    };
  },
};

const clasificarReserva = (estatus: string): 'firme' | 'bloqueada' | 'tentativa' | 'otra' => {
  if ((ESTATUS_FIRME as readonly string[]).includes(estatus)) return 'firme';
  if ((ESTATUS_BLOQUEADO as readonly string[]).includes(estatus)) return 'bloqueada';
  if ((ESTATUS_TENTATIVO as readonly string[]).includes(estatus)) return 'tentativa';
  return 'otra';
};

const ocupacionCara: HerramientaMcp = {
  name: 'ocupacion_cara',
  title: 'Ocupación de una cara',
  description:
    'Quién ocupa una cara concreta del inventario: sus reservas con campaña, cliente, propuesta, estatus y periodo. Con catorcena/año ' +
    'filtra a ese periodo y dice si está libre; sin periodo muestra las reservas vigentes y futuras. Tipos de reserva: "firme" (vendida, ' +
    'ocupa), "bloqueada" (apartada por Tráfico, ocupa), "tentativa" (de propuesta, no ocupa). El id de la cara sale de buscar_inventario ' +
    'o de disponibilidad_inventario.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'integer', minimum: 1, description: 'ID de la cara de inventario.' },
      ...(PERIODOS_LIBRES ? PROPS_FECHAS : {
        catorcena: { type: 'integer', minimum: 1, maximum: 26 },
        anio: { type: 'integer' },
        catorcena_fin: { type: 'integer', minimum: 1, maximum: 26 },
        anio_fin: { type: 'integer' },
      }),
    },
    required: ['id'],
    additionalProperties: false,
  },
  async ejecutar(args, usuario) {
    exigirInventario(usuario);
    exigirCupoDisponibilidad(usuario);
    const id = entero(args.id, 'id', 1, 2_000_000_000);
    if (id === undefined) throw new ErrorDeUso('Falta el id de la cara.');
    const periodo = await rangoCatorcenas(usuario, args, false);
    const r = await apiGet<{ data: { inventario?: Fila; historial?: Fila[] } }>(usuario, `/inventarios/${id}/historial`).catch(e => {
      // El id es el número interno de la cara, no su código ("11072A"): el modelo suele confundirlos.
      if (e instanceof ApiError && e.status === 404) {
        throw new ErrorDeUso(`No existe una cara con id ${id}. El id es el número interno, no el código de la cara: búscala primero con buscar_inventario (por código o ubicación) y usa el id que devuelve.`);
      }
      throw e;
    });
    const inv = r.data?.inventario;
    if (!inv) throw new ErrorDeUso(`No existe la cara ${id}.`);
    const desde = periodo?.desde ?? hoyCdmx();
    const hasta = periodo?.hasta ?? '9999-12-31';
    const enRango = (f: Fila) => {
      const ini = f.inicio_periodo ? dia(f.inicio_periodo) : '';
      const fin = f.fin_periodo ? dia(f.fin_periodo) : ini;
      return ini !== '' && ini <= hasta && fin >= desde;
    };
    const reservas = (r.data?.historial || []).filter(enRango);
    const lista = reservas.map(f => ({
      tipo_reserva: clasificarReserva(String(f.reserva_estatus || '')),
      estatus: f.reserva_estatus,
      campana: f.campana_id ? { id: f.campana_id, nombre: texto(f.campana_nombre) } : undefined,
      propuesta_id: f.propuesta_id ? Number(f.propuesta_id) : undefined,
      cliente: texto(f.cliente_nombre),
      periodo: f.numero_catorcena && f.anio_catorcena ? `Cat ${f.numero_catorcena}/${f.anio_catorcena}` : `${dia(f.inicio_periodo)} a ${dia(f.fin_periodo)}`,
      articulo: texto(f.articulo),
      aps: f.APS || undefined,
    }));
    const ocupan = lista.filter(x => x.tipo_reserva === 'firme' || x.tipo_reserva === 'bloqueada');
    const digital = inv.tradicional_digital === 'Digital';
    return {
      cara: { id: inv.id, codigo: inv.codigo_unico, ubicacion: texto(inv.ubicacion, 100), formato: inv.mueble, plaza: inv.plaza, flujo: inv.tipo_de_cara, tipo: inv.tradicional_digital },
      periodo: periodo?.etiqueta || `desde hoy (${desde})`,
      libre: periodo ? (digital ? true : ocupan.length === 0) : undefined,
      nota: digital ? 'Cara digital: rota anuncios, varias campañas la comparten; no se agota por reservas.' : undefined,
      reservas: lista.slice(0, 30),
      total_reservas: lista.length,
      aviso: lista.length > 30 ? `Se muestran 30 de ${lista.length}; acota con catorcena.` : undefined,
    };
  },
};

// ---------------------------------------------------------------------------
// Historial de una solicitud / propuesta / campaña
// ---------------------------------------------------------------------------
//
// Sale de la tabla `historial`, la misma que alimenta las pestañas de historial de la
// app. Una solicitud, su propuesta y su campaña comparten línea de tiempo: cada entrada
// dice en qué etapa ocurrió (tipo), qué pasó (accion) y, en `detalles` (JSON), quién lo
// hizo y los cambios con su antes/después.
//
// Dos cuidados al leerla:
//  1. Los endpoints traen TODO lo que tenga ese ref_id, de cualquier tipo. Un inventario,
//     una tarea o un ticket con el mismo número se colarían, así que aquí se filtra a los
//     tipos del flujo comercial.
//  2. La hora: casi todo se guarda en UTC, pero la creación de la solicitud se guarda en
//     hora de México (getMexicoDate). Se normaliza todo a hora de México; el orden real es
//     el del id, no el de fecha_hora.

const HISTORIAL_POR_PAGINA = 40;

const esTipoComercial = (tipo: string) =>
  /^(solicitud|propuesta|campaña|campana|arte|arte tradicional|arte digital|instalación|instalacion|desposteo)$/i.test(tipo) ||
  /^autorizacion_/i.test(tipo);

function etapaDe(tipo: string): string {
  const t = tipo.toLowerCase();
  if (t === 'solicitud' || t.endsWith('_solicitud')) return 'solicitud';
  if (t === 'propuesta' || t.endsWith('_propuesta')) return 'propuesta';
  if (t === 'campaña' || t === 'campana' || t.endsWith('_campana') || t.startsWith('arte') || t.startsWith('instalaci') || t === 'desposteo') return 'campaña';
  return 'autorización';
}

type CategoriaHistorial = 'estatus' | 'circuitos' | 'autorizacion' | 'reservas' | 'aps' | 'artes' | 'comentarios' | 'general';

function categoriaDe(tipo: string, accion: string): CategoriaHistorial {
  const t = tipo.toLowerCase();
  const a = accion.toLowerCase();
  // Antes que "circuito": las pruebas de color lo mencionan ("...para circuito #123") y son de artes.
  if (t.startsWith('arte') || a.includes('prueba de color') || t.startsWith('instalaci')) return 'artes';
  // Por tipo primero: "solicitó autorización DG — 1 circuito(s)" es una autorización, no un cambio de circuito.
  if (t.startsWith('autorizacion_nueva_cara') || t.startsWith('autorizacion_cambio')) return 'circuitos';
  if (t.startsWith('autorizacion_')) return 'autorizacion';
  if (a.includes('circuito')) return 'circuitos';
  if (a === 'cambio de estado') return 'estatus';
  if (a.includes('reserva')) return 'reservas';
  if (a.includes('aps')) return 'aps';
  if (a.startsWith('comentó') || a.startsWith('comento')) return 'comentarios';
  return 'general';
}

const fmtMx = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

/** fecha_hora → "AAAA-MM-DD HH:MM" en hora de México. */
function fechaHoraMx(iso: unknown, tipo: string, accion: string): string | undefined {
  if (!iso) return undefined;
  const s = String(iso);
  // Única entrada que ya viene en hora de México (solicitudes.controller.create).
  if (tipo === 'Solicitud' && accion === 'Creacion') return s.slice(0, 16).replace('T', ' ');
  const d = new Date(s);
  if (isNaN(d.getTime())) return s.slice(0, 16).replace('T', ' ');
  return fmtMx.format(d).replace(', ', ' ').replace(/^(\d{4}-\d{2}-\d{2}) 24:/, '$1 00:');
}

const dinero = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? `$${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : undefined;
};

/** Resume el JSON de `detalles` en usuario, cambios (antes/después) y un texto corto. */
function leerDetalles(crudo: unknown): { usuario?: string; cambios?: Fila[]; detalle?: string } {
  if (crudo === null || crudo === undefined || crudo === '') return {};
  let d: Fila;
  try {
    d = typeof crudo === 'string' ? JSON.parse(crudo) : (crudo as Fila);
  } catch {
    return { detalle: texto(crudo, 300) }; // texto libre ("Se ha creado la propuesta.")
  }
  if (!d || typeof d !== 'object') return { detalle: texto(crudo, 300) };

  const cambios = Array.isArray(d.cambios) && d.cambios.length
    ? d.cambios.slice(0, 12).map((c: Fila) => ({
        campo: texto(c.label || c.campo, 60),
        circuito: texto(c.articulo, 40),
        antes: texto(c.antes, 160) ?? '',
        despues: texto(c.despues, 160) ?? '',
      }))
    : undefined;

  const partes: string[] = [];
  const art = (x: Fila) => [x.articulo, x.formato, x.catorcena].filter(Boolean).join(' ');
  if (d.cara) partes.push(`Circuito ${d.cara.articulo}: ${d.cara.caras} caras, ${dinero(d.cara.costo)}, tarifa ${dinero(d.cara.tarifa_publica)}`);
  if (Array.isArray(d.caras_eliminadas) && d.caras_eliminadas.length) {
    partes.push(`Circuitos eliminados: ${d.caras_eliminadas.slice(0, 8).map((x: Fila) => `${x.articulo} (${x.caras ?? '?'} caras)`).join(', ')}`);
  }
  if (Array.isArray(d.circuitos) && d.circuitos.length) partes.push(`Circuitos: ${d.circuitos.slice(0, 8).map(art).join(', ')}`);
  if (d.reservas_eliminadas !== undefined) partes.push(`${d.reservas_eliminadas} reserva(s) eliminada(s)`);
  if (d.reservas_creadas !== undefined) partes.push(`${d.reservas_creadas} reserva(s) creada(s)`);
  if (d.direccion) partes.push(`Autorización ${d.direccion}: ${Array.isArray(d.caras) ? d.caras.length : '?'} circuito(s)` +
    (Array.isArray(d.caras) && d.caras.length ? ` (${[...new Set(d.caras.map((x: Fila) => x.articulo))].slice(0, 6).join(', ')})` : ''));
  if (d.carasAprobadas !== undefined) partes.push(`${d.carasAprobadas} circuito(s) aprobado(s)`);
  if (d.motivo) partes.push(`Motivo: ${texto(d.motivo, 200)}`);
  if (d.comentario) partes.push(`Comentario: ${texto(d.comentario, 200)}`);
  if (d.comentarioPreview) partes.push(`"${texto(d.comentarioPreview, 200)}"`);
  if (Array.isArray(d.apsPosteados) && d.apsPosteados.length) partes.push(`ODC: ${d.apsPosteados.slice(0, 10).join(', ')}`);
  if (Array.isArray(d.cambios) && d.cambios.length > 12) partes.push(`(${d.cambios.length - 12} cambio(s) más)`);

  return {
    usuario: texto(d.usuario || d.aprobadorNombre || d.aprobadoPor || d.rechazadoPor, 80),
    cambios,
    detalle: partes.length ? texto(partes.join('. '), 500) : undefined,
  };
}

const historial: HerramientaMcp = {
  name: 'historial',
  title: 'Historial de un registro',
  description:
    'Línea de tiempo de una solicitud, propuesta o campaña: quién hizo qué y cuándo. Incluye cambios de estatus, altas, cambios y ' +
    'bajas de circuitos (con el valor de antes y después), solicitudes y resoluciones de autorización (DG/DCM), reservas, ODC, artes y ' +
    'comentarios. Una solicitud, su propuesta y su campaña comparten el mismo historial; cada entrada dice en qué etapa ocurrió. ' +
    'Úsala para "qué le cambiaron", "quién la aprobó", "cuándo pasó a tal estatus" o "por qué bajó la inversión". ' +
    `Devuelve ${HISTORIAL_POR_PAGINA} entradas por página, de la más reciente a la más antigua; con categoria o etapa se acota.`,
  inputSchema: {
    type: 'object',
    properties: {
      modulo: { type: 'string', enum: ['solicitudes', 'propuestas', 'campanas'], description: 'De qué es el ID.' },
      id: { type: 'integer', minimum: 1, description: 'ID del registro (el que devuelven las búsquedas).' },
      categoria: {
        type: 'string',
        enum: ['estatus', 'circuitos', 'autorizacion', 'reservas', 'aps', 'artes', 'comentarios', 'general'],
        description: 'Opcional: solo ese tipo de evento. "general" = creación, ediciones y reasignaciones.',
      },
      etapa: { type: 'string', enum: ['solicitud', 'propuesta', 'campaña'], description: 'Opcional: solo lo ocurrido en esa etapa.' },
      pagina: { type: 'integer', minimum: 1 },
    },
    required: ['modulo', 'id'],
    additionalProperties: false,
  },
  async ejecutar(args, usuario) {
    const modulo = String(args.modulo) as Modulo;
    if (!NOMBRE[modulo]) throw new ErrorDeUso('modulo debe ser solicitudes, propuestas o campanas.');
    const id = idDe(args);
    const pagina = entero(args.pagina, 'pagina', 1, 10000) ?? 1;
    const categoria = args.categoria ? String(args.categoria) : undefined;
    const etapa = args.etapa ? String(args.etapa).toLowerCase().replace('campana', 'campaña') : undefined;
    await filaVisible(usuario, modulo, id);

    const lista = (x: unknown): Fila[] => (Array.isArray(x) ? x : Array.isArray((x as Fila)?.historial) ? (x as Fila).historial : []);
    let crudo: Fila[];
    if (modulo === 'solicitudes') {
      // El detalle de la solicitud solo trae sus propias entradas; la línea completa
      // (propuesta y campaña incluidas) cuelga del id de su propuesta.
      const det = await apiGet<{ data: { propuesta?: Fila; historial?: Fila[] } }>(usuario, `/solicitudes/${id}`);
      const pid = Number(det.data?.propuesta?.id);
      crudo = pid ? lista((await apiGet<{ data: unknown }>(usuario, `/propuestas/${pid}/historial`)).data) : [];
      if (crudo.length === 0) crudo = det.data?.historial || [];
    } else {
      crudo = lista((await apiGet<{ data: unknown }>(usuario, `/${modulo}/${id}/historial`)).data);
    }

    const entradas = crudo
      .filter(h => esTipoComercial(String(h.tipo || '')))
      .sort((a, b) => Number(a.id) - Number(b.id)) // el id es el orden real; fecha_hora mezcla zonas horarias
      .map(h => {
        const tipo = String(h.tipo || '');
        const accion = String(h.accion || '');
        return {
          fecha: fechaHoraMx(h.fecha_hora, tipo, accion),
          etapa: etapaDe(tipo),
          categoria: categoriaDe(tipo, accion),
          accion: texto(accion, 200),
          ...leerDetalles(h.detalles),
        };
      });

    const filtradas = entradas.filter(e => (!categoria || e.categoria === categoria) && (!etapa || e.etapa === etapa)).reverse();
    const paginas = Math.max(1, Math.ceil(filtradas.length / HISTORIAL_POR_PAGINA));
    const porCategoria: Record<string, number> = {};
    for (const e of entradas) porCategoria[e.categoria] = (porCategoria[e.categoria] || 0) + 1;

    return {
      registro: { modulo: NOMBRE[modulo], id },
      total_eventos: entradas.length,
      por_categoria: porCategoria,
      primer_evento: entradas[0]?.fecha,
      ultimo_evento: entradas[entradas.length - 1]?.fecha,
      filtros: { categoria, etapa },
      coincidencias: filtradas.length,
      pagina,
      paginas,
      eventos: filtradas.slice((pagina - 1) * HISTORIAL_POR_PAGINA, pagina * HISTORIAL_POR_PAGINA),
      nota:
        'Horas en tiempo del centro de México. ' +
        (paginas > pagina ? `Hay más eventos: pide la página ${pagina + 1} o filtra por categoria.` : ''),
    };
  },
};

// ---------------------------------------------------------------------------
// Planeación: ventas de un cliente, calendario de catorcenas y cálculo de un plan
// ---------------------------------------------------------------------------
//
// Nacen de comparar dos planes hechos con las mismas herramientas (2026-12-04). Lo que
// falló cuando el modelo trabajó "a mano":
//  - buscó al cliente por texto y mezcló campañas de otros anunciantes;
//  - sumó decenas de campañas de cabeza y el total no cuadró;
//  - supuso a qué meses corresponden las catorcenas;
//  - multiplicó mal caras x tarifa x catorcenas y cobró las bonificadas.
// Aquí esas cuatro cosas las hace el código: el modelo interpreta, no calcula.

const MAX_CAMPANAS_CLIENTE = 80;

/** Plaza de un circuito para agrupar: CDMX se captura sola, con Estado de México o como "/ AM". */
function plazaDeCircuito(estados: unknown): string {
  const p = lugar(estados);
  if (!p) return 'SIN PLAZA';
  return /CIUDAD DE M[EÉ]XICO/.test(p) ? 'CIUDAD DE MÉXICO (incluye área metropolitana)' : p;
}
const redondear = (n: number) => Math.round(n * 100) / 100;

async function enLotes<A, B>(items: A[], n: number, fn: (x: A) => Promise<B>): Promise<B[]> {
  const out: B[] = [];
  for (let i = 0; i < items.length; i += n) out.push(...(await Promise.all(items.slice(i, i + n).map(fn))));
  return out;
}

/** Anunciante del catálogo por CUIC o por nombre. Con varios posibles no elige: los lista. */
async function resolverAnunciante(usuario: UsuarioMcp, args: Record<string, unknown>) {
  const dir = await directorioClientes(usuario);
  const filas = [...dir.porId.values()];
  const cuic = entero(args.cuic, 'cuic', 1, 2_000_000_000);
  let elegidas: Fila[];
  if (cuic !== undefined) {
    elegidas = dir.porCuic.get(cuic) || [];
    if (elegidas.length === 0) throw new ErrorDeUso(`No hay ningún cliente con CUIC ${cuic}.`);
  } else {
    const pedido = texto(args.cliente, 80);
    if (!pedido || normalizar(pedido).length < 3) throw new ErrorDeUso('Indica el cliente (nombre del anunciante o razón social, mínimo 3 letras) o su cuic.');
    const n = normalizar(pedido);
    const nombre = (c: Fila) => normalizar(String(c.T0_U_Cliente || ''));
    const exactas = filas.filter(c => nombre(c) === n);
    const parciales = exactas.length ? exactas : filas.filter(c => nombre(c).includes(n) || normalizar(String(c.T0_U_RazonSocial || '')).includes(n));
    const nombres = [...new Set(parciales.map(c => String(c.T0_U_Cliente || '').trim()).filter(Boolean))];
    if (nombres.length === 0) throw new ErrorDeUso(`No encontré un cliente que se llame "${pedido}" en el catálogo. Prueba con otro nombre o con su CUIC.`);
    if (nombres.length > 1) {
      const opciones = nombres.slice(0, 15).map(x => {
        const cs = [...new Set(parciales.filter(c => String(c.T0_U_Cliente || '').trim() === x).map(c => c.CUIC).filter(Boolean))];
        return `${x} (CUIC ${cs.join(', ') || 's/d'})`;
      });
      throw new ErrorDeUso(`"${pedido}" coincide con varios clientes: ${opciones.join('; ')}. Vuelve a llamar con el cuic del que corresponde (pregunta al usuario si no es evidente).`);
    }
    elegidas = parciales.filter(c => String(c.T0_U_Cliente || '').trim() === nombres[0]);
  }
  const cuics = [...new Set(elegidas.map(c => Number(c.CUIC)).filter(x => Number.isFinite(x) && x > 0))];
  return {
    dir,
    nombre: texto(elegidas[0].T0_U_Cliente) || texto(elegidas[0].T0_U_RazonSocial) || 'cliente',
    razones_sociales: [...new Set(elegidas.map(c => texto(c.T0_U_RazonSocial)).filter(Boolean))].slice(0, 6),
    agencias: [...new Set(elegidas.map(c => texto(c.T0_U_Agencia)).filter(Boolean))].slice(0, 4),
    cuics,
    terminos: terminosDeCliente(elegidas, 'campanas'),
    esDelCliente: (f: Fila) => cuics.includes(Number(f.cuic ?? clienteDe(dir, f)?.CUIC)),
  };
}

interface Acumulado { caras: number; bonificadas: number; importe: number }
const acumular = (m: Record<string, Acumulado>, k: string, caras: number, bonif: number, importe: number) => {
  const a = (m[k] ||= { caras: 0, bonificadas: 0, importe: 0 });
  a.caras += caras;
  a.bonificadas += bonif;
  a.importe += importe;
};
const cerrar = (m: Record<string, Acumulado>, total: number, max = 20) =>
  Object.entries(m)
    .sort((a, b) => b[1].importe - a[1].importe)
    .slice(0, max)
    .map(([k, v]) => ({
      valor: k,
      caras: v.caras,
      caras_bonificadas: v.bonificadas || undefined,
      importe: redondear(v.importe),
      porcentaje: total > 0 ? Math.round((v.importe / total) * 1000) / 10 : undefined,
    }));

const ventasCliente: HerramientaMcp = {
  name: 'ventas_cliente',
  title: 'Ventas de un cliente',
  description:
    'Lo que un cliente compró en un año, YA SUMADO por el sistema: total de campañas, caras e inversión, y el desglose por ' + (PERIODOS_LIBRES ? 'mes (' : 'catorcena (con ') +
    (PERIODOS_LIBRES ? '' : 'sus fechas reales), ') + (PERIODOS_LIBRES ? 'por_mes), ' : '') + 'por plaza, por formato y tipo, por marca y por artículo (con las tarifas públicas que pagó), más la lista de ' +
    'campañas y la demanda que no se cerró (propuestas liberadas, rechazadas o aún abiertas). Filtra por el cliente exacto del catálogo ' +
    '(no por texto), así que no mezcla campañas de otros anunciantes; deja fuera las campañas rechazadas y canceladas. ' +
    'ÚSALA SIEMPRE para analizar las ventas de un cliente o como base de un plan: no sumes campañas una por una. ' +
    'Si el nombre coincide con varios clientes, responde con la lista para que elijas por cuic.',
  inputSchema: {
    type: 'object',
    properties: {
      cliente: { type: 'string', description: 'Nombre del anunciante o razón social, p. ej. "Walmart". Se ignora si das cuic.' },
      cuic: { type: 'integer', minimum: 1, description: 'CUIC del cliente (más preciso que el nombre).' },
      anio: { type: 'integer', description: 'Año a analizar. Si se omite, el año en curso.' },
    },
    additionalProperties: false,
  },
  async ejecutar(args, usuario) {
    const anio = entero(args.anio, 'anio', 2015, 2100) ?? Number(hoyCdmx().slice(0, 4));
    const cli = await resolverAnunciante(usuario, args);
    if (cli.cuics.length === 0) throw new ErrorDeUso(`${cli.nombre} no tiene CUIC en el catálogo; no se pueden ubicar sus campañas.`);

    const traer = async (modulo: Modulo) => {
      const r = await apiGet<{ data: Fila[] }>(usuario, `/${modulo}`, { search: cli.terminos, limit: 3000, page: 1, ...FILTRO_LISTADO[modulo] });
      const porId = new Map<number, Fila>();
      for (const f of r.data || []) if (cli.esDelCliente(f)) porId.set(Number(f.id), f);
      return [...porId.values()];
    };
    const [campanas, propuestas, cats] = await Promise.all([traer('campanas'), traer('propuestas'), tablaCatorcenas(usuario)]);

    const vigentes = campanas.filter(f => !sinEfecto(f.status));
    const sinEfectoN = campanas.length - vigentes.length;
    if (vigentes.length > MAX_CAMPANAS_CLIENTE * 3) {
      throw new ErrorDeUso(`${cli.nombre} tiene ${vigentes.length} campañas: demasiadas para sumarlas aquí. Acota por CUIC.`);
    }

    // Catorcena de una fecha según la tabla (las fechas guardadas usan el mismo calendario de la tabla).
    const catDeFecha = (f: string) => cats.find(x => dia(x.fecha_inicio) <= f && dia(x.fecha_fin) >= f);
    const clave = (c: FilaCatorcena) => Number(c.a_o) * 100 + Number(c.numero_catorcena);

    const circuitos = await enLotes(vigentes, 6, f =>
      apiGet<{ data: Fila[] }>(usuario, `/campanas/${f.id}/caras`).then(r => ({ f, caras: r.data || [] })).catch(() => ({ f, caras: [] as Fila[] })),
    );

    const porCat: Record<string, Acumulado> = {};
    const porPlaza: Record<string, Acumulado> = {};
    const porFormato: Record<string, Acumulado> = {};
    const porMarca: Record<string, Acumulado> = {};
    const porArticulo: Record<string, Acumulado & { tarifas: Set<number>; formato?: string; plaza?: string }> = {};
    const fueraDeCatorcena: Acumulado = { caras: 0, bonificadas: 0, importe: 0 };
    const porMes: Record<string, Acumulado> = {};
    const lineas: { campana: number; nombre: string; articulo: string; caras: number; importe: number; porCara: number; tipo: string }[] = [];
    let total = 0;
    let caras = 0;
    let bonificadas = 0;
    let impresion = 0;
    const lista: Fila[] = [];

    for (const { f, caras: cs } of circuitos) {
      let impCamp = 0;
      let carasCamp = 0;
      const catsCamp = new Set<number>();
      for (const c of cs) {
        const ini = c.inicio_periodo ? dia(c.inicio_periodo) : '';
        const fin = c.fin_periodo ? dia(c.fin_periodo) : ini;
        if (!ini) continue;
        const a = catDeFecha(ini);
        const b = catDeFecha(fin) || a;
        const anioCircuito = a ? Number(a.a_o) : Number(ini.slice(0, 4));
        if (anioCircuito !== anio) continue;
        const importe = Number(c.costo) || 0;
        const esImpresion = String(c.articulo || '').trim().toUpperCase().startsWith('IM');
        total += importe;
        impCamp += importe;
        if (esImpresion) { impresion += importe; continue; }
        const renta = Number(c.caras) || 0;
        const bonif = Number(c.bonificacion) || 0;
        caras += renta;
        bonificadas += bonif;
        carasCamp += renta;
        // Un circuito puede abarcar varias catorcenas: su importe se reparte parejo entre ellas.
        const tramo = a && b ? cats.filter(x => clave(x) >= clave(a) && clave(x) <= clave(b)) : [];
        if (tramo.length) {
          for (const x of tramo) {
            catsCamp.add(Number(x.numero_catorcena));
            acumular(porCat, String(clave(x)), renta, bonif, importe / tramo.length);
          }
        } else if (PERIODOS_LIBRES) {
          // Sin catorcenas: el importe se reparte parejo entre los meses que toca el circuito.
          const meses: string[] = [];
          for (let m = ini.slice(0, 7); m <= fin.slice(0, 7) && meses.length < 60; ) {
            meses.push(m);
            const [y, mm] = m.split('-').map(Number);
            m = mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, '0')}`;
          }
          for (const m of meses) acumular(porMes, m, renta, bonif, importe / meses.length);
        } else {
          fueraDeCatorcena.caras += renta;
          fueraDeCatorcena.importe += importe;
        }
        const n = Math.max(1, tramo.length);
        acumular(porPlaza, plazaDeCircuito(c.estados), renta, bonif, importe);
        acumular(porFormato, `${texto(c.formato) || 'sin formato'} · ${c.tipo || 'sin tipo'}`, renta, bonif, importe);
        acumular(porMarca, texto(f.T2_U_Marca) || 'sin marca', renta, bonif, importe);
        const art = String(c.articulo || 'sin artículo');
        const pa = (porArticulo[art] ||= { caras: 0, bonificadas: 0, importe: 0, tarifas: new Set<number>() });
        pa.caras += renta; pa.bonificadas += bonif; pa.importe += importe;
        pa.formato = texto(c.formato); pa.plaza = lugar(c.estados);
        if (Number(c.tarifa_publica) > 0) pa.tarifas.add(Number(c.tarifa_publica));
        if (renta > 0) lineas.push({ campana: Number(f.id), nombre: String(f.nombre || ''), articulo: art, caras: renta, importe, porCara: importe / renta / n, tipo: String(c.tipo || '') });
      }
      if (impCamp > 0 || carasCamp > 0) {
        const ord = [...catsCamp].sort((x, y) => x - y);
        lista.push({
          id: f.id,
          campana: texto(f.nombre),
          marca: texto(f.T2_U_Marca),
          estatus: f.status,
          catorcenas: ord.length ? (ord.length > 6 ? `${ord[0]} a ${ord[ord.length - 1]}` : ord.join(', ')) : undefined,
          caras: carasCamp,
          importe: redondear(impCamp),
        });
      }
    }

    // Circuitos cuyo precio por cara y catorcena se sale de lo normal: suelen ser capturas
    // de prueba o errores, y distorsionan cualquier promedio.
    const ordenados = lineas.map(l => l.porCara).filter(x => x > 0).sort((x, y) => x - y);
    const mediana = ordenados.length ? ordenados[Math.floor(ordenados.length / 2)] : 0;
    const atipicos = mediana > 0
      ? lineas.filter(l => l.porCara > mediana * 4).slice(0, 8).map(l => ({
          campana_id: l.campana, campana: texto(l.nombre), articulo: l.articulo, caras: l.caras,
          importe: redondear(l.importe), por_cara_y_catorcena: Math.round(l.porCara),
        }))
      : [];

    const noCerradas = propuestas
      .filter(p => String(p.status) !== 'Aprobada' && (!p.anio_inicio || Number(p.anio_inicio) === anio))
      .slice(0, 15)
      .map(p => ({
        propuesta_id: p.id,
        campana: texto(p.campana_nombre),
        estatus: p.status,
        periodo: periodo(p.tipo_periodo, cat(p.catorcena_inicio, p.anio_inicio), cat(p.catorcena_fin, p.anio_fin), p.fecha_inicio, p.fecha_fin),
        caras_solicitadas: numero(p.caras_esperadas_total),
        importe: numero(p.inversion),
      }));

    const catorcenasAnio = cats.filter(x => Number(x.a_o) === anio).sort((x, y) => clave(x) - clave(y));
    return {
      cliente: { nombre: cli.nombre, cuics: cli.cuics, razones_sociales: cli.razones_sociales, agencias: cli.agencias },
      anio,
      alcance: hasFullVisibility(usuario.rol) ? 'Todas las campañas del cliente.' : 'Solo las campañas del cliente que tu usuario puede ver en QEB.',
      totales: {
        campanas: lista.length,
        caras_renta: caras,
        caras_bonificadas: bonificadas,
        importe_renta: redondear(total - impresion),
        importe_impresion: redondear(impresion),
        importe_total: redondear(total),
        [PERIODOS_LIBRES ? 'mediana_por_cara' : 'mediana_por_cara_y_catorcena']: mediana ? Math.round(mediana) : undefined,
      },
      excluidas: sinEfectoN ? { campanas_rechazadas_o_canceladas: sinEfectoN } : undefined,
      por_mes: PERIODOS_LIBRES
        ? Object.keys(porMes).sort().map(m => ({ mes: m, caras: porMes[m].caras, importe: redondear(porMes[m].importe) }))
        : undefined,
      por_catorcena: PERIODOS_LIBRES ? undefined : catorcenasAnio.map(x => {
        const v = porCat[String(clave(x))];
        const d = describir(x);
        return { catorcena: d.catorcena, inicia: d.inicia, termina: d.termina, caras: v?.caras || 0, importe: redondear(v?.importe || 0) };
      }),
      sin_catorcena: fueraDeCatorcena.importe ? { caras: fueraDeCatorcena.caras, importe: redondear(fueraDeCatorcena.importe) } : undefined,
      por_plaza: cerrar(porPlaza, total - impresion),
      por_formato_y_tipo: cerrar(porFormato, total - impresion),
      por_marca: cerrar(porMarca, total - impresion),
      por_articulo: Object.entries(porArticulo)
        .sort((x, y) => y[1].importe - x[1].importe)
        .slice(0, 25)
        .map(([k, v]) => ({
          articulo: k, formato: v.formato, plaza: v.plaza, caras: v.caras, caras_bonificadas: v.bonificadas || undefined,
          importe: redondear(v.importe), tarifas_publicas: [...v.tarifas].sort((x, y) => x - y).slice(0, 6),
        })),
      campanas: lista.sort((x, y) => Number(y.importe) - Number(x.importe)).slice(0, MAX_CAMPANAS_CLIENTE),
      demanda_no_cerrada: noCerradas.length ? noCerradas : undefined,
      datos_atipicos: atipicos.length
        ? { circuitos: atipicos, nota: 'Precio por cara muy por encima del resto: revisa si son capturas de prueba antes de usar promedios o el total.' }
        : undefined,
      nota:
        'Importes como están capturados en los circuitos (lo vendido, no la tarifa de lista). "caras" suma las caras de cada circuito; un circuito de ' +
        (PERIODOS_LIBRES ? 'varios meses reparte su importe parejo entre ellos. Las bonificadas no se cobran. La suma de por_mes da importe_renta.' : 'varias catorcenas reparte su importe parejo entre ellas. Las bonificadas no se cobran. La suma de por_catorcena más sin_catorcena da importe_renta.'),
    };
  },
};

const calendarioCatorcenas: HerramientaMcp = {
  name: 'calendario_catorcenas',
  title: 'Calendario de catorcenas',
  description:
    'Fechas reales (lunes a domingo) de las catorcenas de un año. Úsala SIEMPRE antes de hablar de meses, temporadas o fechas comerciales ' +
    '(Hot Sale, Buen Fin, regreso a clases, Navidad): nunca supongas a qué mes corresponde una catorcena. La catorcena 1 empieza a inicios ' +
    'de enero y la 26 termina a inicios de enero del año siguiente.',
  inputSchema: {
    type: 'object',
    properties: {
      anio: { type: 'integer', description: 'Año, p. ej. 2027.' },
      catorcena: { type: 'integer', minimum: 1, maximum: 26, description: 'Opcional: desde esta catorcena.' },
      catorcena_fin: { type: 'integer', minimum: 1, maximum: 26, description: 'Opcional: hasta esta catorcena.' },
    },
    required: ['anio'],
    additionalProperties: false,
  },
  async ejecutar(args, usuario) {
    const anio = entero(args.anio, 'anio', 2015, 2100);
    if (anio === undefined) throw new ErrorDeUso('Indica el anio.');
    const desde = entero(args.catorcena, 'catorcena', 1, 26) ?? 1;
    const hasta = entero(args.catorcena_fin, 'catorcena_fin', 1, 26) ?? (args.catorcena ? desde : 26);
    const cats = (await tablaCatorcenas(usuario))
      .filter(c => Number(c.a_o) === anio && Number(c.numero_catorcena) >= desde && Number(c.numero_catorcena) <= hasta)
      .sort((a, b) => Number(a.numero_catorcena) - Number(b.numero_catorcena));
    if (cats.length === 0) throw new ErrorDeUso(`QEB no tiene registradas las catorcenas de ${anio} en ese rango.`);
    return { anio, catorcenas: cats.map(describir) };
  },
};

const calcularPlan: HerramientaMcp = {
  name: 'calcular_plan',
  title: 'Calcular un plan de circuitos',
  description:
    'Hace las cuentas de un plan o propuesta: por cada circuito calcula importe = caras de renta x tarifa x número de catorcenas (las ' +
    'bonificadas NO se cobran), la tarifa efectiva, y el total general, por bloque y por catorcena; lo compara contra el presupuesto y ' +
    'avisa qué circuitos podrían requerir autorización (número impar de caras, descuento, bonificación). ÚSALA SIEMPRE antes de presentar ' +
    'importes de un plan: no multipliques ni sumes de cabeza. Si el total no da el presupuesto, ajusta las líneas y vuelve a llamarla; al ' +
    'usuario preséntale solo la versión final.',
  inputSchema: {
    type: 'object',
    properties: {
      presupuesto: { type: 'number', description: 'Opcional: presupuesto objetivo para comparar.' },
      circuitos: {
        type: 'array',
        minItems: 1,
        maxItems: 60,
        items: {
          type: 'object',
          properties: {
            bloque: { type: 'string', description: 'Etiqueta para agrupar (campaña o fase), p. ej. "Hot Sale".' },
            articulo: { type: 'string', description: 'Artículo real de QEB, p. ej. RT-P1-COB-MX.' },
            plaza: { type: 'string' },
            tipo: { type: 'string', enum: ['Tradicional', 'Digital'] },
            formato: { type: 'string', description: 'PARABUS, COLUMNA, KIOSCO…' },
            caras: { type: 'integer', minimum: 1, description: 'Caras de renta por catorcena.' },
            bonificadas: { type: 'integer', minimum: 0, description: 'Caras bonificadas por catorcena (no se cobran).' },
            tarifa: { type: 'number', minimum: 0, description: 'Tarifa por cara por catorcena.' },
            descuento_pct: { type: 'number', minimum: 0, maximum: 100, description: 'Opcional: descuento en % sobre la tarifa.' },
            catorcenas: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 26 }, minItems: 1, description: 'Catorcenas en que corre, p. ej. [8, 9].' },
          },
          required: ['caras', 'tarifa', 'catorcenas'],
          additionalProperties: false,
        },
      },
    },
    required: ['circuitos'],
    additionalProperties: false,
  },
  async ejecutar(args) {
    const entrada = Array.isArray(args.circuitos) ? (args.circuitos as Fila[]) : [];
    if (entrada.length === 0) throw new ErrorDeUso('Faltan los circuitos.');
    if (entrada.length > 60) throw new ErrorDeUso('Máximo 60 circuitos por cálculo.');
    const porBloque: Record<string, { caras_periodo: number; importe: number }> = {};
    const porCat: Record<number, { caras: number; bonificadas: number; importe: number }> = {};
    let total = 0;
    let carasPeriodo = 0;
    let bonifPeriodo = 0;
    const lineas = entrada.map((c, i) => {
      const caras = entero(c.caras, `circuitos[${i}].caras`, 1, 100000);
      const tarifa = Number(c.tarifa);
      const cats = [...new Set((Array.isArray(c.catorcenas) ? c.catorcenas : []).map(Number).filter(x => Number.isInteger(x) && x >= 1 && x <= 26))].sort((a, b) => a - b);
      if (caras === undefined || !Number.isFinite(tarifa) || tarifa < 0 || cats.length === 0) {
        throw new ErrorDeUso(`El circuito ${i + 1} necesita caras, tarifa y al menos una catorcena válida (1 a 26).`);
      }
      const bonif = entero(c.bonificadas, `circuitos[${i}].bonificadas`, 0, 100000) ?? 0;
      const desc = Math.min(100, Math.max(0, Number(c.descuento_pct) || 0));
      const tarifaNeta = tarifa * (1 - desc / 100);
      const importe = redondear(caras * tarifaNeta * cats.length);
      const efectiva = redondear(importe / ((caras + bonif) * cats.length));
      const esDigital = String(c.tipo || '') === 'Digital';
      const esKiosco = /kiosco/i.test(String(c.formato || ''));
      const avisos: string[] = [];
      if ((caras + bonif) % 2 !== 0 && !esDigital && !esKiosco) avisos.push('Número impar de caras (renta + bonificadas): va a autorización DCM.');
      if (desc > 0) avisos.push(`Descuento de ${desc}%: baja la tarifa efectiva y puede mandar el circuito a autorización DG o DCM.`);
      if (bonif > 0) avisos.push('Con bonificadas la tarifa efectiva baja: puede caer en autorización según la tabla de criterios.');
      total += importe;
      carasPeriodo += caras * cats.length;
      bonifPeriodo += bonif * cats.length;
      const b = texto(c.bloque, 60) || 'sin bloque';
      (porBloque[b] ||= { caras_periodo: 0, importe: 0 }).caras_periodo += caras * cats.length;
      porBloque[b].importe += importe;
      for (const k of cats) {
        const p = (porCat[k] ||= { caras: 0, bonificadas: 0, importe: 0 });
        p.caras += caras; p.bonificadas += bonif; p.importe += caras * tarifaNeta;
      }
      return {
        n: i + 1,
        bloque: b === 'sin bloque' ? undefined : b,
        articulo: texto(c.articulo, 40),
        plaza: texto(c.plaza, 60),
        catorcenas: cats,
        caras,
        bonificadas: bonif || undefined,
        tarifa: redondear(tarifa),
        descuento_pct: desc || undefined,
        operacion: `${caras} x ${redondear(tarifaNeta)} x ${cats.length}`,
        importe,
        tarifa_efectiva: efectiva,
        avisos: avisos.length ? avisos : undefined,
      };
    });
    total = redondear(total);
    const presupuesto = Number(args.presupuesto);
    const conPresupuesto = Number.isFinite(presupuesto) && presupuesto > 0;
    return {
      circuitos: lineas,
      por_bloque: Object.entries(porBloque).map(([k, v]) => ({ bloque: k, caras_periodo: v.caras_periodo, importe: redondear(v.importe) })),
      por_catorcena: Object.entries(porCat)
        .sort((a, b) => Number(a[0]) - Number(b[0]))
        .map(([k, v]) => ({ catorcena: Number(k), caras: v.caras, bonificadas: v.bonificadas || undefined, importe: redondear(v.importe) })),
      total: { circuitos: lineas.length, caras_periodo: carasPeriodo, bonificadas_periodo: bonifPeriodo || undefined, importe: total },
      presupuesto: conPresupuesto
        ? {
            objetivo: redondear(presupuesto),
            diferencia: redondear(total - presupuesto),
            estado: Math.abs(total - presupuesto) <= presupuesto * 0.005 ? 'cuadra' : total > presupuesto ? 'se pasa del presupuesto' : 'queda por debajo del presupuesto',
          }
        : undefined,
      con_avisos: lineas.filter(l => l.avisos).length || undefined,
      nota:
        'caras_periodo = caras x catorcenas. El importe es la suma exacta de los circuitos. Los avisos de autorización son orientativos: ' +
        'los rangos reales dependen del formato, tipo y plaza (glosario, tema autorizaciones).',
    };
  },
};

const miPerfil: HerramientaMcp = {
  name: 'mi_perfil',
  title: 'Mi perfil en QEB',
  description:
    'Dice con qué usuario de QEB está conectado este conector: nombre, rol, si ve todos los registros o solo aquellos en los que participa, ' +
    'y contra qué ambiente (producción o pruebas) se está consultando. Úsala cuando pregunten "quién soy", "con qué perfil estás", ' +
    '"de quién son estos datos", o para explicar por qué aparecen o no ciertos registros.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  async ejecutar(_args, usuario) {
    const total = hasFullVisibility(usuario.rol);
    return {
      usuario: usuario.nombre.trim(),
      correo: usuario.email,
      rol: usuario.rol,
      visibilidad: total
        ? 'Total: ve las solicitudes, propuestas y campañas de todos los usuarios, no solo las propias.'
        : 'Limitada: solo ve las solicitudes, propuestas y campañas donde participa (como creador, asignado o por su equipo).',
      ambiente: process.env.MCP_AMBIENTE || 'no especificado',
    };
  },
};

const TODAS: HerramientaMcp[] = [
  miPerfil,
  catorcenaActual,
  buscarSolicitudes,
  buscarPropuestas,
  buscarCampanas,
  resumenPorEstatus,
  detalleSolicitud,
  detallePropuesta,
  detalleCampana,
  historial,
  artesCampana,
  glosario,
  ventasCliente,
  calendarioCatorcenas,
  calcularPlan,
  buscarInventario,
  resumenInventario,
  detalleInventario,
  disponibilidadInventario,
  ocupacionCara,
];

/**
 * Demo (PERIODOS_LIBRES): no existen catorcenas, así que no se ofrecen las herramientas
 * que solo trabajan con ellas (el listado de catorcenas viene vacío).
 */
const SOLO_CATORCENAS = new Set(['catorcena_actual', 'calendario_catorcenas', 'calcular_plan']);

export const herramientas: HerramientaMcp[] = PERIODOS_LIBRES ? TODAS.filter(h => !SOLO_CATORCENAS.has(h.name)) : TODAS;
