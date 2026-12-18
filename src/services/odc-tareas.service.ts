// Tareas de facturación por ODC.
//
// Al crear una ODC desde el detalle de campaña nacen dos tareas vinculadas por
// una fila de `odc_tareas`:
//   - 'Facturación ODC': para quien factura. Al finalizarla, la ODC entra a
//     campania.posted_aps, que es lo que leen los indicadores de facturado.
//   - 'Seguimiento ODC': para quien creó la ODC. Cambia a 'ODC completada' u
//     'ODC cancelada' y solo entonces se puede finalizar.
// Las dos comparten hilo de comentarios (el de la tarea de facturación).
//
// Cualquier cambio de estatus de estas tareas debe pasar por
// cambiarEstatusTareaOdc(): un UPDATE directo dejaría la tarea cerrada sin
// facturar la ODC.

import { Prisma } from '@prisma/client';
import prisma from '../utils/prisma';
import { emitToAll, emitToCampana, SOCKET_EVENTS } from '../config/socket';
import { rolEnLista } from '../utils/permissions';
import { getMexicoDate } from '../utils/dateHelper';
import { cache } from '../utils/cache';
import { ROLES_FACTURACION_DESPOSTEO } from './desposteo.service';
import {
  TIPO_TAREA_ODC,
  TIPO_SEGUIMIENTO_ODC,
  ESTATUS_ODC_COMPLETADA,
  ESTATUS_ODC_CANCELADA,
  esTareaOdc,
} from '../constants/notificaciones';

type Db = Prisma.TransactionClient | typeof prisma;
type EstatusOdc = 'pendiente' | 'completada' | 'cancelada';

export interface ActorOdc { id: number; nombre: string; rol?: string | null }

/** Error de negocio con su código HTTP, para responder un mensaje legible. */
export class OdcError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// ─── Detalle de la ODC ───────────────────────────────────────────────────

export interface InventarioOdc {
  rsv_id: number;
  codigo_unico: string | null;
  ubicacion: string | null;
  plaza: string | null;
  mueble: string | null;
  tipo_de_cara: string | null;
  bonificada: boolean;
  cancelado?: boolean;
}

export interface CircuitoOdc {
  id: number;
  articulo: string | null;
  formato: string | null;
  ciudad: string | null;
  tipo: string | null;
  inicio_periodo: string | null;
  fin_periodo: string | null;
  caras: number;
  caras_bonificadas: number;
  tarifa_publica: number;
  descuento: number | null;
  /** Costo del circuito (el de los indicadores), proporcional a las caras de esta ODC. */
  monto: number;
  inventarios: InventarioOdc[];
  cancelado?: boolean;
}

export interface FilaReservaOdc {
  rsv_id: number; rsv_estatus: string | null; inventario_id: number;
  sc_id: number; articulo: string | null; formato: string | null; ciudad: string | null; tipo: string | null;
  inicio_periodo: Date | null; fin_periodo: Date | null;
  sc_caras: unknown; costo: unknown; tarifa_publica: unknown; descuento: unknown; reservas_circuito: unknown;
  codigo_unico: string | null; ubicacion: string | null; plaza: string | null; mueble: string | null; tipo_de_cara: string | null;
}

const redondear = (n: number) => Math.round(n * 100) / 100;
const fechaISO = (d: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : null);

