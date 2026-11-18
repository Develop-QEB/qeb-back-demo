import { Response } from 'express';
import prisma from '../utils/prisma';
import { AuthRequest } from '../types';

interface AnalisisBody {
  nombre?: string;
  inventarios?: unknown;
  /** Formato actual: [{ inicio: 'YYYY-MM-DD', fin: 'YYYY-MM-DD', granularidad: 'dia' | 'semana' | 'mes' }]. */
  periodos?: unknown;
  /** Nombre anterior del campo; se acepta con el mismo formato de periodos. */
  catorcenas?: unknown;
  codigosNoEncontrados?: unknown;
}

// ── Periodos por fechas ─────────────────────────────────────────────────────
// El demo ya no usa catorcenas: el análisis se arma sobre un rango libre de
// fechas partido en días, semanas o meses. Se guarda en la misma columna
// `catorcenas_data` (texto JSON) como [{ inicio, fin, granularidad }]. Los
// análisis viejos guardaron [{ numero, anio }]; se devuelven aparte en
// `catorcenas` para que el front avise que son del formato anterior.

type Granularidad = 'dia' | 'semana' | 'mes';

interface PeriodoAnalisis {
  inicio: string;
  fin: string;
  granularidad: Granularidad;
}

const DIA_MS = 86_400_000;
/** Mismo tope que el front (≈ 5 años). */
const MAX_DIAS_RANGO = 1830;

/** 'YYYY-MM-DD' con una fecha real → milisegundos UTC; si no, NaN. */
const fechaAMs = (v: unknown): number => {
  if (typeof v !== 'string') return NaN;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return NaN;
  const y = Number(m[1]);
  const mes = Number(m[2]) - 1;
  const d = Number(m[3]);
  const ms = Date.UTC(y, mes, d);
  const fecha = new Date(ms);
  if (fecha.getUTCFullYear() !== y || fecha.getUTCMonth() !== mes || fecha.getUTCDate() !== d) return NaN;
  return ms;
};

const esGranularidad = (v: unknown): v is Granularidad => v === 'dia' || v === 'semana' || v === 'mes';

/** Granularidad automática por largo del rango: ≤ 90 días → día; ≤ ~1 año → semana; más → mes. */
const granularidadAutomatica = (dias: number): Granularidad => {
  if (dias <= 90) return 'dia';
  if (dias <= 366) return 'semana';
  return 'mes';
};

/** Valida y limpia un periodo; null si no es válido. */
const normalizarPeriodo = (raw: unknown): PeriodoAnalisis | null => {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const ini = fechaAMs(r.inicio);
  const fin = fechaAMs(r.fin);
  if (Number.isNaN(ini) || Number.isNaN(fin) || fin < ini) return null;
  const dias = Math.round((fin - ini) / DIA_MS) + 1;
  if (dias > MAX_DIAS_RANGO) return null;
  return {
    inicio: r.inicio as string,
    fin: r.fin as string,
    granularidad: esGranularidad(r.granularidad) ? r.granularidad : granularidadAutomatica(dias),
  };
};

const esCatorcenaLegado = (v: unknown): boolean => {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return Number.isFinite(r.numero) && Number.isFinite(r.anio);
};

/** Lee los periodos del body. Devuelve los periodos limpios o el mensaje de error. */
const leerPeriodos = (valor: unknown): { periodos: PeriodoAnalisis[] } | { error: string } => {
  if (!Array.isArray(valor) || valor.length === 0) {
    return { error: 'Debe incluir al menos un periodo (rango de fechas)' };
  }
  const periodos: PeriodoAnalisis[] = [];
  for (const item of valor) {
    const p = normalizarPeriodo(item);
    if (!p) {
      return {
        error: 'Periodo inválido: cada periodo debe tener inicio y fin (YYYY-MM-DD), con inicio <= fin y un rango de hasta 5 años',
      };
    }
    periodos.push(p);
  }
  return { periodos };
};

const stringifyJson = (value: unknown): string => {
  try {
    return JSON.stringify(value ?? []);
  } catch {
    return '[]';
  }
};

const parseJson = <T,>(value: string | null | undefined, fallback: T): T => {
  if (!value) return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed as T;
  } catch {
    return fallback;
  }
};

const serialize = (row: {
  id: number;
  usuario_id: number;
  nombre: string;
  inventarios_data: string;
  catorcenas_data: string;
  codigos_no_encontrados: string | null;
  fecha_creacion: Date;
  fecha_actualizacion: Date | null;
}) => {
  const datosPeriodo = parseJson<unknown>(row.catorcenas_data, []);
  const lista = Array.isArray(datosPeriodo) ? datosPeriodo : [];
  return {
    id: row.id,
    usuario_id: row.usuario_id,
    nombre: row.nombre,
    inventarios: parseJson<unknown[]>(row.inventarios_data, []),
    // Formato actual: periodos por fechas.
    periodos: lista.map(normalizarPeriodo).filter((p): p is PeriodoAnalisis => p !== null),
    // Formato anterior (catorcenas): solo para que el front avise; ya no se usa.
    catorcenas: lista.filter(esCatorcenaLegado),
    codigosNoEncontrados: parseJson<string[]>(row.codigos_no_encontrados, []),
    fecha_creacion: row.fecha_creacion,
    fecha_actualizacion: row.fecha_actualizacion,
  };
};

export class AnalisisOcupacionController {
  async getAll(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Usuario no autenticado' });
        return;
      }

