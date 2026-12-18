import prisma from '../utils/prisma';

/**
 * Métricas de audiencia (impactos, alcance, frecuencia). SERVICIO ÚNICO: toda
 * vista (buscador, reserva, compartir, disponibilidad, modales) pide las cifras
 * aquí; ningún front calcula por su cuenta.
 *
 * Reglas (documento "QEB · Métricas de audiencia", dic-2026):
 *  - Solo datos del operador por inventario (aud_impactos / aud_alcance), sin
 *    universo ni estimaciones.
 *  - Impactos: se suman.
 *  - Alcance: se suma como "alcance acumulado" (no descuenta a quien ve varios).
 *  - Frecuencia: impactos totales ÷ alcance acumulado. Nunca se suma.
 *  - Prorrateo por días (en mensual, días reales del mes) y por horas cuando la
 *    reserva tiene horario. Reserva menor a un periodo: el alcance se prorratea
 *    igual que los impactos. Mayor: el alcance se queda en el de un periodo y
 *    la frecuencia sube.
 *  - Digital: la pantalla se reparte entre sus spots (spots comprados ÷ spots
 *    de la pantalla) antes del prorrateo.
 *  - Por ubicación (default): cada cara guarda la cifra de su ubicación y se
 *    cuenta una vez por ubicación. Configurable: dividir entre caras o por cara.
 */

export type PeriodoBase = 'mensual' | 'catorcenal' | 'semanal' | 'diario';
export type TratamientoUbicacion = 'ubicacion' | 'dividir' | 'cara';

export interface ConfigAudiencia {
  periodo_base: PeriodoBase;
  tratamiento_ubicacion: TratamientoUbicacion;
  horas_operacion_digital: number;
  spots_por_pantalla: number;
  mostrar_en_compartir: boolean;
}

const CONFIG_DEFAULT: ConfigAudiencia = {
  periodo_base: 'mensual',
  tratamiento_ubicacion: 'ubicacion',
  horas_operacion_digital: 24,
  spots_por_pantalla: 1,
  mostrar_en_compartir: true,
};

export async function getConfigAudiencia(): Promise<ConfigAudiencia> {
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    'SELECT periodo_base, tratamiento_ubicacion, horas_operacion_digital, spots_por_pantalla, mostrar_en_compartir FROM audiencia_config ORDER BY id LIMIT 1',
  ).catch(() => []);
  const r = rows[0];
  if (!r) return { ...CONFIG_DEFAULT };
  return {
    periodo_base: (r.periodo_base as PeriodoBase) || CONFIG_DEFAULT.periodo_base,
    tratamiento_ubicacion: (r.tratamiento_ubicacion as TratamientoUbicacion) || CONFIG_DEFAULT.tratamiento_ubicacion,
    horas_operacion_digital: Number(r.horas_operacion_digital) > 0 ? Number(r.horas_operacion_digital) : 24,
    spots_por_pantalla: Number(r.spots_por_pantalla) > 0 ? Number(r.spots_por_pantalla) : 1,
    mostrar_en_compartir: Number(r.mostrar_en_compartir) !== 0,
  };
}

/** ¿El cliente ve las métricas en la vista compartir de esta propuesta? */
export async function mostrarAudienciaPropuesta(propuestaId: number, config?: ConfigAudiencia): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<Array<{ mostrar: number }>>(
    'SELECT mostrar FROM propuesta_audiencia WHERE propuesta_id = ?', propuestaId,
  ).catch(() => []);
  if (rows[0]) return Number(rows[0].mostrar) !== 0;
  return (config ?? await getConfigAudiencia()).mostrar_en_compartir;
}

export async function setMostrarAudienciaPropuesta(propuestaId: number, mostrar: boolean, usuarioId?: number | null): Promise<void> {
  await prisma.$executeRawUnsafe(
    `INSERT INTO propuesta_audiencia (propuesta_id, mostrar, usuario_id, updated_at) VALUES (?, ?, ?, NOW())
     ON DUPLICATE KEY UPDATE mostrar = VALUES(mostrar), usuario_id = VALUES(usuario_id), updated_at = NOW()`,
    propuestaId, mostrar ? 1 : 0, usuarioId ?? null,
  );
}