/** Agrupa las reservas de la ODC por circuito. */
export function agruparCircuitos(filas: FilaReservaOdc[]): CircuitoOdc[] {
  const porCircuito = new Map<number, { c: CircuitoOdc; costo: number; totalCircuito: number; reservas: number }>();
  for (const f of filas) {
    const id = Number(f.sc_id);
    // Impresión: la ODC cuelga de una reserva virtual (inventario 0), no de caras.
    const esImpresion = Number(f.inventario_id) === 0;
    let g = porCircuito.get(id);
    if (!g) {
      g = {
        costo: Number(f.costo) || 0,
        totalCircuito: Number(f.reservas_circuito) || 0,
        reservas: 0,
        c: {
          id,
          articulo: f.articulo,
          formato: f.formato,
          ciudad: f.ciudad || f.plaza,
          tipo: f.tipo,
          inicio_periodo: fechaISO(f.inicio_periodo),
          fin_periodo: fechaISO(f.fin_periodo),
          caras: esImpresion ? Number(f.sc_caras) || 0 : 0,
          caras_bonificadas: 0,
          tarifa_publica: Number(f.tarifa_publica) || 0,
          descuento: f.descuento != null ? Number(f.descuento) : null,
          monto: 0,
          inventarios: [],
        },
      };
      porCircuito.set(id, g);
    }
    g.reservas++;
    if (esImpresion) continue;
    const bonificada = /bonificad/i.test(f.rsv_estatus || '');
    g.c.caras++;
    if (bonificada) g.c.caras_bonificadas++;
    g.c.inventarios.push({
      rsv_id: Number(f.rsv_id),
      codigo_unico: f.codigo_unico,
      ubicacion: f.ubicacion,
      plaza: f.plaza,
      mueble: f.mueble,
      tipo_de_cara: f.tipo_de_cara,
      bonificada,
    });
  }
  return [...porCircuito.values()].map(({ c, costo, totalCircuito, reservas }) => ({
    ...c,
    monto: redondear(totalCircuito > 0 ? (costo * reservas) / totalCircuito : costo),
  }));
}

/**
 * Cruza lo que la ODC tenía al crearse con lo que conserva hoy: lo que ya no
 * está se marca como cancelado en vez de desaparecer.
 */
export function combinarConVigentes(original: CircuitoOdc[], vigentes: CircuitoOdc[], cancelada: boolean): CircuitoOdc[] {
  const marcar = (c: CircuitoOdc): CircuitoOdc => ({
    ...c, cancelado: true, inventarios: c.inventarios.map(i => ({ ...i, cancelado: true })),
  });
  if (cancelada) return original.map(marcar);
  const vivos = new Map(vigentes.map(c => [c.id, c]));
  const salida = original.map(o => {
    const v = vivos.get(o.id);
    if (!v) return marcar(o);
    vivos.delete(o.id);
    const ids = new Set(v.inventarios.map(i => i.rsv_id));
    const quitados = o.inventarios.filter(i => !ids.has(i.rsv_id)).map(i => ({ ...i, cancelado: true }));
    return { ...v, inventarios: [...v.inventarios, ...quitados] };
  });
  return [...salida, ...vivos.values()];
}

export function agruparPorPeriodo(circuitos: CircuitoOdc[], cancelada: boolean) {
  const mapa = new Map<string, { inicio: string | null; fin: string | null; caras: number; monto: number; circuitos: CircuitoOdc[] }>();
  for (const c of circuitos) {
    const k = `${c.inicio_periodo}|${c.fin_periodo}`;
    const p = mapa.get(k) ?? { inicio: c.inicio_periodo, fin: c.fin_periodo, caras: 0, monto: 0, circuitos: [] };
    p.circuitos.push(c);
    // ODC viva: los circuitos quitados no suman. ODC cancelada: se muestra lo que valía.
    if (cancelada || !c.cancelado) {
      p.caras += c.caras;
      p.monto = redondear(p.monto + c.monto);
    }
    mapa.set(k, p);
  }
  return [...mapa.values()].sort((a, b) => (a.inicio || '').localeCompare(b.inicio || '') || (a.fin || '').localeCompare(b.fin || ''));
}

const JOIN_CIRCUITOS_CAMPANIA = Prisma.sql`
  campania cm
  INNER JOIN cotizacion ct ON ct.id = cm.cotizacion_id
  INNER JOIN solicitudCaras sc ON sc.idquote = CAST(ct.id_propuesta AS CHAR) COLLATE utf8mb4_unicode_ci
  INNER JOIN reservas rsv ON rsv.solicitudCaras_id = sc.id AND rsv.deleted_at IS NULL`;

