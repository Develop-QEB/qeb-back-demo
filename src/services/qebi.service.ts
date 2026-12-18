/**
 * QEBI del demo — reportes (Embudo, Variaciones e impacto, Objetivos) calculados
 * con los datos VIVOS de la BD del demo. Port de bi-back (reportes.service,
 * historial.service, resumenVentas.service) sin la vista V_APS_Globales:
 *
 *  - "Venta" (V_APS emulada) = reservas VIVAS en estatus firme (ESTATUS_FIRME:
 *    Vendido, Vendido bonificado, Con Arte, Sin Arte). Una fila por cara, ligada
 *    a su circuito (solicitudCaras) → propuesta → solicitud (cliente, asesor…).
 *    Monto por cara = tarifa publicada de la cara × (1 − descuento %) del circuito
 *    cuando el circuito cobra por inventario; si no, costo del circuito / caras.
 *    Las bonificadas no cobran. Año/mes = periodo del circuito (mes en que termina,
 *    como QEB); semana y catorcena = inicio del periodo.
 *  - El demo maneja periodos por fechas libres: la "catorcena" es el bloque de 14
 *    días del año (1–26) en que cae la fecha.
 *  - El demo no tiene autorizaciones de Dirección: conDG = 0.
 *  - Objetivos: el demo no tiene tabla de objetivos → vacíos (los setters no guardan).
 *
 * Solo SELECT y con parámetros. Los datos del demo son pocos, así que se leen
 * una vez por ráfaga (caché de 3 s) y se agregan en memoria.
 */
import prisma from '../utils/prisma';
import { ESTATUS_FIRME } from './inventario-bloqueo.service';

// ───────────────────────── Tipos (contrato con el front de QEBI) ─────────────────────────

export interface FiltrosReporte {
  anio: number;
  mes?: number | null;
  plaza?: string | null;
  formato?: string | null;
  mueble?: string | null;
  cliente?: string | null;
  asesor?: string | null;
  meses?: number[];
  catorcenas?: number[];
  semanas?: number[];
  bases?: string[];
  tipos?: string[];
  muebles?: string[];
  digital?: string[];
  plazas?: string[];
  clientes?: string[];
  asesores?: string[];
}
export type Dimension = 'plaza' | 'digital' | 'asesor' | 'cliente' | 'mueble' | 'categoria' | 'marca' | 'producto';
export type Periodo = 'mes' | 'catorcena' | 'semana';
type CategoriaAccion = 'eliminacion' | 'autorizacion' | 'rechazo' | 'cambio_estado' | 'asignacion' | 'creacion' | 'post_sap' | 'otro';
interface ConteoNombre { id?: number; nombre: string; valor: number; eventos: number }

export interface EventoHistorial {
  id: number; fecha: string; tipo: string; accion: string; categoria: CategoriaAccion;
  usuario: string | null; refId: number | null; campania: string | null;
  caras: number; monto: number | null;
  estadoAntes: string | null; estadoDespues: string | null;
  carasAntes: number | null; carasDespues: number | null;
  invAntes: number | null; invDespues: number | null;
  descripcion: string; tipoEdicion?: string; caraIds?: number[]; articulos?: string[];
  unidad?: 'caras' | 'impresiones'; formatoDetalle?: string | null; periodoDetalle?: string | null;
  tarifaAntes?: number | null; tarifaDespues?: number | null;
  cambioCaras?: boolean; cambioTarifa?: boolean;
  periodoAntes?: string | null; periodoDespues?: string | null; viaAutorizacion?: boolean;
  cliente?: string | null; asesor?: string | null; marca?: string | null; status?: string | null;
  plazas?: string[]; formatos?: string[]; muebles?: string[]; base?: string | null; tieneAps?: boolean;
}

// ───────────────────────── Carga de datos ─────────────────────────

interface Sol { id: number; fecha: Date | null; status: string | null; cliente: string | null; asesor: string | null; marca: string | null; producto: string | null; categoria: string | null; base: string | null }
interface Prop { id: number; solicitudId: number | null; fecha: Date | null; status: string | null; inversion: number; descripcion: string | null }
interface Camp { id: number; propuestaId: number | null; nombre: string; status: string | null; totalCaras: number; inicio: Date | null; fin: Date | null; aprobacion: Date | null; updated: Date | null }
interface Circ { id: number; quote: number; articulo: string | null; estados: string | null; tipo: string | null; formato: string | null; caras: number; costo: number; tarifa: number; descuento: number; modo: string | null; inicio: Date | null; fin: Date | null }
interface Venta {
  anio: number; mes: number; catorcena: number; semana: number; fecha: Date;
  plaza: string | null; digital: string; mueble: string | null; tipo: string;
  cliente: string | null; asesor: string | null; marca: string | null; producto: string | null; categoria: string | null;
  monto: number; caras: number; quote: number; circuitoId: number; aps: boolean;
}
interface RowEvento { id: number; tipo: string; ref_id: number | null; accion: string; fecha_hora: Date; detalles: string | null }

interface Datos {
  sol: Map<number, Sol>;
  prop: Map<number, Prop>;
  propDeSol: Map<number, Prop>;
  camp: Camp[];
  campDeProp: Map<number, Camp>;
  circ: Circ[];
  circDeQuote: Map<number, Circ[]>;
  ventas: Venta[];
  hist: RowEvento[];
  apsCirc: Set<number>;
}

const n = (v: unknown): number => {
  if (v == null) return 0;
  const x = typeof v === 'string' ? Number(v.replace(/[^\d.-]/g, '')) : Number(v);
  return Number.isFinite(x) ? x : 0;
};
const s = (v: unknown): string | null => (v == null || String(v).trim() === '' ? null : String(v).trim());
const fecha = (v: unknown): Date | null => {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isFinite(d.getTime()) ? d : null;
};

/** Semana ISO (WEEK(fecha, 3) de MySQL). */
function semanaIso(d: Date): number {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dia = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dia);
  const ini = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t.getTime() - ini.getTime()) / 864e5 + 1) / 7);
}
/** Bloque de 14 días del año (1–26) en que cae la fecha. */
function catorcenaDe(d: Date): number {
  const ini = Date.UTC(d.getUTCFullYear(), 0, 1);
  const doy = Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ini) / 864e5);
  return Math.min(26, Math.floor(doy / 14) + 1);
}
const prefijo = (articulo: string | null): string => (String(articulo ?? '').split('-')[0] || '').trim().toUpperCase();

let cache: { t: number; p: Promise<Datos> } | null = null;

function cargar(): Promise<Datos> {
  if (cache && Date.now() - cache.t < 3000) return cache.p;
  const p = leer();
  cache = { t: Date.now(), p };
  p.catch(() => { cache = null; });
  return p;
}