      const rows = await prisma.analisis_ocupacion.findMany({
        where: { usuario_id: userId },
        orderBy: [{ fecha_actualizacion: 'desc' }, { fecha_creacion: 'desc' }],
      });

      res.json({ success: true, data: rows.map(serialize) });
    } catch (error) {
      console.error('Error al obtener análisis:', error);
      res.status(500).json({ success: false, error: 'Error al obtener análisis' });
    }
  }

  async getById(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Usuario no autenticado' });
        return;
      }

      const id = parseInt(req.params.id);
      if (Number.isNaN(id)) {
        res.status(400).json({ success: false, error: 'ID inválido' });
        return;
      }

      // Cualquier usuario autenticado puede abrir un análisis (para compartir por enlace)
      const row = await prisma.analisis_ocupacion.findUnique({ where: { id } });
      if (!row) {
        res.status(404).json({ success: false, error: 'Análisis no encontrado' });
        return;
      }

      res.json({ success: true, data: { ...serialize(row), is_owner: row.usuario_id === userId } });
    } catch (error) {
      console.error('Error al obtener análisis:', error);
      res.status(500).json({ success: false, error: 'Error al obtener análisis' });
    }
  }

  async create(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Usuario no autenticado' });
        return;
      }

      const { nombre, inventarios, periodos, catorcenas, codigosNoEncontrados } = req.body as AnalisisBody;
      if (!nombre || typeof nombre !== 'string' || !nombre.trim()) {
        res.status(400).json({ success: false, error: 'El nombre es requerido' });
        return;
      }
      if (!Array.isArray(inventarios) || inventarios.length === 0) {
        res.status(400).json({ success: false, error: 'Debe incluir al menos un inventario' });
        return;
      }
      const lectura = leerPeriodos(periodos ?? catorcenas);
      if ('error' in lectura) {
        res.status(400).json({ success: false, error: lectura.error });
        return;
      }

      const row = await prisma.analisis_ocupacion.create({
        data: {
          usuario_id: userId,
          nombre: nombre.trim(),
          inventarios_data: stringifyJson(inventarios),
          // La columna conserva su nombre histórico; ahora guarda periodos por fechas.
          catorcenas_data: stringifyJson(lectura.periodos),
          codigos_no_encontrados: stringifyJson(Array.isArray(codigosNoEncontrados) ? codigosNoEncontrados : []),
          fecha_creacion: new Date(),
        },
      });

      res.status(201).json({ success: true, data: { ...serialize(row), is_owner: true } });
    } catch (error) {
      console.error('Error al crear análisis:', error);
      res.status(500).json({ success: false, error: 'Error al crear análisis' });
    }
  }

  async update(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Usuario no autenticado' });
        return;
      }

      const id = parseInt(req.params.id);
      if (Number.isNaN(id)) {
        res.status(400).json({ success: false, error: 'ID inválido' });
        return;
      }

      const existente = await prisma.analisis_ocupacion.findFirst({
        where: { id, usuario_id: userId },
      });
      if (!existente) {
        res.status(404).json({ success: false, error: 'Análisis no encontrado' });
        return;
      }

      const { nombre, inventarios, periodos, catorcenas, codigosNoEncontrados } = req.body as AnalisisBody;

      // Los periodos son opcionales al actualizar; si vienen, se validan igual que al crear.
      let catorcenasData = existente.catorcenas_data;
      const periodosBody = periodos ?? catorcenas;
      if (periodosBody !== undefined) {
        const lectura = leerPeriodos(periodosBody);
        if ('error' in lectura) {
          res.status(400).json({ success: false, error: lectura.error });
          return;
        }
        catorcenasData = stringifyJson(lectura.periodos);
      }

      const row = await prisma.analisis_ocupacion.update({
        where: { id },
        data: {
          nombre: typeof nombre === 'string' && nombre.trim() ? nombre.trim() : existente.nombre,
          inventarios_data: Array.isArray(inventarios) ? stringifyJson(inventarios) : existente.inventarios_data,
          catorcenas_data: catorcenasData,
          codigos_no_encontrados: Array.isArray(codigosNoEncontrados)
            ? stringifyJson(codigosNoEncontrados)
            : existente.codigos_no_encontrados,
          fecha_actualizacion: new Date(),
        },
      });

      res.json({ success: true, data: { ...serialize(row), is_owner: true } });
    } catch (error) {
      console.error('Error al actualizar análisis:', error);
      res.status(500).json({ success: false, error: 'Error al actualizar análisis' });
    }
  }

  async delete(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.userId;
      if (!userId) {
        res.status(401).json({ success: false, error: 'Usuario no autenticado' });
        return;
      }

      const id = parseInt(req.params.id);
      if (Number.isNaN(id)) {
        res.status(400).json({ success: false, error: 'ID inválido' });
        return;
      }

      const existente = await prisma.analisis_ocupacion.findFirst({
        where: { id, usuario_id: userId },
      });
      if (!existente) {
        res.status(404).json({ success: false, error: 'Análisis no encontrado' });
        return;
      }

      await prisma.analisis_ocupacion.delete({ where: { id } });
      res.json({ success: true, message: 'Análisis eliminado correctamente' });
    } catch (error) {
      console.error('Error al eliminar análisis:', error);
      res.status(500).json({ success: false, error: 'Error al eliminar análisis' });
    }
  }
}

export const analisisOcupacionController = new AnalisisOcupacionController();
