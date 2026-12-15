/**
 * Switch de disponibilidad (flujo comercial con disponibilidad).
 *
 * Con el switch encendido la propuesta NO se reserva a mano: la vista de
 * compartir muestra TODO lo disponible de cada circuito (solicitudCaras) y el
 * cliente elige desde su enlace público. Al "Enviar selección" lo elegido entra
 * a la misma propuesta como reservas normales (Reservado / Bonificado), y a
 * partir de ahí aplica el flujo de siempre (multirreserva, pase a ventas,
 * guardián de venta).
 *
 * Disponible = la pieza cumple el criterio del circuito, el inventario es
 * utilizable y le queda al menos un espacio que NO está ocupado en firme
 * (vendido / bloqueado) en el periodo del circuito. Las reservas tentativas de
 * otras propuestas NO quitan disponibilidad (multirreserva), igual que hoy.
 */
import { parseZona, dentroDeZona } from '../utils/zonaMapa';
import crypto from 'crypto';
import prisma from '../utils/prisma';
import {
  getEspaciosBloqueados,
  createReservaConLock,
  ESTATUS_INVENTARIO_NO_UTILIZABLE,
  esEstatusTentativo,
} from './inventario-bloqueo.service';
import { resolverCalendarioReserva } from './circuitos.service';
import { emitToPropuesta, emitToDisponibilidad, emitToPropuestas, SOCKET_EVENTS } from '../config/socket';
import { PERIODOS_LIBRES } from '../config/demo';

// ─── Tipos ────────────────────────────────────────────────────────────────────

export type CaraRow = Awaited<ReturnType<typeof prisma.solicitudCaras.findMany>>[number];

export interface PiezaDisponible {
  id: number; // inventarios.id
  codigo_unico: string | null;
  ubicacion: string | null;
  mueble: string | null;
  tipo_de_mueble: string | null;
  tipo_de_cara: string | null;
  plaza: string | null;
  estado: string | null;
  municipio: string | null;
  nivel_socioeconomico: string | null;
  tradicional_digital: string | null;
  latitud: number;
  longitud: number;
  ancho: number;
  alto: number;
  tarifa_publica: number | null;
  orientacion: string | null;
  entre_calle_1: string | null;
  entre_calle_2: string | null;
  // Ficha y métricas del proveedor, por sitio (cto): las caras de un sitio comparten valores.
  cto?: string | null;
  imagen_url?: string | null;
  ficha_url?: string | null;
  aud_impactos?: number | null;
  aud_alcance?: number | null;
  aud_frecuencia?: number | null;
  aud_nivel?: string | null;
  espaciosLibres: number[]; // espacio_inventario.id libres en el periodo
  /** El circuito tiene zona por mapa y la pieza quedó fuera (se conserva porque ya estaba elegida/reservada). */
  fuera_zona?: boolean;
}

export const PIEZAS_VALIDAS = ['mapa', 'fichas', 'lista'] as const;
export const DATOS_VALIDOS = ['ubicacion', 'tarifa', 'flujo_nse', 'coordenadas'] as const;

// Formatos que por defecto conviene trabajar con el switch (config por formato):
// espectaculares, aeropuertos y pantallas grandes. Parabuses y demás → manual.
const FORMATOS_SWITCH_DEFAULT = ['ESPECTACULAR', 'AEROPUERTO', 'AICM', 'UDC', 'PANTALLA', 'MUPI DIGITAL', 'PUENTE'];

// ─── Helpers de circuito ──────────────────────────────────────────────────────

const splitCsv = (s: string | null | undefined): string[] =>
  (s || '').split(',').map((x) => x.trim()).filter(Boolean);

export function esCaraBonificada(cara: Pick<CaraRow, 'articulo' | 'cortesia'>): boolean {
  const art = (cara.articulo || '').toUpperCase();
  return art.startsWith('BF') || art.startsWith('CF') || (cara.cortesia ?? 0) === 1;
}

/** Las caras de impresión (IM-) no ocupan inventario: no entran al switch. */
export function caraEntraADisponibilidad(cara: Pick<CaraRow, 'articulo'>): boolean {
  return !(cara.articulo || '').toUpperCase().startsWith('IM');
}