async function leer(): Promise<Datos> {
  const firmes = [...ESTATUS_FIRME];
  const marcas = firmes.map(() => '?').join(',');
  const [solRows, propRows, campRows, circRows, resRows, histRows] = await Promise.all([
    prisma.$queryRawUnsafe<any[]>(
      `SELECT id, fecha, status, razon_social, asesor, marca_nombre, producto_nombre, categoria_nombre, sap_database
         FROM solicitud WHERE deleted_at IS NULL`),
    prisma.$queryRawUnsafe<any[]>(
      `SELECT id, solicitud_id, fecha, status, inversion, descripcion FROM propuesta WHERE deleted_at IS NULL`),
    prisma.$queryRawUnsafe<any[]>(
      `SELECT c.id, c.nombre, c.status, c.total_caras, c.fecha_inicio, c.fecha_fin, c.fecha_aprobacion, NULL AS updated_at,
              ct.id_propuesta
         FROM campania c LEFT JOIN cotizacion ct ON ct.id = c.cotizacion_id`),
    prisma.$queryRawUnsafe<any[]>(
      `SELECT id, idquote, articulo, estados, tipo, formato, caras, costo, tarifa_publica, descuento, modo_tarifa,
              inicio_periodo, fin_periodo
         FROM solicitudCaras`),
    prisma.$queryRawUnsafe<any[]>(
      `SELECT r.id, r.solicitudCaras_id, r.estatus, r.APS,
              i.plaza, i.mueble, i.tradicional_digital, i.tarifa_publica
         FROM reservas r
         LEFT JOIN espacio_inventario ei ON ei.id = r.inventario_id
         JOIN inventarios i ON i.id = COALESCE(ei.inventario_id, r.inventario_id)
        WHERE r.deleted_at IS NULL AND r.estatus IN (${marcas})`,
      ...firmes),
    prisma.$queryRawUnsafe<any[]>(
      `SELECT id, tipo, ref_id, accion, fecha_hora, detalles FROM historial ORDER BY id DESC LIMIT 5000`),
  ]);

  const sol = new Map<number, Sol>();
  for (const r of solRows) sol.set(Number(r.id), {
    id: Number(r.id), fecha: fecha(r.fecha), status: s(r.status), cliente: s(r.razon_social), asesor: s(r.asesor),
    marca: s(r.marca_nombre), producto: s(r.producto_nombre), categoria: s(r.categoria_nombre), base: s(r.sap_database),
  });
  const prop = new Map<number, Prop>();
  const propDeSol = new Map<number, Prop>();
  for (const r of propRows) {
    const p: Prop = { id: Number(r.id), solicitudId: r.solicitud_id == null ? null : Number(r.solicitud_id), fecha: fecha(r.fecha), status: s(r.status), inversion: n(r.inversion), descripcion: s(r.descripcion) };
    prop.set(p.id, p);
    if (p.solicitudId != null && sol.has(p.solicitudId)) {
      const prev = propDeSol.get(p.solicitudId);
      if (!prev || prev.id < p.id) propDeSol.set(p.solicitudId, p);
    }
  }
  const camp: Camp[] = campRows.map((r) => ({
    id: Number(r.id), propuestaId: r.id_propuesta == null ? null : Number(r.id_propuesta), nombre: String(r.nombre ?? `Campaña ${r.id}`),
    status: s(r.status), totalCaras: n(r.total_caras), inicio: fecha(r.fecha_inicio), fin: fecha(r.fecha_fin),
    aprobacion: fecha(r.fecha_aprobacion), updated: fecha(r.updated_at),
  }));
  const campDeProp = new Map<number, Camp>();
  for (const c of camp) if (c.propuestaId != null) campDeProp.set(c.propuestaId, c);

  const circ: Circ[] = circRows.map((r) => ({
    id: Number(r.id), quote: n(r.idquote), articulo: s(r.articulo), estados: s(r.estados), tipo: s(r.tipo), formato: s(r.formato),
    caras: n(r.caras), costo: n(r.costo), tarifa: n(r.tarifa_publica), descuento: Math.min(Math.max(n(r.descuento), 0), 100),
    modo: s(r.modo_tarifa), inicio: fecha(r.inicio_periodo), fin: fecha(r.fin_periodo),
  }));
  const circById = new Map(circ.map((c) => [c.id, c]));
  const circDeQuote = new Map<number, Circ[]>();
  for (const c of circ) {
    if (!circDeQuote.has(c.quote)) circDeQuote.set(c.quote, []);
    circDeQuote.get(c.quote)!.push(c);
  }

  const ventas: Venta[] = [];
  const apsCirc = new Set<number>();
  for (const r of resRows) {
    const c = circById.get(Number(r.solicitudCaras_id));
    if (!c) continue;
    const p = prop.get(c.quote);
    const so = p?.solicitudId != null ? sol.get(p.solicitudId) : undefined;
    const ini = c.inicio ?? c.fin;
    const fin = c.fin ?? c.inicio;
    if (!ini || !fin) continue;
    const bonificada = /onific/i.test(String(r.estatus ?? ''));
    const tarifaCara = n(r.tarifa_publica);
    const monto = bonificada ? 0
      : c.modo === 'inventario' && tarifaCara > 0 ? tarifaCara * (1 - c.descuento / 100)
      : c.caras > 0 ? c.costo / c.caras : c.tarifa * (1 - c.descuento / 100);
    if (r.APS != null && String(r.APS).trim() !== '') apsCirc.add(c.id);
    ventas.push({
      anio: fin.getUTCFullYear(), mes: fin.getUTCMonth() + 1, catorcena: catorcenaDe(ini), semana: semanaIso(ini), fecha: ini,
      plaza: s(r.plaza), digital: bonificada ? 'Bonificacion' : (s(r.tradicional_digital) ?? s(c.tipo) ?? 'Tradicional'),
      mueble: s(r.mueble), tipo: bonificada ? 'BF' : prefijo(c.articulo),
      cliente: so?.cliente ?? null, asesor: so?.asesor ?? null, marca: so?.marca ?? null, producto: so?.producto ?? null, categoria: so?.categoria ?? null,
      monto: Math.round(monto * 100) / 100, caras: 1, quote: c.quote, circuitoId: c.id, aps: r.APS != null,
    });
  }

  const hist: RowEvento[] = histRows.map((r) => ({
    id: Number(r.id), tipo: String(r.tipo ?? ''), ref_id: r.ref_id == null ? null : Number(r.ref_id),
    accion: String(r.accion ?? ''), fecha_hora: fecha(r.fecha_hora) ?? new Date(0), detalles: r.detalles == null ? null : String(r.detalles),
  }));

  return { sol, prop, propDeSol, camp, campDeProp, circ, circDeQuote, ventas, hist, apsCirc };
}

// ───────────────────────── Filtros ─────────────────────────

const multi = (arr?: string[], single?: string | null): string[] =>
  [...new Set([...(arr ?? []), ...(single ? [single] : [])].map((x) => String(x).trim()).filter(Boolean))];
const sinAcentos = (v: string) => v.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().trim();
const contiene = (texto: string | null | undefined, aguja: string) => !!texto && sinAcentos(texto).includes(sinAcentos(aguja));
const igual = (a: string | null | undefined, b: string) => !!a && sinAcentos(a) === sinAcentos(b);
const enteros = (a?: number[]) => (a ?? []).filter((x) => Number.isFinite(x));

/** Filtro sobre la venta emulada (equivale a vapsWhere de bi-back). */
function filtraVentas(v: Venta[], f: FiltrosReporte): Venta[] {
  const plazas = multi(f.plazas, f.plaza);
  const clientes = multi(f.clientes, f.cliente);
  const asesores = multi(f.asesores, f.asesor);
  const tipos = (f.tipos ?? []).map((t) => t.toUpperCase());
  const muebles = (f.muebles ?? []).filter(Boolean);
  const digital = (f.digital ?? []).filter(Boolean);
  const meses = enteros(f.meses), cats = enteros(f.catorcenas), sems = enteros(f.semanas);
  return v.filter((r) =>
    r.anio === f.anio
    && (!f.mes || r.mes === f.mes)
    && (!meses.length || meses.includes(r.mes))
    && (!cats.length || cats.includes(r.catorcena))
    && (!sems.length || sems.includes(r.semana))
    && (!plazas.length || plazas.some((p) => contiene(r.plaza, p)))
    && (!f.formato || igual(r.digital, f.formato))
    && (!f.mueble || contiene(r.mueble, f.mueble))
    && (!clientes.length || clientes.some((c) => igual(r.cliente, c)))
    && (!asesores.length || asesores.some((a) => igual(r.asesor, a)))
    && (!tipos.length || tipos.includes(r.tipo))
    && (!muebles.length || muebles.some((m) => contiene(r.mueble, m)))
    && (!digital.length || digital.some((d) => igual(r.digital, d))));
}