async function getCircuitosVigentes(campaniaId: number, aps: number): Promise<{ circuitos: CircuitoOdc[]; reservas: number }> {
  const filas = await prisma.$queryRaw<FilaReservaOdc[]>`
    SELECT rsv.id AS rsv_id, rsv.estatus AS rsv_estatus, rsv.inventario_id,
           sc.id AS sc_id, sc.articulo, sc.formato, sc.ciudad, sc.tipo, sc.inicio_periodo, sc.fin_periodo,
           sc.caras AS sc_caras, sc.costo, sc.descuento,
           COALESCE(NULLIF(sc.tarifa_publica, 0), i.tarifa_publica, 0) AS tarifa_publica,
           (SELECT COUNT(*) FROM reservas r2 WHERE r2.solicitudCaras_id = sc.id AND r2.deleted_at IS NULL) AS reservas_circuito,
           i.codigo_unico, i.ubicacion, i.plaza, i.mueble, i.tipo_de_cara
    FROM ${JOIN_CIRCUITOS_CAMPANIA}
      LEFT JOIN espacio_inventario ei ON ei.id = rsv.inventario_id
      LEFT JOIN inventarios i ON i.id = ei.inventario_id
    WHERE cm.id = ${campaniaId} AND rsv.APS = ${aps}
    ORDER BY sc.inicio_periodo, sc.id, i.codigo_unico`;
  return { circuitos: agruparCircuitos(filas), reservas: filas.length };
}

async function getContextoCampania(campaniaId: number) {
  const filas = await prisma.$queryRaw<Array<Record<string, any>>>`
    SELECT cm.id, cm.nombre, cm.status, cm.fecha_inicio, cm.fecha_fin,
           p.id AS propuesta_id, s.id AS solicitud_id,
           COALESCE(NULLIF(cl.T0_U_Cliente, 'Cliente'), s.razon_social) AS cliente,
           s.cuic, s.razon_social, s.marca_nombre, s.producto_nombre, s.categoria_nombre, s.agencia, s.asesor, s.unidad_negocio
    FROM campania cm
      INNER JOIN cotizacion ct ON ct.id = cm.cotizacion_id
      INNER JOIN propuesta p ON p.id = ct.id_propuesta
      LEFT JOIN solicitud s ON s.id = p.solicitud_id
      LEFT JOIN cliente cl ON cl.CUIC = CAST(s.cuic AS UNSIGNED)
    WHERE cm.id = ${campaniaId}
    LIMIT 1`;
  const c = filas[0];
  if (!c) throw new OdcError(404, 'No se encontró la campaña de la ODC');
  return {
    cliente: {
      nombre: (c.cliente ?? null) as string | null,
      id_cliente: (c.cuic ?? null) as string | null,
      razon_social: (c.razon_social ?? null) as string | null,
      marca: (c.marca_nombre ?? null) as string | null,
      producto: (c.producto_nombre ?? null) as string | null,
      categoria: (c.categoria_nombre ?? null) as string | null,
      agencia: (c.agencia ?? null) as string | null,
      asesor: (c.asesor ?? null) as string | null,
      unidad_negocio: (c.unidad_negocio ?? null) as string | null,
    },
    campana: {
      id: Number(c.id),
      nombre: String(c.nombre ?? ''),
      fecha_inicio: fechaISO(c.fecha_inicio),
      fecha_fin: fechaISO(c.fecha_fin),
      propuesta_id: c.propuesta_id != null ? Number(c.propuesta_id) : null,
      solicitud_id: c.solicitud_id != null ? Number(c.solicitud_id) : null,
    },
  };
}

type Snapshot = Awaited<ReturnType<typeof getContextoCampania>> & { circuitos: CircuitoOdc[] };

function leerSnapshot(raw: string | null): Snapshot | null {
  try { return raw ? JSON.parse(raw) as Snapshot : null; } catch { return null; }
}

// ─── Consulta ────────────────────────────────────────────────────────────

async function getVinculo(tareaId: number) {
  return prisma.odc_tareas.findFirst({
    where: { OR: [{ tarea_odc_id: tareaId }, { tarea_seguimiento_id: tareaId }] },
  });
}
type FilaOdc = NonNullable<Awaited<ReturnType<typeof getVinculo>>>;

const esAdmin = (rol?: string | null) => rolEnLista(rol, ['Administrador', 'DEV']);
const idsDe = (csv?: string | null) => (csv || '').split(',').map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n) && n > 0);