/** Cantidad que pidió el usuario para el circuito (renta, o bonificación si es BF/CF). */
export function cantidadBaseCara(cara: CaraRow): number {
  const art = (cara.articulo || '').toUpperCase();
  if (art.startsWith('BF') || art.startsWith('CF')) return Math.max(0, Math.round(Number(cara.bonificacion || 0)));
  return Math.max(0, cara.caras || 0);
}

export function etiquetaCara(cara: CaraRow): string {
  const plazas = splitCsv(cara.estados || cara.ciudad);
  const plaza = plazas.length === 0 ? 'Todas las plazas' : plazas.length === 1 ? plazas[0] : `${plazas[0]} +${plazas.length - 1}`;
  return `${cara.formato || 'Circuito'} · ${plaza}`;
}

export function recomendarSwitch(caras: CaraRow[]): boolean {
  if (!caras.length) return false;
  return caras.every((c) => {
    const f = (c.formato || '').toUpperCase();
    return FORMATOS_SWITCH_DEFAULT.some((k) => f.includes(k));
  });
}

export async function getCarasPropuesta(propuestaId: number): Promise<CaraRow[]> {
  const caras = await prisma.solicitudCaras.findMany({
    where: { idquote: String(propuestaId) },
    orderBy: { id: 'asc' },
  });
  return caras.filter(caraEntraADisponibilidad);
}

/** Inventario que cumple el criterio del circuito (sin mirar ocupación). */
async function candidatosCara(cara: CaraRow) {
  const AND: Record<string, unknown>[] = [
    { latitud: { not: 0 } },
    { longitud: { not: 0 } },
    { OR: [{ estatus: null }, { estatus: { notIn: [...ESTATUS_INVENTARIO_NO_UTILIZABLE] } }] },
  ];

  const formatos = splitCsv(cara.formato);
  if (formatos.length) AND.push({ mueble: { in: formatos } });

  if (cara.tipo && ['Tradicional', 'Digital'].includes(cara.tipo)) AND.push({ tradicional_digital: cara.tipo });

  const nse = splitCsv(cara.nivel_socioeconomico);
  if (nse.length) AND.push({ nivel_socioeconomico: { in: nse } });

  // Plaza/estado: el valor puede ser estado real o plaza. "Ciudad de México / AM"
  // = CDMX + Edomex sin Toluca (Toluca es plaza aparte).
  let estados = splitCsv(cara.estados);
  const esAM = estados.some((e) => e === 'Ciudad de México / AM');
  if (esAM) {
    estados = estados.filter((e) => e !== 'Ciudad de México / AM').concat(['Ciudad de México', 'Estado de México']);
  }
  if (estados.length) AND.push({ OR: [{ estado: { in: estados } }, { plaza: { in: estados } }] });
  if (esAM && estados.length === 2) AND.push({ OR: [{ plaza: null }, { plaza: { not: 'TOLUCA' } }] });

  // Ciudades: igual que el buscador de reservas, con más de 3 se toma solo el estado.
  // Con zona por mapa los municipios no filtran: los sustituyen los pines.
  const ciudades = parseZona(cara.zona_mapa) ? [] : splitCsv(cara.ciudad);
  if (ciudades.length > 0 && ciudades.length <= 3) {
    AND.push({ OR: [{ municipio: { in: ciudades } }, { plaza: { in: ciudades } }] });
  }

  return prisma.inventarios.findMany({
    where: { AND },
    select: {
      id: true, codigo_unico: true, ubicacion: true, mueble: true, tipo_de_mueble: true, tipo_de_cara: true,
      plaza: true, estado: true, municipio: true, nivel_socioeconomico: true, tradicional_digital: true,
      latitud: true, longitud: true, ancho: true, alto: true, tarifa_publica: true, orientacion: true,
      entre_calle_1: true, entre_calle_2: true,
      cto: true, imagen_url: true, ficha_url: true, aud_impactos: true, aud_alcance: true, aud_frecuencia: true, aud_nivel: true,
    },
    orderBy: { id: 'asc' },
  });
}

/**
 * Lo disponible de un circuito en su periodo. `excludeCaraIds` = caras de la
 * misma propuesta (sus propias reservas no le quitan disponibilidad).
 */