// ─── Entrada / salida ─────────────────────────────────────────────────────────

/** Una cara reservada (o seleccionada) con su periodo. */
export interface EntradaCara {
  inventario_id: number;
  inicio?: Date | string | null;
  fin?: Date | string | null;
  /** Digital: spots comprados de la pantalla (default 1). */
  spots?: number | null;
  hora_inicio?: string | null;
  hora_fin?: string | null;
  circuito_id?: number | null;
  circuito?: string | null;
}

const PREFIJOS_OPERACION: Record<string, string> = {
  RT: 'Renta', CT: 'Cortesía', IN: 'Intercambio', IM: 'Impresión', ES: 'Producción activación', BF: 'Bonificación',
};
/** "RT-PARABUS" → "Renta · PARABUS" (mismo texto que en pantalla). */
function operacionLegible(codigo: unknown): string {
  const code = String(codigo ?? '').trim();
  if (!code) return '';
  const g = code.indexOf('-');
  const nombre = PREFIJOS_OPERACION[(g > 0 ? code.slice(0, g) : code).toUpperCase()];
  if (!nombre) return code;
  return g > 0 ? `${nombre} · ${code.slice(g + 1)}` : nombre;
}

/** Demo: "Circuito N · ..." en orden de creación (como en la propuesta), uno por circuito. */
function numerarCircuitos(grupos: GrupoAudiencia[]): GrupoAudiencia[] {
  const ids = grupos.map((g) => Number(g.clave)).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  const num = new Map(ids.map((id, i) => [id, i + 1]));
  return [...grupos]
    .sort((a, b) => (num.get(Number(a.clave)) ?? 1e9) - (num.get(Number(b.clave)) ?? 1e9))
    .map((g) => {
      const n = num.get(Number(g.clave));
      void n; // orden de creación, sin el texto "Circuito N"
      return g;
    });
}

export interface GrupoAudiencia {
  clave: string;
  nombre: string;
  impactos: number | null;
  /** Alcance ACUMULADO: suma el de cada inventario, no descuenta repetidos. */
  alcance: number | null;
  frecuencia: number | null;
  caras_con_dato: number;
  caras_totales: number;
  ubicaciones: number;
}

export interface CaraAudiencia {
  inventario_id: number;
  codigo_unico: string | null;
  circuito_id: number | null;
  /** Lo que aporta al total ya prorrateado. 0 si su ubicación ya se contó con otra cara. */
  impactos: number | null;
  alcance: number | null;
  /** false = cara de una ubicación ya contada (cuenta una sola vez). */
  contada: boolean;
  con_dato: boolean;
  nivel: 'cara' | 'ubicacion' | null;
}

export interface ResultadoAudiencia {
  total: GrupoAudiencia;
  por_plaza: GrupoAudiencia[];
  por_circuito: GrupoAudiencia[];
  por_formato: GrupoAudiencia[];
  por_tipo?: GrupoAudiencia[];
  por_cara: CaraAudiencia[];
  periodo_base: PeriodoBase;
  tratamiento_ubicacion: TratamientoUbicacion;
  fuentes: string[];
  /** Por qué no hay métricas (sin reservas, registro cancelado...). */
  motivo?: string;
}

// ─── Inventario ───────────────────────────────────────────────────────────────

interface InvAud {
  id: number;
  codigo_unico: string | null;
  cto: string | null;
  plaza: string | null;
  mueble: string | null;
  tradicional_digital: string | null;
  aud_impactos: number | null;
  aud_alcance: number | null;
  aud_nivel: 'cara' | 'ubicacion' | null;
  aud_fuente: string | null;
}

const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const ubicacionDe = (i: Pick<InvAud, 'cto' | 'codigo_unico' | 'id'>) => i.cto || i.codigo_unico || `inv-${i.id}`;