/** Detalle completo para el panel de la tarea (sirve para las dos). */
export async function getDetalleOdcPorTarea(tareaId: number, actor: ActorOdc) {
  const odc = await getVinculo(tareaId);
  if (!odc) throw new OdcError(404, 'Esta tarea no está vinculada a una ODC');

  const tareas = await prisma.tareas.findMany({
    where: { id: { in: [odc.tarea_odc_id, odc.tarea_seguimiento_id].filter((n): n is number => n != null) } },
    select: { id: true, asignado: true, id_asignado: true },
  });
  const participa = actor.id === odc.creado_por_id || tareas.some(t => idsDe(t.id_asignado).includes(actor.id));
  if (!participa && !esAdmin(actor.rol)) throw new OdcError(403, 'No tienes acceso al detalle de esta ODC');

  const cancelada = odc.estatus === 'cancelada';
  const snapshot = leerSnapshot(odc.snapshot);
  const contexto = snapshot ?? await getContextoCampania(odc.campania_id);
  const vigentes = cancelada ? [] : (await getCircuitosVigentes(odc.campania_id, odc.aps)).circuitos;
  const circuitos = combinarConVigentes(snapshot?.circuitos ?? [], vigentes, cancelada);
  const periodos = agruparPorPeriodo(circuitos, cancelada);
  const esLaDeFacturacion = tareaId === odc.tarea_odc_id;
  const propia = tareas.find(t => t.id === tareaId);

  return {
    odc: odc.aps,
    estatus: odc.estatus as EstatusOdc,
    notas: odc.notas,
    creado_por: odc.creado_por_nombre,
    asignado: tareas.find(t => t.id === odc.tarea_odc_id)?.asignado ?? null,
    completada_por: odc.completada_por,
    completada_at: odc.completada_at,
    cancelada_por: odc.cancelada_por,
    cancelada_at: odc.cancelada_at,
    cliente: contexto.cliente,
    campana: contexto.campana,
    periodos,
    totales: {
      circuitos: circuitos.filter(c => cancelada || !c.cancelado).length,
      circuitos_cancelados: circuitos.filter(c => c.cancelado).length,
      caras: periodos.reduce((s, p) => s + p.caras, 0),
      monto: redondear(periodos.reduce((s, p) => s + p.monto, 0)),
    },
    puede_cambiar_estatus: !(esLaDeFacturacion && cancelada)
      && (esAdmin(actor.rol) || idsDe(propia?.id_asignado).includes(actor.id)),
  };
}

/**
 * A quién se le puede asignar la tarea: usuarios de facturación. Si todavía no
 * hay ninguno dado de alta (caso del demo), se ofrecen todos.
 */
export async function getAsignablesOdc(): Promise<{ usuarios: Array<{ id: number; nombre: string; rol: string }>; solo_facturacion: boolean }> {
  const todos = await prisma.usuario.findMany({
    where: { deleted_at: null },
    select: { id: true, nombre: true, user_role: true, area: true },
    orderBy: { nombre: 'asc' },
  });
  const facturacion = todos.filter(u => rolEnLista(u.user_role, ROLES_FACTURACION_DESPOSTEO) || rolEnLista(u.area, ['Facturación']));
  const lista = facturacion.length > 0 ? facturacion : todos;
  return {
    usuarios: lista.map(u => ({ id: u.id, nombre: u.nombre, rol: u.user_role })),
    solo_facturacion: facturacion.length > 0,
  };
}

/**
 * Tarea cuyo hilo de comentarios se usa. Las dos tareas de una ODC comparten el
 * de la tarea de facturación; null si la tarea no es de ODC.
 */
export async function hiloComentariosOdc(tarea: { id: number; tipo: string | null }): Promise<number | null> {
  if (!esTareaOdc(tarea.tipo)) return null;
  const odc = await getVinculo(tarea.id);
  return odc?.tarea_odc_id ?? tarea.id;
}

/** Los dos lados de la conversación: quien creó la ODC y quienes facturan. */
export async function participantesOdc(tareaId: number): Promise<number[]> {
  const odc = await getVinculo(tareaId);
  if (!odc) return [];
  const tarea = odc.tarea_odc_id
    ? await prisma.tareas.findUnique({ where: { id: odc.tarea_odc_id }, select: { id_asignado: true } })
    : null;
  return [...new Set([odc.creado_por_id, ...idsDe(tarea?.id_asignado)])];
}

// ─── Alta ────────────────────────────────────────────────────────────────

export interface ConfigTareaOdc {
  titulo: string;
  asignados: Array<{ id: number; nombre: string }>;
  notas: string | null;
  fecha_inicio: string | null;
  fecha_fin: string;
}

const esFecha = (v: unknown): v is string =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(`${v}T00:00:00.000Z`).getTime());