export async function disponiblesCara(cara: CaraRow, excludeCaraIds: number[], conservar?: Set<number>): Promise<PiezaDisponible[]> {
  // Zona por mapa: entra lo que cae en al menos un radio. Lo ya elegido o
  // reservado que quedó fuera (cambiaron los pines) se conserva marcado.
  const zona = parseZona(cara.zona_mapa);
  const fuera = new Set<number>();
  const cands = (await candidatosCara(cara)).filter((c) => {
    if (dentroDeZona(c.latitud, c.longitud, zona)) return true;
    if (conservar?.has(c.id)) { fuera.add(c.id); return true; }
    return false;
  });
  if (!cands.length) return [];
  const espacios = await prisma.espacio_inventario.findMany({
    where: { inventario_id: { in: cands.map((c) => c.id) } },
    select: { id: true, inventario_id: true, numero_espacio: true },
    orderBy: [{ inventario_id: 'asc' }, { numero_espacio: 'asc' }],
  });
  const bloqueados = await getEspaciosBloqueados({
    fechaInicio: cara.inicio_periodo,
    fechaFin: cara.fin_periodo,
    excludeCaraIds,
  });
  const libresPorInv = new Map<number, number[]>();
  for (const e of espacios) {
    if (bloqueados.has(e.id)) continue;
    const arr = libresPorInv.get(e.inventario_id) || [];
    arr.push(e.id);
    libresPorInv.set(e.inventario_id, arr);
  }
  return cands
    .filter((c) => (libresPorInv.get(c.id) || []).length > 0)
    .map((c) => ({
      ...c,
      tarifa_publica: c.tarifa_publica != null ? Number(c.tarifa_publica) : null,
      aud_frecuencia: c.aud_frecuencia != null ? Number(c.aud_frecuencia) : null,
      espaciosLibres: libresPorInv.get(c.id) || [],
      ...(fuera.has(c.id) ? { fuera_zona: true } : {}),
    }));
}

// ─── Config ───────────────────────────────────────────────────────────────────

export function nuevoToken(): string {
  return crypto.randomBytes(24).toString('hex');
}

export async function getConfig(propuestaId: number) {
  return prisma.propuesta_disponibilidad.findUnique({ where: { propuesta_id: propuestaId } });
}

export async function getConfigPorToken(token: string) {
  if (!/^[a-f0-9]{16,64}$/i.test(token || '')) return null;
  return prisma.propuesta_disponibilidad.findUnique({ where: { token } });
}

export function limpiarCsv(valor: unknown, validos: readonly string[]): string | undefined {
  if (valor == null) return undefined;
  const arr = Array.isArray(valor) ? valor : String(valor).split(',');
  return arr.map((v) => String(v).trim()).filter((v) => validos.includes(v)).join(',');
}

// ─── Estado compartido (panel interno y vista del cliente) ───────────────────

export interface EstadoCircuito {
  cara: CaraRow;
  etiqueta: string;
  cantidadBase: number;
  cantidadObjetivo: number;
  cantidadOriginal: number | null; // si el cliente cambió la cantidad y ya se envió
  disponibles: PiezaDisponible[];
  seleccion: number[]; // inventarios.id elegidos por el cliente (en curso)
}

/** Calcula por circuito: disponibles, selección en curso y cantidad objetivo. */
export async function estadoCircuitos(propuestaId: number): Promise<EstadoCircuito[]> {
  const caras = await getCarasPropuesta(propuestaId);
  const carasIdsPropuesta = (await prisma.solicitudCaras.findMany({
    where: { idquote: String(propuestaId) }, select: { id: true },
  })).map((c) => c.id);
  const [sels, cants] = await Promise.all([
    prisma.propuesta_disponibilidad_sel.findMany({ where: { propuesta_id: propuestaId } }),
    prisma.propuesta_disponibilidad_cant.findMany({ where: { propuesta_id: propuestaId } }),
  ]);
  const reservadosPorCara = await inventariosReservadosPorCara(caras.map((c) => c.id));
  const out: EstadoCircuito[] = [];
  for (const cara of caras) {
    const conservar = new Set<number>([
      ...sels.filter((s) => s.solicitudCaras_id === cara.id).map((s) => s.inventario_id),
      ...(reservadosPorCara.get(cara.id) || []),
    ]);
    const disponibles = await disponiblesCara(cara, carasIdsPropuesta, conservar);
    const cant = cants.find((c) => c.solicitudCaras_id === cara.id);
    const base = cantidadBaseCara(cara);
    out.push({
      cara,
      etiqueta: etiquetaCara(cara),
      cantidadBase: base,
      cantidadObjetivo: cant ? cant.cantidad_cliente : base,
      cantidadOriginal: cant && cant.cantidad_original !== cant.cantidad_cliente ? cant.cantidad_original : null,
      disponibles,
      seleccion: sels.filter((s) => s.solicitudCaras_id === cara.id).map((s) => s.inventario_id),
    });
  }
  return out;
}