async function cargarInventario(ids: number[]): Promise<Map<number, InvAud>> {
  const out = new Map<number, InvAud>();
  if (!ids.length) return out;
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `SELECT id, codigo_unico, cto, plaza, mueble, tradicional_digital, aud_impactos, aud_alcance, aud_nivel, aud_fuente
       FROM inventarios WHERE id IN (${ids.map(() => '?').join(',')})`,
    ...ids,
  );
  for (const r of rows) {
    out.set(Number(r.id), {
      id: Number(r.id),
      codigo_unico: (r.codigo_unico as string) ?? null,
      cto: (r.cto as string) ?? null,
      plaza: (r.plaza as string) ?? null,
      mueble: (r.mueble as string) ?? null,
      tradicional_digital: (r.tradicional_digital as string) ?? null,
      aud_impactos: numOrNull(r.aud_impactos),
      aud_alcance: numOrNull(r.aud_alcance),
      aud_nivel: (r.aud_nivel as 'cara' | 'ubicacion') ?? null,
      aud_fuente: (r.aud_fuente as string) ?? null,
    });
  }
  return out;
}

/** Caras por ubicación (para "dividir entre caras"). */
async function carasPorUbicacion(ctos: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!ctos.length) return out;
  const rows = await prisma.$queryRawUnsafe<Array<{ cto: string; n: bigint }>>(
    `SELECT cto, COUNT(*) n FROM inventarios WHERE cto IN (${ctos.map(() => '?').join(',')}) GROUP BY cto`, ...ctos,
  );
  rows.forEach((r) => out.set(r.cto, Number(r.n)));
  return out;
}

// ─── Prorrateo ────────────────────────────────────────────────────────────────

const DIA_MS = 86_400_000;
const aDia = (v: Date | string): number | null => {
  const d = typeof v === 'string' ? new Date(v.length === 10 ? `${v}T00:00:00Z` : v) : v;
  if (Number.isNaN(d.getTime())) return null;
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / DIA_MS);
};
const diasDelMes = (dia: number) => {
  const d = new Date(dia * DIA_MS);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
};

/** Días (como enteros UTC) que cubre una reserva; null = sin fechas. Tope de 3 años por seguridad. */
function diasDe(e: EntradaCara): number[] | null {
  if (!e.inicio || !e.fin) return null;
  const a = aDia(e.inicio), b = aDia(e.fin);
  if (a == null || b == null || b < a) return null;
  const out: number[] = [];
  for (let d = a; d <= Math.min(b, a + 1100); d++) out.push(d);
  return out;
}

/** Cuántos periodos base cubren esos días (mensual: cada día pesa 1/días reales de su mes). */
function periodosBase(dias: Iterable<number>, base: PeriodoBase): number {
  let p = 0;
  for (const d of dias) {
    p += base === 'mensual' ? 1 / diasDelMes(d) : base === 'catorcenal' ? 1 / 14 : base === 'semanal' ? 1 / 7 : 1;
  }
  return p;
}

const horas = (h?: string | null): number | null => {
  const m = /^(\d{1,2}):(\d{2})$/.exec((h || '').trim());
  return m ? Number(m[1]) + Number(m[2]) / 60 : null;
};
function factorHoras(e: EntradaCara, cfg: ConfigAudiencia): number {
  const a = horas(e.hora_inicio), b = horas(e.hora_fin);
  if (a == null || b == null) return 1;
  let h = b - a;
  if (h <= 0) h += 24;
  return Math.min(1, h / cfg.horas_operacion_digital);
}
function factorSpots(e: EntradaCara, inv: InvAud, cfg: ConfigAudiencia): number {
  if ((inv.tradicional_digital || '').toLowerCase() !== 'digital') return 1;
  const comprados = e.spots && e.spots > 0 ? e.spots : 1;
  return Math.min(1, comprados / cfg.spots_por_pantalla);
}

// ─── Cálculo ──────────────────────────────────────────────────────────────────

interface Unidad {
  clave: string;
  impBase: number | null;
  alcBase: number | null;
  dias: Set<number>;
  sinFechas: boolean;
  hf: number;
  sf: number;
}

interface Linea { e: EntradaCara; inv: InvAud | undefined }