/** ¿El circuito cumple los filtros de plaza/formato/mueble/tipo? */
function circuitoCumple(c: Circ, f: FiltrosReporte): boolean {
  const plazas = multi(f.plazas, f.plaza);
  const tipos = (f.tipos ?? []).map((t) => t.toUpperCase());
  const muebles = (f.muebles ?? []).filter(Boolean);
  const digital = (f.digital ?? []).filter(Boolean);
  return (!plazas.length || plazas.some((p) => contiene(c.estados, p)))
    && (!f.formato || contiene(c.tipo, f.formato))
    && (!f.mueble || contiene(c.formato, f.mueble))
    && (!muebles.length || muebles.some((m) => contiene(c.formato, m)))
    && (!digital.length || digital.some((d) => igual(c.tipo, d)))
    && (!tipos.length || tipos.includes(prefijo(c.articulo)));
}
const filtraCircuito = (f: FiltrosReporte) =>
  !!(multi(f.plazas, f.plaza).length || f.formato || f.mueble || f.muebles?.length || f.digital?.length || f.tipos?.length);

/**
 * Filtro del pipeline (pipelineCond de bi-back) sobre la solicitud. El año cuenta
 * por la fecha de alta de la cotización O por el periodo de sus circuitos: en el
 * demo se cotiza hoy lo que se vende el año que entra, y así el Embudo y la venta
 * del mismo año cuadran.
 */
function cumplePipeline(d: Datos, so: Sol, f: FiltrosReporte, conMes = true): boolean {
  const p = d.propDeSol.get(so.id);
  const circs = p ? d.circDeQuote.get(p.id) ?? [] : [];
  const anioAlta = so.fecha?.getUTCFullYear();
  const enAnio = anioAlta === f.anio || circs.some((c) => c.inicio?.getUTCFullYear() === f.anio || c.fin?.getUTCFullYear() === f.anio);
  if (!enAnio) return false;
  if (conMes && f.mes && (so.fecha?.getUTCMonth() ?? -1) + 1 !== f.mes) return false;
  const clientes = multi(f.clientes, f.cliente);
  if (clientes.length && !clientes.some((c) => igual(so.cliente, c))) return false;
  const asesores = multi(f.asesores, f.asesor);
  if (asesores.length && !asesores.some((a) => igual(so.asesor, a))) return false;
  if (filtraCircuito(f) && !circs.some((c) => circuitoCumple(c, f))) return false;
  return true;
}

const MESES_ES = ['ENE', 'FEB', 'MAR', 'ABR', 'MAY', 'JUN', 'JUL', 'AGO', 'SEP', 'OCT', 'NOV', 'DIC'];
// Días entre dos fechas (≥ 0: la propuesta guarda solo la fecha, sin hora).
const dias = (a: Date | null | undefined, b: Date | null | undefined) =>
  a && b ? Math.max(0, (b.getTime() - a.getTime()) / 864e5) : null;