/** inventarios.id reservados (vivos) por circuito. */
async function inventariosReservadosPorCara(caraIds: number[]): Promise<Map<number, number[]>> {
  const out = new Map<number, number[]>();
  if (!caraIds.length) return out;
  const rows = await prisma.$queryRawUnsafe<Array<{ cara: number; inv: number | null }>>(
    `SELECT r.solicitudCaras_id AS cara, COALESCE(ei.inventario_id, r.inventario_id) AS inv
       FROM reservas r LEFT JOIN espacio_inventario ei ON ei.id = r.inventario_id
      WHERE r.deleted_at IS NULL AND r.solicitudCaras_id IN (${caraIds.map(() => '?').join(',')})`,
    ...caraIds,
  );
  for (const r of rows) {
    if (r.inv == null) continue;
    const k = Number(r.cara);
    const arr = out.get(k) || [];
    arr.push(Number(r.inv));
    out.set(k, arr);
  }
  return out;
}

// ─── Reservas de la propuesta (confirmar y sustituir) ────────────────────────

export interface ReservaPanel {
  reserva_id: number;
  solicitudCaras_id: number;
  inventario_id: number | null; // inventarios.id (pieza)
  espacio_id: number;
  codigo_unico: string | null;
  ubicacion: string | null;
  plaza: string | null;
  estatus: string;
  ocupado: boolean; // otra campaña se lo llevó en firme → hay que sustituir
  fuera_zona: boolean; // cambiaron los pines del circuito y la pieza quedó fuera (no se libera sola)
}

export async function reservasPropuesta(propuestaId: number): Promise<ReservaPanel[]> {
  const caras = await prisma.solicitudCaras.findMany({
    where: { idquote: String(propuestaId) },
    select: { id: true, inicio_periodo: true, fin_periodo: true, zona_mapa: true },
  });
  if (!caras.length) return [];
  const zonas = new Map(caras.map((c) => [c.id, parseZona(c.zona_mapa)]));
  const caraIds = caras.map((c) => c.id);
  const rows = await prisma.$queryRawUnsafe<Array<{
    reserva_id: number; solicitudCaras_id: number; espacio_id: number; inventario_id: number | null;
    codigo_unico: string | null; ubicacion: string | null; plaza: string | null; estatus: string;
    latitud: number | null; longitud: number | null;
  }>>(
    `SELECT r.id AS reserva_id, r.solicitudCaras_id, r.inventario_id AS espacio_id,
            COALESCE(ei.inventario_id, i2.id) AS inventario_id,
            COALESCE(i.codigo_unico, i2.codigo_unico) AS codigo_unico,
            COALESCE(i.ubicacion, i2.ubicacion) AS ubicacion,
            COALESCE(i.plaza, i2.plaza) AS plaza,
            COALESCE(i.latitud, i2.latitud) AS latitud,
            COALESCE(i.longitud, i2.longitud) AS longitud,
            r.estatus
       FROM reservas r
       LEFT JOIN espacio_inventario ei ON ei.id = r.inventario_id
       LEFT JOIN inventarios i ON i.id = ei.inventario_id
       LEFT JOIN inventarios i2 ON ei.id IS NULL AND i2.id = r.inventario_id
      WHERE r.deleted_at IS NULL AND r.solicitudCaras_id IN (${caraIds.map(() => '?').join(',')})
      ORDER BY r.solicitudCaras_id, r.id`,
    ...caraIds,
  );

  // Ocupado = el espacio quedó en firme para OTRA propuesta en el periodo del circuito.
  const out: ReservaPanel[] = [];
  const bloqueadosPorCara = new Map<number, Set<number>>();
  for (const c of caras) {
    bloqueadosPorCara.set(c.id, await getEspaciosBloqueados({
      fechaInicio: c.inicio_periodo, fechaFin: c.fin_periodo, excludeCaraIds: caraIds,
    }));
  }
  for (const r of rows) {
    const espacio = Number(r.espacio_id);
    out.push({
      reserva_id: Number(r.reserva_id),
      solicitudCaras_id: Number(r.solicitudCaras_id),
      espacio_id: espacio,
      inventario_id: r.inventario_id != null ? Number(r.inventario_id) : null,
      codigo_unico: r.codigo_unico,
      ubicacion: r.ubicacion,
      plaza: r.plaza,
      estatus: r.estatus,
      ocupado: esEstatusTentativo(r.estatus) && !!bloqueadosPorCara.get(Number(r.solicitudCaras_id))?.has(espacio),
      fuera_zona: !dentroDeZona(r.latitud, r.longitud, zonas.get(Number(r.solicitudCaras_id)) ?? null),
    });
  }
  return out;
}