/** Valida la configuración ANTES de asignar la ODC, para no dejarla a medias. */
export async function validarConfigTareaOdc(input: any): Promise<ConfigTareaOdc> {
  const titulo = typeof input?.titulo === 'string' ? input.titulo.trim() : '';
  if (!titulo) throw new OdcError(400, 'Escribe un título para la tarea');
  if (titulo.length > 200) throw new OdcError(400, 'El título no puede pasar de 200 caracteres');

  const fechaFin = input?.fecha_fin;
  const fechaInicio = input?.fecha_inicio || null;
  if (!esFecha(fechaFin)) throw new OdcError(400, 'Indica la fecha de entrega');
  if (fechaInicio !== null && !esFecha(fechaInicio)) throw new OdcError(400, 'La fecha de inicio no es válida');
  if (fechaInicio && fechaInicio > fechaFin) throw new OdcError(400, 'La fecha de inicio no puede ser posterior a la de entrega');

  const ids: number[] = Array.isArray(input?.asignados)
    ? [...new Set<number>(input.asignados.map(Number).filter((n: number) => Number.isInteger(n) && n > 0))]
    : [];
  if (ids.length === 0) throw new OdcError(400, 'Asigna la tarea al menos a una persona');
  const { usuarios } = await getAsignablesOdc();
  const asignados = usuarios.filter(u => ids.includes(u.id)).map(u => ({ id: u.id, nombre: u.nombre }));
  if (asignados.length !== ids.length) throw new OdcError(400, 'Alguna de las personas asignadas no está disponible para facturar ODC');

  try {
    await prisma.odc_tareas.count();
  } catch (e) {
    console.error('[odc-tareas] tabla no disponible:', e instanceof Error ? e.message : e);
    throw new OdcError(503, 'Falta crear la tabla odc_tareas en la base de datos (prisma/sql/2026-12-17_odc_tareas.sql)');
  }

  const notas = typeof input?.notas === 'string' ? input.notas.trim().slice(0, 5000) : '';
  return { titulo, asignados, notas: notas || null, fecha_inicio: fechaInicio, fecha_fin: fechaFin };
}

/** Crea la tarea de facturación y la de seguimiento de una ODC ya asignada. */
export async function crearTareasOdc(campaniaId: number, aps: number, config: ConfigTareaOdc, actor: ActorOdc) {
  const [contexto, { circuitos, reservas }] = await Promise.all([
    getContextoCampania(campaniaId),
    getCircuitosVigentes(campaniaId, aps),
  ]);
  if (circuitos.length === 0) throw new OdcError(409, 'Los circuitos seleccionados ya tienen una ODC. Actualiza la página.');

  const caras = circuitos.reduce((s, c) => s + c.caras, 0);
  const monto = circuitos.reduce((s, c) => s + c.monto, 0);
  const descripcion = `ODC #${aps} de la campaña "${contexto.campana.nombre}": ${circuitos.length} circuito(s), ${caras} cara(s), `
    + `$${monto.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.`;
  const snapshot: Snapshot = { ...contexto, circuitos };

  return prisma.$transaction(async tx => {
    const odc = await tx.odc_tareas.create({
      data: {
        campania_id: campaniaId,
        aps,
        notas: config.notas,
        snapshot: JSON.stringify(snapshot),
        reservas_vigentes: reservas,
        creado_por_id: actor.id,
        creado_por_nombre: actor.nombre,
        created_at: getMexicoDate(),
      },
    });
    const base = {
      descripcion,
      estatus: 'Pendiente',
      id_responsable: actor.id,
      responsable: actor.nombre,
      id_solicitud: contexto.campana.solicitud_id?.toString() || '',
      id_propuesta: contexto.campana.propuesta_id?.toString() || null,
      campania_id: campaniaId,
      contenido: JSON.stringify({ odcTareaId: odc.id, odc: aps }),
      ...(config.fecha_inicio ? { fecha_inicio: new Date(`${config.fecha_inicio}T00:00:00.000Z`) } : {}),
    };
    const tareaOdc = await tx.tareas.create({
      data: {
        ...base,
        tipo: TIPO_TAREA_ODC,
        titulo: config.titulo,
        asignado: config.asignados.map(a => a.nombre).join(', '),
        id_asignado: config.asignados.map(a => a.id).join(','),
      },
    });
    const seguimiento = await tx.tareas.create({
      data: {
        ...base,
        tipo: TIPO_SEGUIMIENTO_ODC,
        titulo: `Seguimiento: ${config.titulo}`,
        asignado: actor.nombre,
        id_asignado: String(actor.id),
      },
    });
    // El middleware de Prisma fija fecha_fin a +7 días en todo `tareas.create`;
    // la fecha elegida se guarda con un update.
    await tx.tareas.updateMany({
      where: { id: { in: [tareaOdc.id, seguimiento.id] } },
      data: { fecha_fin: new Date(`${config.fecha_fin}T00:00:00.000Z`) },
    });
    await tx.odc_tareas.update({
      where: { id: odc.id },
      data: { tarea_odc_id: tareaOdc.id, tarea_seguimiento_id: seguimiento.id },
    });
    return { tarea_odc_id: tareaOdc.id, tarea_seguimiento_id: seguimiento.id };
  }, { timeout: 20000 });
}