const prom = (xs: (number | null)[]): number | null => {
  const v = xs.filter((x): x is number => x != null && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};
const r1 = (x: number | null) => (x == null ? null : Math.round(x * 10) / 10);
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

// ───────────────────────── Reportes ─────────────────────────

export async function getAnios(): Promise<{ anios: number[]; ventas: number; actividad: number }> {
  const d = await cargar();
  const actual = new Date().getFullYear();
  const set = new Set<number>([actual]);
  const montoAnio = new Map<number, number>();
  for (const v of d.ventas) { set.add(v.anio); montoAnio.set(v.anio, (montoAnio.get(v.anio) ?? 0) + v.monto); }
  for (const so of d.sol.values()) if (so.fecha) set.add(so.fecha.getUTCFullYear());
  for (const c of d.circ) { if (c.inicio) set.add(c.inicio.getUTCFullYear()); if (c.fin) set.add(c.fin.getUTCFullYear()); }
  for (const h of d.hist) if (h.fecha_hora.getTime() > 0) set.add(h.fecha_hora.getUTCFullYear());
  const ventas = [...montoAnio.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0] ?? actual;
  const actividad = d.hist[0]?.fecha_hora.getUTCFullYear() ?? actual;
  return { anios: [...set].sort((a, b) => b - a), ventas, actividad };
}

export async function getEmbudo(f: FiltrosReporte) {
  const d = await cargar();
  const sols = [...d.sol.values()].filter((so) => cumplePipeline(d, so, f));
  const props = sols.map((so) => d.propDeSol.get(so.id)).filter((p): p is Prop => !!p);
  const camps = props.map((p) => d.campDeProp.get(p.id)).filter((c): c is Camp => !!c);
  const conteo = (xs: (string | null)[]): ConteoNombre[] => {
    const m = new Map<string, number>();
    for (const x of xs) if (x) m.set(x, (m.get(x) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([nombre, valor]) => ({ nombre, valor, eventos: valor }));
  };
  const sol = conteo(sols.map((x) => x.status));
  const prop = conteo(props.map((x) => x.status));
  const camp = conteo(camps.map((x) => x.status));
  const de = (c: ConteoNombre[], ...nombres: string[]) =>
    c.filter((x) => nombres.some((nn) => igual(x.nombre, nn))).reduce((a, b) => a + b.valor, 0);
  const total = sols.length;
  const etapa = (nombre: string, valor: number) => ({ nombre, valor, pct: total ? Math.round((valor / total) * 1000) / 10 : 0 });
  return {
    etapas: [
      etapa('Cotizaciones', total),
      etapa('Cotizaciones atendidas', de(sol, 'Atendida', 'Aprobada')),
      etapa('Propuestas aprobadas', de(prop, 'Aprobada', 'Liberada', 'Pase a ventas')),
      etapa('Campañas activas', de(camp, 'Aprobada', 'Por iniciar', 'Inicializada', 'Activa', 'En curso', 'finalizada')),
      etapa('Finalizadas', de(camp, 'finalizada')),
    ],
    solicitud: sol, propuesta: prop, campania: camp,
    totales: { solicitudes: total, propuestas: props.length, campanias: camps.length },
  };
}

export async function getCiclo(f: FiltrosReporte) {
  const d = await cargar();
  const pares = [...d.sol.values()].filter((so) => cumplePipeline(d, so, f))
    .map((so) => ({ so, p: d.propDeSol.get(so.id) })).filter((x): x is { so: Sol; p: Prop } => !!x.p);
  const solProp = Math.max(0, Math.round(prom(pares.map(({ so, p }) => dias(so.fecha, p.fecha))) ?? 0));
  const propAprob = Math.max(0, r1(prom(pares.map(({ p }) => dias(p.fecha, d.campDeProp.get(p.id)?.aprobacion)))) ?? 0);
  const aprobadas = pares.filter(({ p }) => d.campDeProp.get(p.id)?.aprobacion).length;
  return {
    etapas: [{ de: 'Cotización', a: 'Propuesta', dias: solProp }, { de: 'Propuesta', a: 'Campaña', dias: propAprob }],
    cicloTotalDias: Math.round((solProp + propAprob) * 10) / 10,
    conversionGlobalPct: pares.length ? Math.round((aprobadas / pares.length) * 1000) / 10 : 0,
    total: pares.length,
  };
}

/**
 * Tendencia del ciclo por mes de alta. "Atendido" = primer cambio de estado de la
 * propuesta a Atendido/a en el historial; si no lo hay, el alta de la propuesta
 * (en el demo, crear la propuesta es atender la cotización).
 */
export async function getCicloTendencia(f: FiltrosReporte) {
  const d = await cargar();
  const atendido = new Map<number, Date>();
  for (const h of d.hist) {
    if (h.tipo !== 'Propuesta' || h.accion !== 'Cambio de estado' || h.ref_id == null) continue;
    if (!/"despues":"Atendid| a "Atendid/.test(h.detalles ?? '')) continue;
    const prev = atendido.get(h.ref_id);
    if (!prev || prev > h.fecha_hora) atendido.set(h.ref_id, h.fecha_hora);
  }
  const acc = new Map<number, { sp: (number | null)[]; pa: (number | null)[]; t: (number | null)[]; n: number; nA: number }>();
  for (const so of d.sol.values()) {
    if (!cumplePipeline(d, so, f) || !so.fecha) continue;
    const p = d.propDeSol.get(so.id);
    if (!p) continue;
    const at = atendido.get(p.id) ?? p.fecha;
    const apr = d.campDeProp.get(p.id)?.aprobacion ?? null;
    const m = so.fecha.getUTCMonth() + 1;
    const a = acc.get(m) ?? { sp: [], pa: [], t: [], n: 0, nA: 0 };
    a.sp.push(dias(so.fecha, at)); a.pa.push(dias(at, apr)); a.t.push(dias(so.fecha, apr));
    a.n++; if (apr) a.nA++;
    acc.set(m, a);
  }
  return Array.from({ length: 12 }, (_, i) => {
    const a = acc.get(i + 1);
    return { mes: i + 1, solProp: a ? r1(prom(a.sp)) : null, propAprob: a ? r1(prom(a.pa)) : null, total: a ? r1(prom(a.t)) : null, n: a?.n ?? 0, nAprob: a?.nA ?? 0 };
  });
}

/** Propuestas por mes de alta y cuántas requirieron Dirección General (el demo no tiene: 0). */
export async function getPropuestasAutorizacion(f: FiltrosReporte) {
  const d = await cargar();
  const acc = new Map<number, number>();
  for (const so of d.sol.values()) {
    if (!cumplePipeline(d, so, f, false)) continue;
    const p = d.propDeSol.get(so.id);
    if (!p?.fecha || p.fecha.getUTCFullYear() !== f.anio) continue;
    const m = p.fecha.getUTCMonth() + 1;
    acc.set(m, (acc.get(m) ?? 0) + 1);
  }
  return [...acc.entries()].sort((a, b) => a[0] - b[0])
    .map(([mes, propuestas]) => ({ mes, etiqueta: MESES_ES[mes - 1], propuestas, conDG: 0, pctDG: 0 }));
}

export async function getCampanias(limit: number, f: FiltrosReporte) {
  const d = await cargar();
  const out = [];
  for (const so of d.sol.values()) {
    if (!cumplePipeline(d, so, f)) continue;
    const p = d.propDeSol.get(so.id);
    const c = p ? d.campDeProp.get(p.id) : undefined;
    if (!p || !c) continue;
    out.push({
      id: c.id, nombre: c.nombre, status: c.status, totalCaras: c.totalCaras, monto: p.inversion,
      fechaInicio: iso(c.inicio), fechaFin: iso(c.fin), fechaCreacion: iso(p.fecha), cliente: so.cliente, asesor: so.asesor,
    });
  }
  return out.sort((a, b) => b.id - a.id).slice(0, Math.min(Math.max(limit, 1), 200));
}

const DIM: Record<Dimension, (v: Venta) => string | null> = {
  plaza: (v) => v.plaza, digital: (v) => v.digital, asesor: (v) => v.asesor, cliente: (v) => v.cliente,
  mueble: (v) => v.mueble, categoria: (v) => v.categoria, marca: (v) => v.marca, producto: (v) => v.producto,
};
export const dimensionValida = (x: string): x is Dimension => x in DIM;

export async function getDistribucion(dim: Dimension, f: FiltrosReporte) {
  const d = await cargar();
  const m = new Map<string, { nombre: string; monto: number; caras: number; n: number }>();
  for (const v of filtraVentas(d.ventas, f)) {
    const k = DIM[dim](v);
    if (!k) continue;
    const e = m.get(k) ?? { nombre: k, monto: 0, caras: 0, n: 0 };
    e.monto += v.monto; e.caras += v.caras; e.n++;
    m.set(k, e);
  }
  return [...m.values()].filter((x) => x.monto > 0).sort((a, b) => b.monto - a.monto).slice(0, 30);
}

export async function getVentasPeriodo(periodo: Periodo, f: FiltrosReporte) {
  const d = await cargar();
  const m = new Map<number, { monto: number; caras: number }>();
  for (const v of filtraVentas(d.ventas, f)) {
    const k = periodo === 'mes' ? v.mes : periodo === 'catorcena' ? v.catorcena : v.semana;
    const e = m.get(k) ?? { monto: 0, caras: 0 };
    e.monto += v.monto; e.caras += v.caras;
    m.set(k, e);
  }
  return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([p, e]) => ({ periodo: p, monto: e.monto, caras: e.caras }));
}

/** Calendario de bloques de 14 días del año (el demo no usa catorcenas de QEB). */
export function getCatorcenas(anio: number) {
  const out = [];
  for (let c = 1; c <= 26; c++) {
    const ini = new Date(Date.UTC(anio, 0, 1 + (c - 1) * 14));
    const fin = c === 26 ? new Date(Date.UTC(anio, 11, 31)) : new Date(Date.UTC(anio, 0, (c - 1) * 14 + 14));
    out.push({ catorcena: c, ini: ini.toISOString().slice(0, 10), fin: fin.toISOString().slice(0, 10), etiqueta: `Cat ${c}` });
  }
  return out;
}

export async function getVentaTotal(f: FiltrosReporte): Promise<number> {
  const d = await cargar();
  return filtraVentas(d.ventas, f).reduce((a, v) => a + v.monto, 0);
}

/** Tarifas del pipeline: pública (lista) vs efectiva (cobrada) → descuento real. */
export async function getTarifas(f: FiltrosReporte) {
  const d = await cargar();
  let costo = 0, caras = 0, tpub = 0;
  for (const so of d.sol.values()) {
    if (!cumplePipeline(d, so, f)) continue;
    const p = d.propDeSol.get(so.id);
    for (const c of p ? d.circDeQuote.get(p.id) ?? [] : []) {
      if (c.caras <= 0 || !circuitoCumple(c, f)) continue;
      costo += c.costo; caras += c.caras; tpub += c.tarifa * c.caras;
    }
  }
  const efectiva = caras ? costo / caras : 0;
  const publica = caras ? tpub / caras : 0;
  return { efectiva, publica, descuentoPct: publica ? ((publica - efectiva) / publica) * 100 : 0, caras, monto: costo };
}

export async function getOpciones(anio: number) {
  const d = await cargar();
  const plaza = new Set<string>(), formato = new Set<string>(), mueble = new Set<string>(), cliente = new Set<string>(), asesor = new Set<string>();
  for (const c of d.circ) {
    String(c.estados ?? '').split(',').map((x) => x.trim()).filter(Boolean).forEach((x) => plaza.add(x));
    if (c.tipo) formato.add(c.tipo);
    String(c.formato ?? '').split(',').map((x) => x.trim()).filter(Boolean).forEach((x) => mueble.add(x));
  }
  for (const v of d.ventas) {
    if (v.anio !== anio) continue;
    if (v.mueble) mueble.add(v.mueble);
    if (v.cliente) cliente.add(v.cliente);
    if (v.asesor) asesor.add(v.asesor);
  }
  for (const so of d.sol.values()) {
    if (!cumplePipeline(d, so, { anio })) continue;
    if (so.cliente) cliente.add(so.cliente);
    if (so.asesor) asesor.add(so.asesor);
  }
  const orden = (x: Set<string>) => [...x].sort((a, b) => a.localeCompare(b));
  return { plaza: orden(plaza), formato: orden(formato), mueble: orden(mueble), cliente: orden(cliente), asesor: orden(asesor) };
}

// ───────────────────────── Resumen de ventas (Objetivos) ─────────────────────────

export async function getResumenVentas(f: { anio: number; mes?: number | null; asesor?: string | null; cliente?: string | null }) {
  const d = await cargar();
  const base: FiltrosReporte = { anio: f.anio, asesor: f.asesor ?? null, cliente: f.cliente ?? null };
  const actual = filtraVentas(d.ventas, base);
  const previo = filtraVentas(d.ventas, { ...base, anio: f.anio - 1 });
  const suma = (xs: Venta[], k: (v: Venta) => number, val: number) => xs.filter((v) => k(v) === val).reduce((a, v) => a + v.monto, 0);
  const venta = actual.reduce((a, v) => a + v.monto, 0);
  const caras = actual.length;
  const campanias = new Set(actual.map((v) => v.quote)).size;
  const porMes = Array.from({ length: 12 }, (_, i) => suma(actual, (v) => v.mes, i + 1));
  let acum = 0;
  const tendenciaVenta = porMes.map((x) => (acum += x));
  const semanas = [...new Set(actual.map((v) => v.semana))].sort((a, b) => a - b);
  const ventasPorSemana = semanas.map((w) => ({ semana: w, anio: f.anio, etiqueta: `Semana ${w}-${f.anio}`, monto: suma(actual, (v) => v.semana, w) }));
  const kpis = [
    { id: 'venta', titulo: 'Venta del año', valor: venta, objetivo: 0, tendencia: tendenciaVenta },
    { id: 'caras', titulo: 'Caras vendidas', valor: caras, objetivo: 0, tendencia: porMes.map((_, i) => actual.filter((v) => v.mes <= i + 1).length) },
    { id: 'ticket', titulo: 'Ticket promedio', valor: campanias ? venta / campanias : 0, objetivo: 0, tendencia: [] as number[] },
  ];
  return {
    actualizadoEn: new Date().toISOString(),
    promedioVentaSemanal: semanas.length ? venta / semanas.length : 0,
    kpis,
    ventasVsPpto: porMes.map((aps, i) => ({ mes: i + 1, etiqueta: MESES_ES[i], ppto: 0, aps })),
    ventasPorSemana,
    ventasPorCatorcena: Array.from({ length: 26 }, (_, i) => {
      const cat = i + 1;
      const ini = new Date(Date.UTC(f.anio, 0, 1 + i * 14));
      return { catorcena: cat, mes: ini.getUTCMonth() + 1, etiqueta: `CATORCENA ${String(cat).padStart(2, '0')}`, aps: suma(actual, (v) => v.catorcena, cat), anioAnterior: suma(previo, (v) => v.catorcena, cat) };
    }),
    ventasMensuales: porMes.map((aps, i) => ({ mes: i + 1, etiqueta: MESES_ES[i], aps, anioAnterior: suma(previo, (v) => v.mes, i + 1) })),
  };
}

export async function getAsesores(): Promise<string[]> {
  const d = await cargar();
  return [...new Set([...d.sol.values()].map((x) => x.asesor).filter((x): x is string => !!x))].sort((a, b) => a.localeCompare(b));
}
export async function getClientes(): Promise<string[]> {
  const d = await cargar();
  return [...new Set([...d.sol.values()].map((x) => x.cliente).filter((x): x is string => !!x))].sort((a, b) => a.localeCompare(b));
}

/** Marca de cambios para el refresco en vivo: último historial + reservas firmes/vivas. */
export async function getVersion(): Promise<string> {
  const [r] = await prisma.$queryRawUnsafe<any[]>(
    `SELECT (SELECT MAX(id) FROM historial) h,
            (SELECT COUNT(*) FROM reservas WHERE deleted_at IS NULL) rv,
            (SELECT MAX(id) FROM reservas) rm,
            (SELECT COUNT(*) FROM reservas WHERE deleted_at IS NULL AND estatus IN (${[...ESTATUS_FIRME].map(() => '?').join(',')})) rf,
            (SELECT COUNT(*) FROM solicitud WHERE deleted_at IS NULL) so,
            (SELECT COUNT(*) FROM campania) ca`,
    ...ESTATUS_FIRME);
  return [r?.h, r?.rv, r?.rm, r?.rf, r?.so, r?.ca].map((x) => String(x ?? 0)).join('.');
}

// ───────────────────────── Historial (port de historial.service) ─────────────────────────

function categorizar(tipo: string, accion: string): CategoriaAccion {
  const t = (tipo || '').toLowerCase();
  const a = (accion || '').toLowerCase();
  if (t.includes('rechazo') || a.includes('rechazo')) return 'rechazo';
  // En el demo no hay autorizaciones: "autorizacion_nueva_cara_*" es el alta de un
  // circuito y "autorizacion_cambio_*" una edición directa.
  if (t.startsWith('autorizacion_nueva_cara')) return 'creacion';
  if (t.startsWith('autorizacion_cambio')) return 'otro';
  if (t.startsWith('autorizacion') || a.startsWith('aprobación') || a.startsWith('aprobacion')) return 'autorizacion';
  if (a.includes('aps') || a.includes('odc')) return a.includes('post') ? 'post_sap' : 'asignacion';
  if (a.includes('eliminaci') || a.includes('remoci')) return 'eliminacion';
  if (a === 'cambio de estado') return 'cambio_estado';
  if (a.includes('asignaci')) return 'asignacion';
  if (a.includes('creaci') || a === 'inicio' || a.startsWith('creó')) return 'creacion';
  return 'otro';
}

function usuarioDeTexto(texto: string): string | null {
  const m = texto.match(
    /^([A-ZÁÉÍÓÚÑ][A-Za-zÁÉÍÓÚÑáéíóúñ.'-]+(?:\s+[A-ZÁÉÍÓÚÑ][A-Za-zÁÉÍÓÚÑáéíóúñ.'-]+){1,4})\s+(asignó|aprobó|creó|eliminó|posteó|removió|activó|rechazó|finalizó|editó|actualizó|bloqueó|agregó|modificó)/
  );
  return m ? m[1].replace(/\s+/g, ' ').trim() : null;
}