/** Unidad de conteo de una cara según el nivel del dato y el tratamiento configurado. */
function unidadDe(inv: InvAud, cfg: ConfigAudiencia, carasUbic: Map<string, number>): { clave: string; imp: number | null; alc: number | null } {
  const porUbicacion = inv.aud_nivel === 'ubicacion';
  if (porUbicacion && cfg.tratamiento_ubicacion === 'ubicacion') {
    return { clave: `U:${ubicacionDe(inv)}`, imp: inv.aud_impactos, alc: inv.aud_alcance };
  }
  if (porUbicacion && cfg.tratamiento_ubicacion === 'dividir') {
    const n = Math.max(1, carasUbic.get(inv.cto || '') || 1);
    return { clave: `C:${inv.id}`, imp: inv.aud_impactos != null ? inv.aud_impactos / n : null, alc: inv.aud_alcance != null ? inv.aud_alcance / n : null };
  }
  return { clave: `C:${inv.id}`, imp: inv.aud_impactos, alc: inv.aud_alcance };
}

function agregar(clave: string, nombre: string, lineas: Linea[], cfg: ConfigAudiencia, carasUbic: Map<string, number>, porCara?: CaraAudiencia[]): GrupoAudiencia {
  const unidades = new Map<string, Unidad>();
  const primeraCara = new Map<string, number>(); // unidad → índice de la línea que la cuenta
  const carasVistas = new Set<number>();
  const carasConDato = new Set<number>();

  lineas.forEach(({ e, inv }, idx) => {
    carasVistas.add(e.inventario_id);
    if (!inv) return;
    if (inv.aud_impactos != null || inv.aud_alcance != null) carasConDato.add(inv.id);
    const u = unidadDe(inv, cfg, carasUbic);
    let un = unidades.get(u.clave);
    if (!un) {
      un = { clave: u.clave, impBase: u.imp, alcBase: u.alc, dias: new Set(), sinFechas: false, hf: 0, sf: 0 };
      unidades.set(u.clave, un);
      primeraCara.set(u.clave, idx);
    }
    const dias = diasDe(e);
    if (dias) dias.forEach((d) => un!.dias.add(d)); else un.sinFechas = true;
    un.hf = Math.max(un.hf, factorHoras(e, cfg));
    un.sf = Math.max(un.sf, factorSpots(e, inv, cfg));
  });

  let imp = 0, alc = 0, impF = 0, alcF = 0, hayImp = false, hayAlc = false;
  const aporte = new Map<string, { imp: number | null; alc: number | null }>();
  for (const un of unidades.values()) {
    // Sin fechas = un periodo base completo.
    const p = un.dias.size ? periodosBase(un.dias, cfg.periodo_base) : 1;
    const f = un.hf * un.sf;
    const i = un.impBase != null ? un.impBase * p * f : null;
    const a = un.alcBase != null ? un.alcBase * Math.min(p, 1) * f : null;
    aporte.set(un.clave, { imp: i, alc: a });
    if (i != null) { imp += i; hayImp = true; }
    if (a != null) { alc += a; hayAlc = true; }
    if (i != null && a != null) { impF += i; alcF += a; }
  }

  if (porCara) {
    lineas.forEach(({ e, inv }, idx) => {
      if (!inv) {
        porCara.push({ inventario_id: e.inventario_id, codigo_unico: null, circuito_id: e.circuito_id ?? null, impactos: null, alcance: null, contada: false, con_dato: false, nivel: null });
        return;
      }
      const u = unidadDe(inv, cfg, carasUbic);
      const cuenta = primeraCara.get(u.clave) === idx;
      const ap = aporte.get(u.clave);
      const conDato = inv.aud_impactos != null || inv.aud_alcance != null;
      porCara.push({
        inventario_id: inv.id,
        codigo_unico: inv.codigo_unico,
        circuito_id: e.circuito_id ?? null,
        impactos: !conDato || ap?.imp == null ? null : cuenta ? Math.round(ap.imp) : 0,
        alcance: !conDato || ap?.alc == null ? null : cuenta ? Math.round(ap.alc) : 0,
        contada: cuenta,
        con_dato: conDato,
        nivel: inv.aud_nivel,
      });
    });
  }

  return {
    clave,
    nombre,
    impactos: hayImp ? Math.round(imp) : null,
    alcance: hayAlc ? Math.round(alc) : null,
    frecuencia: alcF > 0 ? Math.round((impF / alcF) * 100) / 100 : null,
    caras_con_dato: carasConDato.size,
    caras_totales: carasVistas.size,
    ubicaciones: [...unidades.values()].filter((u) => u.impBase != null || u.alcBase != null).length,
  };
}

