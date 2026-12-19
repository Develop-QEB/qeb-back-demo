import { Response } from 'express';
import prisma from '../utils/prisma';
import { AuthRequest } from '../types';
import { cache, CACHE_TTL, CACHE_KEYS } from '../utils/cache';
import { ESTATUS_INVENTARIO_BLOQUEO_SQL, esInventarioBloqueado } from '../services/inventario-bloqueo.service';
import { esArticuloBfCf } from '../utils/bonifCara';
import { computePosteoStats } from '../services/posteo-stats.service';
import { PERIODOS_LIBRES } from '../config/demo';

// Convierte un valor de query (string, string[], undefined) a array limpio
// Soporta tanto formato CSV ("a,b,c") como repetido (?x=a&x=b)
function toMultiValue(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr
    .flatMap((v) => String(v).split(','))
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

// Construye una cláusula prisma { in: [...] } o equality según el array
function multiClause(values: string[]): unknown {
  if (values.length === 0) return undefined;
  if (values.length === 1) return values[0];
  return { in: values };
}

// Parametros normalizados para getInventoryDetail. Se comparten entre la
// implementacion legacy y la SQL para poder correr ambas con el mismo input
// desde scripts/validate_inventory_detail_v2.ts.
export type InventoryDetailParams = {
  estados: string[];
  ciudades: string[];
  formatos: string[];
  nses: string[];
  tipos: string[];
  micromacro: string; // '' | 'excluir' | 'solo' (circuito Mi Macro Periférico)
  /** Detalle de UNA pieza (tarjeta del pin en el mapa del dashboard). */
  inventarioId: number | null;
  catorcena_id: string | undefined;
  fecha_inicio: string | undefined;
  fecha_fin: string | undefined;
  estatusFiltro: string | undefined;
  pageNum: number;
  limitNum: number;
  skip: number;
  wantCoords: boolean;
};

export type InventoryDetailItem = {
  id: number;
  codigo_unico: string | null;
  plaza: string | null;
  mueble: string | null;
  tipo_de_mueble: string | null;
  tradicional_digital: string | null;
  municipio: string | null;
  estado: string | null;
  latitud: number | null;
  longitud: number | null;
  estatus: string;
  cliente_nombre: string | null;
  cuic: number | null;
  marca: string | null;
  cliente: string | null;
  agencia: string | null;
  propuesta_id: number | null;
  nombre_campania: string | null;
  APS: number | null;
  campana_id: number | null;
};

export type InventoryDetailResult = {
  items: InventoryDetailItem[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
  byPlaza: Array<{ plaza: string; count: number; lat: number | null; lng: number | null }>;
  allCoords: Array<{ id: number; lat: number; lng: number; plaza: string | null; estatus: string }>;
};

export function parseInventoryDetailParams(req: AuthRequest): InventoryDetailParams {
  const {
    catorcena_id,
    fecha_inicio,
    fecha_fin,
    estatus: estatusFiltro,
    page = '1',
    limit = '50',
    includeCoords,
  } = req.query;

  const pageNum = parseInt(page as string) || 1;
  const limitNum = parseInt(limit as string) || 50;

  return {
    estados: toMultiValue(req.query.estado),
    ciudades: toMultiValue(req.query.ciudad),
    formatos: toMultiValue(req.query.formato),
    nses: toMultiValue(req.query.nse),
    tipos: toMultiValue(req.query.tipo),
    micromacro: (req.query.micromacro as string) || '',
    inventarioId: req.query.inventario_id ? parseInt(req.query.inventario_id as string) || null : null,
    catorcena_id: catorcena_id as string | undefined,
    fecha_inicio: fecha_inicio as string | undefined,
    fecha_fin: fecha_fin as string | undefined,
    // 'Bloqueado' es el valor wire del estatus efectivo (agrupa No Disponible/
    // Bloqueado/Inhabilitado). Se acepta 'No Disponible' como alias del filtro.
    estatusFiltro: estatusFiltro === 'No Disponible' ? 'Bloqueado' : (estatusFiltro as string | undefined),
    pageNum,
    limitNum,
    skip: (pageNum - 1) * limitNum,
    wantCoords: includeCoords === 'true',
  };
}

// Resuelve el rango de fechas al fragmento SQL `AND rsv.calendario_id IN (...)`.
// Se comparte entre las dos implementaciones para garantizar que ambas ven el
// mismo universo de reservas. Preserva el detalle historico: reserva.calendario_id
// puede apuntar a filas de calendario O de catorcenas (los IDs viven en tablas
// distintas pero se juntan aca — es como lo hacia el codigo legacy).
async function resolveCalendarioClauseSql(params: InventoryDetailParams): Promise<string> {
  let fechaInicio: Date | null = null;
  let fechaFin: Date | null = null;

  if (params.catorcena_id) {
    const catorcena = await prisma.catorcenas.findUnique({
      where: { id: parseInt(params.catorcena_id) },
    });
    if (catorcena) {
      fechaInicio = catorcena.fecha_inicio;
      fechaFin = catorcena.fecha_fin;
    }
  } else if (params.fecha_inicio && params.fecha_fin) {
    fechaInicio = new Date(params.fecha_inicio);
    fechaFin = new Date(params.fecha_fin);
  }

  if (!fechaInicio || !fechaFin) return '';

  // Solo lo CONTENIDO en el periodo filtrado: calendarios/catorcenas cuyo
  // inicio y fin caen completos dentro del rango. Con una catorcena
  // seleccionada equivale a coincidencia exacta (nada mas cabe completo);
  // una ocupacion que solo solapa (p.ej. mensual sobre una catorcena) NO
  // se muestra.
  // Demo (PERIODOS_LIBRES): con fechas libres cuenta todo lo que SE TRASLAPA con
  // el rango (un circuito del 15-nov al 15-dic sí aparece en noviembre).
  const [calendarios, catorcenasMatch] = await Promise.all([
    prisma.calendario.findMany({
      where: PERIODOS_LIBRES
        ? { deleted_at: null, fecha_inicio: { lte: fechaFin }, fecha_fin: { gte: fechaInicio } }
        : { deleted_at: null, fecha_inicio: { gte: fechaInicio }, fecha_fin: { lte: fechaFin } },
      select: { id: true },
    }),
    prisma.catorcenas.findMany({
      where: { fecha_inicio: { gte: fechaInicio }, fecha_fin: { lte: fechaFin } },
      select: { id: true },
    }),
  ]);
  const allIds = [...calendarios.map(c => c.id), ...catorcenasMatch.map(c => c.id)];
  // Con periodo activo y sin calendarios que coincidan, NO mostrar ninguna
  // reserva (antes se devolvia '' y eso dejaba pasar todo el historico).
  if (allIds.length === 0) return 'AND rsv.calendario_id IN (-1)';
  return `AND rsv.calendario_id IN (${allIds.join(',')})`;
}

// Enriquece un lote de items con cliente/campana/marca via la cadena
// solicitudCaras -> cotizacion/propuesta -> campania/solicitud -> cliente.
// Se llama con SOLO los items de la pagina actual (50 tipicos) para que la
// cadena procese pocos IDs en vez de la tabla entera. Refleja exactamente la
// misma logica de resolucion del codigo legacy.
type EnrichmentSource = {
  top_solicitudCaras_id: number | null;
  top_cliente_id: number | null;
};
// Campos COMPARTIDOS por todas las reservas que apuntan al mismo solicitudCaras_id:
// vienen de la cadena propuesta→solicitud→cuic→cliente. Son atributos "de la
// solicitud", no de la reserva individual.
type SolicitudSharedInfo = {
  campana_id: number | null;
  propuesta_id: number | null;
  nombre_campania: string | null;
  cliente_nombre_fallback: string | null;
  cuic: number | null;
  marca: string | null;
  cliente: string | null;
  agencia: string | null;
  /** Articulo del circuito (RT/BF/CF/CT/IN...), para el desglose de vendidos. */
  articulo: string | null;
};
type EnrichmentContext = {
  // Info compartida por solicitudCaras_id (marca, cuic, cliente, etc — mismos
  // para cualquier reserva que apunte a esa solicitud).
  solicitudInfoMap: Map<number, SolicitudSharedInfo>;
  // Nombre de cliente por reserva.cliente_id (via cliente.CUIC). Se usa como
  // fuente primaria de cliente_nombre; si el cliente_id no matchea, se
  // fallbackea al cliente_nombre_fallback de la solicitud.
  clienteNombreMap: Map<number, string>;
};
// Bug fix (validation ronda 2): antes esta funcion devolvia un solo Map keyed
// por solicitudCaras_id con APS y cliente_nombre metidos adentro. Eso pisaba
// datos cuando 2+ inventarios distintos tenian reservas apuntando al mismo
// solicitudCaras (caso comun — una campaña cubre varios inventarios). APS y
// cliente_nombre son por-RESERVA, no por-solicitud. Ahora la funcion devuelve
// las 2 fuentes crudas y la resolucion per-item la hace el caller.
async function buildEnrichmentContext(sources: EnrichmentSource[]): Promise<EnrichmentContext> {
  const clienteIdsForFallback = [...new Set(sources.map(s => s.top_cliente_id).filter((id): id is number => !!id && id > 0))];
  const clientesFallbackPromise = clienteIdsForFallback.length > 0
    ? prisma.cliente.findMany({
        where: { CUIC: { in: clienteIdsForFallback } },
        select: { CUIC: true, T0_U_Cliente: true, T0_U_RazonSocial: true },
      })
    : Promise.resolve([]);

  const solicitudCarasIds = [...new Set(sources.map(s => s.top_solicitudCaras_id).filter((id): id is number => !!id))];
  const solicitudCarasList = solicitudCarasIds.length > 0 ? await prisma.solicitudCaras.findMany({
    where: { id: { in: solicitudCarasIds } },
    select: { id: true, idquote: true, articulo: true },
  }) : [];
  const idquoteValues = solicitudCarasList
    .map(sc => parseInt(sc.idquote || ''))
    .filter(v => !isNaN(v));

  const [cotizaciones, propuestas] = await Promise.all([
    idquoteValues.length > 0 ? prisma.cotizacion.findMany({
      where: { id_propuesta: { in: idquoteValues } },
      select: { id: true, id_propuesta: true, nombre_campania: true },
    }) : [],
    idquoteValues.length > 0 ? prisma.propuesta.findMany({
      where: { id: { in: idquoteValues } },
      select: { id: true, solicitud_id: true },
    }) : [],
  ]);
  const cotizacionIds = cotizaciones.map(c => c.id);
  const solicitudIds = [...new Set(propuestas.map(p => p.solicitud_id))];

  const [campanas, solicitudes] = await Promise.all([
    cotizacionIds.length > 0 ? prisma.campania.findMany({
      where: { cotizacion_id: { in: cotizacionIds } },
      select: { id: true, cotizacion_id: true },
    }) : [],
    solicitudIds.length > 0 ? prisma.solicitud.findMany({
      where: { id: { in: solicitudIds } },
      select: { id: true, razon_social: true, cuic: true, agencia: true },
    }) : [],
  ]);

  const idquoteToCotizacion = new Map(cotizaciones.map(c => [c.id_propuesta, c.id]));
  const idquoteToNombreCampania = new Map(cotizaciones.map(c => [c.id_propuesta, c.nombre_campania || '']));
  const cotizacionToCampana = new Map(campanas.map(c => [c.cotizacion_id!, c]));

  const cuicValues = [...new Set(solicitudes.map(s => parseInt(s.cuic || '')).filter((id): id is number => !isNaN(id) && id > 0))];
  const cuicClientes = cuicValues.length > 0 ? await prisma.cliente.findMany({
    where: { CUIC: { in: cuicValues } },
    select: { CUIC: true, T2_U_Marca: true, T0_U_Cliente: true, T0_U_RazonSocial: true, T0_U_Agencia: true },
  }) : [];
  const cuicToInfo = new Map(cuicClientes.map(c => [c.CUIC!, {
    nombre: c.T2_U_Marca || c.T0_U_Cliente || c.T0_U_RazonSocial || '',
    marca: c.T2_U_Marca || '',
    cliente: c.T0_U_Cliente || '',
    agencia: c.T0_U_Agencia || '',
  }]));
  const solicitudSideInfoMap = new Map(solicitudes.map(s => {
    const cuicNum = parseInt(s.cuic || '');
    const cuicInfo = !isNaN(cuicNum) ? cuicToInfo.get(cuicNum) || null : null;
    return [s.id, {
      cliente_nombre: cuicInfo?.nombre || s.razon_social || null,
      cuic: !isNaN(cuicNum) ? cuicNum : null,
      marca: cuicInfo?.marca || null,
      cliente: cuicInfo?.cliente || null,
      // Misma precedencia que campanas.controller: la agencia capturada en la
      // solicitud manda sobre la que trae el cliente desde SAP.
      agencia: s.agencia || cuicInfo?.agencia || null,
    }];
  }));
  const propuestaToSolicitudInfo = new Map(propuestas.map(p => [p.id, solicitudSideInfoMap.get(p.solicitud_id) || null]));

  const solicitudInfoMap = new Map<number, SolicitudSharedInfo>(
    solicitudCarasList.map(sc => {
      const idquote = parseInt(sc.idquote || '');
      const cotizId = idquoteToCotizacion.get(idquote);
      const campana = cotizId !== undefined ? cotizacionToCampana.get(cotizId) : undefined;
      const solInfo = !isNaN(idquote) ? propuestaToSolicitudInfo.get(idquote) : null;
      const nombreCampania = !isNaN(idquote) ? idquoteToNombreCampania.get(idquote) || null : null;
      return [sc.id, {
        campana_id: campana?.id ?? null,
        propuesta_id: !isNaN(idquote) ? idquote : null,
        nombre_campania: nombreCampania,
        cliente_nombre_fallback: solInfo?.cliente_nombre || null,
        cuic: solInfo?.cuic || null,
        marca: solInfo?.marca || null,
        cliente: solInfo?.cliente || null,
        agencia: solInfo?.agencia || null,
        articulo: sc.articulo || null,
      }];
    })
  );

  const clienteNombreMap = new Map<number, string>();
  const clientesFallback = await clientesFallbackPromise;
  for (const cl of clientesFallback) {
    if (cl.CUIC) clienteNombreMap.set(cl.CUIC, cl.T0_U_RazonSocial || cl.T0_U_Cliente || '');
  }

  return { solicitudInfoMap, clienteNombreMap };
}

// Traduce ?estatus=X al set de valores efectivos que deben matchear en la
// respuesta. 'Sin Arte' se agrego al set de Vendido para cuadrar con el KPI
// de getStats (que siempre conto Sin Arte como vendido); el legacy de
// validacion no lo tiene, asi que el deep-diff diferira en ese caso.
function expandEstatusFilter(estatusFiltro: string | undefined): string[] | null {
  if (!estatusFiltro) return null;
  if (estatusFiltro === 'Reservado') return ['Reservado', 'Bonificado'];
  if (estatusFiltro === 'Vendido') return ['Vendido', 'Vendido bonificado', 'Con Arte', 'Sin Arte'];
  return [estatusFiltro];
}

// ---------- Formato efectivo ----------
// Hay piezas cuyo tipo_de_mueble es OTRO formato del catalogo (p.ej. mueble
// 'PARABUS' con tipo_de_mueble 'BOLERO' o 'MULTISERVICIO'). Para el usuario
// esas piezas SON boleros/multiservicios: desmarcar BOLERO en el filtro de
// Formato debe sacarlas aunque su mueble diga PARABUS. El "formato efectivo"
// es tipo_de_mueble cuando este es un formato del catalogo, y mueble si no
// (los sub-tipos tipo 'DANUBIO' o 'MI MACRO PERIFERICO' no cambian nada).
async function getCatalogoFormatos(): Promise<string[]> {
  return cache.getOrSet('dashboard:catalogo-formatos', async () => {
    const rows = await prisma.inventarios.findMany({
      select: { mueble: true },
      distinct: ['mueble'],
      where: { mueble: { not: null } },
    });
    return rows.map((r) => r.mueble!).filter(Boolean);
  }, CACHE_TTL.FILTER_OPTIONS);
}

function formatoEfectivo(
  mueble: string | null,
  tipoDeMueble: string | null,
  catalogo: Set<string>,
): string | null {
  return tipoDeMueble && catalogo.has(tipoDeMueble) ? tipoDeMueble : mueble;
}

/** Clausula Prisma equivalente a `formatoEfectivo IN (formatos)`. */
function formatoEfectivoWhere(formatos: string[], catalogo: string[]): Record<string, unknown> {
  return {
    OR: [
      { tipo_de_mueble: { in: formatos } },
      {
        AND: [
          { mueble: { in: formatos } },
          // tipo null o fuera del catalogo -> el formato lo decide el mueble.
          { OR: [{ tipo_de_mueble: null }, { NOT: { tipo_de_mueble: { in: catalogo } } }] },
        ],
      },
    ],
  };
}

// ---------- Desglose de vendidos ----------
// En la tabla del dashboard una pieza vendida no se muestra como
// 'Vendido'/'Vendido bonificado' sino por su TIPO DE VENTA, derivado del
// prefijo del articulo del circuito (misma convencion que propuestas y
// campañas): IN=Intercambio, CT=Cortesia, BF/CF=Bonificado, resto Renta.
const ESTATUS_VENDIDO_SET = new Set(['Vendido', 'Vendido bonificado', 'Con Arte', 'Sin Arte']);

function tipoVentaVendido(estatusEfectivo: string, articulo: string | null | undefined): string {
  const a = (articulo || '').toUpperCase();
  if (a.startsWith('IN')) return 'Intercambio';
  if (a.startsWith('CT')) return 'Cortesía';
  if (esArticuloBfCf(a)) return 'Bonificado';
  if (estatusEfectivo === 'Vendido bonificado') return 'Bonificado';
  return 'Renta';
}

export class DashboardController {
  // Obtener estadisticas del dashboard con filtros (cached 10min)
  async getStats(req: AuthRequest, res: Response): Promise<void> {
    try {
      const {
        catorcena_id,
        fecha_inicio,
        fecha_fin,
      } = req.query;

      const estados = toMultiValue(req.query.estado);
      const ciudades = toMultiValue(req.query.ciudad);
      const formatos = toMultiValue(req.query.formato);
      const nses = toMultiValue(req.query.nse);
      const tipos = toMultiValue(req.query.tipo);
      const micromacro = (req.query.micromacro as string) || '';

      // Cache key based on filters
      const cacheKey = CACHE_KEYS.DASHBOARD_STATS(
        JSON.stringify({ estados, ciudades, formatos, nses, tipos, micromacro, catorcena_id, fecha_inicio, fecha_fin })
      );

      const data = await cache.getOrSet(cacheKey, async () => {
      // Catalogo de formatos (muebles distinct) para resolver formato efectivo
      // tanto en el filtro como en la grafica "Por Mueble".
      const catalogoFormatos = await getCatalogoFormatos();
      const catalogoSet = new Set(catalogoFormatos);

      // Construir filtro base para inventarios
      const inventarioWhere: Record<string, unknown> = {};

      const estadoClause = multiClause(estados);
      if (estadoClause !== undefined) inventarioWhere.estado = estadoClause;

      const ciudadClause = multiClause(ciudades);
      if (ciudadClause !== undefined) inventarioWhere.plaza = ciudadClause;

      // Formato: por formato EFECTIVO (tipo_de_mueble si es un formato del
      // catalogo, mueble si no) — ver formatoEfectivoWhere.
      if (formatos.length > 0) Object.assign(inventarioWhere, formatoEfectivoWhere(formatos, catalogoFormatos));

      const nseClause = multiClause(nses);
      if (nseClause !== undefined) inventarioWhere.nivel_socioeconomico = nseClause;

      const tipoClause = multiClause(tipos);
      if (tipoClause !== undefined) inventarioWhere.tradicional_digital = tipoClause;

      if (micromacro === 'excluir') inventarioWhere.tipo_de_mueble = { not: { contains: 'MI MACRO' } };
      else if (micromacro === 'solo') inventarioWhere.tipo_de_mueble = { contains: 'MI MACRO' };

      // Obtener todos los inventarios que cumplen los filtros.
      // Los Inactivos son "fantasmas" — quedan en el catálogo pero NO cuentan
      // en KPIs, mapa, distribuciones ni gráficas. Solo se ven en el listado
      // admin de /api/inventarios cuando se filtra explícitamente por estatus.
      inventarioWhere.estatus = { not: 'Inactivo' };
      const inventariosBase = await prisma.inventarios.findMany({
        where: inventarioWhere,
        select: {
          id: true,
          mueble: true,
          tipo_de_mueble: true,
          municipio: true,
          plaza: true,
          estado: true,
          nivel_socioeconomico: true,
          tradicional_digital: true,
          estatus: true,
        },
      });

      const inventarioIds = inventariosBase.map((i) => i.id);

      // Mapear espacio_inventario -> inventario
      const espacios = await prisma.espacio_inventario.findMany({
        where: { inventario_id: { in: inventarioIds } },
        select: { id: true, inventario_id: true },
      });
      const espacioIds = espacios.map((e) => e.id);
      const espacioToInventario = new Map(espacios.map((e) => [e.id, e.inventario_id]));

      // Construir filtro de fechas para reservas (catorcena o fechas manuales)
      let fechaInicio: Date | null = null;
      let fechaFin: Date | null = null;

      if (catorcena_id) {
        const catorcena = await prisma.catorcenas.findUnique({
          where: { id: parseInt(catorcena_id as string) },
        });
        if (catorcena) {
          fechaInicio = catorcena.fecha_inicio;
          fechaFin = catorcena.fecha_fin;
        }
      } else if (fecha_inicio && fecha_fin) {
        fechaInicio = new Date(fecha_inicio as string);
        fechaFin = new Date(fecha_fin as string);
      }

      // Obtener reservas activas para el periodo
      const reservasWhere: Record<string, unknown> = {
        deleted_at: null,
        inventario_id: { in: espacioIds },
      };

      // Si hay filtro de fecha, buscar reservas en calendarios contenidos
      // completos en el periodo (no por solape). Con una catorcena equivale
      // a coincidencia exacta.
      if (fechaInicio && fechaFin) {
        // Demo (PERIODOS_LIBRES): por traslape con el rango, no por contenido.
        const calendarios = await prisma.calendario.findMany({
          where: PERIODOS_LIBRES
            ? { deleted_at: null, fecha_inicio: { lte: fechaFin }, fecha_fin: { gte: fechaInicio } }
            : { deleted_at: null, fecha_inicio: { gte: fechaInicio }, fecha_fin: { lte: fechaFin } },
          select: { id: true },
        });
        const calendarioIds = calendarios.map((c) => c.id);
        reservasWhere.calendario_id = { in: calendarioIds };
      }

      // Obtener reservas por estatus
      const reservas = await prisma.reservas.findMany({
        where: reservasWhere,
        select: {
          inventario_id: true,
          estatus: true,
          solicitudCaras_id: true,
        },
      });

      // Mapear estatus de reserva por inventario (via espacio_inventario)
      const inventarioEstatus: Record<number, string> = {};
      const prioridad: Record<string, number> = {
        'Vendido': 5,
        'Vendido bonificado': 4,
        'Con Arte': 3,
        'Sin Arte': 3,      // firme (vendido con arte quitado) — antes se perdía
        'Reservado': 2,
        'Bonificado': 2,    // tentativa (bonificación) — antes se contaba como Disponible
        'Bloqueado': 1,
      };
      reservas.forEach((r) => {
        const invId = espacioToInventario.get(r.inventario_id);
        if (!invId) return;
        const current = inventarioEstatus[invId];
        const currentPrioridad = current ? (prioridad[current] || 0) : 0;
        const newPrioridad = prioridad[r.estatus] || 0;

        if (newPrioridad > currentPrioridad) {
          inventarioEstatus[invId] = r.estatus;
        }
      });

      // Estatus efectivo: el bloqueo administrativo del inventario manda sobre
      // cualquier reserva, luego prevalece el estatus de reserva (Vendido/Reservado/
      // etc), default Disponible. 'No Disponible'/'Bloqueado'/'Inhabilitado' se
      // agrupan bajo el valor wire 'Bloqueado' (mismo KPI; el front lo etiqueta
      // "No Disponible").
      const getEstatusEfectivo = (inv: { id: number; estatus: string | null }): string => {
        if (esInventarioBloqueado(inv.estatus)) return 'Bloqueado';
        return inventarioEstatus[inv.id] || 'Disponible';
      };

      // Calcular KPIs
      const total = inventariosBase.length;
      let disponibles = 0;
      let reservados = 0;
      let vendidos = 0;
      let bloqueados = 0;

      inventariosBase.forEach((inv) => {
        const estatus = getEstatusEfectivo(inv);
        if (estatus === 'Vendido' || estatus === 'Vendido bonificado' || estatus === 'Con Arte' || estatus === 'Sin Arte') {
          vendidos++;
        } else if (estatus === 'Reservado' || estatus === 'Bonificado') {
          reservados++;
        } else if (estatus === 'Bloqueado') {
          bloqueados++;
        } else {
          disponibles++;
        }
      });

      // Funcion para calcular distribucion por campo con filtro de estatus
      const calcularDistribucion = (
        campo: keyof (typeof inventariosBase)[0],
        estatusFiltro?: string
      ): Array<{ nombre: string; cantidad: number }> => {
        const conteo: Record<string, number> = {};

        inventariosBase.forEach((inv) => {
          const estatusInv = getEstatusEfectivo(inv);

          if (estatusFiltro && estatusInv !== estatusFiltro) {
            return;
          }

          const valor = inv[campo] as string;
          if (valor) {
            conteo[valor] = (conteo[valor] || 0) + 1;
          }
        });

        return Object.entries(conteo)
          .map(([nombre, cantidad]) => ({ nombre, cantidad }))
          .sort((a, b) => b.cantidad - a.cantidad);
      };

      // "Por Mueble" agrupa por formato EFECTIVO para cuadrar con el filtro de
      // Formato (una pieza PARABUS/BOLERO cuenta como BOLERO).
      const calcularDistribucionFormato = (): Array<{ nombre: string; cantidad: number }> => {
        const conteo: Record<string, number> = {};
        inventariosBase.forEach((inv) => {
          const valor = formatoEfectivo(inv.mueble, inv.tipo_de_mueble, catalogoSet);
          if (valor) conteo[valor] = (conteo[valor] || 0) + 1;
        });
        return Object.entries(conteo)
          .map(([nombre, cantidad]) => ({ nombre, cantidad }))
          .sort((a, b) => b.cantidad - a.cantidad);
      };

      const calcularDistribucionTipo = (estatusFiltro?: string): Array<{ nombre: string; cantidad: number }> => {
        const conteo: Record<string, number> = {};

        inventariosBase.forEach((inv) => {
          const estatusInv = getEstatusEfectivo(inv);

          if (estatusFiltro && estatusInv !== estatusFiltro) {
            return;
          }

          const valor = (inv as Record<string, unknown>).tradicional_digital as string;
          if (valor) {
            conteo[valor] = (conteo[valor] || 0) + 1;
          }
        });

        return Object.entries(conteo)
          .map(([nombre, cantidad]) => ({ nombre, cantidad }))
          .sort((a, b) => b.cantidad - a.cantidad);
      };

      return {
          kpis: {
            total,
            disponibles,
            reservados,
            vendidos,
            bloqueados,
          },
          graficas: {
            porMueble: calcularDistribucionFormato(),
            porTipo: calcularDistribucionTipo(),
            porMunicipio: calcularDistribucion('municipio'),
            porPlaza: calcularDistribucion('plaza'),
            porNSE: calcularDistribucion('nivel_socioeconomico'),
          },
      };
      }, CACHE_TTL.DASHBOARD_STATS);

      res.json({ success: true, data });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Error al obtener estadisticas';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // Obtener estadisticas filtradas por estatus (para interactividad de KPIs)
  async getStatsByEstatus(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { estatus_filtro } = req.params;
      const {
        catorcena_id,
        fecha_inicio,
        fecha_fin,
      } = req.query;

      const estados = toMultiValue(req.query.estado);
      const ciudades = toMultiValue(req.query.ciudad);
      const formatos = toMultiValue(req.query.formato);
      const nses = toMultiValue(req.query.nse);
      const tipos = toMultiValue(req.query.tipo);
      const micromacro = (req.query.micromacro as string) || '';

      const cacheKey = `dashboard:stats-estatus:${JSON.stringify({ estatus_filtro, estados, ciudades, formatos, nses, tipos, micromacro, catorcena_id, fecha_inicio, fecha_fin })}`;

      const data = await cache.getOrSet(cacheKey, async () => {
      // Catalogo para formato efectivo (mismo criterio que getStats).
      const catalogoFormatos = await getCatalogoFormatos();
      const catalogoSet = new Set(catalogoFormatos);

      // Construir filtro base para inventarios
      const inventarioWhere: Record<string, unknown> = {};

      const estadoClause = multiClause(estados);
      if (estadoClause !== undefined) inventarioWhere.estado = estadoClause;

      const ciudadClause = multiClause(ciudades);
      if (ciudadClause !== undefined) inventarioWhere.plaza = ciudadClause;

      if (formatos.length > 0) Object.assign(inventarioWhere, formatoEfectivoWhere(formatos, catalogoFormatos));

      const nseClause = multiClause(nses);
      if (nseClause !== undefined) inventarioWhere.nivel_socioeconomico = nseClause;

      const tipoClause = multiClause(tipos);
      if (tipoClause !== undefined) inventarioWhere.tradicional_digital = tipoClause;

      if (micromacro === 'excluir') inventarioWhere.tipo_de_mueble = { not: { contains: 'MI MACRO' } };
      else if (micromacro === 'solo') inventarioWhere.tipo_de_mueble = { contains: 'MI MACRO' };

      const inventariosBase = await prisma.inventarios.findMany({
        where: inventarioWhere,
        select: {
          id: true,
          mueble: true,
          tipo_de_mueble: true,
          municipio: true,
          plaza: true,
          estado: true,
          nivel_socioeconomico: true,
          tradicional_digital: true,
          estatus: true,
        },
      });

      const inventarioIds = inventariosBase.map((i) => i.id);

      // Mapear espacio_inventario -> inventario
      const espacios = await prisma.espacio_inventario.findMany({
        where: { inventario_id: { in: inventarioIds } },
        select: { id: true, inventario_id: true },
      });
      const espacioIds = espacios.map((e) => e.id);
      const espacioToInventario = new Map(espacios.map((e) => [e.id, e.inventario_id]));

      // Filtro de fechas
      let fechaInicio: Date | null = null;
      let fechaFin: Date | null = null;

      if (catorcena_id) {
        const catorcena = await prisma.catorcenas.findUnique({
          where: { id: parseInt(catorcena_id as string) },
        });
        if (catorcena) {
          fechaInicio = catorcena.fecha_inicio;
          fechaFin = catorcena.fecha_fin;
        }
      } else if (fecha_inicio && fecha_fin) {
        fechaInicio = new Date(fecha_inicio as string);
        fechaFin = new Date(fecha_fin as string);
      }

      const reservasWhere: Record<string, unknown> = {
        deleted_at: null,
        inventario_id: { in: espacioIds },
      };

      // Solo calendarios contenidos completos en el periodo (no solape) —
      // mismo criterio que getStats.
      if (fechaInicio && fechaFin) {
        // Demo (PERIODOS_LIBRES): por traslape con el rango, no por contenido.
        const calendarios = await prisma.calendario.findMany({
          where: PERIODOS_LIBRES
            ? { deleted_at: null, fecha_inicio: { lte: fechaFin }, fecha_fin: { gte: fechaInicio } }
            : { deleted_at: null, fecha_inicio: { gte: fechaInicio }, fecha_fin: { lte: fechaFin } },
          select: { id: true },
        });
        const calendarioIds = calendarios.map((c) => c.id);
        reservasWhere.calendario_id = { in: calendarioIds };
      }

      const reservas = await prisma.reservas.findMany({
        where: reservasWhere,
        select: {
          inventario_id: true,
          estatus: true,
          solicitudCaras_id: true,
        },
      });

      const inventarioEstatus: Record<number, string> = {};
      const prioridadMap: Record<string, number> = {
        'Vendido': 5,
        'Vendido bonificado': 4,
        'Con Arte': 3,
        'Sin Arte': 3,
        'Reservado': 2,
        'Bonificado': 2,
        'Bloqueado': 1,
      };
      reservas.forEach((r) => {
        const invId = espacioToInventario.get(r.inventario_id);
        if (!invId) return;
        const current = inventarioEstatus[invId];
        const currentPrioridad = current ? (prioridadMap[current] || 0) : 0;
        const newPrioridad = prioridadMap[r.estatus] || 0;

        if (newPrioridad > currentPrioridad) {
          inventarioEstatus[invId] = r.estatus;
        }
      });

      // Filtrar inventarios por estatus seleccionado
      // Bloqueado del inventario manda sobre cualquier reserva
      const inventariosFiltrados = inventariosBase.filter((inv) => {
        const est = esInventarioBloqueado(inv.estatus)
          ? 'Bloqueado'
          : inventarioEstatus[inv.id] || 'Disponible';

        if (estatus_filtro === 'Reservado') {
          return est === 'Reservado' || est === 'Bonificado';
        } else if (estatus_filtro === 'Vendido') {
          return est === 'Vendido' || est === 'Vendido bonificado' || est === 'Con Arte' || est === 'Sin Arte';
        }
        return est === estatus_filtro;
      });

      // ---------- Monto vendido (solo con filtro 'Vendido') ----------
      // Monto de una pieza vendida = costo de su circuito (solicitudCaras.costo,
      // prorrateado por los días que el circuito solapa con el periodo — misma
      // fórmula que la inversión del listado de campañas y que el posteo)
      // repartido en partes iguales entre las caras vivas del circuito. Así la
      // suma por plaza/mueble/tipo cuadra con el total, y con el monto del
      // posteo cuando el circuito está vendido completo. Si una pieza tiene
      // varias reservas vendidas en el periodo (rango manual de varias
      // catorcenas), suma la parte de cada una.
      const conMonto = estatus_filtro === 'Vendido';
      const montoByInventario = new Map<number, number>();
      let montoVendidoTotal = 0;
      if (conMonto) {
        const filtradosIds = new Set(inventariosFiltrados.map((i) => i.id));
        const vendidas = reservas.filter((r) => {
          if (!ESTATUS_VENDIDO_SET.has(r.estatus)) return false;
          const invId = espacioToInventario.get(r.inventario_id);
          return invId !== undefined && filtradosIds.has(invId);
        });
        const scIds = Array.from(new Set(vendidas.map((r) => r.solicitudCaras_id)));
        if (scIds.length > 0) {
          const [scRows, carasRows] = await Promise.all([
            prisma.solicitudCaras.findMany({
              where: { id: { in: scIds } },
              select: { id: true, costo: true, inicio_periodo: true, fin_periodo: true },
            }),
            prisma.reservas.groupBy({
              by: ['solicitudCaras_id'],
              where: { solicitudCaras_id: { in: scIds }, deleted_at: null },
              _count: { _all: true },
            }),
          ]);
          const carasBySc = new Map(carasRows.map((r) => [r.solicitudCaras_id, r._count._all]));
          const DAY_MS = 86_400_000;
          // Equivalente a DATEDIFF(b, a) + 1 (fechas a medianoche UTC).
          const dias = (a: Date, b: Date) => Math.round((b.getTime() - a.getTime()) / DAY_MS) + 1;
          const montoPorCara = new Map<number, number>();
          for (const sc of scRows) {
            const costo = Number(sc.costo) || 0;
            let factor = 1;
            if (fechaInicio && fechaFin) {
              const ini = sc.inicio_periodo > fechaInicio ? sc.inicio_periodo : fechaInicio;
              const fin = sc.fin_periodo < fechaFin ? sc.fin_periodo : fechaFin;
              const totalDias = dias(sc.inicio_periodo, sc.fin_periodo);
              factor = totalDias > 0 ? Math.max(0, dias(ini, fin)) / totalDias : 0;
            }
            const caras = carasBySc.get(sc.id) || 0;
            montoPorCara.set(sc.id, caras > 0 ? (costo * factor) / caras : 0);
          }
          for (const r of vendidas) {
            const invId = espacioToInventario.get(r.inventario_id) as number;
            const m = montoPorCara.get(r.solicitudCaras_id) || 0;
            montoByInventario.set(invId, (montoByInventario.get(invId) || 0) + m);
            montoVendidoTotal += m;
          }
        }
      }
      const round2 = (n: number) => Math.round(n * 100) / 100;

      type Bucket = { nombre: string; cantidad: number; monto?: number };
      const toBuckets = (conteo: Record<string, { cantidad: number; monto: number }>): Bucket[] =>
        Object.entries(conteo)
          .map(([nombre, v]) => (conMonto
            ? { nombre, cantidad: v.cantidad, monto: round2(v.monto) }
            : { nombre, cantidad: v.cantidad }))
          .sort((a, b) => b.cantidad - a.cantidad);
      const acumular = (conteo: Record<string, { cantidad: number; monto: number }>, valor: string | null, invId: number) => {
        if (!valor) return;
        const b = conteo[valor] || (conteo[valor] = { cantidad: 0, monto: 0 });
        b.cantidad += 1;
        b.monto += montoByInventario.get(invId) || 0;
      };

      // Calcular distribuciones solo para el estatus filtrado
      const calcularDistribucion = (
        campo: keyof (typeof inventariosFiltrados)[0]
      ): Bucket[] => {
        const conteo: Record<string, { cantidad: number; monto: number }> = {};
        inventariosFiltrados.forEach((inv) => acumular(conteo, inv[campo] as string, inv.id));
        return toBuckets(conteo);
      };

      // "Por Mueble" por formato efectivo, igual que getStats.
      const porMuebleEfectivo = (): Bucket[] => {
        const conteo: Record<string, { cantidad: number; monto: number }> = {};
        inventariosFiltrados.forEach((inv) =>
          acumular(conteo, formatoEfectivo(inv.mueble, inv.tipo_de_mueble, catalogoSet), inv.id));
        return toBuckets(conteo);
      };

      return {
          total: inventariosFiltrados.length,
          estatus: estatus_filtro,
          // Solo con filtro 'Vendido': $ de lo vendido en el periodo mostrado.
          ...(conMonto ? { montoVendido: round2(montoVendidoTotal) } : {}),
          graficas: {
            porMueble: porMuebleEfectivo(),
            porTipo: calcularDistribucion('tradicional_digital'),
            porMunicipio: calcularDistribucion('municipio'),
            porPlaza: calcularDistribucion('plaza'),
            porNSE: calcularDistribucion('nivel_socioeconomico'),
          },
      };
      }, CACHE_TTL.DASHBOARD_STATS);

      res.json({ success: true, data });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Error al obtener estadisticas';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // Obtener opciones para los filtros (con cache de 30 minutos)
  async getFilterOptions(_req: AuthRequest, res: Response): Promise<void> {
    try {
      const data = await cache.getOrSet(
        CACHE_KEYS.FILTER_OPTIONS,
        async () => {
          const [estados, ciudades, formatos, nses, tipos, catorcenas] = await Promise.all([
            // Estados
            prisma.inventarios.findMany({
              select: { estado: true },
              distinct: ['estado'],
              where: { estado: { not: null } },
            }),
            // Ciudades/Plazas (con estado para cascada)
            prisma.inventarios.findMany({
              select: { plaza: true, estado: true },
              distinct: ['plaza', 'estado'],
              where: { plaza: { not: null } },
            }),
            // Formatos con plaza y estado (para cascada)
            prisma.inventarios.findMany({
              select: { mueble: true, plaza: true, estado: true },
              distinct: ['mueble', 'plaza', 'estado'],
              where: { mueble: { not: null } },
            }),
            // NSE con plaza y estado (para cascada)
            prisma.inventarios.findMany({
              select: { nivel_socioeconomico: true, plaza: true, estado: true },
              distinct: ['nivel_socioeconomico', 'plaza', 'estado'],
              where: { nivel_socioeconomico: { not: null } },
            }),
            // Tipos (tradicional_digital)
            prisma.inventarios.findMany({
              select: { tradicional_digital: true },
              distinct: ['tradicional_digital'],
              where: { tradicional_digital: { not: null } },
            }),
            // Catorcenas (ultimos 2 anos)
            prisma.catorcenas.findMany({
              where: {
                a_o: { gte: new Date().getFullYear() - 1 },
              },
              orderBy: [{ a_o: 'desc' }, { numero_catorcena: 'desc' }],
            }),
          ]);

          // Buscar catorcena actual por separado. Dos ajustes vs comparar con
          // `new Date()` directo:
          //  1. Se compara contra una FECHA a medianoche UTC (igual que se
          //     guardan fecha_inicio/fecha_fin), no contra el timestamp.
          //  2. Las fechas de la tabla estan corridas +1 dia respecto a la
          //     operacion real (la catorcena inicia en lunes pero la tabla
          //     guarda el martes), asi que la vigente es la que contiene
          //     MANANA en terminos de la tabla.
          const ahora = new Date();
          const ref = new Date(Date.UTC(ahora.getFullYear(), ahora.getMonth(), ahora.getDate() + 1));
          const catorcenaActual = await prisma.catorcenas.findFirst({
            where: {
              fecha_inicio: { lte: ref },
              fecha_fin: { gte: ref },
            },
          });

          return {
            estados: estados.map((e) => e.estado).filter(Boolean).sort(),
            ciudades: ciudades.filter(c => c.plaza).map(c => ({ ciudad: c.plaza!, estado: c.estado || '' })).sort((a, b) => a.ciudad.localeCompare(b.ciudad)),
            formatos: formatos.filter(f => f.mueble).map(f => ({ formato: f.mueble!, estado: f.estado || '', ciudad: f.plaza || '' })),
            nses: nses.filter(n => n.nivel_socioeconomico).map(n => ({ nse: n.nivel_socioeconomico!, estado: n.estado || '', ciudad: n.plaza || '' })),
            tipos: tipos.map((t) => t.tradicional_digital).filter((v): v is string => Boolean(v)).sort(),
            catorcenaActual: catorcenaActual ? {
              id: catorcenaActual.id,
              label: `Cat ${catorcenaActual.numero_catorcena} - ${catorcenaActual.a_o} (Actual)`,
              numero: catorcenaActual.numero_catorcena,
              ano: catorcenaActual.a_o,
              fecha_inicio: catorcenaActual.fecha_inicio,
              fecha_fin: catorcenaActual.fecha_fin,
            } : null,
            catorcenas: catorcenas.map((c) => ({
              id: c.id,
              label: `Cat ${c.numero_catorcena} - ${c.a_o}`,
              numero: c.numero_catorcena,
              ano: c.a_o,
              fecha_inicio: c.fecha_inicio,
              fecha_fin: c.fecha_fin,
            })),
          };
        },
        CACHE_TTL.FILTER_OPTIONS
      );

      res.json({
        success: true,
        data,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Error al obtener opciones';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // Widget: Actividad reciente (cached 5min)
  async getRecentActivity(_req: AuthRequest, res: Response): Promise<void> {
    try {
      const data = await cache.getOrSet('dashboard:recent-activity', async () => {
        const [ultimasSolicitudes, ultimasReservas, ultimasCampanas] =
          await Promise.all([
            prisma.solicitud.findMany({
              take: 5,
              orderBy: { fecha: 'desc' },
              where: { deleted_at: null },
              select: {
                id: true,
                descripcion: true,
                status: true,
                fecha: true,
                razon_social: true,
              },
            }),
            prisma.reservas.findMany({
              take: 5,
              orderBy: { fecha_reserva: 'desc' },
              where: { deleted_at: null },
              select: {
                id: true,
                estatus: true,
                fecha_reserva: true,
                inventario_id: true,
              },
            }),
            prisma.campania.findMany({
              take: 5,
              orderBy: { fecha_inicio: 'desc' },
              select: {
                id: true,
                nombre: true,
                status: true,
                fecha_inicio: true,
                fecha_fin: true,
              },
            }),
          ]);

        return {
          solicitudes: ultimasSolicitudes,
          reservas: ultimasReservas,
          campanas: ultimasCampanas,
        };
      }, CACHE_TTL.DASHBOARD_STATS);

      res.json({ success: true, data });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Error al obtener actividad';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // Widget: Proximas catorcenas (con cache de 1 hora)
  async getUpcomingCatorcenas(_req: AuthRequest, res: Response): Promise<void> {
    try {
      const data = await cache.getOrSet(
        CACHE_KEYS.CATORCENAS,
        async () => {
          const hoy = new Date();
          const catorcenas = await prisma.catorcenas.findMany({
            where: {
              fecha_inicio: { gte: hoy },
            },
            orderBy: { fecha_inicio: 'asc' },
            take: 6,
          });

          return catorcenas.map((c) => ({
            id: c.id,
            numero: c.numero_catorcena,
            ano: c.a_o,
            fecha_inicio: c.fecha_inicio,
            fecha_fin: c.fecha_fin,
          }));
        },
        CACHE_TTL.CATORCENAS
      );

      res.json({
        success: true,
        data,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Error al obtener catorcenas';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // Widget: Top clientes por reservas (cached 10min)
  async getTopClientes(_req: AuthRequest, res: Response): Promise<void> {
    try {
      const data = await cache.getOrSet('dashboard:top-clientes', async () => {
        const topClientes = await prisma.$queryRaw<
          Array<{ cliente_id: number; total: bigint }>
        >`
          SELECT cliente_id, COUNT(*) as total
          FROM reservas
          WHERE deleted_at IS NULL
          GROUP BY cliente_id
          ORDER BY total DESC
          LIMIT 5
        `;

        const clienteIds = topClientes.map((c) => c.cliente_id);
        const clientes = await prisma.cliente.findMany({
          where: { id: { in: clienteIds } },
          select: { id: true, T0_U_Cliente: true, T0_U_RazonSocial: true },
        });

        const clienteMap = new Map(clientes.map((c) => [c.id, c]));

        return topClientes.map((tc) => {
          const cliente = clienteMap.get(tc.cliente_id);
          return {
            id: tc.cliente_id,
            nombre: cliente?.T0_U_Cliente || cliente?.T0_U_RazonSocial || 'Sin nombre',
            totalReservas: Number(tc.total),
          };
        });
      }, CACHE_TTL.DASHBOARD_STATS);

      res.json({ success: true, data });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Error al obtener top clientes';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // Widget: estado de POST a SAP (cached 10min). Cuenta a nivel CIRCUITO
  // (fila de solicitudCaras). Toda la lógica (regla de "posted", prorrateo
  // por periodo y por caras bajo filtros de inventario) vive en
  // services/posteo-stats.service.ts, compartida con /campanas/stats.
  // Universo: campañas con status != 'inactiva'. Respeta el periodo del
  // dashboard (catorcena_id o fecha_inicio/fecha_fin) y los filtros de
  // inventario (estado/plaza/formato/nse/tipo).
  async getPosteoStats(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { catorcena_id, fecha_inicio, fecha_fin } = req.query;
      const estados = toMultiValue(req.query.estado);
      const ciudades = toMultiValue(req.query.ciudad);
      const formatos = toMultiValue(req.query.formato);
      const nses = toMultiValue(req.query.nse);
      const tipos = toMultiValue(req.query.tipo);
      // Los filtros van dentro de la cacheKey: sin esto el TTL de 10 min
      // devolvería el mismo resultado para todas las plazas.
      const cacheKey = `dashboard:posteo:${JSON.stringify({ catorcena_id, fecha_inicio, fecha_fin, estados, ciudades, formatos, nses, tipos })}`;

      const data = await cache.getOrSet(cacheKey, async () => {
        // Resolver rango de fechas (igual que el resto de endpoints).
        let fi: Date | null = null;
        let ff: Date | null = null;
        if (catorcena_id) {
          const cat = await prisma.catorcenas.findUnique({ where: { id: parseInt(catorcena_id as string) } });
          if (cat) { fi = cat.fecha_inicio; ff = cat.fecha_fin; }
        } else if (fecha_inicio && fecha_fin) {
          fi = new Date(fecha_inicio as string);
          ff = new Date(fecha_fin as string);
        }

        return computePosteoStats({
          fi, ff,
          inventarioFiltro: { estados, ciudades, formatos, nses, tipos },
        });
      }, CACHE_TTL.DASHBOARD_STATS);

      res.json({ success: true, data });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Error al obtener el avance de facturado';
      res.status(500).json({ success: false, error: message });
    }
  }

  // Obtener inventario detallado con info de campañas/propuestas.
  // Wrapper HTTP: parsea params, cachea y delega en computeInventoryDetailSql.
  // La implementacion legacy se conserva en computeInventoryDetailLegacy para
  // que scripts/validate_inventory_detail_v2.ts pueda hacer deep-diff SQL vs JS.
  async getInventoryDetail(req: AuthRequest, res: Response): Promise<void> {
    try {
      const params = parseInventoryDetailParams(req);
      const cacheKey = CACHE_KEYS.INVENTORY_DETAIL(JSON.stringify(params));
      const data = await cache.getOrSet(
        cacheKey,
        () => this.computeInventoryDetailSql(params),
        CACHE_TTL.INVENTORY_DETAIL,
      );
      res.json({ success: true, data });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Error al obtener inventario detallado';
      res.status(500).json({
        success: false,
        error: message,
      });
    }
  }

  // Implementacion nueva: mueve el filtrado por estatus_efectivo y la
  // paginacion a MariaDB/MySQL (window function ROW_NUMBER), enriquece solo
  // los ~50 items de la pagina, y computa byPlaza/allCoords/total en Node
  // desde un scan lean (5 columnas) del set filtrado — para preservar la
  // logica de "primer lat/lng no cero por plaza" byte-a-byte con el legacy.
  /**
   * Ids de las piezas que entran con los filtros del dashboard (plaza, formato,
   * tipo, periodo y estatus efectivo): el mismo conjunto que lista Inventario
   * Detallado. Lo usa la audiencia del inventario para responder a los filtros.
   */
  async inventarioIdsFiltrados(params: InventoryDetailParams): Promise<number[]> {
    const q = await this.construirFiltroInventario(params);
    const rows = await prisma.$queryRawUnsafe<{ id: number }[]>(
      `SELECT DISTINCT t.id FROM (${q.filteredSubquery}) t WHERE 1=1 ${q.effEstatusFilterClause}`,
      ...q.colFilterVals,
      ...q.effEstatusFilterVals,
    );
    return rows.map(r => Number(r.id));
  }

  // Subquery del set filtrado (una fila por pieza, o por pieza+cliente en
  // 'Reservado') con su estatus efectivo. Compartida por el detalle y la audiencia.
  private async construirFiltroInventario(params: InventoryDetailParams) {
    const calendarioClause = await resolveCalendarioClauseSql(params);

    // Filtros de columna con placeholders parametrizados (no interpolamos strings de query).
    const colFilterParts: string[] = [];
    const colFilterVals: string[] = [];
    const addIn = (col: string, values: string[]) => {
      if (values.length === 0) return;
      const placeholders = values.map(() => '?').join(',');
      colFilterParts.push(values.length === 1 ? `${col} = ?` : `${col} IN (${placeholders})`);
      colFilterVals.push(...values);
    };
    addIn('i.estado', params.estados);
    addIn('i.plaza', params.ciudades);
    // Formato por formato EFECTIVO: tipo_de_mueble gana cuando es un formato
    // del catalogo (PARABUS/BOLERO cuenta como BOLERO) — ver getCatalogoFormatos.
    if (params.formatos.length > 0) {
      const catalogo = await getCatalogoFormatos();
      if (catalogo.length > 0) {
        const catPh = catalogo.map(() => '?').join(',');
        const selPh = params.formatos.map(() => '?').join(',');
        colFilterParts.push(
          `(CASE WHEN i.tipo_de_mueble IN (${catPh}) THEN i.tipo_de_mueble ELSE i.mueble END) IN (${selPh})`
        );
        colFilterVals.push(...catalogo, ...params.formatos);
      } else {
        addIn('i.mueble', params.formatos);
      }
    }
    addIn('i.nivel_socioeconomico', params.nses);
    addIn('i.tradicional_digital', params.tipos);
    if (params.inventarioId) {
      colFilterParts.push('i.id = ?');
      colFilterVals.push(String(params.inventarioId));
    }
    // Circuito Mi Macro Periférico: se distingue por tipo_de_mueble (comparte mueble con la calle).
    if (params.micromacro === 'excluir') {
      colFilterParts.push('i.tipo_de_mueble NOT LIKE ?');
      colFilterVals.push('%MI MACRO%');
    } else if (params.micromacro === 'solo') {
      colFilterParts.push('i.tipo_de_mueble LIKE ?');
      colFilterVals.push('%MI MACRO%');
    }
    const columnFiltersClause = colFilterParts.length > 0 ? 'AND ' + colFilterParts.join(' AND ') : '';

    const estatusTargets = expandEstatusFilter(params.estatusFiltro);
    const estatusFilterClause = estatusTargets
      ? `AND t.estatus_efectivo IN (${estatusTargets.map(() => '?').join(',')})`
      : '';
    const estatusFilterVals = estatusTargets ?? [];

    // MULTIRESERVAS: en el filtro 'Reservado' el detalle muestra UNA FILA POR
    // (pieza, cliente) — una pieza reservada por 2 clientes = 2 filas (el KPI de
    // getStats sigue contando piezas DISTINTAS). En los demás filtros, una fila
    // por pieza (reserva ganadora vía ROW_NUMBER).
    const perPairMode = params.estatusFiltro === 'Reservado';

    // Subquery derivada compartida por items y scan. Calcula estatus_efectivo
    // y la reserva ganadora (top_*) via ROW_NUMBER partitioned by inventario_id.
    // Tie-break por rsv.id ASC para determinismo.
    const perPieceSubquery = `
      SELECT
        i.id, i.codigo_unico, i.plaza, i.mueble, i.tipo_de_mueble,
        i.tradicional_digital, i.municipio, i.estado, i.latitud, i.longitud,
        CASE
          WHEN i.estatus IN (${ESTATUS_INVENTARIO_BLOQUEO_SQL}) THEN 'Bloqueado'
          WHEN r.top_estatus IS NULL   THEN 'Disponible'
          ELSE r.top_estatus
        END AS estatus_efectivo,
        r.top_solicitudCaras_id, r.top_cliente_id, r.top_APS
      FROM inventarios i
      LEFT JOIN (
        SELECT inventario_id, estatus AS top_estatus,
               cliente_id AS top_cliente_id, APS AS top_APS,
               solicitudCaras_id AS top_solicitudCaras_id
        FROM (
          SELECT ei.inventario_id, rsv.estatus,
                 rsv.cliente_id, rsv.APS, rsv.solicitudCaras_id,
                 ROW_NUMBER() OVER (
                   PARTITION BY ei.inventario_id
                   ORDER BY
                     CASE rsv.estatus
                       WHEN 'Vendido' THEN 5
                       WHEN 'Vendido bonificado' THEN 4
                       WHEN 'Con Arte' THEN 3
                       WHEN 'Sin Arte' THEN 3
                       WHEN 'Reservado' THEN 2
                       WHEN 'Bonificado' THEN 2
                       WHEN 'Bloqueado' THEN 1
                       ELSE 0
                     END DESC,
                     rsv.id ASC
                 ) AS rn
          FROM reservas rsv
          INNER JOIN espacio_inventario ei ON ei.id = rsv.inventario_id
          WHERE rsv.deleted_at IS NULL
            -- Whitelist de estatus que participan del ranking de estatus_efectivo.
            -- Incluye 'Bonificado' y 'Sin Arte' (antes se omitían y una pieza con
            -- solo esos colapsaba a Disponible por error).
            AND rsv.estatus IN ('Vendido', 'Vendido bonificado', 'Con Arte', 'Sin Arte', 'Reservado', 'Bonificado', 'Bloqueado')
            ${calendarioClause}
        ) ranked
        WHERE rn = 1
      ) r ON r.inventario_id = i.id
      WHERE 1=1
        ${columnFiltersClause}
    `;

    // Subquery ALTERNATIVA (perPairMode): una fila por (pieza, cliente) sobre las
    // reservas tentativas. Representante por par: MIN(solicitudCaras_id) para el
    // enriquecimiento, MAX(APS), y estatus = Reservado si hay renta, si no Bonificado.
    const pairSubquery = `
      SELECT
        i.id, i.codigo_unico, i.plaza, i.mueble, i.tipo_de_mueble,
        i.tradicional_digital, i.municipio, i.estado, i.latitud, i.longitud,
        pc.pair_estatus AS estatus_efectivo,
        pc.top_solicitudCaras_id, pc.top_cliente_id, pc.top_APS
      FROM inventarios i
      INNER JOIN (
        SELECT ei.inventario_id, rsv.cliente_id AS top_cliente_id,
               MIN(rsv.solicitudCaras_id) AS top_solicitudCaras_id,
               MAX(rsv.APS) AS top_APS,
               CASE WHEN SUM(CASE WHEN rsv.estatus = 'Reservado' THEN 1 ELSE 0 END) > 0
                    THEN 'Reservado' ELSE 'Bonificado' END AS pair_estatus
        FROM reservas rsv
        INNER JOIN espacio_inventario ei ON ei.id = rsv.inventario_id
        WHERE rsv.deleted_at IS NULL
          AND rsv.estatus IN ('Reservado', 'Bonificado')
          ${calendarioClause}
        GROUP BY ei.inventario_id, rsv.cliente_id
      ) pc ON pc.inventario_id = i.id
      WHERE i.estatus NOT IN (${ESTATUS_INVENTARIO_BLOQUEO_SQL})
        ${columnFiltersClause}
    `;

    const filteredSubquery = perPairMode ? pairSubquery : perPieceSubquery;

    // En perPairMode el pairSubquery ya restringe a Reservado/Bonificado, así que
    // el filtro de estatus del outer sobra — y además evita el choque de collation
    // entre el CASE pair_estatus (COERCIBLE) y los parámetros del IN.
    const effEstatusFilterClause = perPairMode ? '' : estatusFilterClause;
    const effEstatusFilterVals = perPairMode ? [] : estatusFilterVals;

    return { calendarioClause, perPairMode, filteredSubquery, colFilterVals, effEstatusFilterClause, effEstatusFilterVals };
  }

  async computeInventoryDetailSql(params: InventoryDetailParams): Promise<InventoryDetailResult> {
    const { calendarioClause, perPairMode, filteredSubquery, colFilterVals, effEstatusFilterClause, effEstatusFilterVals } =
      await this.construirFiltroInventario(params);

    // Q_items: filas de la página con todos los campos de display. En perPairMode
    // hay varias filas por pieza (una por cliente) → desempate por top_cliente_id.
    const itemsSql = `
      SELECT * FROM (${filteredSubquery}) t
      WHERE 1=1 ${effEstatusFilterClause}
      ORDER BY t.id, t.top_cliente_id
      LIMIT ? OFFSET ?
    `;
    // Q_scan: id/plaza/lat/lng/estatus del set completo filtrado (5 cols)
    // Ordenado por id para reproducir la logica "primer lat/lng no cero" del legacy.
    const scanSql = `
      SELECT t.id, t.plaza, t.latitud, t.longitud, t.estatus_efectivo
      FROM (${filteredSubquery}) t
      WHERE 1=1 ${effEstatusFilterClause}
      ORDER BY t.id
    `;

    type ItemRow = {
      id: number;
      codigo_unico: string | null;
      plaza: string | null;
      mueble: string | null;
      tipo_de_mueble: string | null;
      tradicional_digital: string | null;
      municipio: string | null;
      estado: string | null;
      latitud: number | null;
      longitud: number | null;
      estatus_efectivo: string;
      top_solicitudCaras_id: number | null;
      top_cliente_id: number | null;
      top_APS: number | null;
    };
    type ScanRow = {
      id: number;
      plaza: string | null;
      latitud: number | null;
      longitud: number | null;
      estatus_efectivo: string;
    };

    const [itemRows, scanRows] = await Promise.all([
      prisma.$queryRawUnsafe<ItemRow[]>(
        itemsSql,
        ...colFilterVals,
        ...effEstatusFilterVals,
        params.limitNum,
        params.skip,
      ),
      prisma.$queryRawUnsafe<ScanRow[]>(
        scanSql,
        ...colFilterVals,
        ...effEstatusFilterVals,
      ),
    ]);

    // Enriquecimiento SOLO para los items paginados (~50). Aca esta la gran
    // reduccion de trabajo: la cadena solicitudCaras→...→cliente antes procesaba
    // TODAS las reservas del set filtrado; ahora procesa 50.
    const enrichmentSources: EnrichmentSource[] = itemRows.map(r => ({
      top_solicitudCaras_id: r.top_solicitudCaras_id,
      top_cliente_id: r.top_cliente_id,
    }));
    const { solicitudInfoMap, clienteNombreMap } = await buildEnrichmentContext(enrichmentSources);

    // MULTIRESERVAS: una pieza puede tener varias reservas de varios clientes.
    // Concatenamos TODOS los clientes distintos por pieza (en el período) para que
    // la tabla y el CSV muestren "APPLE, AEROMEXICO" y no solo la reserva ganadora.
    // reservas.cliente_id resuelve por cliente.id (fallback por CUIC), con
    // subqueries escalares LIMIT 1: el LEFT JOIN por CUIC multiplicaba filas y,
    // con reservas cliente_id=0 + ~100 clientes basura con CUIC=0, concatenaba
    // decenas de nombres ajenos ("Cliente", "Dulces", ...) en una sola celda.
    const pieceIds = itemRows.map(r => r.id);
    const clientesPorPieza = new Map<number, string>();
    // En perPairMode cada fila ya es (pieza, cliente) → no se concatena.
    if (!perPairMode && pieceIds.length > 0) {
      const ph = pieceIds.map(() => '?').join(',');
      const clienteRows = await prisma.$queryRawUnsafe<{ inv_id: number; clientes: string | null }[]>(
        `SELECT inv_id,
                GROUP_CONCAT(DISTINCT nombre ORDER BY nombre SEPARATOR ', ') AS clientes
         FROM (
           SELECT ei.inventario_id AS inv_id,
                  COALESCE(
                    (SELECT c1.T0_U_Cliente FROM cliente c1 WHERE c1.id = rsv.cliente_id LIMIT 1),
                    (SELECT c2.T0_U_Cliente FROM cliente c2 WHERE c2.CUIC = rsv.cliente_id LIMIT 1)
                  ) AS nombre
           FROM reservas rsv
           INNER JOIN espacio_inventario ei ON ei.id = rsv.inventario_id
           WHERE rsv.deleted_at IS NULL
             AND rsv.cliente_id > 0
             AND rsv.estatus IN ('Vendido','Vendido bonificado','Con Arte','Sin Arte','Reservado','Bonificado','Bloqueado')
             AND ei.inventario_id IN (${ph})
             ${calendarioClause}
         ) t
         WHERE nombre IS NOT NULL
         GROUP BY inv_id`,
        ...pieceIds,
      );
      for (const cr of clienteRows) {
        if (cr.clientes) clientesPorPieza.set(Number(cr.inv_id), cr.clientes);
      }
    }

    // Resolucion per-item: APS y cliente_nombre son atributos de la RESERVA
    // ganadora (vienen crudos en r.top_APS y r.top_cliente_id). El resto
    // (marca, cuic, cliente, propuesta_id, nombre_campania, campana_id) es
    // compartido por solicitudCaras_id y sale del solicitudInfoMap.
    const items: InventoryDetailItem[] = itemRows.map(r => {
      const solInfo = r.top_solicitudCaras_id != null ? solicitudInfoMap.get(r.top_solicitudCaras_id) : undefined;
      // En perPairMode la fila ya trae su cliente (top_cliente_id/solInfo); en
      // per-pieza, se usa el concat de todos los clientes de la pieza.
      const clientesMulti = perPairMode ? null : (clientesPorPieza.get(r.id) || null);
      const clienteNombre = clientesMulti || (r.top_cliente_id ? clienteNombreMap.get(r.top_cliente_id) || null : null) || solInfo?.cliente_nombre_fallback || null;
      return {
        id: r.id,
        codigo_unico: r.codigo_unico,
        plaza: r.plaza,
        mueble: r.mueble,
        tipo_de_mueble: r.tipo_de_mueble,
        tradicional_digital: r.tradicional_digital,
        municipio: r.municipio,
        estado: r.estado,
        latitud: r.latitud,
        longitud: r.longitud,
        // Vendidos desglosados por tipo de venta (Renta/Bonificado/Cortesía/
        // Intercambio) via prefijo del articulo. El resto queda tal cual.
        estatus: ESTATUS_VENDIDO_SET.has(r.estatus_efectivo)
          ? tipoVentaVendido(r.estatus_efectivo, solInfo?.articulo)
          : r.estatus_efectivo,
        cliente_nombre: clienteNombre,
        cuic: solInfo?.cuic || null,
        marca: solInfo?.marca || null,
        cliente: clientesMulti || solInfo?.cliente || null,
        agencia: solInfo?.agencia || null,
        propuesta_id: solInfo?.propuesta_id || null,
        nombre_campania: solInfo?.nombre_campania || null,
        APS: r.top_APS,
        campana_id: solInfo?.campana_id ?? null,
      };
    });

    // total, byPlaza y allCoords derivan del scan lean. La reduce replica el
    // comportamiento exacto del legacy (primer lat/lng NO cero por plaza).
    const total = scanRows.length;
    const totalPages = Math.ceil(total / params.limitNum);

    const byPlazaAcc = scanRows.reduce((acc, inv) => {
      const plaza = inv.plaza || 'Sin plaza';
      if (!acc[plaza]) {
        acc[plaza] = { count: 0, lat: inv.latitud, lng: inv.longitud };
      }
      acc[plaza].count++;
      if (!acc[plaza].lat && inv.latitud) {
        acc[plaza].lat = inv.latitud;
        acc[plaza].lng = inv.longitud;
      }
      return acc;
    }, {} as Record<string, { count: number; lat: number | null; lng: number | null }>);
    const byPlaza = Object.entries(byPlazaAcc)
      .map(([plaza, data]) => ({ plaza, count: data.count, lat: data.lat, lng: data.lng }))
      .sort((a, b) => b.count - a.count);

    const allCoords = params.wantCoords
      ? scanRows
          .filter(inv => inv.latitud && inv.longitud)
          .map(inv => ({
            id: inv.id,
            lat: inv.latitud as number,
            lng: inv.longitud as number,
            plaza: inv.plaza,
            estatus: inv.estatus_efectivo,
          }))
      : [];

    return {
      items,
      pagination: { page: params.pageNum, limit: params.limitNum, total, totalPages },
      byPlaza,
      allCoords,
    };
  }

  // Implementacion legacy: findMany completo de inventarios + priority en JS
  // + slice() en memoria. Se conserva SOLO para validacion side-by-side —
  // no la llama la ruta HTTP. Cuando el deep-diff pase en DEV y MySQL 8, se
  // borra en un commit de cleanup.
  async computeInventoryDetailLegacy(params: InventoryDetailParams): Promise<InventoryDetailResult> {
    const {
      estados, ciudades, formatos, nses, tipos,
      catorcena_id, fecha_inicio, fecha_fin,
      estatusFiltro, pageNum, limitNum, skip, wantCoords,
    } = params;

    const inventarioWhere: Record<string, unknown> = {};

    const estadoClause = multiClause(estados);
    if (estadoClause !== undefined) inventarioWhere.estado = estadoClause;

    const ciudadClause = multiClause(ciudades);
    if (ciudadClause !== undefined) inventarioWhere.plaza = ciudadClause;

    const formatoClause = multiClause(formatos);
    if (formatoClause !== undefined) inventarioWhere.mueble = formatoClause;

    const nseClause = multiClause(nses);
    if (nseClause !== undefined) inventarioWhere.nivel_socioeconomico = nseClause;

    const tipoClause = multiClause(tipos);
    if (tipoClause !== undefined) inventarioWhere.tradicional_digital = tipoClause;

    const inventarios = await prisma.inventarios.findMany({
      where: inventarioWhere,
      select: {
        id: true, codigo_unico: true, plaza: true, mueble: true,
        tipo_de_mueble: true, tradicional_digital: true, municipio: true,
        estado: true, nivel_socioeconomico: true, latitud: true, longitud: true, estatus: true,
      },
    });
    const inventarioIds = inventarios.map(i => i.id);

    let fechaInicio: Date | null = null;
    let fechaFin: Date | null = null;
    if (catorcena_id) {
      const catorcena = await prisma.catorcenas.findUnique({ where: { id: parseInt(catorcena_id) } });
      if (catorcena) { fechaInicio = catorcena.fecha_inicio; fechaFin = catorcena.fecha_fin; }
    } else if (fecha_inicio && fecha_fin) {
      fechaInicio = new Date(fecha_inicio); fechaFin = new Date(fecha_fin);
    }

    let calendarioClause = '';
    // Solo calendarios contenidos completos en el periodo (no solape) —
    // mismo criterio que resolveCalendarioClauseSql.
    if (fechaInicio && fechaFin) {
      const [calendarios, catorcenasMatch] = await Promise.all([
        prisma.calendario.findMany({
          where: { deleted_at: null, fecha_inicio: { gte: fechaInicio }, fecha_fin: { lte: fechaFin } },
          select: { id: true },
        }),
        prisma.catorcenas.findMany({
          where: { fecha_inicio: { gte: fechaInicio }, fecha_fin: { lte: fechaFin } },
          select: { id: true },
        }),
      ]);
      const allIds = [...calendarios.map(c => c.id), ...catorcenasMatch.map(c => c.id)];
      calendarioClause = allIds.length > 0
        ? `AND rsv.calendario_id IN (${allIds.join(',')})`
        : 'AND rsv.calendario_id IN (-1)';
    }

    type ReservaRaw = { inventario_id: number; estatus: string; cliente_id: number; APS: number | null; solicitudCaras_id: number };
    const inventarioIdsSet = new Set(inventarioIds);
    // ORDER BY rsv.id ASC: hace determinista el tie-break del legacy. Sin esto,
    // MariaDB devuelve reservas en el orden que decida el planner (por join
    // order), y como el reduce usa mayor-que estricto, el "first-seen" depende
    // del orden de la DB. Con el ORDER BY, "first-seen por inventario" = reserva
    // con menor rsv.id — mismo criterio que ROW_NUMBER en computeInventoryDetailSql.
    const allReservas: ReservaRaw[] = await prisma.$queryRawUnsafe(`
      SELECT ei.inventario_id as inventario_id, rsv.estatus, rsv.cliente_id, rsv.APS, rsv.solicitudCaras_id
      FROM reservas rsv
      INNER JOIN espacio_inventario ei ON ei.id = rsv.inventario_id
      WHERE rsv.deleted_at IS NULL
      ${calendarioClause}
      ORDER BY rsv.id ASC
    `);
    const reservas = allReservas.filter(r => inventarioIdsSet.has(Number(r.inventario_id)));

    const solicitudCarasIds = [...new Set(reservas.map(r => r.solicitudCaras_id))];
    const clienteIdsForFallback = [...new Set(reservas.map(r => r.cliente_id).filter(id => id && id > 0))];
    const clientesFallbackPromise = clienteIdsForFallback.length > 0
      ? prisma.cliente.findMany({
          where: { CUIC: { in: clienteIdsForFallback } },
          select: { CUIC: true, T0_U_Cliente: true, T0_U_RazonSocial: true },
        })
      : Promise.resolve([]);

    const solicitudCarasList = solicitudCarasIds.length > 0 ? await prisma.solicitudCaras.findMany({
      where: { id: { in: solicitudCarasIds } },
      select: { id: true, idquote: true },
    }) : [];
    const idquoteValues = solicitudCarasList.map(sc => parseInt(sc.idquote || '')).filter(v => !isNaN(v));

    const [cotizaciones, propuestas] = await Promise.all([
      idquoteValues.length > 0 ? prisma.cotizacion.findMany({
        where: { id_propuesta: { in: idquoteValues } },
        select: { id: true, id_propuesta: true, nombre_campania: true },
      }) : [],
      idquoteValues.length > 0 ? prisma.propuesta.findMany({
        where: { id: { in: idquoteValues } },
        select: { id: true, solicitud_id: true },
      }) : [],
    ]);
    const cotizacionIds = cotizaciones.map(c => c.id);
    const solicitudIds = [...new Set(propuestas.map(p => p.solicitud_id))];

    const [campanas, solicitudes] = await Promise.all([
      cotizacionIds.length > 0 ? prisma.campania.findMany({
        where: { cotizacion_id: { in: cotizacionIds } },
        select: { id: true, cotizacion_id: true },
      }) : [],
      solicitudIds.length > 0 ? prisma.solicitud.findMany({
        where: { id: { in: solicitudIds } },
        select: { id: true, razon_social: true, cuic: true, agencia: true },
      }) : [],
    ]);

    const idquoteToCotizacion = new Map(cotizaciones.map(c => [c.id_propuesta, c.id]));
    const idquoteToNombreCampania = new Map(cotizaciones.map(c => [c.id_propuesta, c.nombre_campania || '']));
    const cotizacionToCampana = new Map(campanas.map(c => [c.cotizacion_id!, c]));

    const cuicValues = [...new Set(solicitudes.map(s => parseInt(s.cuic || '')).filter((id): id is number => !isNaN(id) && id > 0))];
    const cuicClientes = cuicValues.length > 0 ? await prisma.cliente.findMany({
      where: { CUIC: { in: cuicValues } },
      select: { CUIC: true, T2_U_Marca: true, T0_U_Cliente: true, T0_U_RazonSocial: true, T0_U_Agencia: true },
    }) : [];
    const cuicToInfo = new Map(cuicClientes.map(c => [c.CUIC!, {
      nombre: c.T2_U_Marca || c.T0_U_Cliente || c.T0_U_RazonSocial || '',
      marca: c.T2_U_Marca || '',
      cliente: c.T0_U_Cliente || '',
      agencia: c.T0_U_Agencia || '',
    }]));
    const solicitudInfoMap = new Map(solicitudes.map(s => {
      const cuicNum = parseInt(s.cuic || '');
      const cuicInfo = !isNaN(cuicNum) ? cuicToInfo.get(cuicNum) || null : null;
      return [s.id, {
        cliente_nombre: cuicInfo?.nombre || s.razon_social || null,
        cuic: !isNaN(cuicNum) ? cuicNum : null,
        marca: cuicInfo?.marca || null,
        cliente: cuicInfo?.cliente || null,
        agencia: s.agencia || cuicInfo?.agencia || null,
      }] as [number, { cliente_nombre: string | null; cuic: number | null; marca: string | null; cliente: string | null; agencia: string | null }];
    }));
    const propuestaToSolicitudInfo = new Map(propuestas.map(p => [p.id, solicitudInfoMap.get(p.solicitud_id) || null]));

    const solicitudToCampana = new Map(
      solicitudCarasList.map(sc => {
        const idquote = parseInt(sc.idquote || '');
        const cotizId = idquoteToCotizacion.get(idquote);
        const campana = cotizId !== undefined ? cotizacionToCampana.get(cotizId) : undefined;
        const solInfo = !isNaN(idquote) ? propuestaToSolicitudInfo.get(idquote) : null;
        const nombreCampania = !isNaN(idquote) ? idquoteToNombreCampania.get(idquote) || null : null;
        return [sc.id, {
          campana_id: campana?.id ?? null,
          propuesta_id: !isNaN(idquote) ? idquote : null,
          nombre_campania: nombreCampania,
          cliente_nombre: solInfo?.cliente_nombre || null,
          cuic: solInfo?.cuic || null,
          marca: solInfo?.marca || null,
          cliente: solInfo?.cliente || null,
          agencia: solInfo?.agencia || null,
        }] as [number, { campana_id: number | null; propuesta_id: number | null; nombre_campania: string | null; cliente_nombre: string | null; cuic: number | null; marca: string | null; cliente: string | null; agencia: string | null }];
      })
    );

    const clienteNombreMap = new Map<number, string>();
    const clientesFallback = await clientesFallbackPromise;
    for (const cl of clientesFallback) {
      if (cl.CUIC) clienteNombreMap.set(cl.CUIC, cl.T0_U_RazonSocial || cl.T0_U_Cliente || '');
    }

    const inventarioInfo: Record<number, {
      estatus: string; cliente_nombre: string | null; cuic: number | null;
      marca: string | null; cliente: string | null; agencia: string | null;
      propuesta_id: number | null;
      nombre_campania: string | null; APS: number | null; campana_id: number | null;
      solicitudCaras_id: number;
    }> = {};

    reservas.forEach(r => {
      const invId = Number(r.inventario_id);
      if (!invId) return;
      const current = inventarioInfo[invId];
      const prioridad: Record<string, number> = {
        'Vendido': 5, 'Vendido bonificado': 4, 'Con Arte': 3, 'Reservado': 2, 'Bloqueado': 1,
      };
      const currentPrioridad = current ? (prioridad[current.estatus] || 0) : 0;
      const newPrioridad = prioridad[r.estatus] || 0;
      if (newPrioridad > currentPrioridad) {
        const solInfo = solicitudToCampana.get(r.solicitudCaras_id);
        const clienteNombre = (r.cliente_id ? clienteNombreMap.get(r.cliente_id) || null : null) || solInfo?.cliente_nombre || null;
        inventarioInfo[invId] = {
          estatus: r.estatus, cliente_nombre: clienteNombre,
          cuic: solInfo?.cuic || null, marca: solInfo?.marca || null, cliente: solInfo?.cliente || null,
          agencia: solInfo?.agencia || null,
          propuesta_id: solInfo?.propuesta_id ?? null, nombre_campania: solInfo?.nombre_campania || null,
          APS: r.APS, campana_id: solInfo?.campana_id ?? null, solicitudCaras_id: r.solicitudCaras_id,
        };
      }
    });

    const allResults: InventoryDetailItem[] = inventarios.map(inv => {
      const info = inventarioInfo[inv.id];
      const estatusActual = esInventarioBloqueado(inv.estatus) ? 'Bloqueado' : info?.estatus || 'Disponible';
      return {
        id: inv.id,
        codigo_unico: inv.codigo_unico,
        plaza: inv.plaza,
        mueble: inv.mueble,
        tipo_de_mueble: inv.tipo_de_mueble,
        tradicional_digital: inv.tradicional_digital,
        municipio: inv.municipio,
        estado: inv.estado,
        latitud: inv.latitud,
        longitud: inv.longitud,
        estatus: estatusActual,
        cliente_nombre: info?.cliente_nombre || null,
        cuic: info?.cuic || null,
        marca: info?.marca || null,
        cliente: info?.cliente || null,
        agencia: info?.agencia || null,
        propuesta_id: info?.propuesta_id || null,
        nombre_campania: info?.nombre_campania || null,
        APS: info?.APS || null,
        campana_id: info?.campana_id ?? null,
      };
    }).filter(inv => {
      if (!estatusFiltro) return true;
      if (estatusFiltro === 'Reservado') {
        return inv.estatus === 'Reservado' || inv.estatus === 'Bonificado';
      } else if (estatusFiltro === 'Vendido') {
        return inv.estatus === 'Vendido' || inv.estatus === 'Vendido bonificado' || inv.estatus === 'Con Arte';
      }
      return inv.estatus === estatusFiltro;
    });

    const total = allResults.length;
    const totalPages = Math.ceil(total / limitNum);
    const paginatedResults = allResults.slice(skip, skip + limitNum);

    const allCoords = wantCoords
      ? allResults.filter(inv => inv.latitud && inv.longitud).map(inv => ({
          id: inv.id, lat: inv.latitud as number, lng: inv.longitud as number,
          plaza: inv.plaza, estatus: inv.estatus,
        }))
      : [];

    const byPlaza = Object.entries(allResults.reduce((acc, inv) => {
      const plaza = inv.plaza || 'Sin plaza';
      if (!acc[plaza]) acc[plaza] = { count: 0, lat: inv.latitud, lng: inv.longitud };
      acc[plaza].count++;
      if (!acc[plaza].lat && inv.latitud) { acc[plaza].lat = inv.latitud; acc[plaza].lng = inv.longitud; }
      return acc;
    }, {} as Record<string, { count: number; lat: number | null; lng: number | null }>))
      .map(([plaza, data]) => ({ plaza, count: data.count, lat: data.lat, lng: data.lng }))
      .sort((a, b) => b.count - a.count);

    return {
      items: paginatedResults,
      pagination: { page: pageNum, limit: limitNum, total, totalPages },
      byPlaza,
      allCoords,
    };
  }

  // Reporte "Pase a ventas": CSV con cada propuesta que cambio a "Pase a ventas",
  // con catorcena, semana ISO, fecha del pase, inversion y quien lo hizo.
  // Lee del historial (tipo='Propuesta', accion='Cambio de estado') — misma
  // fuente que el reporte que se generaba manualmente.
  async getPaseAVentasReport(req: AuthRequest, res: Response): Promise<void> {
    try {
      type Row = {
        fecha_hora: Date;
        propuesta_id: number;
        detalles: string | null;
        periodo_inicio: Date | null;
        periodo_fin: Date | null;
        nombre_campania: string | null;
        tipo_periodo: string | null;
        marca_nombre: string | null;
        asesor: string | null;
        razon_social: string | null;
        inversion: number | null;
        numero_catorcena: number | null;
      };

      const rows = await prisma.$queryRawUnsafe<Row[]>(`
        SELECT h.fecha_hora, h.ref_id AS propuesta_id, h.detalles,
               ct.fecha_inicio AS periodo_inicio, ct.fecha_fin AS periodo_fin,
               ct.nombre_campania, ct.tipo_periodo,
               s.marca_nombre, s.asesor, s.razon_social,
               p.inversion, cat.numero_catorcena
        FROM historial h
          INNER JOIN propuesta p ON p.id = h.ref_id
          LEFT JOIN cotizacion ct ON ct.id_propuesta = p.id
          LEFT JOIN solicitud s ON s.id = p.solicitud_id
          LEFT JOIN catorcenas cat ON ct.fecha_inicio >= cat.fecha_inicio AND ct.fecha_inicio <= cat.fecha_fin
        WHERE h.tipo = 'Propuesta' AND h.accion = 'Cambio de estado'
          AND h.detalles LIKE '%despues":"Pase a ventas"%'
        ORDER BY h.fecha_hora
      `);

      // Semana ISO 8601 (lunes inicio, semana 1 contiene el primer jueves)
      const isoWeek = (d: Date): number => {
        const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
        const day = date.getUTCDay() || 7;
        date.setUTCDate(date.getUTCDate() + 4 - day);
        const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
        return Math.ceil((((date.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
      };
      const DIAS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
      const fmtFecha = (d: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : '');
      const csvCell = (v: unknown) => {
        const s = v === null || v === undefined ? '' : String(v);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };

      const header = ['catorcena', 'periodo_inicio', 'periodo_fin', 'fecha_confirmacion', 'semana',
        'dia_semana', 'hora_confirmacion', 'propuesta_id', 'campania', 'marca', 'cliente', 'asesor',
        'tipo_periodo', 'inversion', 'status_antes', 'quien_confirmo_venta'];
      const lines: string[] = [header.join(',')];

      for (const r of rows) {
        let antes = '';
        let usuario = '';
        let esPaseReal = false;
        try {
          const det = JSON.parse(r.detalles || '{}');
          usuario = det.usuario || '';
          const cambios = Array.isArray(det.cambios) ? det.cambios : [];
          for (const cb of cambios) {
            if (cb.campo === 'Estado' && cb.despues === 'Pase a ventas' && cb.antes !== 'Pase a ventas') {
              antes = cb.antes || '';
              esPaseReal = true;
              break;
            }
          }
        } catch { /* detalle no parseable */ }
        if (!esPaseReal) continue; // descarta re-clicks Pase a ventas -> Pase a ventas

        const fh = new Date(r.fecha_hora);
        const hora = fh.toISOString().slice(11, 16);
        lines.push([
          r.numero_catorcena ?? '',
          fmtFecha(r.periodo_inicio),
          fmtFecha(r.periodo_fin),
          fmtFecha(r.fecha_hora),
          isoWeek(fh),
          DIAS[fh.getDay()],
          hora,
          r.propuesta_id,
          r.nombre_campania ?? '',
          r.marca_nombre ?? '',
          r.razon_social ?? '',
          r.asesor ?? '',
          r.tipo_periodo ?? '',
          r.inversion != null ? Number(r.inversion).toFixed(2) : '0.00',
          antes,
          usuario,
        ].map(csvCell).join(','));
      }

      const hoy = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="ventas_confirmadas_${hoy}.csv"`);
      res.send('﻿' + lines.join('\n')); // BOM para que Excel respete acentos
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error al generar reporte de ventas confirmadas';
      res.status(500).json({ success: false, error: message });
    }
  }
}

export const dashboardController = new DashboardController();