export function parseEvento(row: RowEvento): EventoHistorial {
  const categoria = categorizar(row.tipo, row.accion);
  let usuario: string | null = null;
  let caras = 0;
  let monto: number | null = null;
  let estadoAntes: string | null = null, estadoDespues: string | null = null;
  let carasAntes: number | null = null, carasDespues: number | null = null;
  let invAntes: number | null = null, invDespues: number | null = null;
  let campania: string | null = null;
  let descripcion = '';
  let caraIds: number[] | undefined;
  let cambioPeriodo = false, hayTarifaEdit = false, tieneCarasElim = false, altaCircuito = false;
  const articuloSet = new Set<string>();
  let formatoDetalle: string | null = null;
  let periodoDetalle: string | null = null;
  let tarifaAntes: number | null = null, tarifaDespues: number | null = null;
  let cambioCaras = false, cambioTarifa = false;
  let periodoAntes: string | null = null, periodoDespues: string | null = null;

  let json: any = null;
  const raw = row.detalles ?? '';
  if (raw.trim().startsWith('{') || raw.trim().startsWith('[')) {
    try { json = JSON.parse(raw); } catch { json = null; }
  }

  if (json && typeof json === 'object') {
    usuario = json.usuario ?? json.aprobadoPor ?? null;
    if (json['campaña']) campania = String(json['campaña']);
    else if (typeof json.campania === 'string') campania = json.campania;

    if (typeof json.reservas_eliminadas === 'number') caras = -Math.abs(json.reservas_eliminadas);
    if (typeof json.reservas_creadas === 'number') caras = Math.abs(json.reservas_creadas);
    if (typeof json.carasAprobadas === 'number')
      caras = categoria === 'rechazo' ? -Math.abs(json.carasAprobadas) : Math.abs(json.carasAprobadas);

    // Alta de un circuito (demo): suma sus caras y su inversión.
    if (json.cara && typeof json.cara === 'object' && String(row.tipo).startsWith('autorizacion_nueva_cara')) {
      const c = json.cara;
      altaCircuito = true;
      caras = Math.abs(n(c.caras));
      const costo = n(c.costo);
      carasAntes = 0; carasDespues = caras; cambioCaras = caras > 0;
      invAntes = 0; invDespues = costo;
      if (costo !== 0) monto = costo;
      const id = Number(c.id);
      if (Number.isFinite(id) && id > 0) caraIds = [id];
      if (c.articulo) articuloSet.add(String(c.articulo).trim());
      if (c.formato) formatoDetalle = String(c.formato).trim();
      if (c.catorcena || c.inicio_periodo) periodoDetalle = String(c.catorcena ?? c.inicio_periodo);
      if (c.tarifa != null || c.tarifa_publica != null) { tarifaAntes = 0; tarifaDespues = n(c.tarifa ?? c.tarifa_publica); }
    }

    if (Array.isArray(json.caras_eliminadas) && json.caras_eliminadas.length) {
      tieneCarasElim = true;
      let cE = 0, mE = 0;
      const ids: number[] = [];
      for (const c of json.caras_eliminadas) {
        cE += n(c?.caras); mE += n(c?.costo);
        const id = Number(c?.id);
        if (Number.isFinite(id) && id > 0) ids.push(id);
        if (c?.articulo) articuloSet.add(String(c.articulo).trim());
        if (c?.formato && !formatoDetalle) formatoDetalle = String(c.formato).trim();
      }
      if (cE > 0) { caras = -Math.abs(cE); carasAntes = cE; carasDespues = 0; cambioCaras = true; }
      if (mE > 0) { monto = -Math.abs(mE); invAntes = mE; invDespues = 0; }
      if (ids.length) caraIds = [...new Set([...(caraIds ?? []), ...ids])];
    }

    if (Array.isArray(json.circuitos) && json.circuitos.length) {
      let cC = 0, mC = 0;
      for (const c of json.circuitos) {
        if (c?.articulo) articuloSet.add(String(c.articulo).trim());
        if (c?.formato && !formatoDetalle) formatoDetalle = String(c.formato).trim();
        cC += n(c?.caras); mC += n(c?.inversion);
      }
      if (!tieneCarasElim && categoria === 'eliminacion') {
        if (cC > 0) caras = -Math.abs(cC);
        if (mC > 0) monto = -Math.abs(mC);
      }
    }

    if (Array.isArray(json.cambios)) {
      const campoDe = (c: any) => String(c?.campo ?? c?.label ?? '');
      const ids = [...new Set(json.cambios.map((c: any) => Number(c?.caraId)).filter((x: number) => Number.isFinite(x) && x > 0))] as number[];
      if (ids.length) caraIds = ids;
      const est = json.cambios.find((c: any) => /estado/i.test(campoDe(c)));
      if (est) { estadoAntes = est.antes ?? null; estadoDespues = est.despues ?? null; }
      for (const c of json.cambios) if (c?.articulo) articuloSet.add(String(c.articulo).trim());
      let cA = 0, cD = 0, iA = 0, iD = 0, hayCaras = false, hayInv = false;
      for (const c of json.cambios) {
        const campo = String(c?.campo ?? '').toLowerCase();
        const label = String(c?.label ?? '').toLowerCase();
        if (campo === 'caras' || label === 'caras') { cA += n(c.antes); cD += n(c.despues); hayCaras = true; }
        else if (campo === 'costo' || /inversi[oó]n/.test(label)) { iA += n(c.antes); iD += n(c.despues); hayInv = true; }
        else if (/per[ií]odo|catorcena|inicio|fin_periodo/.test(campo) || /per[ií]odo|catorcena/.test(label)) {
          cambioPeriodo = true;
          if (periodoAntes == null && periodoDespues == null) {
            const a = c?.antes != null ? String(c.antes).trim() : '';
            const dd = c?.despues != null ? String(c.despues).trim() : '';
            if ((a && a.toLowerCase() !== 'modificado') || (dd && dd.toLowerCase() !== 'modificado')) { periodoAntes = a || null; periodoDespues = dd || null; }
          }
        } else if (/tarifa/.test(campo) || /tarifa/.test(label)) {
          const ta = n(c.antes), td = n(c.despues);
          if (tarifaAntes == null) { tarifaAntes = ta; tarifaDespues = td; }
          if (ta !== td) cambioTarifa = true;
        }
      }
      if (hayCaras) { carasAntes = cA; carasDespues = cD; caras = cD - cA; cambioCaras = cA !== cD; }
      if (hayInv) { invAntes = iA; invDespues = iD; if (iD - iA !== 0) monto = iD - iA; }
      hayTarifaEdit = cambioTarifa;
    }
    if (cambioPeriodo && periodoAntes != null && periodoAntes === periodoDespues) cambioPeriodo = false;
    descripcion = describir(json, row, categoria, caras, campania, estadoAntes, estadoDespues, altaCircuito);
  } else {
    descripcion = String(raw).trim();
    usuario = usuarioDeTexto(descripcion) ?? usuarioDeTexto(row.accion);
  }

  const accLC = (row.accion || '').toLowerCase();
  const esRemocion = (accLC.includes('aps') || accLC.includes('odc')) && (accLC.includes('remoci') || accLC.includes('remov'));
  const esElimCircuito = tieneCarasElim || accLC.includes('circuito');
  let tipoEdicion: string;
  if (esRemocion) tipoEdicion = accLC.includes('odc') ? 'Remoción de ODC' : 'Remoción de APS';
  else if (altaCircuito) tipoEdicion = 'Alta de circuito';
  else if (categoria === 'eliminacion' && esElimCircuito) tipoEdicion = 'Eliminar circuito';
  else if (categoria === 'eliminacion') tipoEdicion = 'Baja de reservas';
  else if (categoria === 'rechazo') tipoEdicion = 'Rechazo';
  else if (cambioPeriodo) tipoEdicion = 'Cambio de periodo';
  else if (carasAntes != null && caras > 0) tipoEdicion = 'Alza de caras';
  else if (carasAntes != null && caras < 0) tipoEdicion = 'Baja de caras';
  else if (hayTarifaEdit) tipoEdicion = 'Edición de tarifa';
  else if (monto != null && monto !== 0) tipoEdicion = 'Edición de inversión';
  else if (categoria === 'autorizacion') tipoEdicion = 'Autorización';
  else if (categoria === 'cambio_estado') tipoEdicion = 'Cambio de estado';
  else if (categoria === 'creacion') tipoEdicion = 'Creación';
  else if (categoria === 'post_sap') tipoEdicion = 'POST a SAP';
  else tipoEdicion = 'Otro';

  const articulos = [...articuloSet];
  const esImpresion = articulos.length > 0 && articulos.every((a) => a.toUpperCase().startsWith('IM-') || a.toUpperCase() === 'IM');

  return {
    id: row.id, fecha: row.fecha_hora.toISOString(), tipo: row.tipo, accion: row.accion, categoria, usuario,
    refId: row.ref_id, campania, caras, monto, estadoAntes, estadoDespues, carasAntes, carasDespues, invAntes, invDespues,
    descripcion: descripcion || `${row.tipo} · ${row.accion}`, caraIds, articulos: articulos.length ? articulos : undefined,
    unidad: esImpresion ? 'impresiones' : 'caras', formatoDetalle, periodoDetalle, tarifaAntes, tarifaDespues,
    cambioCaras, cambioTarifa, periodoAntes, periodoDespues,
    viaAutorizacion: !!(json && typeof json === 'object' && json.via === 'autorización'), tipoEdicion,
  };
}