function agrupar(lineas: Linea[], claveDe: (l: Linea) => [string, string], cfg: ConfigAudiencia, carasUbic: Map<string, number>): GrupoAudiencia[] {
  const grupos = new Map<string, { nombre: string; lineas: Linea[] }>();
  for (const l of lineas) {
    const [k, nombre] = claveDe(l);
    const g = grupos.get(k) || { nombre, lineas: [] };
    g.lineas.push(l);
    grupos.set(k, g);
  }
  return [...grupos.entries()]
    .map(([k, g]) => agregar(k, g.nombre, g.lineas, cfg, carasUbic))
    .sort((a, b) => (b.impactos ?? -1) - (a.impactos ?? -1) || b.caras_totales - a.caras_totales);
}

/** Calcula las métricas de un conjunto de caras con sus periodos. */
export async function calcularAudiencia(entradas: EntradaCara[], cfgIn?: ConfigAudiencia): Promise<ResultadoAudiencia> {
  const cfg = cfgIn ?? await getConfigAudiencia();
  const validas = entradas.filter((e) => Number.isInteger(Number(e.inventario_id)) && Number(e.inventario_id) > 0)
    .map((e) => ({ ...e, inventario_id: Number(e.inventario_id) }));
  const inv = await cargarInventario([...new Set(validas.map((e) => e.inventario_id))]);
  const ctos = cfg.tratamiento_ubicacion === 'dividir'
    ? [...new Set([...inv.values()].filter((i) => i.aud_nivel === 'ubicacion' && i.cto).map((i) => i.cto as string))] : [];
  const carasUbic = await carasPorUbicacion(ctos);
  const lineas: Linea[] = validas.map((e) => ({ e, inv: inv.get(e.inventario_id) }));

  const por_cara: CaraAudiencia[] = [];
  const total = agregar('total', 'Total', lineas, cfg, carasUbic, por_cara);
  const conInv = lineas.filter((l) => l.inv);
  return {
    total,
    por_plaza: agrupar(conInv, (l) => [l.inv!.plaza || 'Sin plaza', l.inv!.plaza || 'Sin plaza'], cfg, carasUbic),
    por_circuito: lineas.some((l) => l.e.circuito_id != null)
      ? numerarCircuitos(agrupar(conInv, (l) => [String(l.e.circuito_id ?? 'sin'), l.e.circuito || (l.e.circuito_id ? `Circuito ${l.e.circuito_id}` : 'Sin circuito')], cfg, carasUbic))
      : [],
    por_formato: agrupar(conInv, (l) => [(l.inv!.mueble || 'Sin formato').toUpperCase(), (l.inv!.mueble || 'Sin formato').toUpperCase()], cfg, carasUbic),
    por_tipo: agrupar(conInv, (l) => {
      const t = (l.inv!.tradicional_digital || '').trim();
      const n = t ? t.charAt(0).toUpperCase() + t.slice(1).toLowerCase() : 'Sin tipo';
      return [n, n];
    }, cfg, carasUbic),
    por_cara,
    periodo_base: cfg.periodo_base,
    tratamiento_ubicacion: cfg.tratamiento_ubicacion,
    fuentes: [...new Set([...inv.values()].map((i) => i.aud_fuente).filter(Boolean) as string[])],
  };
}

// ─── Por ID (lo reservado o vendido) ──────────────────────────────────────────

const STATUS_SIN_METRICAS = ['rechazada', 'cancelada', 'cancelado', 'rechazado'];

export type TipoRegistro = 'solicitud' | 'propuesta' | 'campania';