/**
 * Siguiente número de ODC. No basta con MAX(reservas.APS): al quitar la última
 * ODC su número quedaba libre y la siguiente lo heredaba, junto con su estado
 * de facturada en posted_aps.
 */
export async function siguienteNumeroOdc(campaniaId: number): Promise<number> {
  const [reservas, campania, propias] = await Promise.all([
    prisma.$queryRaw<{ m: bigint | number | null }[]>`SELECT MAX(APS) AS m FROM reservas`,
    prisma.campania.findUnique({ where: { id: campaniaId }, select: { posted_aps: true } }).catch(() => null),
    prisma.odc_tareas.aggregate({ _max: { aps: true } }).catch(() => null),
  ]);
  return Math.max(Number(reservas[0]?.m) || 0, propias?._max.aps ?? 0, ...parseAps(campania?.posted_aps)) + 1;
}

// ─── Facturado (campania.posted_aps) ─────────────────────────────────────

function parseAps(raw?: string | null): number[] {
  try {
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr.map(Number).filter(n => Number.isFinite(n)) : [];
  } catch { return []; }
}

/** Devuelve la lista nueva, o null si no cambió. */
async function editarFacturadas(db: Db, campaniaId: number, editar: (actuales: number[]) => number[]): Promise<number[] | null> {
  // FOR UPDATE: dos ODC de la misma campaña finalizadas a la vez no se pisan el JSON.
  const filas = await db.$queryRaw<{ posted_aps: string | null }[]>`SELECT posted_aps FROM campania WHERE id = ${campaniaId} FOR UPDATE`;
  const actuales = parseAps(filas[0]?.posted_aps);
  const nuevas = [...new Set(editar(actuales))];
  if (nuevas.length === actuales.length && nuevas.every(a => actuales.includes(a))) return null;
  await db.$executeRaw`UPDATE campania SET posted_aps = ${JSON.stringify(nuevas)} WHERE id = ${campaniaId}`;
  return nuevas;
}

function avisarFacturadas(campaniaId: number, facturadas: number[] | null) {
  if (!facturadas) return;
  // Los indicadores de facturado viven en caché hasta 10 min.
  cache.deletePattern('dashboard:posteo:');
  cache.deletePattern('campanas:');
  emitToCampana(campaniaId, SOCKET_EVENTS.CAMPANA_APS_POSTED, { campanaId: campaniaId, posted_aps: facturadas });
}

// ─── Cambios de estatus ──────────────────────────────────────────────────

const ESTATUS_SEGUIMIENTO: Record<EstatusOdc, string> = {
  pendiente: 'Pendiente',
  completada: ESTATUS_ODC_COMPLETADA,
  cancelada: ESTATUS_ODC_CANCELADA,
};

/**
 * Único camino para finalizar ('Atendido') o reabrir ('Pendiente') una tarea de
 * ODC. Lanza OdcError si el cambio no procede.
 */