function describir(json: any, row: RowEvento, categoria: CategoriaAccion, caras: number, campania: string | null,
  antes: string | null, despues: string | null, alta: boolean): string {
  const quien = json.usuario ?? json.aprobadoPor ?? 'Alguien';
  const enCamp = campania ? ` de «${campania}»` : row.ref_id ? ` (${row.tipo} #${row.ref_id})` : '';
  if (alta) return row.accion || `${quien} agregó un circuito de ${Math.abs(caras)} cara(s)${enCamp}`;
  switch (categoria) {
    case 'eliminacion': return `${quien} quitó ${Math.abs(caras)} cara(s)${enCamp}`;
    case 'autorizacion': return `${quien} aprobó ${Math.abs(caras)} cara(s)${enCamp}`;
    case 'rechazo': return `${quien} rechazó ${Math.abs(caras)} cara(s)${enCamp}`;
    case 'cambio_estado': return `${quien} cambió estado: ${antes ?? '—'} → ${despues ?? '—'}${enCamp}`;
    case 'creacion': return caras > 0 ? `${quien} reservó ${caras} cara(s)${enCamp}` : `${quien} · ${row.accion}${enCamp}`;
    default: return `${quien} · ${row.accion}${enCamp}`;
  }
}

/** ref_id → propuesta (idquote). Los eventos de Campaña pueden traer el id de campaña o de propuesta. */
function quoteDe(d: Datos, e: { tipo: string; refId: number | null }): number | null {
  const r = Number(e.refId);
  if (!Number.isFinite(r) || r <= 0) return null;
  const tipo = e.tipo.toLowerCase();
  if (tipo === 'usuario') return null;
  if (tipo === 'campaña' || tipo === 'campana') {
    const c = d.camp.find((x) => x.id === r);
    if (c?.propuestaId != null) return c.propuestaId;
  }
  if (tipo === 'solicitud') return d.propDeSol.get(r)?.id ?? null;
  if (d.prop.has(r)) return r;
  const c = d.camp.find((x) => x.id === r);
  return c?.propuestaId ?? null;
}