/** Caras reservadas (propuesta) o vendidas (campaña) con el periodo de su circuito. */
async function entradasDePropuesta(propuestaId: number, soloVendido: boolean): Promise<EntradaCara[]> {
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `SELECT COALESCE(ei.inventario_id, r.inventario_id) AS inv, sc.id AS cara_id, sc.formato, sc.articulo, sc.estados,
            sc.inicio_periodo, sc.fin_periodo, sc.hora_inicio, sc.hora_fin
       FROM reservas r
       JOIN solicitudCaras sc ON sc.id = r.solicitudCaras_id
       LEFT JOIN espacio_inventario ei ON ei.id = r.inventario_id
      WHERE r.deleted_at IS NULL AND sc.idquote = ?
        ${soloVendido ? "AND r.estatus LIKE 'Vendido%'" : ''}`,
    String(propuestaId),
  );
  return rows.filter((r) => r.inv != null).map((r) => ({
    inventario_id: Number(r.inv),
    inicio: r.inicio_periodo as Date,
    fin: r.fin_periodo as Date,
    hora_inicio: (r.hora_inicio as string) ?? null,
    hora_fin: (r.hora_fin as string) ?? null,
    circuito_id: Number(r.cara_id),
    circuito: [r.formato, operacionLegible(r.articulo), r.estados].filter(Boolean).join(' · ') || `Circuito ${r.cara_id}`,
  }));
}

const vacio = (cfg: ConfigAudiencia, motivo: string): ResultadoAudiencia => ({
  total: { clave: 'total', nombre: 'Total', impactos: null, alcance: null, frecuencia: null, caras_con_dato: 0, caras_totales: 0, ubicaciones: 0 },
  por_plaza: [], por_circuito: [], por_formato: [], por_cara: [],
  periodo_base: cfg.periodo_base, tratamiento_ubicacion: cfg.tratamiento_ubicacion, fuentes: [], motivo,
});

/**
 * Métricas de una cotización, propuesta o campaña: solo con inventario
 * reservado (propuesta) o vendido (campaña). La cotización toma las reservas
 * de su propuesta. Rechazados/cancelados no muestran métricas.
 */
export async function calcularAudienciaRegistro(tipo: TipoRegistro, id: number): Promise<ResultadoAudiencia> {
  const cfg = await getConfigAudiencia();
  let propuestaId: number | null = null;
  let soloVendido = false;

  if (tipo === 'campania') {
    const c = await prisma.campania.findUnique({ where: { id }, select: { status: true, cotizacion_id: true } });
    if (!c) return vacio(cfg, 'Campaña no encontrada');
    if (STATUS_SIN_METRICAS.includes((c.status || '').toLowerCase())) return vacio(cfg, 'Campaña cancelada: ya liberó su inventario');
    const cot = c.cotizacion_id ? await prisma.cotizacion.findUnique({ where: { id: c.cotizacion_id }, select: { id_propuesta: true } }) : null;
    propuestaId = cot?.id_propuesta ?? null;
    soloVendido = true;
  } else if (tipo === 'solicitud') {
    const p = await prisma.propuesta.findFirst({ where: { solicitud_id: id, deleted_at: null }, select: { id: true }, orderBy: { id: 'desc' } });
    propuestaId = p?.id ?? null;
  } else {
    propuestaId = id;
  }
  if (!propuestaId) return vacio(cfg, 'Sin inventario reservado');

  const prop = await prisma.propuesta.findFirst({ where: { id: propuestaId, deleted_at: null }, select: { status: true } });
  if (!prop) return vacio(cfg, 'Sin inventario reservado');
  if (STATUS_SIN_METRICAS.includes((prop.status || '').toLowerCase())) return vacio(cfg, 'Registro rechazado o cancelado: ya liberó su inventario');

  const entradas = await entradasDePropuesta(propuestaId, soloVendido);
  if (!entradas.length) return vacio(cfg, soloVendido ? 'Sin inventario vendido' : 'Sin inventario reservado');
  return calcularAudiencia(entradas, cfg);
}

// ─── Dashboard de inventarios ─────────────────────────────────────────────────

export interface FiltrosDashboardAudiencia {
  estados: string[]; ciudades: string[]; formatos: string[]; nses: string[]; tipos: string[];
}

export interface RankingUbicacion {
  ubicacion: string;
  plaza: string | null;
  formato: string | null;
  caras: number;
  impactos: number | null;
  alcance: number | null;
  frecuencia: number | null;
}

/**
 * Audiencia del inventario para el dashboard: las cifras del operador en su
 * periodo base (sin prorrateo: no hay reserva), con el mismo servicio único.
 * Cobertura = caras con dato / caras totales. Ranking por ubicación.
 */