export async function cambiarEstatusTareaOdc(tareaId: number, estatus: string, actor: ActorOdc): Promise<void> {
  if (estatus !== 'Atendido' && estatus !== 'Pendiente') {
    throw new OdcError(400, 'Las tareas de ODC solo se pueden finalizar o reabrir');
  }
  const [tarea, odc] = await Promise.all([
    prisma.tareas.findUnique({ where: { id: tareaId }, select: { tipo: true, id_asignado: true } }),
    getVinculo(tareaId),
  ]);
  if (!tarea || !odc) throw new OdcError(404, 'Esta tarea no está vinculada a una ODC');
  if (!esAdmin(actor.rol) && !idsDe(tarea.id_asignado).includes(actor.id)) {
    throw new OdcError(403, 'Solo las personas asignadas pueden cambiar el estatus de esta tarea');
  }

  if (tarea.tipo === TIPO_SEGUIMIENTO_ODC) {
    if (estatus === 'Atendido' && odc.estatus === 'pendiente') {
      throw new OdcError(409, `La ODC #${odc.aps} sigue pendiente. Podrás finalizar el seguimiento cuando se complete o se cancele.`);
    }
    await prisma.tareas.update({
      where: { id: tareaId },
      data: { estatus: estatus === 'Atendido' ? 'Atendido' : ESTATUS_SEGUIMIENTO[odc.estatus as EstatusOdc] },
    });
    return;
  }

  if (odc.estatus === 'cancelada') throw new OdcError(409, `La ODC #${odc.aps} está cancelada`);
  const completar = estatus === 'Atendido';
  if (completar && (await getCircuitosVigentes(odc.campania_id, odc.aps)).reservas === 0) {
    await sincronizarOdcCampania(odc.campania_id, actor);
    throw new OdcError(409, `La ODC #${odc.aps} ya no tiene circuitos: quedó cancelada`);
  }

  const resultado = await prisma.$transaction(async tx => {
    // El WHERE por estatus evita el doble proceso si dos asignados finalizan a la vez.
    const { count } = await tx.odc_tareas.updateMany({
      where: { id: odc.id, estatus: completar ? 'pendiente' : 'completada' },
      data: completar
        ? { estatus: 'completada', completada_por: actor.nombre, completada_at: getMexicoDate() }
        : { estatus: 'pendiente', completada_por: null, completada_at: null },
    });
    if (count === 0) return null;
    await tx.tareas.updateMany({ where: { id: odc.tarea_odc_id ?? 0 }, data: { estatus } });
    await tx.tareas.updateMany({
      where: { id: odc.tarea_seguimiento_id ?? 0 },
      data: { estatus: ESTATUS_SEGUIMIENTO[completar ? 'completada' : 'pendiente'] },
    });
    const facturadas = await editarFacturadas(tx, odc.campania_id,
      a => (completar ? [...a, odc.aps] : a.filter(n => n !== odc.aps)));
    return { facturadas };
  });
  if (!resultado) return;

  avisarFacturadas(odc.campania_id, resultado.facturadas);
  if (odc.tarea_seguimiento_id) emitToAll(SOCKET_EVENTS.TAREA_ACTUALIZADA, { tareaId: odc.tarea_seguimiento_id });
  await registrar(odc, actor, {
    accion: completar ? 'Facturado de ODC' : 'Cancelar facturado de ODC',
    titulo: completar ? `ODC #${odc.aps} completada` : `ODC #${odc.aps} reabierta`,
    mensaje: completar
      ? `${actor.nombre} finalizó la facturación de la ODC #${odc.aps}. Ya puedes cerrar tu tarea de seguimiento.`
      : `${actor.nombre} reabrió la tarea de la ODC #${odc.aps}. Dejó de contar como facturada.`,
    destinatarios: [odc.creado_por_id],
  });
}

/** Historial de la campaña + notificaciones. Nunca tira la operación principal. */
async function registrar(
  odc: FilaOdc,
  actor: ActorOdc,
  aviso: { accion?: string; titulo: string; mensaje: string; destinatarios: number[] },
) {
  try {
    const { campana } = leerSnapshot(odc.snapshot) ?? await getContextoCampania(odc.campania_id);
    if (aviso.accion) {
      await prisma.historial.create({
        data: {
          tipo: 'Campaña',
          // El tab Historial de la campaña filtra por el id de la propuesta.
          ref_id: campana.propuesta_id ?? odc.campania_id,
          accion: aviso.accion,
          fecha_hora: new Date(),
          detalles: JSON.stringify({ usuario: actor.nombre, usuarioId: actor.id, campaniaId: odc.campania_id, odc: odc.aps }),
        },
      });
    }
    for (const id of new Set(aviso.destinatarios)) {
      if (id === actor.id) continue;
      await prisma.tareas.create({
        data: {
          tipo: 'Notificación',
          categoria: 'cambio_estatus',
          titulo: `${aviso.titulo} - ${campana.nombre}`.slice(0, 255),
          descripcion: aviso.mensaje,
          estatus: 'Pendiente',
          id_responsable: id,
          responsable: '',
          asignado: actor.nombre,
          id_asignado: String(actor.id),
          id_solicitud: '',
          campania_id: odc.campania_id,
        },
      });
    }
  } catch (e) {
    console.error('[odc-tareas] no se pudo registrar el aviso:', e);
  }
}