// ─── Ajustes después de la selección (reabrir al cliente) ────────────────────

/** Folio que se ve en el listado de propuestas (id de campaña si ya existe). */
export async function folioPropuesta(propuestaId: number): Promise<number> {
  const cot = await prisma.cotizacion.findFirst({ where: { id_propuesta: propuestaId }, select: { id: true } });
  if (!cot) return propuestaId;
  const cm = await prisma.campania.findFirst({ where: { cotizacion_id: cot.id }, select: { id: true } });
  return cm?.id ?? propuestaId;
}

/** Estatus de campaña que ya no admiten cambios de inventario. */
const CAMPANIA_NO_VIVA = ['inactiva', 'rechazada', 'cancelada', 'finalizada'];

/**
 * Campaña viva de la propuesta (la que ya pasó a ventas y sigue en curso).
 * Toda propuesta trae una fila en `campania` con estatus "inactiva" hasta el
 * pase a ventas: esa no cuenta. Con campaña viva la disponibilidad sigue
 * abierta para completar circuitos o atender circuitos nuevos.
 */
export async function campaniaDePropuesta(propuestaId: number): Promise<{ id: number; nombre: string; status: string } | null> {
  const cot = await prisma.cotizacion.findFirst({ where: { id_propuesta: propuestaId }, select: { id: true } });
  if (!cot) return null;
  const cm = await prisma.campania.findFirst({ where: { cotizacion_id: cot.id }, select: { id: true, nombre: true, status: true } });
  if (!cm || CAMPANIA_NO_VIVA.includes((cm.status || '').trim().toLowerCase())) return null;
  return { id: cm.id, nombre: cm.nombre, status: cm.status };
}

/** Selección del cliente = lo que ya está reservado en la propuesta. */
async function seleccionDesdeReservas(propuestaId: number) {
  const reservas = await reservasPropuesta(propuestaId);
  const vistos = new Set<string>();
  const sel: { propuesta_id: number; solicitudCaras_id: number; inventario_id: number }[] = [];
  for (const r of reservas) {
    if (r.inventario_id == null) continue;
    const k = `${r.solicitudCaras_id}:${r.inventario_id}`;
    if (vistos.has(k)) continue;
    vistos.add(k);
    sel.push({ propuesta_id: propuestaId, solicitudCaras_id: r.solicitudCaras_id, inventario_id: r.inventario_id });
  }
  return sel;
}

/** Al encender el switch en una campaña: lo ya vendido aparece marcado al cliente. */
export async function sembrarSeleccion(propuestaId: number): Promise<void> {
  const sel = await seleccionDesdeReservas(propuestaId);
  await prisma.$transaction([
    prisma.propuesta_disponibilidad_sel.deleteMany({ where: { propuesta_id: propuestaId } }),
    prisma.propuesta_disponibilidad_cant.deleteMany({ where: { propuesta_id: propuestaId } }),
    ...(sel.length ? [prisma.propuesta_disponibilidad_sel.createMany({ data: sel, skipDuplicates: true })] : []),
  ]);
}