export async function audienciaDashboard(f: FiltrosDashboardAudiencia): Promise<ResultadoAudiencia & { ranking: RankingUbicacion[] }> {
  const where: string[] = [];
  const params: unknown[] = [];
  const en = (col: string, vals: string[]) => {
    if (!vals.length) return;
    where.push(`${col} IN (${vals.map(() => '?').join(',')})`);
    params.push(...vals);
  };
  en('estado', f.estados);
  en('plaza', f.ciudades);
  en('nivel_socioeconomico', f.nses);
  en('tradicional_digital', f.tipos);
  if (f.formatos.length) {
    const ph = f.formatos.map(() => '?').join(',');
    where.push(`(mueble IN (${ph}) OR tipo_de_mueble IN (${ph}))`);
    params.push(...f.formatos, ...f.formatos);
  }
  const rows = await prisma.$queryRawUnsafe<Array<{ id: number }>>(
    `SELECT id FROM inventarios ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`, ...params,
  );
  const r = await calcularAudiencia(rows.map((x) => ({ inventario_id: Number(x.id) })));

  // Ranking por ubicación: la cara "contada" lleva la cifra de su ubicación.
  const inv = await cargarInventario(rows.map((x) => Number(x.id)));
  const porUbic = new Map<string, RankingUbicacion>();
  for (const c of r.por_cara) {
    const i = inv.get(c.inventario_id);
    if (!i) continue;
    const u = ubicacionDe(i);
    let g = porUbic.get(u);
    if (!g) {
      g = { ubicacion: u, plaza: i.plaza, formato: i.mueble, caras: 0, impactos: null, alcance: null, frecuencia: null };
      porUbic.set(u, g);
    }
    g.caras += 1;
    if (c.contada) {
      if (c.impactos != null) g.impactos = (g.impactos ?? 0) + c.impactos;
      if (c.alcance != null) g.alcance = (g.alcance ?? 0) + c.alcance;
    }
  }
  const ranking = [...porUbic.values()]
    .map((g) => ({ ...g, frecuencia: g.impactos != null && g.alcance ? Math.round((g.impactos / g.alcance) * 100) / 100 : null }))
    .filter((g) => g.impactos != null)
    .sort((a, b) => (b.impactos ?? 0) - (a.impactos ?? 0));
  return { ...r, ranking };
}

// ─── Carga masiva por Excel (por Código Único) ────────────────────────────────

/** Normaliza un código para cruzar: mayúsculas, sin acentos, separadores → '-'. */
export function normalizarCodigo(v: unknown): string {
  return String(v ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[\s_./]+/g, '-')
    .replace(/[^A-Z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

export interface FilaCargaAudiencia {
  codigo: string;
  impactos?: number | null;
  alcance?: number | null;
  frecuencia?: number | null;
  nivel?: string | null;
}

export interface ResultadoCargaAudiencia {
  aplicado: boolean;
  filas: number;
  caras_actualizadas: number;
  detalle: Array<{
    fila: number; codigo: string; estado: 'ok' | 'no_encontrado' | 'invalido' | 'duplicado';
    caras: string[]; impactos: number | null; alcance: number | null; frecuencia: number | null; nivel: 'cara' | 'ubicacion' | null;
    antes?: { impactos: number | null; alcance: number | null } | null; motivo?: string;
  }>;
}

const numCarga = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[,\s$]/g, ''));
  return Number.isFinite(n) && n >= 0 ? n : NaN;
};

/**
 * Cruza las filas del Excel con el inventario por Código Único normalizado.
 * Si el código es el de una ubicación (cto) se aplica a todas sus caras con
 * nivel "ubicacion". Con aplicar=false solo regresa la vista previa.
 */