/**
 * Pone al día las tareas de ODC de una campaña después de quitar ODC a sus
 * reservas: sin reservas = cancelada; con menos = cancelación parcial.
 */
export async function sincronizarOdcCampania(campaniaId: number, actor: ActorOdc): Promise<void> {
  const odcs = await prisma.odc_tareas.findMany({ where: { campania_id: campaniaId, estatus: { not: 'cancelada' } } });
  if (odcs.length === 0) return;
  const conteos = await prisma.$queryRaw<{ aps: number; n: bigint | number }[]>`
    SELECT rsv.APS AS aps, COUNT(*) AS n
    FROM ${JOIN_CIRCUITOS_CAMPANIA}
    WHERE cm.id = ${campaniaId} AND rsv.APS IN (${Prisma.join(odcs.map(o => o.aps))})
    GROUP BY rsv.APS`;
  const porAps = new Map(conteos.map(c => [Number(c.aps), Number(c.n)]));

  for (const odc of odcs) {
    const vigentes = porAps.get(odc.aps) ?? 0;
    if (vigentes > 0 && vigentes >= odc.reservas_vigentes) continue;
    const total = vigentes === 0;

    const facturadas = await prisma.$transaction(async tx => {
      await tx.odc_tareas.update({
        where: { id: odc.id },
        data: total
          ? { estatus: 'cancelada', reservas_vigentes: 0, cancelada_por: actor.nombre, cancelada_at: getMexicoDate() }
          : { reservas_vigentes: vigentes },
      });
      if (!total) return null;
      await tx.tareas.updateMany({ where: { id: odc.tarea_odc_id ?? 0 }, data: { estatus: 'Cancelado' } });
      await tx.tareas.updateMany({ where: { id: odc.tarea_seguimiento_id ?? 0 }, data: { estatus: ESTATUS_ODC_CANCELADA } });
      return editarFacturadas(tx, campaniaId, a => a.filter(n => n !== odc.aps));
    });

    avisarFacturadas(campaniaId, facturadas);
    for (const tareaId of [odc.tarea_odc_id, odc.tarea_seguimiento_id]) {
      if (tareaId) emitToAll(SOCKET_EVENTS.TAREA_ACTUALIZADA, { tareaId });
    }
    await registrar(odc, actor, {
      titulo: total ? `ODC #${odc.aps} cancelada` : `ODC #${odc.aps} modificada`,
      mensaje: total
        ? `${actor.nombre} canceló la ODC #${odc.aps}.${odc.estatus === 'completada' ? ' Estaba facturada y dejó de contar como facturada.' : ''}`
        : `${actor.nombre} quitó ${odc.reservas_vigentes - vigentes} reserva(s) de la ODC #${odc.aps}. El detalle y el total ya están actualizados.`,
      destinatarios: odc.tarea_odc_id ? await participantesOdc(odc.tarea_odc_id) : [odc.creado_por_id],
    });
  }
}

/**
 * Saca de posted_aps las ODC que se quedaron sin reservas, tengan o no tarea
 * (las hay anteriores a este flujo).
 */
export async function quitarFacturadasSinReservas(campaniaId: number, aps: number[]): Promise<void> {
  if (aps.length === 0) return;
  const vivas = await prisma.$queryRaw<{ aps: number }[]>`
    SELECT DISTINCT rsv.APS AS aps FROM ${JOIN_CIRCUITOS_CAMPANIA}
    WHERE cm.id = ${campaniaId} AND rsv.APS IN (${Prisma.join(aps)})`;
  const conReservas = new Set(vivas.map(v => Number(v.aps)));
  const huerfanas = aps.filter(a => !conReservas.has(a));
  if (huerfanas.length === 0) return;
  avisarFacturadas(campaniaId, await prisma.$transaction(tx =>
    editarFacturadas(tx, campaniaId, a => a.filter(n => !huerfanas.includes(n)))));
}