/**
 * Regresa la vista del cliente a "elegir" sin perder lo ya reservado: la
 * selección se reconstruye con las reservas actuales de la propuesta, así el
 * cliente ve lo que ya tiene marcado y solo completa (o cambia) lo que falta.
 */
export async function reabrirSeleccion(propuestaId: number): Promise<void> {
  const sel = await seleccionDesdeReservas(propuestaId);
  await prisma.$transaction([
    prisma.propuesta_disponibilidad_sel.deleteMany({ where: { propuesta_id: propuestaId } }),
    // La cantidad que eligió el cliente ya quedó en el circuito; desde aquí manda el circuito.
    prisma.propuesta_disponibilidad_cant.deleteMany({ where: { propuesta_id: propuestaId } }),
    ...(sel.length ? [prisma.propuesta_disponibilidad_sel.createMany({ data: sel, skipDuplicates: true })] : []),
    prisma.propuesta_disponibilidad.update({ where: { propuesta_id: propuestaId }, data: { estado: 'enviada' } }),
  ]);
}

/**
 * Si la selección ya llegó pero a la propuesta le faltan espacios (se quitaron
 * reservas o se agregó un circuito), la vista vuelve a abrirse al cliente.
 * Devuelve true si la reabrió.
 */
export async function sincronizarAjustes(propuestaId: number): Promise<boolean> {
  const config = await getConfig(propuestaId);
  if (!config?.activo || config.estado !== 'seleccion_recibida') return false;
  const caras = await getCarasPropuesta(propuestaId);
  if (!caras.length) return false;
  const conteo = await prisma.reservas.groupBy({
    by: ['solicitudCaras_id'],
    where: { deleted_at: null, solicitudCaras_id: { in: caras.map((c) => c.id) } },
    _count: { _all: true },
  });
  const cortas = caras.filter((c) => (conteo.find((x) => x.solicitudCaras_id === c.id)?._count._all ?? 0) < cantidadBaseCara(c));
  if (!cortas.length) return false;
  // Solo se reabre si el cliente de verdad puede completar algo: si el circuito
  // ya tiene todo lo que hay disponible, no tiene caso (evita un ciclo de reabrir).
  const reservas = await reservasPropuesta(propuestaId);
  const carasIds = caras.map((c) => c.id);
  let puedeCompletar = false;
  for (const c of cortas) {
    const deOtros = new Set(reservas.filter((r) => r.solicitudCaras_id !== c.id).map((r) => r.inventario_id));
    const alcanzable = (await disponiblesCara(c, carasIds)).filter((p) => !deOtros.has(p.id)).length;
    const tiene = reservas.filter((r) => r.solicitudCaras_id === c.id).length;
    if (tiene < Math.min(cantidadBaseCara(c), alcanzable)) { puedeCompletar = true; break; }
  }
  if (!puedeCompletar) return false;
  await reabrirSeleccion(propuestaId);
  emitirCambio(propuestaId, config.token, 'ajuste');
  return true;
}

// ─── Crear reservas desde la selección del cliente ───────────────────────────

/** Reserva una pieza (inventarios.id) para un circuito usando su primer espacio libre. */
export async function reservarPieza(opts: {
  propuestaId: number;
  clienteId: number;
  cara: CaraRow;
  pieza: PiezaDisponible;
  excludeCaraIds: number[];
  espaciosUsados: Set<number>;
  tipoPeriodo: string | null | undefined;
  /** En una campaña ya vendida lo que se agrega entra como vendido. */
  vendido?: boolean;
}): Promise<{ ok: true; reservaId: number } | { ok: false; motivo: string }> {
  const { cara, pieza, excludeCaraIds, espaciosUsados } = opts;
  const espacioId = pieza.espaciosLibres.find((e) => !espaciosUsados.has(e));
  if (!espacioId) return { ok: false, motivo: 'Sin espacio libre en el periodo' };
  const esMensual = PERIODOS_LIBRES || opts.tipoPeriodo === 'mensual';
  const calendario = await resolverCalendarioReserva(prisma, cara.inicio_periodo, cara.fin_periodo, esMensual);
  const bonif = esCaraBonificada(cara);
  const estatus = opts.vendido ? (bonif ? 'Vendido bonificado' : 'Vendido') : (bonif ? 'Bonificado' : 'Reservado');
  const r = await createReservaConLock({
    inventario_id: espacioId,
    calendario_id: calendario.id,
    cliente_id: opts.clienteId,
    solicitudCaras_id: cara.id,
    estatus,
    estatus_original: estatus,
    arte_aprobado: 'Pendiente',
    comentario_rechazo: '',
    fecha_testigo: new Date(),
    imagen_testigo: '',
    instalado: false,
    tarea: '',
    grupo_completo_id: null,
  }, cara.inicio_periodo, cara.fin_periodo, excludeCaraIds, pieza.id);
  if (!r.ok) return { ok: false, motivo: r.reason === 'BLOCKED' ? 'Inventario bloqueado' : 'Se ocupó en el periodo' };
  espaciosUsados.add(espacioId);
  return { ok: true, reservaId: r.reserva.id };
}