export async function cargarAudienciaExcel(filas: FilaCargaAudiencia[], fuente: string, aplicar: boolean): Promise<ResultadoCargaAudiencia> {
  const inv = await prisma.$queryRawUnsafe<Array<{ id: number; codigo_unico: string | null; cto: string | null; aud_impactos: number | null; aud_alcance: number | null; aud_nivel: string | null }>>(
    'SELECT id, codigo_unico, cto, aud_impactos, aud_alcance, aud_nivel FROM inventarios',
  );
  const porCodigo = new Map<string, typeof inv>();
  const porCto = new Map<string, typeof inv>();
  for (const i of inv) {
    const c = normalizarCodigo(i.codigo_unico);
    if (c) porCodigo.set(c, [...(porCodigo.get(c) || []), i]);
    const u = normalizarCodigo(i.cto);
    if (u) porCto.set(u, [...(porCto.get(u) || []), i]);
  }

  const vistos = new Set<string>();
  const detalle: ResultadoCargaAudiencia['detalle'] = [];
  const updates: Array<{ ids: number[]; imp: number | null; alc: number | null; frec: number | null; nivel: 'cara' | 'ubicacion' }> = [];

  filas.forEach((f, idx) => {
    const codigo = normalizarCodigo(f.codigo);
    const imp = numCarga(f.impactos);
    const alc = numCarga(f.alcance);
    let frec = numCarga(f.frecuencia);
    const base = { fila: idx + 2, codigo: codigo || String(f.codigo ?? ''), caras: [] as string[], impactos: null, alcance: null, frecuencia: null, nivel: null };
    if (!codigo) { detalle.push({ ...base, estado: 'invalido', motivo: 'Sin Código Único' }); return; }
    if ([imp, alc, frec].some((n) => Number.isNaN(n))) { detalle.push({ ...base, estado: 'invalido', motivo: 'Cifra no numérica o negativa' }); return; }
    if (imp == null && alc == null) { detalle.push({ ...base, estado: 'invalido', motivo: 'Sin impactos ni alcance' }); return; }
    if (vistos.has(codigo)) { detalle.push({ ...base, estado: 'duplicado', motivo: 'Código repetido en el archivo (se usa la primera fila)' }); return; }
    vistos.add(codigo);

    const pidioNivel = normalizarCodigo(f.nivel).startsWith('UBIC') ? 'ubicacion' : normalizarCodigo(f.nivel).startsWith('CARA') ? 'cara' : null;
    let caras = porCodigo.get(codigo);
    // Sin nivel en el archivo: se respeta el que ya tiene la cara (si hoy es por
    // ubicación, la cifra va a toda su ubicación para no contar dos veces).
    let nivel: 'cara' | 'ubicacion' = pidioNivel || (caras?.[0]?.aud_nivel === 'ubicacion' ? 'ubicacion' : 'cara');
    if (!caras && porCto.has(codigo)) { caras = porCto.get(codigo); nivel = pidioNivel || 'ubicacion'; }
    if (!caras || !caras.length) { detalle.push({ ...base, estado: 'no_encontrado', motivo: 'No existe en el inventario' }); return; }
    // Nivel ubicación pedido sobre una cara: se aplica a toda su ubicación.
    if (nivel === 'ubicacion' && caras.length === 1 && caras[0].cto) {
      caras = porCto.get(normalizarCodigo(caras[0].cto)) || caras;
    }
    if (frec == null && imp != null && alc) frec = Math.round((imp / alc) * 100) / 100;
    const a = caras[0];
    detalle.push({
      ...base, estado: 'ok', caras: caras.map((c) => c.codigo_unico || String(c.id)),
      impactos: imp, alcance: alc, frecuencia: frec, nivel,
      antes: { impactos: a.aud_impactos != null ? Number(a.aud_impactos) : null, alcance: a.aud_alcance != null ? Number(a.aud_alcance) : null },
    });
    updates.push({ ids: caras.map((c) => Number(c.id)), imp: imp != null ? Math.round(imp) : null, alc: alc != null ? Math.round(alc) : null, frec, nivel });
  });

  let actualizadas = 0;
  if (aplicar && updates.length) {
    await prisma.$transaction(updates.map((u) => prisma.$executeRawUnsafe(
      `UPDATE inventarios SET aud_impactos = ?, aud_alcance = ?, aud_frecuencia = ?, aud_nivel = ?, aud_fuente = ?, aud_actualizado = CURDATE()
        WHERE id IN (${u.ids.map(() => '?').join(',')})`,
      u.imp, u.alc, u.frec, u.nivel, fuente.slice(0, 120), ...u.ids,
    )));
    actualizadas = updates.reduce((n, u) => n + u.ids.length, 0);
  }
  return { aplicado: aplicar && updates.length > 0, filas: filas.length, caras_actualizadas: actualizadas, detalle };
}