function enriquecer(d: Datos, eventos: EventoHistorial[]): void {
  const circById = new Map(d.circ.map((c) => [c.id, c]));
  for (const e of eventos) {
    const q = quoteDe(d, e);
    const p = q != null ? d.prop.get(q) : undefined;
    const so = p?.solicitudId != null ? d.sol.get(p.solicitudId) : undefined;
    if (!e.campania && q != null) e.campania = d.campDeProp.get(q)?.nombre ?? p?.descripcion ?? null;
    if (so) { e.cliente = so.cliente; e.asesor = so.asesor; e.marca = so.marca; e.base = so.base; }
    if (p) e.status = p.status;
    const plazas = new Set<string>(), formatos = new Set<string>(), muebles = new Set<string>();
    const circs = (e.caraIds ?? []).map((id) => circById.get(id)).filter((c): c is Circ => !!c);
    const fuente = circs.length ? circs : q != null ? d.circDeQuote.get(q) ?? [] : [];
    for (const c of fuente) {
      String(c.estados ?? '').split(',').map((x) => x.trim()).filter(Boolean).forEach((x) => plazas.add(x));
      if (circs.length && c.tipo) formatos.add(c.tipo);
      if (circs.length) String(c.formato ?? '').split(',').map((x) => x.trim()).filter(Boolean).forEach((x) => muebles.add(x));
    }
    if (!muebles.size && e.formatoDetalle) e.formatoDetalle.split(',').map((x) => x.trim()).filter(Boolean).forEach((x) => muebles.add(x));
    e.plazas = [...plazas]; e.formatos = [...formatos]; e.muebles = [...muebles];
    e.tieneAps = (e.caraIds ?? []).some((id) => d.apsCirc.has(id));
    if (e.tipoEdicion === 'Cambio de periodo' && e.invAntes == null && q != null) {
      const t = (d.circDeQuote.get(q) ?? []).reduce((a, c) => a + c.costo, 0);
      e.invAntes = t; e.invDespues = t;
    }
  }
}

export interface FiltrosHistorial {
  categoria?: CategoriaAccion | null; campaniaId?: number | null; usuario?: string | null;
  soloImpacto?: boolean; desde?: string | null; hasta?: string | null; limit?: number;
}

export async function getEventos(f: FiltrosHistorial): Promise<EventoHistorial[]> {
  const d = await cargar();
  const desde = f.desde ? new Date(f.desde).getTime() : -Infinity;
  const hasta = f.hasta ? new Date(f.hasta).getTime() : Infinity;
  let ev = d.hist
    .filter((h) => (!f.campaniaId || h.ref_id === f.campaniaId)
      && h.fecha_hora.getTime() >= desde && h.fecha_hora.getTime() < hasta
      && (!f.usuario || (h.detalles ?? '').includes(f.usuario) || h.accion.includes(f.usuario)))
    .map(parseEvento);
  if (f.categoria) ev = ev.filter((e) => e.categoria === f.categoria);
  if (f.soloImpacto) ev = ev.filter((e) => e.caras !== 0 || e.monto);
  ev = ev.slice(0, Math.min(Math.max(f.limit || 100, 1), 1000));
  enriquecer(d, ev);
  return ev;
}