// ─── Notificaciones / chat ───────────────────────────────────────────────────

/** Ids de usuarios asignados a la propuesta (+ creador de la cotización). */
export async function destinatariosPropuesta(propuestaId: number, excluirUserId?: number): Promise<number[]> {
  const prop = await prisma.propuesta.findUnique({ where: { id: propuestaId }, select: { id_asignado: true, solicitud_id: true } });
  if (!prop) return [];
  const ids = new Set<number>();
  (prop.id_asignado || '').split(',').forEach((s) => { const n = parseInt(s.trim(), 10); if (!Number.isNaN(n)) ids.add(n); });
  const sol = await prisma.solicitud.findUnique({ where: { id: prop.solicitud_id }, select: { usuario_id: true } });
  if (sol?.usuario_id) ids.add(sol.usuario_id);
  if (excluirUserId) ids.delete(excluirUserId);
  return [...ids];
}

export async function notificarPropuesta(propuestaId: number, titulo: string, descripcion: string, opts: { categoria?: string; autor?: string; autorId?: number } = {}) {
  const prop = await prisma.propuesta.findUnique({ where: { id: propuestaId }, select: { solicitud_id: true } });
  if (!prop) return;
  const now = new Date();
  for (const uid of await destinatariosPropuesta(propuestaId, opts.autorId)) {
    try {
      await prisma.tareas.create({
        data: {
          titulo,
          descripcion,
          tipo: 'Notificación',
          categoria: opts.categoria || 'general',
          estatus: 'Pendiente',
          id_responsable: uid,
          asignado: opts.autor || 'Cliente',
          id_asignado: opts.autorId ? String(opts.autorId) : '',
          id_solicitud: String(prop.solicitud_id),
          id_propuesta: String(propuestaId),
          fecha_inicio: now,
          fecha_fin: now,
          responsable: '',
        },
      });
    } catch (err) {
      console.error('[disponibilidad] notificación falló:', err);
    }
  }
}

export async function listarChat(propuestaId: number) {
  return prisma.propuesta_chat.findMany({ where: { propuesta_id: propuestaId }, orderBy: { id: 'asc' } });
}

/** Avisa a los dos lados (panel de la propuesta y vista del cliente) que algo cambió. */
export function emitirCambio(propuestaId: number, token: string | null | undefined, motivo: string, extra: Record<string, unknown> = {}) {
  const payload = { propuestaId, motivo, ...extra };
  emitToPropuesta(propuestaId, SOCKET_EVENTS.DISPONIBILIDAD_ACTUALIZADA, payload);
  emitToPropuestas(SOCKET_EVENTS.PROPUESTA_ACTUALIZADA, { propuestaId });
  if (token) emitToDisponibilidad(token, SOCKET_EVENTS.DISPONIBILIDAD_ACTUALIZADA, { motivo });
}

export function emitirChat(propuestaId: number, token: string | null | undefined, mensaje: unknown) {
  emitToPropuesta(propuestaId, SOCKET_EVENTS.PROPUESTA_CHAT_NUEVO, { propuestaId, mensaje });
  if (token) emitToDisponibilidad(token, SOCKET_EVENTS.PROPUESTA_CHAT_NUEVO, { mensaje });
}