export async function getResumen(f: { desde?: string | null; hasta?: string | null }) {
  const d = await cargar();
  const hasta = f.hasta ?? new Date().toISOString();
  const desde = f.desde ?? new Date(Date.now() - 45 * 864e5).toISOString();
  const tD = new Date(desde).getTime(), tH = new Date(hasta).getTime();
  const evs = d.hist.filter((h) => h.fecha_hora.getTime() >= tD && h.fecha_hora.getTime() < tH).map(parseEvento);
  enriquecer(d, evs);
  const diasM = new Map<string, { fecha: string; eventos: number; carasAgregadas: number; carasQuitadas: number; neto: number }>();
  const cat = new Map<string, number>();
  const usuarios = new Map<string, number>();
  const quitadores = new Map<string, number>();
  const alzas = new Map<string, number>();
  const camps = new Map<string, number>();
  let carasAgregadas = 0, carasQuitadas = 0;
  for (const e of evs) {
    const k = e.fecha.slice(0, 10);
    const pd = diasM.get(k) ?? { fecha: k, eventos: 0, carasAgregadas: 0, carasQuitadas: 0, neto: 0 };
    pd.eventos++;
    if (e.caras > 0) { carasAgregadas += e.caras; pd.carasAgregadas += e.caras; }
    if (e.caras < 0) { carasQuitadas += -e.caras; pd.carasQuitadas += -e.caras; }
    pd.neto = pd.carasAgregadas - pd.carasQuitadas;
    diasM.set(k, pd);
    cat.set(e.categoria, (cat.get(e.categoria) ?? 0) + 1);
    if (e.usuario) {
      usuarios.set(e.usuario, (usuarios.get(e.usuario) ?? 0) + 1);
      if (e.caras < 0) quitadores.set(e.usuario, (quitadores.get(e.usuario) ?? 0) - e.caras);
      if (e.caras > 0) alzas.set(e.usuario, (alzas.get(e.usuario) ?? 0) + e.caras);
    }
    if (e.campania) camps.set(e.campania, (camps.get(e.campania) ?? 0) + 1);
  }
  const top = (m: Map<string, number>, k = 8) =>
    [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, k).map(([nombre, valor]) => ({ nombre, valor, eventos: valor }));
  const idCamp = (nombre: string) => d.camp.find((c) => c.nombre === nombre)?.id;
  return {
    actualizadoEn: new Date().toISOString(), desde, hasta, totalEventos: evs.length,
    carasAgregadas, carasQuitadas, netoCaras: carasAgregadas - carasQuitadas,
    autorizaciones: { total: 0, dg: 0, dcm: 0, rechazos: 0, carasAprobadas: 0 },
    porDia: [...diasM.values()].sort((a, b) => a.fecha.localeCompare(b.fecha)),
    porCategoria: top(cat, 10),
    topUsuarios: top(usuarios),
    topQuitadores: top(quitadores),
    topCampanias: top(camps).map((c) => ({ ...c, id: idCamp(c.nombre) })),
    variacionPorUsuario: [...new Set([...alzas.keys(), ...quitadores.keys()])]
      .map((nombre) => { const a = alzas.get(nombre) ?? 0, b = quitadores.get(nombre) ?? 0; return { nombre, alzas: a, bajas: b, neto: a - b }; })
      .sort((a, b) => Math.abs(b.neto) - Math.abs(a.neto)).slice(0, 10),
  };
}

export async function getContexto(refId: number) {
  const d = await cargar();
  const q = quoteDe(d, { tipo: 'Propuesta', refId });
  const p = q != null ? d.prop.get(q) : undefined;
  const so = p?.solicitudId != null ? d.sol.get(p.solicitudId) : undefined;
  const ids = new Set<number>([refId]);
  const c = q != null ? d.campDeProp.get(q) : undefined;
  if (q != null) ids.add(q);
  if (c) ids.add(c.id);
  const eventos = d.hist.filter((h) => h.ref_id != null && ids.has(h.ref_id)).slice(0, 300).map(parseEvento);
  enriquecer(d, eventos);
  return {
    refId, campania: c?.nombre ?? null, cliente: so?.cliente ?? null, asesor: so?.asesor ?? null, marca: so?.marca ?? null,
    status: p?.status ?? null, descripcion: p?.descripcion ?? null, inversion: p ? p.inversion : null, eventos,
  };
}

/** Campañas rechazadas/canceladas del rango (filtro "Rechazadas" de Variaciones). */
function campaniasRechazadas(d: Datos, tD: number, tH: number): EventoHistorial[] {
  return d.camp
    .filter((c) => /rechaz|cancel/i.test(c.status ?? ''))
    .filter((c) => { const t = (c.inicio ?? c.updated)?.getTime() ?? NaN; return t >= tD && t < tH; })
    .map((c) => {
      const p = c.propuestaId != null ? d.prop.get(c.propuestaId) : undefined;
      const inv = p?.inversion ?? 0;
      const cancel = /cancel/i.test(c.status ?? '');
      return {
        id: 900_000_000 + c.id, fecha: (c.inicio ?? c.updated ?? new Date()).toISOString(), tipo: 'Campaña',
        accion: cancel ? 'Campaña cancelada' : 'Campaña rechazada', categoria: 'rechazo' as CategoriaAccion,
        usuario: null, refId: c.id, campania: c.nombre, caras: -Math.abs(c.totalCaras), monto: inv > 0 ? -inv : 0,
        estadoAntes: null, estadoDespues: c.status, carasAntes: null, carasDespues: null,
        invAntes: inv > 0 ? inv : null, invDespues: inv > 0 ? 0 : null,
        descripcion: `${c.nombre} — ${c.status ?? 'Rechazada'}`, tipoEdicion: 'Rechazo',
        caraIds: (c.propuestaId != null ? d.circDeQuote.get(c.propuestaId) ?? [] : []).map((x) => x.id),
        cambioCaras: false, cambioTarifa: false,
      };
    });
}

export async function getImpacto(f: { anio?: number | null; desde?: string | null; hasta?: string | null }) {
  const d = await cargar();
  let desde: string, hasta: string;
  if (f.anio && Number.isFinite(f.anio)) { desde = `${f.anio}-01-01T00:00:00Z`; hasta = `${f.anio + 1}-01-01T00:00:00Z`; }
  else { hasta = f.hasta ?? new Date().toISOString(); desde = f.desde ?? new Date(Date.now() - 45 * 864e5).toISOString(); }
  const tD = new Date(desde).getTime(), tH = new Date(hasta).getTime();
  const log = d.hist
    .filter((h) => h.fecha_hora.getTime() >= tD && h.fecha_hora.getTime() < tH)
    .map(parseEvento)
    .filter((e) => e.categoria !== 'autorizacion'
      && ((e.monto != null && e.monto !== 0) || e.tipoEdicion === 'Eliminar circuito' || e.tipoEdicion === 'Cambio de periodo'));
  const ediciones = [...log.slice(0, 2000), ...campaniasRechazadas(d, tD, tH)];
  enriquecer(d, ediciones);
  const total = ediciones.reduce((a, e) => a + (e.monto ?? 0), 0);
  let mayor: EventoHistorial | null = null;
  for (const e of ediciones) if (!mayor || Math.abs(e.monto ?? 0) > Math.abs(mayor.monto ?? 0)) mayor = e;
  return {
    total, promedio: ediciones.length ? total / ediciones.length : 0, count: ediciones.length, mayor,
    puntos: ediciones.map((e) => ({ monto: e.monto ?? 0, caras: e.caras, campania: e.campania, usuario: e.usuario, fecha: e.fecha })),
    ediciones,
  };
}
